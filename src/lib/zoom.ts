export const DEFAULT_ZOOM_BREAKOUT_MEETING_URL =
  'https://zoom.us/j/2300538162?from=join#success';
export const DEFAULT_ZOOM_BREAKOUT_MEETING_ID = '2300538162';

export interface ZoomBreakoutRoomConfig {
  name: string;
  participants: string[];
}

interface CreateZoomMeetingArgs {
  topic: string;
  startTimeIso: string;
  durationMinutes: number;
}

export function getZoomMainMeetingUrl(): string {
  const configured = process.env.ZOOM_BREAKOUT_MEETING_URL?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'https:' && parsed.hostname.endsWith('zoom.us')) {
        return configured;
      }
    } catch {
      // Fall back to canonical Zoom URL
    }
  }
  return DEFAULT_ZOOM_BREAKOUT_MEETING_URL;
}

export function extractZoomMeetingId(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('zoom.us')) {
      return null;
    }
    const match = parsed.pathname.match(/\/(?:j|wc\/join|s)\/(\d{9,13})/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export function getZoomMainMeetingId(): string {
  const configuredId = process.env.ZOOM_BREAKOUT_MEETING_ID?.trim();
  if (configuredId && /^\d{9,13}$/.test(configuredId)) {
    return configuredId;
  }
  return extractZoomMeetingId(getZoomMainMeetingUrl()) || DEFAULT_ZOOM_BREAKOUT_MEETING_ID;
}

export function isZoomOAuthConfigured(): boolean {
  return Boolean(
    process.env.ZOOM_ACCOUNT_ID?.trim() &&
      process.env.ZOOM_CLIENT_ID?.trim() &&
      process.env.ZOOM_CLIENT_SECRET?.trim()
  );
}

async function getZoomAccessToken(): Promise<string> {
  if (!isZoomOAuthConfigured()) {
    throw new Error('Zoom Server-to-Server OAuth credentials are not configured.');
  }

  const basicAuth = Buffer.from(
    `${process.env.ZOOM_CLIENT_ID}:${process.env.ZOOM_CLIENT_SECRET}`
  ).toString('base64');

  const res = await fetch(
    `https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(
      process.env.ZOOM_ACCOUNT_ID!
    )}`,
    {
      method: 'POST',
      headers: { Authorization: `Basic ${basicAuth}` },
    }
  );

  if (!res.ok) {
    throw new Error(`Zoom OAuth token request failed: ${res.status}`);
  }

  const data = await res.json();
  return data.access_token;
}

/**
 * Synchronizes pre-assigned Breakout Rooms onto the central Zoom meeting (e.g. 2300538162)
 * using the Zoom Meetings REST API (`PATCH /v2/meetings/{meetingId}`).
 *
 * When Server-to-Server OAuth credentials are absent, returns `{ synced: false }` cleanly
 * so consultations still receive the canonical central Zoom URL and persisted Breakout Room assignment.
 */
export async function syncZoomBreakoutRooms(
  meetingId: string,
  rooms: ZoomBreakoutRoomConfig[]
): Promise<{ synced: boolean; reason?: string }> {
  if (!/^\d{9,13}$/.test(meetingId)) {
    throw new Error('Invalid Zoom meeting ID.');
  }

  if (!isZoomOAuthConfigured()) {
    return {
      synced: false,
      reason: 'Zoom OAuth credentials not configured; using central Zoom link with Firestore breakout room assignment.',
    };
  }

  try {
    const accessToken = await getZoomAccessToken();

    const sanitizedRooms = rooms.slice(0, 50).map((room) => ({
      name: room.name.slice(0, 64),
      participants: Array.from(
        new Set(
          room.participants
            .map((email) => email.trim().toLowerCase())
            .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        )
      ),
    }));

    let res = await fetch(`https://api.zoom.us/v2/meetings/${meetingId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        settings: {
          breakout_room: {
            enable: true,
            rooms: sanitizedRooms,
          },
        },
      }),
    });

    // If Zoom rejects specific external participant emails, retry enabling named rooms without pre-assigned emails
    if (!res.ok && res.status === 400) {
      res = await fetch(`https://api.zoom.us/v2/meetings/${meetingId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          settings: {
            breakout_room: {
              enable: true,
              rooms: sanitizedRooms.map((r) => ({ name: r.name, participants: [] })),
            },
          },
        }),
      });
    }

    if (!res.ok && res.status !== 204) {
      const errBody = await res.text().catch(() => '');
      console.warn(`[zoom] Breakout room sync failed (${res.status}): ${errBody}`);
      return { synced: false, reason: `Zoom API returned ${res.status}` };
    }

    return { synced: true };
  } catch (err: any) {
    console.warn('[zoom] Breakout room sync error:', err?.message || err);
    return { synced: false, reason: err?.message || 'Zoom API request failed' };
  }
}

export async function createZoomMeeting({
  topic,
  startTimeIso,
  durationMinutes,
}: CreateZoomMeetingArgs): Promise<{ joinUrl: string; startUrl: string; meetingId: string }> {
  if (!isZoomOAuthConfigured()) {
    const mainUrl = getZoomMainMeetingUrl();
    return {
      joinUrl: mainUrl,
      startUrl: mainUrl,
      meetingId: getZoomMainMeetingId(),
    };
  }

  const accessToken = await getZoomAccessToken();

  const res = await fetch('https://api.zoom.us/v2/users/me/meetings', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      topic,
      type: 2,
      start_time: startTimeIso,
      duration: durationMinutes,
      timezone: 'America/Chicago',
      settings: {
        join_before_host: false,
        waiting_room: true,
        approval_type: 2,
        host_video: true,
        participant_video: true,
        breakout_room: {
          enable: true,
        },
      },
    }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Zoom meeting creation failed: ${res.status} ${errBody}`);
  }

  const data = await res.json();
  return {
    joinUrl: data.join_url,
    startUrl: data.start_url || data.join_url,
    meetingId: String(data.id),
  };
}

export async function updateZoomMeeting({
  meetingId,
  startTimeIso,
  durationMinutes = 45,
}: {
  meetingId: string;
  startTimeIso: string;
  durationMinutes?: number;
}): Promise<void> {
  // Never mutate the shared central breakout room Zoom meeting schedule
  if (meetingId === getZoomMainMeetingId() || !isZoomOAuthConfigured()) {
    return;
  }

  const accessToken = await getZoomAccessToken();
  const res = await fetch(`https://api.zoom.us/v2/meetings/${meetingId}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      start_time: startTimeIso,
      duration: durationMinutes,
    }),
  });
  if (!res.ok && res.status !== 204) {
    const errBody = await res.text();
    console.warn(`[zoom] Update failed: ${res.status} ${errBody}`);
  }
}

export async function deleteZoomMeeting({
  meetingId,
}: {
  meetingId: string;
}): Promise<void> {
  // Never delete the shared central breakout room Zoom meeting
  if (meetingId === getZoomMainMeetingId() || !isZoomOAuthConfigured()) {
    return;
  }

  try {
    const accessToken = await getZoomAccessToken();
    const res = await fetch(`https://api.zoom.us/v2/meetings/${meetingId}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    if (!res.ok && res.status !== 204) {
      const errBody = await res.text();
      console.warn(`[zoom] Meeting deletion skipped:`, errBody);
    }
  } catch (err: any) {
    console.warn(`[zoom] Meeting deletion error:`, err?.message);
  }
}
