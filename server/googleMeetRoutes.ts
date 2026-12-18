import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { OAuth2Client } from '../src/server/googleLoader';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';

import { adminAuth, adminDb } from './firebaseAdmin';
import {
  backfillPendingConsultationsWithMeetUrl,
  ConsultationAuthError,
  createConsultationMeetingAsLeader,
  getPrivateOAuthEncryptionKey,
  isInvalidGrantError,
  LeaderGoogleAuthRequiredError,
  MeetConfigurationError,
  MeetSpaceRestrictionError,
} from '../src/server/meet';
import {
  LeaderZoomAuthRequiredError,
  ZoomConfigurationError,
} from '../src/server/zoom';

const router = Router();

const meetingCreationRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  validate: {
    trustProxy: false,
    xForwardedForHeader: false,
    forwardedHeader: false,
  },
  message: {
    success: false,
    error: 'Too many meeting creation requests. Please try again later.',
  },
});

const googleOAuthRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  validate: {
    trustProxy: false,
    xForwardedForHeader: false,
    forwardedHeader: false,
  },
  message: {
    success: false,
    error: 'Too many Google authorization requests. Please try again later.',
  },
});

const APPOINTMENTS_COLLECTION =
  process.env.APPOINTMENTS_COLLECTION || 'consultations';

const USERS_COLLECTION = 'users';
const LEADER_GOOGLE_AUTH_COLLECTION = 'leaderGoogleAuth';
const PRIVATE_GOOGLE_COLLECTION = '_privateGoogleOAuth';
const OAUTH_STATES_COLLECTION = 'googleOAuthStates';

const CALENDAR_SCOPE =
  'https://www.googleapis.com/auth/calendar.events';
const CALENDAR_READONLY_SCOPE =
  'https://www.googleapis.com/auth/calendar.readonly';
const MEET_SPACE_SCOPE =
  'https://www.googleapis.com/auth/meetings.space.settings';

type UserRole = 'member' | 'leader' | 'pastor' | 'admin';

interface AuthenticatedRequest extends Request {
  firebaseUid?: string;
  firebaseEmail?: string;
  firebaseEmailVerified?: boolean;
  firebaseName?: string;
}

interface UserProfile {
  uid: string;
  email: string;
  displayName?: string;
  role: UserRole;
}

interface AppointmentRecord {
  id?: string;
  memberId: string;
  memberEmail?: string;
  memberName?: string;
  pastorId?: string;
  pastorName?: string;
  leaderId?: string;
  leaderName?: string;
  scheduledAt?: string;
  scheduledStart?: string;
  selectedTime?: string;
  durationMinutes?: number;
  meetUrl?: string;
  googleMeetUrl?: string;
  meetingLink?: string;
  hostMeetingLink?: string;
  calendarEventId?: string;
  googleEventId?: string;
  meetingHostId?: string;
  meetingHostEmail?: string;
  meetingCreatedAt?: string;
  status?: string;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function getAppWebUrl(req?: Request): string {
  if (process.env.APP_WEB_URL) return stripTrailingSlashes(process.env.APP_WEB_URL.trim());
  if (process.env.APP_URL) return stripTrailingSlashes(process.env.APP_URL.trim());
  if (req) {
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    if (rawHost) {
      return `${rawProto}://${rawHost}`;
    }
  }
  return 'http://localhost:3000';
}

function getRedirectUri(req?: Request, explicitRedirectUri?: string | null): string {
  if (explicitRedirectUri) {
    return explicitRedirectUri;
  }
  if (process.env.GOOGLE_OAUTH_REDIRECT_URI) {
    return process.env.GOOGLE_OAUTH_REDIRECT_URI;
  }
  return `${getAppWebUrl(req)}/api/google/oauth/callback`;
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function oauthClient(req?: Request, explicitRedirectUri?: string | null) {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error(
      'Google OAuth credentials are missing. Please set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET on the server.'
    );
  }

  return new OAuth2Client(
    clientId,
    clientSecret,
    getRedirectUri(req, explicitRedirectUri)
  );
}

/* -------------------------------------------------------
   Encrypt Google refresh tokens before storing in Firestore
------------------------------------------------------- */

function encryptionKey(): Buffer {
  return getPrivateOAuthEncryptionKey();
}

export function encryptToken(token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);

  const encrypted = Buffer.concat([
    cipher.update(token, 'utf8'),
    cipher.final(),
  ]);

  const authTag = cipher.getAuthTag();

  return [
    iv.toString('base64'),
    authTag.toString('base64'),
    encrypted.toString('base64'),
  ].join('.');
}

export function decryptToken(value: string): string {
  const [ivValue, tagValue, encryptedValue] = value.split('.');

  if (!ivValue || !tagValue || !encryptedValue) {
    throw new Error('Stored Google authorization is invalid.');
  }

  const decipher = createDecipheriv(
    'aes-256-gcm',
    encryptionKey(),
    Buffer.from(ivValue, 'base64')
  );

  decipher.setAuthTag(Buffer.from(tagValue, 'base64'));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedValue, 'base64')),
    decipher.final(),
  ]);

  return decrypted.toString('utf8');
}

/* -------------------------------------------------------
   Firebase authentication middleware
------------------------------------------------------- */

async function requireFirebaseAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const header = req.headers.authorization || '';
    const match = header.match(/^Bearer (.+)$/i);

    if (!match) {
      return res.status(401).json({
        message: 'Authentication required.',
      });
    }

    const decoded = await adminAuth.verifyIdToken(match[1]);

    req.firebaseUid = decoded.uid;
    req.firebaseEmail = decoded.email
      ? normalizeEmail(decoded.email)
      : undefined;
    req.firebaseEmailVerified = decoded.email_verified === true;
    req.firebaseName = typeof decoded.name === 'string' ? decoded.name : undefined;

    next();
  } catch (authErr: any) {
    console.warn('[googleMeetRoutes] verifyIdToken failed:', authErr?.message);
    return res.status(401).json({
      message: 'Your session is invalid or expired. Sign in again.',
    });
  }
}

async function loadUserProfile(uid: string): Promise<UserProfile> {
  const snapshot = await adminDb
    .collection(USERS_COLLECTION)
    .doc(uid)
    .get();

  if (!snapshot.exists) {
    throw new Error('USER_PROFILE_NOT_FOUND');
  }

  return snapshot.data() as UserProfile;
}

async function requireLeader(uid: string): Promise<UserProfile> {
  const profile = await loadUserProfile(uid);

  if (profile.role !== 'pastor' && profile.role !== 'leader' && (profile.role as any) !== 'admin') {
    throw new Error('LEADER_ACCOUNT_REQUIRED');
  }

  return profile;
}

/* -------------------------------------------------------
   Status route: Check if pastor's Google Calendar is connected
   GET /api/google/oauth/status
------------------------------------------------------- */

router.get(
  '/google/oauth/status',
  googleOAuthRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const uid = req.firebaseUid!;
      const callerEmail = req.firebaseEmail;
      const emailVerified = req.firebaseEmailVerified === true;
      let userRole: UserRole = 'member';
      try {
        const profile = await loadUserProfile(uid);
        userRole = profile.role || 'member';
      } catch {}
      const isAdmin =
        userRole === 'admin' ||
        (emailVerified && callerEmail === 'markeroladipo@gmail.com');

      const [leaderAuthSnap, legacyPrivateSnap] = await Promise.all([
        adminDb.collection(LEADER_GOOGLE_AUTH_COLLECTION).doc(uid).get(),
        adminDb.collection(PRIVATE_GOOGLE_COLLECTION).doc(uid).get(),
      ]);

      const activeSnap = leaderAuthSnap.exists
        ? leaderAuthSnap
        : legacyPrivateSnap.exists
          ? legacyPrivateSnap
          : null;

      const oauthConfigured = Boolean(
        process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() &&
          process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim()
      );

      if (!activeSnap) {
        return res.json({
          connected: false,
          expired: false,
          email: null,
          connectedAt: null,
          isAdmin,
          oauthConfigured,
        });
      }

      const data = activeSnap.data() || {};
      const isExpired = Boolean(data.invalidGrant);
      const hasToken = Boolean(
        data.encryptedRefreshToken ||
          (data.refreshTokenEnc && data.iv && data.tag) ||
          data.refreshToken
      );

      return res.json({
        connected: hasToken && !isExpired,
        expired: isExpired,
        email: data.email || null,
        connectedAt: data.connectedAt || null,
        isAdmin,
        oauthConfigured,
      });
    } catch (error: any) {
      console.error('[Google OAuth status error]', error.message || error);
      return res.status(500).json({ connected: false, message: error.message });
    }
  }
);

/**
 * POST /api/google/provision-pending
 * Uses the authenticated pastor/leader's own connected Google OAuth credentials
 * to generate and store meeting URLs for their pending Google Meet consultations.
 */
router.post(
  '/google/provision-pending',
  googleOAuthRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const uid = req.firebaseUid!;
      const callerEmail = req.firebaseEmail;
      const emailVerified = req.firebaseEmailVerified === true;
      const profile = await loadUserProfile(uid);
      const isAdmin =
        profile.role === 'admin' ||
        (emailVerified && callerEmail === 'markeroladipo@gmail.com');
      const isStaff =
        isAdmin || profile.role === 'pastor' || profile.role === 'leader';

      if (!isStaff) {
        return res.status(403).json({
          success: false,
          message: 'Only approved pastors or leaders can provision consultation Meet links.',
        });
      }

      const googleAccessToken =
        typeof req.body?.googleAccessToken === 'string' && req.body.googleAccessToken.trim()
          ? req.body.googleAccessToken.trim()
          : typeof req.headers['x-google-access-token'] === 'string' && req.headers['x-google-access-token'].trim()
            ? req.headers['x-google-access-token'].trim()
            : null;

      const updatedConsultationsCount = await backfillPendingConsultationsWithMeetUrl({
        hostEmail: profile.email ? normalizeEmail(profile.email) : callerEmail || null,
        leaderUid: uid,
        actorUid: uid,
        googleAccessToken,
      });

      return res.json({
        success: true,
        updatedConsultationsCount,
      });
    } catch (error: any) {
      console.info('[POST /api/google/provision-pending] Error:', error?.message || error);
      return res.status(500).json({
        success: false,
        message: error?.message || 'Unable to provision pending consultation links.',
      });
    }
  }
);

/* -------------------------------------------------------
   1. Leader connects their own personal Google account

   POST /api/google/oauth/start
------------------------------------------------------- */

router.post(
  '/google/oauth/start',
  googleOAuthRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const uid = req.firebaseUid!;
      await requireLeader(uid);

      const state = randomBytes(32).toString('hex');
      const redirectUri = getRedirectUri(req);
      const appUrl = getAppWebUrl(req);

      await adminDb
        .collection(OAUTH_STATES_COLLECTION)
        .doc(state)
        .create({
          uid,
          redirectUri,
          appUrl,
          createdAt: Date.now(),
          expiresAt: Date.now() + 10 * 60 * 1000,
        });

      const client = oauthClient(req, redirectUri);

      const authorizationUrl = client.generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: true,
        scope: [
          'openid',
          'email',
          CALENDAR_READONLY_SCOPE,
          CALENDAR_SCOPE,
          MEET_SPACE_SCOPE,
        ],
        state,
      });

      return res.json({ authorizationUrl });
    } catch (error: any) {
      console.error('[Google OAuth start error]', error.message || error);
      const isMissingEnv = error.message?.includes('credentials are missing');
      const isLeaderReq = error.message === 'LEADER_ACCOUNT_REQUIRED';

      let message = 'Unable to start Google Calendar authorization.';
      let statusCode = 500;

      if (isLeaderReq) {
        message = 'Only an approved pastor or leader can connect a calendar.';
        statusCode = 403;
      } else if (isMissingEnv) {
        message = error.message;
        statusCode = 503;
      }

      return res.status(statusCode).json({ message });
    }
  }
);

/* -------------------------------------------------------
   2. Google redirects here after the leader gives consent

   GET /api/google/oauth/callback
------------------------------------------------------- */

router.get(
  '/google/oauth/callback',
  googleOAuthRateLimit,
  async (req: Request, res: Response) => {
    let appUrl = getAppWebUrl(req);

    try {
      const code = String(req.query.code || '');
      const state = String(req.query.state || '');

      if (!code || !/^[a-f0-9]{64}$/i.test(state)) {
        return res.redirect(
          `${appUrl}/settings?googleCalendar=error`
        );
      }

      const stateRef = adminDb
        .collection(OAUTH_STATES_COLLECTION)
        .doc(state);

      // Consume the state once, atomically. This prevents replay.
      const stateData = await adminDb.runTransaction(async (tx) => {
        const snapshot = await tx.get(stateRef);

        if (!snapshot.exists) {
          throw new Error('OAUTH_STATE_INVALID');
        }

        const data = snapshot.data()!;

        if (data.expiresAt < Date.now()) {
          tx.delete(stateRef);
          throw new Error('OAUTH_STATE_EXPIRED');
        }

        tx.delete(stateRef);
        return data;
      });

      if (typeof stateData.appUrl === 'string' && stateData.appUrl) {
        appUrl = stateData.appUrl;
      }

      const uid = String(stateData.uid);
      await requireLeader(uid);

      const client = oauthClient(req, typeof stateData.redirectUri === 'string' ? stateData.redirectUri : null);
      const { tokens } = await client.getToken(code);

      client.setCredentials(tokens);

      const googleUser = await client.request<{
        email?: string;
        verified_email?: boolean;
      }>({
        url: 'https://www.googleapis.com/oauth2/v2/userinfo',
      });

      const googleEmail = normalizeEmail(
        googleUser.data.email || ''
      );

      if (!googleEmail || googleUser.data.verified_email !== true) {
        throw new Error('GOOGLE_EMAIL_NOT_VERIFIED');
      }

      const leaderAuthRef = adminDb
        .collection(LEADER_GOOGLE_AUTH_COLLECTION)
        .doc(uid);
      const privateTokenRef = adminDb
        .collection(PRIVATE_GOOGLE_COLLECTION)
        .doc(uid);

      const [existingLeaderSnap, existingPrivateSnap] = await Promise.all([
        leaderAuthRef.get(),
        privateTokenRef.get(),
      ]);

      let refreshToken = tokens.refresh_token;

      // Google may omit refresh_token if the user already granted consent; only reuse
      // a previous valid (non-invalidGrant) refresh token belonging to the exact same email.
      if (!refreshToken) {
        const oldData = existingLeaderSnap.exists
          ? existingLeaderSnap.data()
          : existingPrivateSnap.exists
            ? existingPrivateSnap.data()
            : null;

        if (
          oldData &&
          !oldData.invalidGrant &&
          oldData.email === googleEmail &&
          oldData.encryptedRefreshToken
        ) {
          refreshToken = decryptToken(oldData.encryptedRefreshToken);
        }
      }

      if (!refreshToken) {
        throw new Error('GOOGLE_REFRESH_TOKEN_MISSING');
      }

      const encryptedToken = encryptToken(refreshToken);
      const connectedAtIso = new Date().toISOString();
      const tokenPayload = {
        leaderUid: uid,
        uid,
        email: googleEmail,
        encryptedRefreshToken: encryptedToken,
        connectedAt: connectedAtIso,
        updatedAt: connectedAtIso,
        invalidGrant: false,
        lastErrorAt: null,
        scopes: ['openid', 'email', CALENDAR_READONLY_SCOPE, CALENDAR_SCOPE, MEET_SPACE_SCOPE],
      };

      await Promise.all([
        leaderAuthRef.set(tokenPayload),
        privateTokenRef.set(tokenPayload),
      ]);

      // Backfill any pending Google Meet consultations assigned to this individual pastor
      await backfillPendingConsultationsWithMeetUrl({
        hostEmail: googleEmail,
        leaderUid: uid,
        actorUid: uid,
      }).catch(() => 0);

      return res.redirect(
        `${appUrl}/settings?googleCalendar=connected`
      );
    } catch (error: any) {
      console.error('[Google OAuth callback]', error.message || error);

      let reason = 'authorization-failed';
      if (error.message === 'GOOGLE_ACCOUNT_EMAIL_MISMATCH') {
        reason = 'wrong-account';
      } else if (error.message === 'GOOGLE_REFRESH_TOKEN_MISSING') {
        reason = 'refresh-token-missing';
      }

      return res.redirect(
        `${appUrl}/settings?googleCalendar=${reason}`
      );
    }
  }
);

export function getMeetingEventId(
  consultationId: string,
  pastorId: string
): string {
  return createHash('sha256')
    .update(`dlbc:${consultationId}:${pastorId}`)
    .digest('hex')
    .slice(0, 40);
}

/* -------------------------------------------------------
   3. Pastor-only meeting creation endpoint

   POST /api/consultations/:consultationId/meeting

   Creates the Google Calendar + Meet event on the assigned
   pastor's own primary calendar using their stored OAuth
   credentials and saves the canonical URL in Firestore.
   Repeated calls reuse the existing URL without duplicating events.
------------------------------------------------------- */

router.post(
  '/consultations/:consultationId/meeting',
  meetingCreationRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const uid = req.firebaseUid!;
      const consultationId = typeof req.params.consultationId === 'string'
        ? req.params.consultationId.trim()
        : '';

      if (!consultationId || consultationId.includes('/') || consultationId.length > 128) {
        return res.status(400).json({
          message: 'A valid consultation ID is required.',
        });
      }

      const googleAccessToken =
        typeof req.body?.googleAccessToken === 'string' && req.body.googleAccessToken.trim()
          ? req.body.googleAccessToken.trim()
          : typeof req.headers['x-google-access-token'] === 'string' && req.headers['x-google-access-token'].trim()
            ? req.headers['x-google-access-token'].trim()
            : null;

      const rawProvider = typeof req.body?.provider === 'string'
        ? req.body.provider.trim().toLowerCase()
        : typeof req.body?.meetingProvider === 'string'
          ? req.body.meetingProvider.trim().toLowerCase()
          : '';
      const explicitProvider =
        rawProvider === 'zoom'
          ? 'zoom'
          : rawProvider === 'google_meet'
            ? 'google_meet'
            : undefined;

      const result = await createConsultationMeetingAsLeader({
        consultationId,
        callerUid: uid,
        callerEmail: req.firebaseEmail,
        callerEmailVerified: req.firebaseEmailVerified === true,
        callerName: req.firebaseName,
        googleAccessToken,
        provider: explicitProvider,
      });

      return res.json({
        meetingProvider: result.meetingProvider,
        meetUrl: result.meetUrl,
        zoomJoinUrl: result.zoomJoinUrl,
        googleMeetUrl: result.meetingProvider === 'google_meet' ? result.meetUrl : undefined,
        hostMeetingLink: result.hostMeetingLink,
        eventId: result.eventId,
        meetingHostEmail: result.meetingHostEmail,
        organizerType: result.organizerType,
        cohostAssigned: result.cohostAssigned,
        accessType: result.accessType,
        reused: result.reused,
      });
    } catch (error: any) {
      if (error instanceof ConsultationAuthError) {
        return res.status(error.statusCode).json({
          code: error.code,
          message: error.message,
        });
      }

      if (error instanceof LeaderGoogleAuthRequiredError) {
        console.info('[Consultation meeting endpoint] Pastor Google auth required:', error.message);
        return res.status(error.statusCode).json({
          code: error.code,
          message: error.message,
        });
      }

      if (error instanceof LeaderZoomAuthRequiredError || error instanceof ZoomConfigurationError) {
        console.info('[Consultation meeting endpoint] Pastor Zoom auth/config notice:', error.message);
        return res.status(error.statusCode).json({
          code: error.code,
          message: error.message,
        });
      }

      if (error instanceof MeetConfigurationError || error instanceof MeetSpaceRestrictionError) {
        console.info('[Consultation meeting endpoint] Configuration/restriction error:', error.message);
        return res.status(error.statusCode).json({
          code: error.code,
          message: error.message,
        });
      }

      if (isInvalidGrantError(error)) {
        return res.status(422).json({
          code: 'LEADER_GOOGLE_AUTH_REQUIRED',
          message: 'Your Google Calendar authorization expired or was revoked (invalid_grant). Please reconnect your Google account in Settings.',
        });
      }

      const msg = String(error?.message || error || '');
      console.error('[Consultation meeting endpoint]', error?.response?.data || msg);

      if (msg === 'CALENDAR_ORGANIZER_MISMATCH') {
        return res.status(409).json({
          message:
            'Google Calendar returned an event with the wrong organizer. No meeting link was saved.',
        });
      }

      if (msg === 'GOOGLE_MEET_LINK_NOT_READY') {
        return res.status(503).json({
          message: 'Google has not finished creating the meeting link. Please retry.',
        });
      }

      if (msg === 'GOOGLE_CONFERENCE_CREATION_FAILED') {
        return res.status(503).json({
          message:
            'Google could not create the video conference. Please reconnect your Google account in Settings and retry.',
        });
      }

      if (msg === 'CONSULTATION_DATE_INVALID') {
        return res.status(400).json({
          message: 'The consultation date is invalid.',
        });
      }

      if (msg === 'CONSULTATION_DURATION_INVALID') {
        return res.status(400).json({
          message: 'The consultation duration is invalid.',
        });
      }

      return res.status(500).json({
        message: msg || 'Unable to create the consultation meeting.',
      });
    }
  }
);

export default router;
