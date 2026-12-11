import { auth } from './firebase';

export interface PastorZoomStatus {
  connected: boolean;
  expired?: boolean;
  email?: string | null;
  connectedAt?: string | null;
  oauthConfigured?: boolean;
}

export interface ZoomConsultationMeetingResponse {
  meetingProvider: 'zoom';
  zoomMeetingId: string;
  zoomJoinUrl: string;
  meetUrl: string;
  meetingHostEmail: string;
  reused: boolean;
}

async function getFirebaseHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Sign in before continuing.');
  }
  const idToken = await user.getIdToken();
  return {
    Authorization: `Bearer ${idToken}`,
    'Content-Type': 'application/json',
  };
}

export async function getPastorZoomStatus(): Promise<PastorZoomStatus> {
  try {
    const headers = await getFirebaseHeaders();
    const response = await fetch('/api/zoom/oauth/status', {
      method: 'GET',
      headers,
      credentials: 'include',
    });

    if (!response.ok) {
      return { connected: false, expired: false };
    }

    const data = await response.json().catch(() => ({}));
    return {
      connected: Boolean(data.connected),
      expired: Boolean(data.expired),
      email: data.email || null,
      connectedAt: data.connectedAt || null,
      oauthConfigured: Boolean(data.oauthConfigured),
    };
  } catch {
    return { connected: false, expired: false };
  }
}

export async function connectPastorZoomPopup(): Promise<'popup' | 'redirect'> {
  const popupWidth = 540;
  const popupHeight = 700;
  const left = typeof window !== 'undefined' ? Math.max(0, Math.round(window.screenX + (window.outerWidth - popupWidth) / 2)) : 100;
  const top = typeof window !== 'undefined' ? Math.max(0, Math.round(window.screenY + (window.outerHeight - popupHeight) / 2)) : 100;

  const popup =
    typeof window !== 'undefined'
      ? window.open(
          'about:blank',
          'dlbc_zoom_oauth',
          `width=${popupWidth},height=${popupHeight},left=${left},top=${top},resizable=yes,scrollbars=yes`
        )
      : null;

  try {
    const headers = await getFirebaseHeaders();
    const response = await fetch('/api/zoom/oauth/start', {
      method: 'GET',
      headers: {
        ...headers,
        Accept: 'application/json',
      },
      credentials: 'include',
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data?.authorizationUrl) {
      if (popup && !popup.closed) popup.close();
      const err: any = new Error(
        data?.error ||
          data?.message ||
          'Unable to start Zoom OAuth authorization. Please verify Zoom OAuth is configured.'
      );
      err.status = response.status;
      err.code = data?.code;
      throw err;
    }

    if (!popup || popup.closed) {
      window.location.assign(data.authorizationUrl);
      return 'redirect';
    }

    popup.location.href = data.authorizationUrl;

    return await new Promise<'popup'>((resolve, reject) => {
      let settled = false;
      const origin = window.location.origin;

      const cleanup = () => {
        window.removeEventListener('message', onMessage);
        window.clearInterval(pollTimer);
        window.clearTimeout(timeoutTimer);
      };

      const onMessage = (event: MessageEvent) => {
        if (event.origin !== origin) return;
        const payload = event.data;
        if (!payload || typeof payload !== 'object') return;

        if (payload.type === 'ZOOM_OAUTH_SUCCESS') {
          settled = true;
          cleanup();
          resolve('popup');
        } else if (payload.type === 'ZOOM_OAUTH_ERROR') {
          settled = true;
          cleanup();
          reject(new Error(payload.error || 'Zoom authorization was cancelled or denied.'));
        }
      };

      window.addEventListener('message', onMessage);

      const pollTimer = window.setInterval(async () => {
        if (!popup.closed || settled) return;
        cleanup();
        try {
          const status = await getPastorZoomStatus();
          if (status.connected) {
            settled = true;
            resolve('popup');
            return;
          }
        } catch {
          // ignore status lookup failure after popup closed
        }
        settled = true;
        reject(new Error('Zoom authorization window was closed before completing.'));
      }, 450);

      const timeoutTimer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          if (!popup.closed) popup.close();
        } catch {
          // ignore
        }
        reject(new Error('Zoom authorization timed out. Please try again.'));
      }, 5 * 60 * 1000);
    });
  } catch (err) {
    if (popup && !popup.closed) {
      try {
        popup.close();
      } catch {
        // ignore
      }
    }
    throw err;
  }
}

export async function disconnectPastorZoom(): Promise<void> {
  const headers = await getFirebaseHeaders();
  const response = await fetch('/api/zoom/oauth/disconnect', {
    method: 'POST',
    headers,
    credentials: 'include',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.success) {
    throw new Error(data?.error || 'Unable to disconnect Zoom account.');
  }
}

export async function createConsultationZoomMeeting(
  consultationId: string
): Promise<ZoomConsultationMeetingResponse> {
  if (!consultationId?.trim()) {
    throw new Error('Consultation ID is required.');
  }

  const headers = await getFirebaseHeaders();
  const response = await fetch(
    `/api/consultations/${encodeURIComponent(consultationId.trim())}/zoom-meeting`,
    {
      method: 'POST',
      headers,
      credentials: 'include',
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.zoomJoinUrl) {
    const err: any = new Error(
      data?.error || data?.message || 'Unable to create the Zoom consultation meeting.'
    );
    err.status = response.status;
    err.code = data?.code;
    err.provider = 'zoom';
    throw err;
  }

  return {
    meetingProvider: 'zoom',
    zoomMeetingId: String(data.zoomMeetingId || data.eventId || ''),
    zoomJoinUrl: String(data.zoomJoinUrl || data.meetUrl || ''),
    meetUrl: String(data.meetUrl || data.zoomJoinUrl || ''),
    meetingHostEmail: String(data.meetingHostEmail || ''),
    reused: Boolean(data.reused),
  };
}
