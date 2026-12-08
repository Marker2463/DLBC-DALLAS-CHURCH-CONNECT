import { getAdminFirestore } from './firebaseAdmin';
import {
  getZoomMainMeetingId,
  getZoomMainMeetingUrl,
  syncZoomBreakoutRooms,
  ZoomBreakoutRoomConfig,
} from '../lib/zoom';
import type { ZoomBreakoutRoom } from '../types/consultation';

const APPOINTMENTS_COLLECTION =
  process.env.APPOINTMENTS_COLLECTION || 'consultations';

function cleanEmail(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const normalized = val.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) ? normalized : null;
}

function sanitizeRoomName(name: string): string {
  return name
    .replace(/[\r\n\t<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}

/**
 * Queries all active Zoom breakout rooms on the central meeting (2300538162)
 * so Zoom REST API updates preserve every leader/member's breakout room.
 */
export async function listActiveZoomBreakoutRoomsFromFirestore(
  meetingId: string = getZoomMainMeetingId()
): Promise<Array<{ consultationId: string; breakoutRoom: ZoomBreakoutRoom }>> {
  const db = getAdminFirestore();
  const snap = await db
    .collection(APPOINTMENTS_COLLECTION)
    .where('meetingMethod', '==', 'zoom')
    .get();

  const results: Array<{ consultationId: string; breakoutRoom: ZoomBreakoutRoom }> = [];

  snap.forEach((docSnap) => {
    const data = docSnap.data() || {};
    const status = String(data.status || '').toLowerCase().trim();
    if (status === 'cancelled' || status === 'completed' || status === 'archived') {
      return;
    }

    const room = data.zoomBreakoutRoom as ZoomBreakoutRoom | undefined;
    if (!room || room.status === 'closed') return;
    if (room.meetingId && room.meetingId !== meetingId) return;

    results.push({
      consultationId: docSnap.id,
      breakoutRoom: room,
    });
  });

  results.sort((a, b) => (a.breakoutRoom.roomNumber || 0) - (b.breakoutRoom.roomNumber || 0));
  return results;
}

/**
 * Syncs all active breakout rooms in Firestore to the Zoom Meetings REST API.
 */
async function syncAllActiveRoomsWithZoom(
  meetingId: string,
  overrideEntry?: { consultationId: string; breakoutRoom: ZoomBreakoutRoom | null }
): Promise<boolean> {
  const existing = await listActiveZoomBreakoutRoomsFromFirestore(meetingId);
  const byId = new Map<string, ZoomBreakoutRoom>();

  for (const item of existing) {
    byId.set(item.consultationId, item.breakoutRoom);
  }

  if (overrideEntry) {
    if (overrideEntry.breakoutRoom && overrideEntry.breakoutRoom.status !== 'closed') {
      byId.set(overrideEntry.consultationId, overrideEntry.breakoutRoom);
    } else {
      byId.delete(overrideEntry.consultationId);
    }
  }

  const roomConfigs: ZoomBreakoutRoomConfig[] = Array.from(byId.values()).map((room) => ({
    name: room.roomName,
    participants: Array.isArray(room.participants) ? room.participants : [],
  }));

  const syncRes = await syncZoomBreakoutRooms(meetingId, roomConfigs);
  return syncRes.synced;
}

export interface ProvisionZoomBreakoutArgs {
  consultationId: string;
  requestedRoomName?: string;
  leaderEmail?: string | null;
  memberEmail?: string | null;
  actorUid?: string;
  markActive?: boolean;
}

/**
 * Idempotently provisions and persists a dedicated Zoom Breakout Room inside the
 * church's central Zoom meeting (https://zoom.us/j/2300538162?from=join#success)
 * for a leader and member consultation.
 */
export async function provisionZoomBreakoutRoom(
  args: ProvisionZoomBreakoutArgs
): Promise<{
  consultationId: string;
  meetingUrl: string;
  meetingId: string;
  breakoutRoom: ZoomBreakoutRoom;
}> {
  const {
    consultationId,
    requestedRoomName,
    leaderEmail: overrideLeaderEmail,
    memberEmail: overrideMemberEmail,
    actorUid,
    markActive = false,
  } = args;

  const db = getAdminFirestore();
  const docRef = db.collection(APPOINTMENTS_COLLECTION).doc(consultationId);
  const docSnap = await docRef.get();

  if (!docSnap.exists) {
    throw new Error('Consultation record not found.');
  }

  const data = docSnap.data() || {};
  const meetingUrl = getZoomMainMeetingUrl();
  const meetingId = getZoomMainMeetingId();
  const nowIso = new Date().toISOString();

  const resolvedLeaderEmail =
    cleanEmail(overrideLeaderEmail) ||
    cleanEmail(data.leaderEmail) ||
    cleanEmail(data.pastorEmail) ||
    cleanEmail(data.meetingHostEmail);

  const resolvedMemberEmail =
    cleanEmail(overrideMemberEmail) || cleanEmail(data.memberEmail);

  const participants = Array.from(
    new Set(
      [resolvedLeaderEmail, resolvedMemberEmail].filter(
        (v): v is string => Boolean(v)
      )
    )
  );

  const existingRoom = data.zoomBreakoutRoom as ZoomBreakoutRoom | undefined;
  const hasReusableRoom =
    Boolean(existingRoom) &&
    existingRoom?.status !== 'closed' &&
    existingRoom?.meetingId === meetingId;

  let roomNumber = existingRoom?.roomNumber || 0;
  if (!hasReusableRoom || !roomNumber) {
    const activeRooms = await listActiveZoomBreakoutRoomsFromFirestore(meetingId);
    const usedNumbers = new Set(
      activeRooms.map((item) => Number(item.breakoutRoom.roomNumber || 0))
    );
    roomNumber = 1;
    while (usedNumbers.has(roomNumber)) {
      roomNumber += 1;
    }
  }

  const shortCode = String(
    data.shortCode || consultationId.slice(0, 6).toUpperCase()
  ).replace(/[^A-Z0-9]/gi, '');
  const categoryLabel = String(data.category || 'Pastoral Care')
    .replace(/[\r\n\t<>]/g, ' ')
    .trim()
    .slice(0, 26);

  const defaultRoomName = sanitizeRoomName(
    `Room ${String(roomNumber).padStart(2, '0')} • ${categoryLabel} (${shortCode})`
  );

  const finalRoomName = requestedRoomName?.trim()
    ? sanitizeRoomName(requestedRoomName)
    : hasReusableRoom && existingRoom?.roomName
      ? existingRoom.roomName
      : defaultRoomName;

  const roomId =
    hasReusableRoom && existingRoom?.roomId
      ? existingRoom.roomId
      : `breakout-${meetingId}-${shortCode.toLowerCase()}`;

  const nextStatus: ZoomBreakoutRoom['status'] = markActive
    ? 'active'
    : hasReusableRoom && existingRoom?.status === 'active'
      ? 'active'
      : 'assigned';

  const draftRoom: ZoomBreakoutRoom = {
    meetingId,
    meetingUrl,
    roomId,
    roomName: finalRoomName,
    roomNumber,
    leaderId: data.leaderId || data.pastorId || null,
    leaderName: data.leaderName || data.pastorName || 'Pastoral Leader',
    leaderEmail: resolvedLeaderEmail,
    memberId: data.memberId || null,
    memberName: data.memberName || 'Member',
    memberEmail: resolvedMemberEmail,
    participants,
    zoomApiSynced: existingRoom?.zoomApiSynced || false,
    status: nextStatus,
    createdAt: existingRoom?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  const synced = await syncAllActiveRoomsWithZoom(meetingId, {
    consultationId,
    breakoutRoom: draftRoom,
  });

  const finalRoom: ZoomBreakoutRoom = {
    ...draftRoom,
    zoomApiSynced: synced,
  };

  await docRef.update({
    meetingMethod: 'zoom',
    meetingLink: meetingUrl,
    meetUrl: meetingUrl,
    googleMeetUrl: meetingUrl,
    hostMeetingLink: meetingUrl,
    calendarEventId: meetingId,
    googleEventId: meetingId,
    meetingHostId: data.leaderId || data.pastorId || actorUid || null,
    meetingHostEmail: resolvedLeaderEmail || data.meetingHostEmail || null,
    meetingLinkStatus: 'active',
    meetingCreatedAt: data.meetingCreatedAt || nowIso,
    zoomBreakoutRoom: finalRoom,
    meeting: {
      provider: 'zoom',
      url: meetingUrl,
      hostUrl: meetingUrl,
      externalId: meetingId,
      breakoutRoomId: finalRoom.roomId,
      breakoutRoomName: finalRoom.roomName,
      breakoutRoomNumber: finalRoom.roomNumber,
      createdAt: data.meeting?.createdAt || nowIso,
      createdBy: data.meeting?.createdBy || actorUid || data.memberId || 'system',
      status: 'active',
    },
    updatedAt: nowIso,
  });

  return {
    consultationId,
    meetingUrl,
    meetingId,
    breakoutRoom: finalRoom,
  };
}

/**
 * Updates an existing Zoom Breakout Room (e.g. rename or change status).
 */
export async function updateZoomBreakoutRoom(args: {
  consultationId: string;
  roomName?: string;
  status?: 'assigned' | 'active' | 'closed';
  leaderEmail?: string | null;
  memberEmail?: string | null;
}): Promise<ZoomBreakoutRoom> {
  const { consultationId, roomName, status, leaderEmail, memberEmail } = args;
  const db = getAdminFirestore();
  const docRef = db.collection(APPOINTMENTS_COLLECTION).doc(consultationId);
  const docSnap = await docRef.get();

  if (!docSnap.exists) {
    throw new Error('Consultation record not found.');
  }

  const data = docSnap.data() || {};
  if (!data.zoomBreakoutRoom) {
    const provisioned = await provisionZoomBreakoutRoom({
      consultationId,
      requestedRoomName: roomName,
      leaderEmail,
      memberEmail,
      markActive: status === 'active',
    });
    if (status === 'closed') {
      return closeZoomBreakoutRoom(consultationId);
    }
    return provisioned.breakoutRoom;
  }

  if (status === 'closed') {
    return closeZoomBreakoutRoom(consultationId);
  }

  const current = data.zoomBreakoutRoom as ZoomBreakoutRoom;
  const nowIso = new Date().toISOString();
  const nextLeaderEmail =
    leaderEmail !== undefined ? cleanEmail(leaderEmail) : current.leaderEmail || null;
  const nextMemberEmail =
    memberEmail !== undefined ? cleanEmail(memberEmail) : current.memberEmail || null;
  const participants = Array.from(
    new Set([nextLeaderEmail, nextMemberEmail].filter((v): v is string => Boolean(v)))
  );

  const updatedRoom: ZoomBreakoutRoom = {
    ...current,
    roomName: roomName?.trim() ? sanitizeRoomName(roomName) : current.roomName,
    status: status || current.status,
    leaderEmail: nextLeaderEmail,
    memberEmail: nextMemberEmail,
    participants,
    updatedAt: nowIso,
  };

  const synced = await syncAllActiveRoomsWithZoom(updatedRoom.meetingId, {
    consultationId,
    breakoutRoom: updatedRoom,
  });
  updatedRoom.zoomApiSynced = synced;

  await docRef.update({
    zoomBreakoutRoom: updatedRoom,
    'meeting.breakoutRoomName': updatedRoom.roomName,
    updatedAt: nowIso,
  });

  return updatedRoom;
}

/**
 * Closes a consultation's Zoom Breakout Room assignment without deleting the
 * shared church Zoom meeting (2300538162).
 */
export async function closeZoomBreakoutRoom(
  consultationId: string
): Promise<ZoomBreakoutRoom> {
  const db = getAdminFirestore();
  const docRef = db.collection(APPOINTMENTS_COLLECTION).doc(consultationId);
  const docSnap = await docRef.get();

  if (!docSnap.exists) {
    throw new Error('Consultation record not found.');
  }

  const data = docSnap.data() || {};
  const meetingId = data.zoomBreakoutRoom?.meetingId || getZoomMainMeetingId();
  const meetingUrl = data.zoomBreakoutRoom?.meetingUrl || getZoomMainMeetingUrl();
  const nowIso = new Date().toISOString();

  const existing: ZoomBreakoutRoom = data.zoomBreakoutRoom || {
    meetingId,
    meetingUrl,
    roomId: `breakout-${meetingId}-${consultationId.slice(0, 6).toLowerCase()}`,
    roomName: `Room • ${consultationId.slice(0, 6).toUpperCase()}`,
    roomNumber: 0,
    participants: [],
    zoomApiSynced: false,
    status: 'closed',
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const closedRoom: ZoomBreakoutRoom = {
    ...existing,
    status: 'closed',
    updatedAt: nowIso,
  };

  await syncAllActiveRoomsWithZoom(meetingId, {
    consultationId,
    breakoutRoom: null,
  });

  await docRef.update({
    zoomBreakoutRoom: closedRoom,
    meetingLinkStatus: 'expired',
    'meeting.status': 'inactive',
    updatedAt: nowIso,
  });

  return closedRoom;
}
