import { NextFunction, Request, Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { adminAuth, adminDb } from './firebaseAdmin';
import { ConsultationAuthError } from '../src/server/meet';
import {
  createConsultationZoomMeetingAsLeader,
  decryptZoomSecret,
  encryptZoomSecret,
  exchangeZoomAuthCode,
  getZoomBasicAuthHeader,
  getZoomClientCredentials,
  isZoomOAuthAppConfigured,
  LEADER_ZOOM_AUTH_COLLECTION,
  LeaderZoomAuthRequiredError,
  resolveZoomAppOrigin,
  resolveZoomRedirectUri,
  ZOOM_OAUTH_SCOPES,
  ZOOM_OAUTH_STATES_COLLECTION,
  ZoomConfigurationError,
} from '../src/server/zoom';

const router = Router();

const zoomOAuthRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  validate: {
    trustProxy: false,
    xForwardedForHeader: false,
    forwardedHeader: false,
  },
  message: {
    success: false,
    error: 'Too many Zoom authorization requests. Please try again later.',
  },
});

const zoomMeetingCreationRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 25,
  standardHeaders: true,
  legacyHeaders: false,
  validate: {
    trustProxy: false,
    xForwardedForHeader: false,
    forwardedHeader: false,
  },
  message: {
    success: false,
    error: 'Too many Zoom meeting creation requests. Please try again later.',
  },
});

const ZOOM_CSRF_COOKIE_NAME = 'zoom_oauth_nonce';

interface AuthenticatedRequest extends Request {
  firebaseUid?: string;
  firebaseEmail?: string;
  firebaseEmailVerified?: boolean;
  firebaseName?: string;
}

function getRequestOrigin(req?: Request): string | null {
  if (!req) return null;
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim();
  const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim();
  if (rawHost && !/^localhost(?::\d+)?$/i.test(rawHost) && !/^127\.0\.0\.1(?::\d+)?$/i.test(rawHost)) {
    return `${rawProto}://${rawHost}`;
  }
  return null;
}

function getAppWebUrl(req?: Request): string {
  try {
    return resolveZoomAppOrigin({ requestOrigin: getRequestOrigin(req) });
  } catch {
    return 'http://localhost:3000';
  }
}

function getZoomRedirectUri(req?: Request, explicitRedirectUri?: string | null): string {
  return resolveZoomRedirectUri({
    explicitRedirectUri,
    requestOrigin: getRequestOrigin(req),
  });
}

function isHttpsRequest(req: Request): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (proto === 'https') return true;
  return getAppWebUrl(req).startsWith('https://');
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const map: Record<string, string> = {};
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      map[key] = decodeURIComponent(val);
    } catch {
      map[key] = val;
    }
  }
  return map;
}

function setZoomNonceCookie(req: Request, res: Response, nonce: string): void {
  const secure = isHttpsRequest(req);
  const parts = [
    `${ZOOM_CSRF_COOKIE_NAME}=${encodeURIComponent(nonce)}`,
    'Path=/',
    'HttpOnly',
    'Max-Age=600',
    secure ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearZoomNonceCookie(req: Request, res: Response): void {
  const secure = isHttpsRequest(req);
  const parts = [
    `${ZOOM_CSRF_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
    secure ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function constantTimeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

async function requireFirebaseAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const header = req.headers.authorization || '';
    const match = header.match(/^Bearer (.+)$/i);
    if (!match) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }
    const decoded = await adminAuth.verifyIdToken(match[1]);
    req.firebaseUid = decoded.uid;
    req.firebaseEmail = decoded.email ? decoded.email.trim().toLowerCase() : undefined;
    req.firebaseEmailVerified = decoded.email_verified === true;
    req.firebaseName = typeof decoded.name === 'string' ? decoded.name : undefined;
    next();
  } catch (err: any) {
    console.warn('[zoomOAuthRoutes] verifyIdToken failed:', err?.message);
    return res.status(401).json({
      success: false,
      message: 'Your session is invalid or expired. Sign in again.',
    });
  }
}

async function getCallerRoleInfo(
  uid: string,
  email?: string,
  emailVerified?: boolean
): Promise<{ role: string; isStaff: boolean; isAdmin: boolean }> {
  let role = 'member';
  try {
    const snap = await adminDb.collection('users').doc(uid).get();
    if (snap.exists && snap.data()?.role) {
      role = String(snap.data()!.role).toLowerCase().trim();
    }
  } catch {}
  const isAdmin =
    role === 'admin' ||
    Boolean(emailVerified && email && email === 'markeroladipo@gmail.com');
  const isStaff = isAdmin || role === 'pastor' || role === 'leader';
  return { role, isStaff, isAdmin };
}

function renderOAuthResultHtml(params: {
  ok: boolean;
  email?: string | null;
  errorReason?: string | null;
  appUrl: string;
}): string {
  const payload = params.ok
    ? { type: 'ZOOM_OAUTH_SUCCESS', email: params.email || null }
    : { type: 'ZOOM_OAUTH_ERROR', error: params.errorReason || 'authorization-failed' };

  const redirectTarget = params.ok
    ? `${params.appUrl}/settings?zoom=connected`
    : `${params.appUrl}/settings?zoom=${encodeURIComponent(params.errorReason || 'error')}`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>DLBC Church Connect — Zoom Authorization</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #faf8f5; color: #1c202e; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; text-align: center; }
    .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 16px; padding: 28px; max-width: 420px; box-shadow: 0 8px 30px rgba(28,32,46,0.08); }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; color: #525866; margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${params.ok ? 'Zoom Account Connected' : 'Zoom Authorization Not Completed'}</h1>
    <p>${params.ok ? 'Returning you to DLBC Church Connect...' : 'You may close this window and try again from Settings.'}</p>
  </div>
  <script>
    (function () {
      var msg = ${JSON.stringify(payload).replace(/</g, '\\u003c')};
      var fallbackUrl = ${JSON.stringify(redirectTarget).replace(/</g, '\\u003c')};
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
          return;
        }
      } catch (e) {}
      window.location.replace(fallbackUrl);
    })();
  </script>
</body>
</html>`;
}

/**
 * GET /api/zoom/oauth/status
 * Returns whether the authenticated pastor/leader has connected their own Zoom account.
 * Never returns tokens, refresh tokens, or client secrets.
 */
router.get(
  '/zoom/oauth/status',
  zoomOAuthRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const uid = req.firebaseUid!;
      const oauthConfigured = isZoomOAuthAppConfigured();
      let redirectUri: string | null = null;
      try {
        redirectUri = getZoomRedirectUri(req);
      } catch {
        redirectUri = null;
      }
      const snap = await adminDb.collection(LEADER_ZOOM_AUTH_COLLECTION).doc(uid).get();

      if (!snap.exists) {
        return res.json({
          connected: false,
          expired: false,
          email: null,
          zoomUserId: null,
          connectedAt: null,
          oauthConfigured,
          redirectUri,
        });
      }

      const data = snap.data() || {};
      const expired = Boolean(data.invalidGrant);
      const hasToken = Boolean(data.encryptedRefreshToken);

      return res.json({
        connected: hasToken && !expired,
        expired,
        email: data.email || null,
        zoomUserId: data.zoomUserId || null,
        connectedAt: data.connectedAt || null,
        oauthConfigured,
        redirectUri,
      });
    } catch (err: any) {
      console.error('[GET /api/zoom/oauth/status] Error:', err?.message || err);
      return res.status(500).json({ connected: false, message: 'Unable to check Zoom connection status.' });
    }
  }
);

/**
 * GET /api/zoom/oauth/start
 * Starts individual pastor Zoom OAuth authorization.
 * - Requires Firebase authentication + pastor/leader/admin role.
 * - Generates random state + browser-bound HttpOnly SameSite=None nonce cookie.
 * - Returns `{ authorizationUrl }` when requested via JSON fetch, or 302 Redirect otherwise.
 */
router.get(
  '/zoom/oauth/start',
  zoomOAuthRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const uid = req.firebaseUid!;
      const { isStaff } = await getCallerRoleInfo(uid, req.firebaseEmail, req.firebaseEmailVerified);
      if (!isStaff) {
        return res.status(403).json({
          success: false,
          code: 'LEADER_ACCOUNT_REQUIRED',
          message: 'Only an approved pastor, leader, or admin can connect a Zoom hosting account.',
        });
      }

      const { clientId } = getZoomClientCredentials();
      const state = randomBytes(32).toString('hex');
      const nonce = randomBytes(32).toString('hex');
      const appUrl = getAppWebUrl(req);
      const redirectUri = getZoomRedirectUri(req);

      await adminDb.collection(ZOOM_OAUTH_STATES_COLLECTION).doc(state).create({
        uid,
        nonce,
        appUrl,
        redirectUri,
        createdAt: Date.now(),
        expiresAt: Date.now() + 10 * 60 * 1000,
      });

      setZoomNonceCookie(req, res, nonce);

      const authParams = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        state,
        scope: ZOOM_OAUTH_SCOPES.join(' '),
      });

      const authorizationUrl = `https://zoom.us/oauth/authorize?${authParams.toString()}`;

      const wantsJson =
        String(req.headers.accept || '').includes('application/json') ||
        req.query.format === 'json' ||
        req.query.mode === 'json';

      if (wantsJson) {
        return res.json({ success: true, authorizationUrl });
      }

      return res.redirect(302, authorizationUrl);
    } catch (err: any) {
      if (err instanceof ZoomConfigurationError) {
        return res.status(err.statusCode).json({
          success: false,
          code: err.code,
          message: err.message,
        });
      }
      console.error('[GET /api/zoom/oauth/start] Error:', err?.message || err);
      return res.status(500).json({
        success: false,
        message: 'Unable to start Zoom authorization.',
      });
    }
  }
);

/**
 * GET /api/zoom/oauth/callback (and trailing slash variant)
 * Validates state & CSRF nonce cookie, exchanges authorization code, stores
 * encrypted individual pastor Zoom tokens in `leaderZoomAuth/{uid}`, and returns
 * a popup-closing postMessage page with Settings fallback redirect.
 */
async function handleZoomOAuthCallback(req: Request, res: Response) {
  let appUrl = getAppWebUrl(req);

  try {
    const errorParam = typeof req.query.error === 'string' ? req.query.error.trim() : '';
    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    const state = typeof req.query.state === 'string' ? req.query.state.trim() : '';

    if (errorParam) {
      clearZoomNonceCookie(req, res);
      return res
        .status(200)
        .type('html')
        .send(renderOAuthResultHtml({ ok: false, errorReason: errorParam, appUrl }));
    }

    if (!code || !/^[a-f0-9]{64}$/i.test(state)) {
      clearZoomNonceCookie(req, res);
      return res
        .status(400)
        .type('html')
        .send(renderOAuthResultHtml({ ok: false, errorReason: 'invalid-oauth-state', appUrl }));
    }

    const stateRef = adminDb.collection(ZOOM_OAUTH_STATES_COLLECTION).doc(state);
    const stateData = await adminDb.runTransaction(async (tx) => {
      const snap = await tx.get(stateRef);
      if (!snap.exists) {
        throw new Error('OAUTH_STATE_INVALID');
      }
      const d = snap.data()!;
      tx.delete(stateRef);
      if (Number(d.expiresAt || 0) < Date.now()) {
        throw new Error('OAUTH_STATE_EXPIRED');
      }
      return d;
    });

    if (typeof stateData.appUrl === 'string' && stateData.appUrl) {
      appUrl = stateData.appUrl;
    }

    // Verify browser-bound CSRF cookie if nonce was issued
    const cookies = parseCookies(req.headers.cookie);
    const cookieNonce = cookies[ZOOM_CSRF_COOKIE_NAME] || '';
    const expectedNonce = typeof stateData.nonce === 'string' ? stateData.nonce : '';
    if (expectedNonce && !constantTimeMatch(cookieNonce, expectedNonce)) {
      clearZoomNonceCookie(req, res);
      return res
        .status(403)
        .type('html')
        .send(renderOAuthResultHtml({ ok: false, errorReason: 'csrf-state-mismatch', appUrl }));
    }

    clearZoomNonceCookie(req, res);

    const uid = String(stateData.uid || '').trim();
    if (!uid) {
      throw new Error('INVALID_STATE_UID');
    }

    const userSnap = await adminDb.collection('users').doc(uid).get();
    const userData = userSnap.exists ? userSnap.data() || {} : {};
    const role = String(userData.role || 'member').toLowerCase().trim();
    const profileEmail = typeof userData.email === 'string' ? userData.email.trim().toLowerCase() : '';
    if (!['pastor', 'leader', 'admin'].includes(role) && profileEmail !== 'markeroladipo@gmail.com') {
      throw new Error('LEADER_ACCOUNT_REQUIRED');
    }

    const redirectUri = getZoomRedirectUri(
      req,
      typeof stateData.redirectUri === 'string' ? stateData.redirectUri : null
    );

    const exchanged = await exchangeZoomAuthCode({ code, redirectUri });
    const nowIso = new Date().toISOString();

    const docPayload = {
      leaderUid: uid,
      uid,
      email: exchanged.email || profileEmail || null,
      zoomUserId: exchanged.zoomUserId,
      encryptedAccessToken: encryptZoomSecret(exchanged.accessToken),
      encryptedRefreshToken: encryptZoomSecret(exchanged.refreshToken),
      expiresAt: exchanged.expiresAt,
      scopes: exchanged.scopes,
      connectedAt: nowIso,
      updatedAt: nowIso,
      invalidGrant: false,
      lastErrorAt: null,
    };

    await adminDb.collection(LEADER_ZOOM_AUTH_COLLECTION).doc(uid).set(docPayload);

    return res
      .status(200)
      .type('html')
      .send(
        renderOAuthResultHtml({
          ok: true,
          email: docPayload.email,
          appUrl,
        })
      );
  } catch (err: any) {
    console.error('[GET /api/zoom/oauth/callback] Error:', err?.message || err);
    clearZoomNonceCookie(req, res);
    const reason =
      err?.message === 'OAUTH_STATE_EXPIRED'
        ? 'state-expired'
        : err?.message === 'OAUTH_STATE_INVALID'
          ? 'invalid-state'
          : 'authorization-failed';
    return res
      .status(200)
      .type('html')
      .send(renderOAuthResultHtml({ ok: false, errorReason: reason, appUrl }));
  }
}

router.get('/zoom/oauth/callback', zoomOAuthRateLimit, handleZoomOAuthCallback);
router.get('/zoom/oauth/callback/', zoomOAuthRateLimit, handleZoomOAuthCallback);

/**
 * POST /api/zoom/oauth/disconnect
 * Revokes stored Zoom tokens (best-effort) and deletes `leaderZoomAuth/{uid}`.
 */
router.post(
  '/zoom/oauth/disconnect',
  zoomOAuthRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const uid = req.firebaseUid!;
      const docRef = adminDb.collection(LEADER_ZOOM_AUTH_COLLECTION).doc(uid);
      const snap = await docRef.get();

      if (snap.exists) {
        const data = snap.data() || {};
        let tokenToRevoke: string | null = null;
        try {
          if (typeof data.encryptedRefreshToken === 'string' && data.encryptedRefreshToken.trim()) {
            tokenToRevoke = decryptZoomSecret(data.encryptedRefreshToken.trim());
          } else if (typeof data.encryptedAccessToken === 'string' && data.encryptedAccessToken.trim()) {
            tokenToRevoke = decryptZoomSecret(data.encryptedAccessToken.trim());
          }
        } catch {
          tokenToRevoke = null;
        }

        if (tokenToRevoke && isZoomOAuthAppConfigured()) {
          try {
            const basicAuth = getZoomBasicAuthHeader();
            await fetch(`https://zoom.us/oauth/revoke?token=${encodeURIComponent(tokenToRevoke)}`, {
              method: 'POST',
              headers: { Authorization: basicAuth },
            });
          } catch {
            // Best-effort revocation; local deletion still proceeds cleanly
          }
        }

        await docRef.delete();
      }

      return res.json({ success: true });
    } catch (err: any) {
      console.error('[POST /api/zoom/oauth/disconnect] Error:', err?.message || err);
      return res.status(500).json({ success: false, message: 'Failed to disconnect Zoom account.' });
    }
  }
);

/**
 * POST /api/consultations/:consultationId/zoom-meeting
 * Pastor-only endpoint to create (or reuse) a scheduled Zoom meeting using
 * ONLY the assigned pastor/leader's individual Zoom OAuth credentials.
 */
router.post(
  '/consultations/:consultationId/zoom-meeting',
  zoomMeetingCreationRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const uid = req.firebaseUid!;
      const consultationId =
        typeof req.params.consultationId === 'string' ? req.params.consultationId.trim() : '';

      if (!consultationId || consultationId.includes('/') || consultationId.length > 128) {
        return res.status(400).json({ success: false, message: 'A valid consultation ID is required.' });
      }

      const { isAdmin } = await getCallerRoleInfo(uid, req.firebaseEmail, req.firebaseEmailVerified);
      const result = await createConsultationZoomMeetingAsLeader({
        consultationId,
        callerUid: uid,
        callerEmail: req.firebaseEmail,
        callerEmailVerified: req.firebaseEmailVerified === true,
        callerIsAdmin: isAdmin,
      });

      return res.json({
        success: true,
        meetingProvider: 'zoom',
        zoomMeetingId: result.zoomMeetingId,
        joinUrl: result.joinUrl,
        meetUrl: result.joinUrl,
        startUrl: result.startUrl,
        hostMeetingLink: result.startUrl,
        eventId: result.zoomMeetingId,
        meetingHostEmail: result.hostEmail,
        reused: result.reused,
      });
    } catch (error: any) {
      if (error instanceof ConsultationAuthError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          message: error.message,
        });
      }
      if (error instanceof LeaderZoomAuthRequiredError || error instanceof ZoomConfigurationError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          message: error.message,
        });
      }
      console.error('[POST /api/consultations/:id/zoom-meeting] Error:', error?.message || error);
      return res.status(500).json({
        success: false,
        message: error?.message || 'Unable to create Zoom consultation meeting.',
      });
    }
  }
);

export default router;
