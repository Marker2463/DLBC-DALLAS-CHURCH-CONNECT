import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { getAdminAuth, getAdminFirestore } from '../src/server/firebaseAdmin';
import {
  getZoomMainMeetingId,
  getZoomMainMeetingUrl,
  isZoomOAuthConfigured,
} from '../src/lib/zoom';
import {
  closeZoomBreakoutRoom,
  listActiveZoomBreakoutRoomsFromFirestore,
  provisionZoomBreakoutRoom,
  updateZoomBreakoutRoom,
} from '../src/server/zoomBreakout';

const router = Router();
const APPOINTMENTS_COLLECTION =
  process.env.APPOINTMENTS_COLLECTION || 'consultations';

const zoomBreakoutRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: {
    trustProxy: false,
    xForwardedForHeader: false,
    forwardedHeader: false,
  },
  message: {
    success: false,
    error: 'Too many Zoom breakout room requests. Please try again later.',
  },
});

interface AuthenticatedRequest extends Request {
  firebaseUid?: string;
  firebaseEmail?: string | null;
  userRole?: string;
}

async function requireFirebaseAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : '';

    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Authentication token is required.',
      });
    }

    const decoded = await getAdminAuth().verifyIdToken(token);
    req.firebaseUid = decoded.uid;
    req.firebaseEmail = decoded.email ? decoded.email.toLowerCase().trim() : null;

    if (decoded.email_verified === true && req.firebaseEmail === 'markeroladipo@gmail.com') {
      req.userRole = 'admin';
    } else {
      const userSnap = await getAdminFirestore()
        .collection('users')
        .doc(decoded.uid)
        .get();
      req.userRole = userSnap.exists ? String(userSnap.data()?.role || 'member') : 'member';
    }

    return next();
  } catch (err: any) {
    console.warn('[zoomBreakoutRoutes] Auth failed:', err?.message || err);
    return res.status(401).json({
      success: false,
      error: 'Invalid or expired authentication token.',
    });
  }
}

function isLeaderOrAdmin(role?: string): boolean {
  return role === 'admin' || role === 'pastor' || role === 'leader';
}

function canAccessConsultation(
  data: Record<string, any>,
  uid: string,
  email: string | null | undefined,
  role?: string
): { allowed: boolean; isHost: boolean } {
  const isMember =
    data.memberId === uid ||
    Boolean(email && data.memberEmail?.toLowerCase().trim() === email);

  const isAssignedLeader =
    data.leaderId === uid ||
    data.pastorId === uid ||
    data.assignedPastorId === uid ||
    Boolean(
      email &&
        (data.leaderEmail?.toLowerCase().trim() === email ||
          data.pastorEmail?.toLowerCase().trim() === email)
    );

  const privileged = isLeaderOrAdmin(role);
  return {
    allowed: isMember || isAssignedLeader || privileged,
    isHost: isAssignedLeader || privileged,
  };
}

/**
 * GET /api/zoom/breakout-rooms
 * Lists Zoom Breakout Rooms for the central meeting (2300538162).
 * Leaders/pastors/admins can view all active rooms; members view their own rooms.
 */
router.get(
  '/zoom/breakout-rooms',
  zoomBreakoutRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const uid = req.firebaseUid!;
      const email = req.firebaseEmail;
      const privileged = isLeaderOrAdmin(req.userRole);

      const mainMeetingId = getZoomMainMeetingId();
      const mainMeetingUrl = getZoomMainMeetingUrl();
      const statusFilter =
        typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : null;
      const leaderIdFilter =
        typeof req.query.leaderId === 'string' ? req.query.leaderId.trim() : null;

      let rooms = await listActiveZoomBreakoutRoomsFromFirestore(mainMeetingId);

      if (!privileged) {
        rooms = rooms.filter(
          (item) =>
            item.breakoutRoom.memberId === uid ||
            item.breakoutRoom.leaderId === uid ||
            (email &&
              (item.breakoutRoom.memberEmail === email ||
                item.breakoutRoom.leaderEmail === email))
        );
      } else if (leaderIdFilter) {
        rooms = rooms.filter((item) => item.breakoutRoom.leaderId === leaderIdFilter);
      }

      if (statusFilter) {
        rooms = rooms.filter((item) => item.breakoutRoom.status === statusFilter);
      }

      return res.json({
        success: true,
        mainMeetingId,
        mainMeetingUrl,
        zoomApiConfigured: isZoomOAuthConfigured(),
        count: rooms.length,
        rooms: rooms.map((item) => ({
          consultationId: item.consultationId,
          ...item.breakoutRoom,
        })),
      });
    } catch (error: any) {
      console.error('[GET /api/zoom/breakout-rooms] Error:', error);
      return res.status(500).json({
        success: false,
        error: error?.message || 'Failed to list Zoom breakout rooms.',
      });
    }
  }
);

/**
 * GET /api/zoom/breakout-rooms/:consultationId
 * Retrieves the assigned Zoom Breakout Room for a consultation.
 */
router.get(
  '/zoom/breakout-rooms/:consultationId',
  zoomBreakoutRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const consultationId = String(req.params.consultationId || '').trim();
      if (!consultationId || consultationId.length > 128) {
        return res.status(400).json({ success: false, error: 'Invalid consultationId.' });
      }

      const snap = await getAdminFirestore()
        .collection(APPOINTMENTS_COLLECTION)
        .doc(consultationId)
        .get();

      if (!snap.exists) {
        return res.status(404).json({ success: false, error: 'Consultation not found.' });
      }

      const data = snap.data() || {};
      const access = canAccessConsultation(data, req.firebaseUid!, req.firebaseEmail, req.userRole);
      if (!access.allowed) {
        return res.status(403).json({
          success: false,
          error: 'You are not authorized to view this Zoom breakout room.',
        });
      }

      const mainMeetingUrl = getZoomMainMeetingUrl();
      const mainMeetingId = getZoomMainMeetingId();

      return res.json({
        success: true,
        consultationId,
        mainMeetingId,
        mainMeetingUrl,
        joinUrl: data.zoomBreakoutRoom?.meetingUrl || data.meetingLink || mainMeetingUrl,
        breakoutRoom: data.zoomBreakoutRoom || null,
        role: access.isHost ? 'host' : 'participant',
      });
    } catch (error: any) {
      console.error('[GET /api/zoom/breakout-rooms/:consultationId] Error:', error);
      return res.status(500).json({
        success: false,
        error: error?.message || 'Failed to retrieve Zoom breakout room.',
      });
    }
  }
);

/**
 * POST /api/zoom/breakout-rooms
 * Provisions/assigns a dedicated Zoom Breakout Room inside meeting 2300538162
 * for a leader and member consultation.
 */
router.post(
  '/zoom/breakout-rooms',
  zoomBreakoutRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const consultationId =
        typeof req.body?.consultationId === 'string'
          ? req.body.consultationId.trim()
          : '';
      const requestedRoomName =
        typeof req.body?.roomName === 'string' ? req.body.roomName.trim() : undefined;
      const leaderEmail =
        typeof req.body?.leaderEmail === 'string' ? req.body.leaderEmail.trim() : undefined;
      const memberEmail =
        typeof req.body?.memberEmail === 'string' ? req.body.memberEmail.trim() : undefined;

      if (!consultationId || consultationId.length > 128) {
        return res.status(400).json({
          success: false,
          error: 'A valid consultationId is required.',
        });
      }

      const snap = await getAdminFirestore()
        .collection(APPOINTMENTS_COLLECTION)
        .doc(consultationId)
        .get();

      if (!snap.exists) {
        return res.status(404).json({ success: false, error: 'Consultation not found.' });
      }

      const data = snap.data() || {};
      const access = canAccessConsultation(data, req.firebaseUid!, req.firebaseEmail, req.userRole);
      if (!access.allowed) {
        return res.status(403).json({
          success: false,
          error: 'You are not authorized to provision a Zoom breakout room for this consultation.',
        });
      }

      if (String(data.status || '').toLowerCase().trim() === 'cancelled') {
        return res.status(400).json({
          success: false,
          error: 'Cancelled consultations cannot be assigned a breakout room.',
        });
      }

      const result = await provisionZoomBreakoutRoom({
        consultationId,
        requestedRoomName,
        leaderEmail,
        memberEmail,
        actorUid: req.firebaseUid,
      });

      return res.status(201).json({
        success: true,
        consultationId,
        joinUrl: result.meetingUrl,
        meetUrl: result.meetingUrl,
        meetingUrl: result.meetingUrl,
        meetingId: result.meetingId,
        breakoutRoom: result.breakoutRoom,
        role: access.isHost ? 'host' : 'participant',
      });
    } catch (error: any) {
      console.error('[POST /api/zoom/breakout-rooms] Error:', error);
      return res.status(500).json({
        success: false,
        error: error?.message || 'Failed to create Zoom breakout room.',
      });
    }
  }
);

/**
 * POST /api/zoom/breakout-rooms/:consultationId/join
 * Auto-provisions (if needed) and returns the Zoom link + assigned breakout room
 * for either the leader or the member.
 */
router.post(
  '/zoom/breakout-rooms/:consultationId/join',
  zoomBreakoutRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const consultationId = String(req.params.consultationId || '').trim();
      if (!consultationId || consultationId.length > 128) {
        return res.status(400).json({ success: false, error: 'Invalid consultationId.' });
      }

      const docRef = getAdminFirestore()
        .collection(APPOINTMENTS_COLLECTION)
        .doc(consultationId);
      const snap = await docRef.get();

      if (!snap.exists) {
        return res.status(404).json({ success: false, error: 'Consultation not found.' });
      }

      const data = snap.data() || {};
      const access = canAccessConsultation(data, req.firebaseUid!, req.firebaseEmail, req.userRole);
      if (!access.allowed) {
        return res.status(403).json({
          success: false,
          error: 'You are not authorized to join this Zoom breakout room.',
        });
      }

      if (data.meetingMethod === 'in_person') {
        return res.status(400).json({
          success: false,
          error: `This is an in-person consultation: ${data.meetingLocation || 'Church Sanctuary'}`,
        });
      }

      if (String(data.status || '').toLowerCase().trim() === 'cancelled') {
        return res.status(400).json({
          success: false,
          error: 'This consultation has been cancelled.',
        });
      }

      const provisioned = await provisionZoomBreakoutRoom({
        consultationId,
        actorUid: req.firebaseUid,
        markActive: true,
      });

      const currentStatus = String(data.status || '').toLowerCase().trim();
      if (currentStatus === 'submitted' || currentStatus === 'under_review') {
        await docRef.update({
          status: 'scheduled',
          updatedAt: new Date().toISOString(),
        });
      }

      return res.json({
        success: true,
        consultationId,
        url: provisioned.meetingUrl,
        joinUrl: provisioned.meetingUrl,
        meetUrl: provisioned.meetingUrl,
        meetingUrl: provisioned.meetingUrl,
        meetingId: provisioned.meetingId,
        breakoutRoom: provisioned.breakoutRoom,
        role: access.isHost ? 'host' : 'participant',
      });
    } catch (error: any) {
      console.error('[POST /api/zoom/breakout-rooms/:consultationId/join] Error:', error);
      return res.status(500).json({
        success: false,
        error: error?.message || 'Unable to join Zoom breakout room.',
      });
    }
  }
);

/**
 * PATCH /api/zoom/breakout-rooms/:consultationId
 * Updates a breakout room's name, participants, or status (leader/pastor/admin only).
 */
router.patch(
  '/zoom/breakout-rooms/:consultationId',
  zoomBreakoutRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const consultationId = String(req.params.consultationId || '').trim();
      if (!consultationId || consultationId.length > 128) {
        return res.status(400).json({ success: false, error: 'Invalid consultationId.' });
      }

      const snap = await getAdminFirestore()
        .collection(APPOINTMENTS_COLLECTION)
        .doc(consultationId)
        .get();

      if (!snap.exists) {
        return res.status(404).json({ success: false, error: 'Consultation not found.' });
      }

      const data = snap.data() || {};
      const access = canAccessConsultation(data, req.firebaseUid!, req.firebaseEmail, req.userRole);
      if (!access.isHost) {
        return res.status(403).json({
          success: false,
          error: 'Only the assigned pastor, leader, or an admin can update breakout room settings.',
        });
      }

      const roomName =
        typeof req.body?.roomName === 'string' ? req.body.roomName.trim() : undefined;
      const statusRaw =
        typeof req.body?.status === 'string' ? req.body.status.trim() : undefined;
      const validStatuses = new Set(['assigned', 'active', 'closed']);
      const status =
        statusRaw && validStatuses.has(statusRaw)
          ? (statusRaw as 'assigned' | 'active' | 'closed')
          : undefined;

      const updatedRoom = await updateZoomBreakoutRoom({
        consultationId,
        roomName,
        status,
        leaderEmail:
          typeof req.body?.leaderEmail === 'string' ? req.body.leaderEmail : undefined,
        memberEmail:
          typeof req.body?.memberEmail === 'string' ? req.body.memberEmail : undefined,
      });

      return res.json({
        success: true,
        consultationId,
        breakoutRoom: updatedRoom,
      });
    } catch (error: any) {
      console.error('[PATCH /api/zoom/breakout-rooms/:consultationId] Error:', error);
      return res.status(500).json({
        success: false,
        error: error?.message || 'Failed to update Zoom breakout room.',
      });
    }
  }
);

/**
 * DELETE /api/zoom/breakout-rooms/:consultationId
 * Closes/removes the breakout room assignment for a consultation.
 */
router.delete(
  '/zoom/breakout-rooms/:consultationId',
  zoomBreakoutRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const consultationId = String(req.params.consultationId || '').trim();
      if (!consultationId || consultationId.length > 128) {
        return res.status(400).json({ success: false, error: 'Invalid consultationId.' });
      }

      const snap = await getAdminFirestore()
        .collection(APPOINTMENTS_COLLECTION)
        .doc(consultationId)
        .get();

      if (!snap.exists) {
        return res.status(404).json({ success: false, error: 'Consultation not found.' });
      }

      const data = snap.data() || {};
      const access = canAccessConsultation(data, req.firebaseUid!, req.firebaseEmail, req.userRole);
      if (!access.allowed) {
        return res.status(403).json({
          success: false,
          error: 'You are not authorized to close this Zoom breakout room.',
        });
      }

      const closedRoom = await closeZoomBreakoutRoom(consultationId);
      return res.json({
        success: true,
        consultationId,
        breakoutRoom: closedRoom,
      });
    } catch (error: any) {
      console.error('[DELETE /api/zoom/breakout-rooms/:consultationId] Error:', error);
      return res.status(500).json({
        success: false,
        error: error?.message || 'Failed to close Zoom breakout room.',
      });
    }
  }
);

export default router;
