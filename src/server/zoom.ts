import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { getAdminFirestore } from './firebaseAdmin';
import {
  ConsultationAuthError,
  getPrivateOAuthEncryptionKey,
  MeetingNotCreatedError,
} from './meet';

export const LEADER_ZOOM_AUTH_COLLECTION = 'leaderZoomAuth';
export const ZOOM_OAUTH_STATES_COLLECTION = 'zoomOAuthStates';
export const PRIVATE_ZOOM_MEETINGS_COLLECTION = '_privateZoomMeetings';

export const ZOOM_OAUTH_SCOPES = [
  'meeting:write:meeting',
  'meeting:read:meeting',
  'user:read:user',
] as const;

export class LeaderZoomAuthRequiredError extends Error {
  statusCode: number;
  code: string;
  constructor(
    message = 'The assigned pastor or leader must connect or reconnect their Zoom account in Settings before creating a Zoom meeting.',
    statusCode = 422,
    code = 'LEADER_ZOOM_AUTH_REQUIRED'
  ) {
    super(message);
    this.name = 'LeaderZoomAuthRequiredError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class ZoomConfigurationError extends Error {
  statusCode: number;
  code: string;
  constructor(
    message = 'Zoom OAuth credentials (ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET) are not configured on the server.',
    statusCode = 503,
    code = 'ZOOM_CONFIGURATION_ERROR'
  ) {
    super(message);
    this.name = 'ZoomConfigurationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface ZoomDependencies {
  firestore?: Firestore;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

export interface CreateZoomMeetingResult {
  meetingProvider: 'zoom';
  zoomMeetingId: string;
  joinUrl: string;
  startUrl: string;
  hostEmail: string;
  passcode: string;
  reused: boolean;
  isHostCaller: boolean;
  createdAt: string;
  updatedAt: string;
}

const inFlightTokenRefresh = new Map<string, Promise<{ accessToken: string; hostEmail: string; zoomUserId: string | null }>>();
const inFlightZoomMeetingCreate = new Map<string, Promise<CreateZoomMeetingResult>>();

export function resetZoomCachesForTests(): void {
  inFlightTokenRefresh.clear();
  inFlightZoomMeetingCreate.clear();
}

export function encryptZoomSecret(value: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getPrivateOAuthEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join('.');
}

export function decryptZoomSecret(payload: string): string {
  const [ivB64, tagB64, encB64] = String(payload || '').split('.');
  if (!ivB64 || !tagB64 || !encB64) {
    throw new Error('Stored Zoom credential format is invalid.');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    getPrivateOAuthEncryptionKey(),
    Buffer.from(ivB64, 'base64')
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encB64, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

const ALLOWED_ZOOM_DOMAINS = ['zoom.us', 'zoomgov.com'] as const;

function isValidEmailAddress(value: string): boolean {
  if (!value || value.length > 254) return false;
  if (/\s/.test(value)) return false;
  const atIndex = value.indexOf('@');
  if (atIndex <= 0 || atIndex !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, atIndex);
  const domain = value.slice(atIndex + 1);
  if (!local || local.length > 64 || !domain || domain.length > 253) return false;
  if (domain.startsWith('.') || domain.endsWith('.') || !domain.includes('.')) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) return false;
  }
  const labels = domain.split('.');
  for (const label of labels) {
    if (!label || label.length > 63 || label.startsWith('-') || label.endsWith('-')) {
      return false;
    }
  }
  return true;
}

function normalizeEmail(email?: string | null): string | null {
  if (!email || typeof email !== 'string') return null;
  const clean = email.trim().toLowerCase();
  return isValidEmailAddress(clean) ? clean : null;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function isValidZoomJoinUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isAllowedHost = ALLOWED_ZOOM_DOMAINS.some(
      (domain) => host === domain || host.endsWith(`.${domain}`)
    );
    if (!isAllowedHost) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

export function isZoomOAuthAppConfigured(): boolean {
  return Boolean(process.env.ZOOM_CLIENT_ID?.trim() && process.env.ZOOM_CLIENT_SECRET?.trim());
}

export function getZoomClientCredentials(): { clientId: string; clientSecret: string } {
  const clientId = process.env.ZOOM_CLIENT_ID?.trim();
  const clientSecret = process.env.ZOOM_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new ZoomConfigurationError();
  }
  return { clientId, clientSecret };
}

export function getZoomBasicAuthHeader(): string {
  const { clientId, clientSecret } = getZoomClientCredentials();
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
}

const PLACEHOLDER_HOST_NAMES = new Set([
  'my_app_url',
  'your_api_domain',
  'your_production_domain',
  'your_domain',
  'your-dev-url',
  'example.com',
]);

function isPlaceholderHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (PLACEHOLDER_HOST_NAMES.has(host)) return true;
  if (host.endsWith('.example.com')) return true;
  return false;
}

function parseConfiguredHttpUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (isPlaceholderHostname(parsed.hostname)) {
      return null;
    }
    return stripTrailingSlashes(parsed.toString());
  } catch {
    return null;
  }
}

export function resolveZoomAppOrigin(options?: {
  requestOrigin?: string | null;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options?.env || process.env;
  const isProd = (env.NODE_ENV || '').trim().toLowerCase() === 'production';

  const candidates = isProd
    ? [env.APP_WEB_URL_PROD, env.APP_URL_PROD, env.APP_WEB_URL, env.APP_URL, options?.requestOrigin]
    : [env.APP_WEB_URL_DEV, env.APP_URL_DEV, env.APP_WEB_URL, env.APP_URL, options?.requestOrigin];

  for (const candidate of candidates) {
    const valid = parseConfiguredHttpUrl(candidate);
    if (valid) {
      return new URL(valid).origin;
    }
  }

  if (isProd) {
    throw new ZoomConfigurationError(
      'Production Zoom OAuth requires an HTTPS APP_URL or ZOOM_REDIRECT_URI_PROD / ZOOM_REDIRECT_URI configuration.'
    );
  }

  return 'http://localhost:3000';
}

/**
 * Resolves the Zoom OAuth redirect URI cleanly while keeping development and
 * production redirect URLs separately configurable:
 * - Development priority: explicit > ZOOM_REDIRECT_URI_DEV > ZOOM_REDIRECT_URI > ZOOM_OAUTH_REDIRECT_URI > `${APP_URL}/api/zoom/oauth/callback`
 * - Production priority:  explicit > ZOOM_REDIRECT_URI_PROD > ZOOM_REDIRECT_URI > ZOOM_OAUTH_REDIRECT_URI > `${APP_URL}/api/zoom/oauth/callback`
 */
export function resolveZoomRedirectUri(options?: {
  explicitRedirectUri?: string | null;
  requestOrigin?: string | null;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options?.env || process.env;
  const isProd = (env.NODE_ENV || '').trim().toLowerCase() === 'production';

  const explicit = parseConfiguredHttpUrl(options?.explicitRedirectUri);
  if (explicit) {
    return explicit;
  }

  const envCandidates = isProd
    ? [env.ZOOM_REDIRECT_URI_PROD, env.ZOOM_REDIRECT_URI, env.ZOOM_OAUTH_REDIRECT_URI]
    : [env.ZOOM_REDIRECT_URI_DEV, env.ZOOM_REDIRECT_URI, env.ZOOM_OAUTH_REDIRECT_URI];

  for (const candidate of envCandidates) {
    const valid = parseConfiguredHttpUrl(candidate);
    if (valid) {
      if (isProd && /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(valid)) {
        throw new ZoomConfigurationError(
          'Production Zoom OAuth cannot use a localhost redirect URI. Configure ZOOM_REDIRECT_URI_PROD or ZOOM_REDIRECT_URI with your public HTTPS backend callback URL.'
        );
      }
      return valid;
    }
  }

  const origin = resolveZoomAppOrigin(options);
  if (isProd && /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(origin)) {
    throw new ZoomConfigurationError(
      'Production Zoom OAuth cannot use a localhost callback URL. Configure ZOOM_REDIRECT_URI_PROD or ZOOM_REDIRECT_URI.'
    );
  }
  return `${origin}/api/zoom/oauth/callback`;
}

export function isZoomInvalidGrantResponse(status: number, bodyTextOrObj: unknown): boolean {
  const raw =
    typeof bodyTextOrObj === 'string'
      ? bodyTextOrObj.toLowerCase()
      : JSON.stringify(bodyTextOrObj || {}).toLowerCase();

  return (
    raw.includes('invalid_grant') ||
    raw.includes('invalid refresh token') ||
    raw.includes('refresh token is invalid') ||
    raw.includes('token is expired') ||
    raw.includes('expired or revoked') ||
    raw.includes('invalid_token') ||
    (status === 401 && !raw.includes('invalid_client'))
  );
}

function generateStrongPasscode(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const all = upper + lower + digits;
  const chars = [
    upper[crypto.randomInt(upper.length)],
    lower[crypto.randomInt(lower.length)],
    digits[crypto.randomInt(digits.length)],
  ];
  while (chars.length < 8) {
    chars.push(all[crypto.randomInt(all.length)]);
  }
  // Fisher-Yates shuffle
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

async function markLeaderZoomInvalid(firestore: Firestore, leaderUid: string): Promise<void> {
  const nowIso = new Date().toISOString();
  await firestore
    .collection(LEADER_ZOOM_AUTH_COLLECTION)
    .doc(leaderUid)
    .set({ invalidGrant: true, lastErrorAt: nowIso, updatedAt: nowIso }, { merge: true })
    .catch(() => {});
}

/**
 * Exchanges an authorization code for Zoom OAuth tokens and fetches the connected
 * Zoom user profile (`id`, `email`). Never logs or exposes secrets.
 */
export async function exchangeZoomAuthCode(
  params: { code: string; redirectUri: string },
  deps?: ZoomDependencies
): Promise<{
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
  email: string;
  zoomUserId: string | null;
}> {
  const fetchFn = deps?.fetchFn || fetch;
  const nowMs = deps?.nowFn ? deps.nowFn() : Date.now();
  const basicAuth = getZoomBasicAuthHeader();

  const tokenParams = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
  });

  const tokenRes = await fetchFn('https://zoom.us/oauth/token', {
    method: 'POST',
    headers: {
      Authorization: basicAuth,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: tokenParams.toString(),
  });

  const tokenBodyText = await tokenRes.text();
  let tokenJson: any = {};
  try {
    tokenJson = JSON.parse(tokenBodyText);
  } catch {}

  if (!tokenRes.ok || !tokenJson?.access_token) {
    const reason = tokenJson?.reason || tokenJson?.error_description || tokenJson?.error || `HTTP ${tokenRes.status}`;
    throw new Error(`Zoom token exchange failed: ${reason}`);
  }

  const accessToken = String(tokenJson.access_token);
  const refreshToken = String(tokenJson.refresh_token || '');
  if (!refreshToken) {
    throw new Error('Zoom did not return a refresh token.');
  }

  const expiresInSec = Number(tokenJson.expires_in) > 0 ? Number(tokenJson.expires_in) : 3600;
  const expiresAt = nowMs + expiresInSec * 1000;
  const scopeStr = String(tokenJson.scope || ZOOM_OAUTH_SCOPES.join(' ')).trim();
  const scopes = scopeStr.split(/\s+/).filter(Boolean);

  // Resolve Zoom user identity for host email display/record
  let email = '';
  let zoomUserId: string | null = null;
  try {
    const meRes = await fetchFn('https://api.zoom.us/v2/users/me', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
    if (meRes.ok) {
      const meJson: any = await meRes.json().catch(() => ({}));
      email = normalizeEmail(meJson?.email) || '';
      zoomUserId = meJson?.id ? String(meJson.id) : null;
    }
  } catch {
    // Best-effort profile lookup if scope was omitted by Zoom app settings
  }

  return {
    accessToken,
    refreshToken,
    expiresAt,
    scopes,
    email,
    zoomUserId,
  };
}

/**
 * Resolves a valid, fresh Zoom OAuth access token strictly for the specified pastor/leader.
 *
 * - Reads `leaderZoomAuth/{leaderUid}`.
 * - Uses existing decrypted access token if still valid (`expiresAt > now + 60s`).
 * - Otherwise refreshes via `https://zoom.us/oauth/token` with `grant_type=refresh_token`,
 *   serializing concurrent refreshes per `leaderUid` and immediately persisting the newest
 *   rotated `refresh_token`.
 * - Marks `invalidGrant: true` and throws `LeaderZoomAuthRequiredError` on `invalid_grant`.
 * - NEVER falls back to another pastor or central Zoom account.
 */
export async function getPastorZoomAccessToken(
  leaderUid: string,
  deps?: ZoomDependencies
): Promise<{ accessToken: string; hostEmail: string; zoomUserId: string | null }> {
  getZoomClientCredentials();

  const cleanUid = typeof leaderUid === 'string' ? leaderUid.trim() : '';
  if (!cleanUid || cleanUid === 'central' || cleanUid === 'central-pastoral-office') {
    throw new LeaderZoomAuthRequiredError(
      'An assigned pastor or leader Zoom account is required to create this Zoom meeting.'
    );
  }

  if (inFlightTokenRefresh.has(cleanUid)) {
    return inFlightTokenRefresh.get(cleanUid)!;
  }

  const task = (async (): Promise<{ accessToken: string; hostEmail: string; zoomUserId: string | null }> => {
    const firestore = deps?.firestore || getAdminFirestore();
    const fetchFn = deps?.fetchFn || fetch;
    const nowMs = deps?.nowFn ? deps.nowFn() : Date.now();

    const authRef = firestore.collection(LEADER_ZOOM_AUTH_COLLECTION).doc(cleanUid);
    const snap = await authRef.get();
    if (!snap.exists) {
      throw new LeaderZoomAuthRequiredError(
        'This pastor or leader has not connected their Zoom account yet. Please connect Zoom in Settings before creating a Zoom meeting.'
      );
    }

    const data = snap.data() || {};
    if (data.invalidGrant === true) {
      throw new LeaderZoomAuthRequiredError(
        'Your Zoom authorization expired or was revoked (invalid_grant). Please reconnect your Zoom account in Settings.'
      );
    }

    const storedEmail = normalizeEmail(data.email) || '';
    const zoomUserId = data.zoomUserId ? String(data.zoomUserId) : null;

    let decryptedAccessToken: string | null = null;
    if (typeof data.encryptedAccessToken === 'string' && data.encryptedAccessToken.trim()) {
      try {
        decryptedAccessToken = decryptZoomSecret(data.encryptedAccessToken.trim());
      } catch {
        decryptedAccessToken = null;
      }
    }

    const expiresAtMs = typeof data.expiresAt === 'number' && Number.isFinite(data.expiresAt) ? data.expiresAt : 0;
    if (decryptedAccessToken && expiresAtMs > nowMs + 60_000) {
      return {
        accessToken: decryptedAccessToken,
        hostEmail: storedEmail,
        zoomUserId,
      };
    }

    let refreshToken: string | null = null;
    if (typeof data.encryptedRefreshToken === 'string' && data.encryptedRefreshToken.trim()) {
      try {
        refreshToken = decryptZoomSecret(data.encryptedRefreshToken.trim());
      } catch {
        throw new LeaderZoomAuthRequiredError(
          'Stored Zoom credentials could not be decrypted. Please reconnect your Zoom account in Settings.'
        );
      }
    }

    if (!refreshToken) {
      throw new LeaderZoomAuthRequiredError(
        'No valid Zoom OAuth refresh token was found for this pastor. Please reconnect Zoom in Settings.'
      );
    }

    const basicAuth = getZoomBasicAuthHeader();
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });

    const refreshRes = await fetchFn('https://zoom.us/oauth/token', {
      method: 'POST',
      headers: {
        Authorization: basicAuth,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    });

    const refreshText = await refreshRes.text();
    let refreshJson: any = {};
    try {
      refreshJson = JSON.parse(refreshText);
    } catch {}

    if (!refreshRes.ok || !refreshJson?.access_token) {
      if (isZoomInvalidGrantResponse(refreshRes.status, refreshJson || refreshText)) {
        await markLeaderZoomInvalid(firestore, cleanUid);
        throw new LeaderZoomAuthRequiredError(
          'Your Zoom authorization expired or was revoked (invalid_grant). Please reconnect your Zoom account in Settings.'
        );
      }
      throw new LeaderZoomAuthRequiredError(
        `Unable to refresh your Zoom access token (${refreshRes.status}). Please reconnect Zoom in Settings.`
      );
    }

    const nextAccessToken = String(refreshJson.access_token);
    // Zoom rotates refresh tokens on every refresh — always store the newest refresh_token
    const nextRefreshToken = String(refreshJson.refresh_token || refreshToken);
    const nextExpiresIn = Number(refreshJson.expires_in) > 0 ? Number(refreshJson.expires_in) : 3600;
    const nextExpiresAt = (deps?.nowFn ? deps.nowFn() : Date.now()) + nextExpiresIn * 1000;
    const nowIso = new Date().toISOString();

    await authRef.set(
      {
        leaderUid: cleanUid,
        uid: cleanUid,
        encryptedAccessToken: encryptZoomSecret(nextAccessToken),
        encryptedRefreshToken: encryptZoomSecret(nextRefreshToken),
        expiresAt: nextExpiresAt,
        updatedAt: nowIso,
        invalidGrant: false,
        lastErrorAt: null,
      },
      { merge: true }
    );

    return {
      accessToken: nextAccessToken,
      hostEmail: storedEmail,
      zoomUserId,
    };
  })();

  inFlightTokenRefresh.set(cleanUid, task);
  try {
    return await task;
  } finally {
    inFlightTokenRefresh.delete(cleanUid);
  }
}

function resolveParticipantAuth(
  data: Record<string, any>,
  input: { callerUid: string; callerEmail?: string | null; callerEmailVerified?: boolean }
): { isMember: boolean; isAssignedLeader: boolean } {
  const verifiedEmail =
    input.callerEmailVerified && input.callerEmail ? normalizeEmail(input.callerEmail) : null;

  const isMember =
    data.memberId === input.callerUid ||
    (!data.memberId && Boolean(verifiedEmail && normalizeEmail(data.memberEmail) === verifiedEmail));

  const hasExplicitLeaderUid = Boolean(data.leaderId || data.pastorId || data.assignedPastorId);
  const isAssignedLeader =
    data.leaderId === input.callerUid ||
    data.pastorId === input.callerUid ||
    data.assignedPastorId === input.callerUid ||
    (!hasExplicitLeaderUid &&
      Boolean(
        verifiedEmail &&
          (normalizeEmail(data.leaderEmail) === verifiedEmail ||
            normalizeEmail(data.pastorEmail) === verifiedEmail)
      ));

  return { isMember, isAssignedLeader };
}

function extractStoredZoomMeeting(data: Record<string, any>): {
  zoomMeetingId: string | null;
  zoomJoinUrl: string | null;
  zoomHostEmail: string;
  createdAt: string;
  updatedAt: string;
} {
  const provider =
    data.meetingProvider || data.meeting?.provider || (data.meetingMethod === 'zoom' ? 'zoom' : 'google_meet');
  if (provider !== 'zoom') {
    return { zoomMeetingId: null, zoomJoinUrl: null, zoomHostEmail: '', createdAt: '', updatedAt: '' };
  }

  const candidateJoin =
    isValidZoomJoinUrl(data.zoomJoinUrl) ||
    isValidZoomJoinUrl(data.meeting?.url) ||
    isValidZoomJoinUrl(data.meetUrl) ||
    isValidZoomJoinUrl(data.meetingLink);

  const rawId =
    data.zoomMeetingId ||
    data.meeting?.externalId ||
    data.calendarEventId ||
    data.eventId ||
    null;
  const zoomMeetingId = rawId && /^\d{8,14}$/.test(String(rawId).trim()) ? String(rawId).trim() : null;

  return {
    zoomMeetingId,
    zoomJoinUrl: candidateJoin,
    zoomHostEmail: String(data.zoomHostEmail || data.meetingHostEmail || data.meeting?.organizerEmail || data.leaderEmail || ''),
    createdAt: String(data.zoomCreatedAt || data.meetingCreatedAt || data.meeting?.createdAt || ''),
    updatedAt: String(data.zoomUpdatedAt || data.updatedAt || ''),
  };
}

/**
 * Retrieves the Zoom host `start_url` using the assigned pastor's individual Zoom OAuth token,
 * updating `_privateZoomMeetings/{consultationId}` cache cleanly.
 */
async function fetchAndCacheFreshZoomStartUrl(
  params: {
    consultationId: string;
    zoomMeetingId: string;
    leaderUid: string;
    fallbackJoinUrl: string;
  },
  deps?: ZoomDependencies
): Promise<{ startUrl: string; hostEmail: string }> {
  const firestore = deps?.firestore || getAdminFirestore();
  const fetchFn = deps?.fetchFn || fetch;
  const nowMs = deps?.nowFn ? deps.nowFn() : Date.now();

  const privRef = firestore.collection(PRIVATE_ZOOM_MEETINGS_COLLECTION).doc(params.consultationId);
  const { accessToken, hostEmail } = await getPastorZoomAccessToken(params.leaderUid, deps);

  const detailRes = await fetchFn(
    `https://api.zoom.us/v2/meetings/${encodeURIComponent(params.zoomMeetingId)}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    }
  );

  if (detailRes.ok) {
    const detailJson: any = await detailRes.json().catch(() => ({}));
    if (typeof detailJson?.start_url === 'string' && detailJson.start_url.trim()) {
      const freshStartUrl = detailJson.start_url.trim();
      await privRef.set(
        {
          consultationId: params.consultationId,
          zoomMeetingId: params.zoomMeetingId,
          leaderUid: params.leaderUid,
          encryptedStartUrl: encryptZoomSecret(freshStartUrl),
          startUrlFetchedAt: nowMs,
          updatedAt: new Date(nowMs).toISOString(),
        },
        { merge: true }
      ).catch(() => {});
      return { startUrl: freshStartUrl, hostEmail };
    }
  } else {
    const errText = await detailRes.text().catch(() => '');
    if (isZoomInvalidGrantResponse(detailRes.status, errText)) {
      await markLeaderZoomInvalid(firestore, params.leaderUid);
      throw new LeaderZoomAuthRequiredError(
        'Your Zoom authorization expired or was revoked (invalid_grant). Please reconnect your Zoom account in Settings.'
      );
    }
  }

  // Fallback to cached start_url from _privateZoomMeetings if fetched within last 90 minutes
  const privSnap = await privRef.get().catch(() => null);
  if (privSnap?.exists) {
    const pData = privSnap.data() || {};
    const fetchedAt = Number(pData.startUrlFetchedAt || 0);
    if (typeof pData.encryptedStartUrl === 'string' && nowMs - fetchedAt < 90 * 60_000) {
      try {
        return { startUrl: decryptZoomSecret(pData.encryptedStartUrl), hostEmail };
      } catch {}
    }
  }

  return { startUrl: params.fallbackJoinUrl, hostEmail };
}

/**
 * Pastor-only Zoom meeting creation & concurrency-safe persistence.
 *
 * - Verifies assigned pastor/leader (members and other pastors -> 403).
 * - Uses ONLY the assigned pastor's individual Zoom OAuth credentials (`leaderZoomAuth/{pastorUid}`).
 * - Reuses existing Zoom meeting if already created for the consultation (never duplicates).
 * - Persists ONLY non-sensitive fields (`zoomJoinUrl`, `zoomMeetingId`, `zoomHostEmail`, etc.) on
 *   `consultations/{consultationId}`; stores `start_url` and `passcode` exclusively in backend-only
 *   `_privateZoomMeetings/{consultationId}`.
 */
export async function createConsultationZoomMeetingAsLeader(
  input: {
    consultationId: string;
    callerUid: string;
    callerEmail?: string | null;
    callerEmailVerified?: boolean;
    callerIsAdmin?: boolean;
  },
  deps?: ZoomDependencies
): Promise<CreateZoomMeetingResult> {
  const firestore = deps?.firestore || getAdminFirestore();
  const fetchFn = deps?.fetchFn || fetch;
  const sleepFn = deps?.sleepFn || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const nowFn = deps?.nowFn || (() => Date.now());
  const cleanId = input.consultationId.trim();

  const docRef = firestore.collection('consultations').doc(cleanId);
  const docSnap = await docRef.get();
  if (!docSnap.exists) {
    throw new ConsultationAuthError('Consultation record not found.', 404, 'NOT_FOUND');
  }

  const data = docSnap.data() || {};
  const { isAssignedLeader } = resolveParticipantAuth(data, input);
  if (!isAssignedLeader && !input.callerIsAdmin) {
    throw new ConsultationAuthError(
      'Unauthorized: Only the pastor or leader assigned to this consultation can create its Zoom meeting.',
      403,
      'FORBIDDEN'
    );
  }

  const status = String(data.status || '').toLowerCase().trim();
  if (status === 'cancelled' || status === 'canceled' || status === 'archived') {
    throw new ConsultationAuthError(
      'This consultation has been cancelled or archived and cannot have a meeting created.',
      403,
      'CONSULTATION_INACTIVE'
    );
  }

  if (data.meetingMethod === 'in_person') {
    throw new ConsultationAuthError(
      `This is an in-person consultation: ${data.meetingLocation || 'Church Sanctuary'}`,
      400,
      'IN_PERSON_ONLY'
    );
  }

  const inFlightKey = `zoom-create:${cleanId}`;
  if (inFlightZoomMeetingCreate.has(inFlightKey)) {
    return inFlightZoomMeetingCreate.get(inFlightKey)!;
  }

  const taskPromise = (async (): Promise<CreateZoomMeetingResult> => {
    const pastorUid = String(data.pastorId || data.leaderId || data.assignedPastorId || input.callerUid).trim();

    // 1. Check if valid Zoom meeting already exists -> reuse without calling create
    const existing = extractStoredZoomMeeting(data);
    if (existing.zoomMeetingId && existing.zoomJoinUrl) {
      let startUrl = existing.zoomJoinUrl;
      let hostEmail = existing.zoomHostEmail;
      try {
        const refreshed = await fetchAndCacheFreshZoomStartUrl(
          {
            consultationId: cleanId,
            zoomMeetingId: existing.zoomMeetingId,
            leaderUid: pastorUid,
            fallbackJoinUrl: existing.zoomJoinUrl,
          },
          deps
        );
        startUrl = refreshed.startUrl;
        hostEmail = hostEmail || refreshed.hostEmail;
      } catch {
        // Still allow reuse of stored join URL if pastor's start URL refresh isn't required or offline
      }
      return {
        meetingProvider: 'zoom',
        zoomMeetingId: existing.zoomMeetingId,
        joinUrl: existing.zoomJoinUrl,
        startUrl,
        hostEmail,
        passcode: '',
        reused: true,
        isHostCaller: true,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt,
      };
    }

    // 2. Acquire concurrency-safe Firestore lease
    const LEASE_DURATION_MS = 30_000;
    const now = nowFn();
    const leaseRes = await firestore.runTransaction(async (tx) => {
      const freshSnap = await tx.get(docRef);
      if (!freshSnap.exists) {
        throw new ConsultationAuthError('Consultation record not found.', 404, 'NOT_FOUND');
      }
      const d = freshSnap.data() || {};
      const rechecked = extractStoredZoomMeeting(d);
      if (rechecked.zoomMeetingId && rechecked.zoomJoinUrl) {
        return { type: 'existing' as const, existing: rechecked };
      }
      const lease = d._meetingLease;
      if (lease && lease.expiresAt > now && lease.owner !== input.callerUid) {
        return { type: 'wait' as const };
      }
      tx.update(docRef, {
        _meetingLease: {
          owner: input.callerUid,
          expiresAt: now + LEASE_DURATION_MS,
          createdAt: now,
        },
        updatedAt: new Date(now).toISOString(),
      });
      return { type: 'acquired' as const };
    });

    if (leaseRes.type === 'existing') {
      const refreshed = await fetchAndCacheFreshZoomStartUrl(
        {
          consultationId: cleanId,
          zoomMeetingId: leaseRes.existing.zoomMeetingId!,
          leaderUid: pastorUid,
          fallbackJoinUrl: leaseRes.existing.zoomJoinUrl!,
        },
        deps
      ).catch(() => ({
        startUrl: leaseRes.existing.zoomJoinUrl!,
        hostEmail: leaseRes.existing.zoomHostEmail,
      }));
      return {
        meetingProvider: 'zoom',
        zoomMeetingId: leaseRes.existing.zoomMeetingId!,
        joinUrl: leaseRes.existing.zoomJoinUrl!,
        startUrl: refreshed.startUrl,
        hostEmail: leaseRes.existing.zoomHostEmail || refreshed.hostEmail,
        passcode: '',
        reused: true,
        isHostCaller: true,
        createdAt: leaseRes.existing.createdAt,
        updatedAt: leaseRes.existing.updatedAt,
      };
    }

    if (leaseRes.type === 'wait') {
      for (let i = 0; i < 12; i++) {
        await sleepFn(600);
        const pollSnap = await docRef.get();
        const pd = pollSnap.data() || {};
        const polled = extractStoredZoomMeeting(pd);
        if (polled.zoomMeetingId && polled.zoomJoinUrl) {
          const refreshed = await fetchAndCacheFreshZoomStartUrl(
            {
              consultationId: cleanId,
              zoomMeetingId: polled.zoomMeetingId,
              leaderUid: pastorUid,
              fallbackJoinUrl: polled.zoomJoinUrl,
            },
            deps
          ).catch(() => ({
            startUrl: polled.zoomJoinUrl!,
            hostEmail: polled.zoomHostEmail,
          }));
          return {
            meetingProvider: 'zoom',
            zoomMeetingId: polled.zoomMeetingId,
            joinUrl: polled.zoomJoinUrl,
            startUrl: refreshed.startUrl,
            hostEmail: polled.zoomHostEmail || refreshed.hostEmail,
            passcode: '',
            reused: true,
            isHostCaller: true,
            createdAt: polled.createdAt,
            updatedAt: polled.updatedAt,
          };
        }
        if (!pd._meetingLease || pd._meetingLease.expiresAt < nowFn()) {
          break;
        }
      }
    }

    // 3. Create scheduled Zoom meeting via pastor's individual Zoom OAuth
    const scheduledField = data.scheduledStart || data.selectedTime || data.scheduledAt;
    const startDate = new Date(scheduledField || nowFn());
    if (Number.isNaN(startDate.getTime())) {
      await docRef.update({ _meetingLease: null }).catch(() => {});
      throw new ConsultationAuthError('The consultation date is invalid.', 400, 'CONSULTATION_DATE_INVALID');
    }

    const durationMins = Number(data.durationMinutes) > 0 ? Math.min(Number(data.durationMinutes), 1440) : 45;
    const timezone =
      typeof data.timezone === 'string' && data.timezone.trim()
        ? data.timezone.trim()
        : process.env.DEFAULT_MEETING_TIMEZONE?.trim() || 'America/Chicago';

    // Trusted member & leader email lookup from Firestore consultation / users
    let resolvedMemberEmail = normalizeEmail(data.memberEmail);
    let resolvedMemberName = String(data.memberName || 'Member');
    if (!resolvedMemberEmail && data.memberId) {
      try {
        const memSnap = await firestore.collection('users').doc(String(data.memberId)).get();
        if (memSnap.exists) {
          resolvedMemberEmail = normalizeEmail(memSnap.data()?.email);
          if (!data.memberName && memSnap.data()?.displayName) {
            resolvedMemberName = String(memSnap.data()!.displayName);
          }
        }
      } catch {}
    }

    let resolvedLeaderEmail = normalizeEmail(data.leaderEmail || data.pastorEmail);
    if (pastorUid) {
      try {
        const leaderUserSnap = await firestore.collection('users').doc(pastorUid).get();
        if (leaderUserSnap.exists) {
          resolvedLeaderEmail = normalizeEmail(leaderUserSnap.data()?.email) || resolvedLeaderEmail;
        }
      } catch {}
    }

    let createdZoomData: any;
    let connectedHostEmail = '';
    const passcode = generateStrongPasscode();

    try {
      const { accessToken, hostEmail } = await getPastorZoomAccessToken(pastorUid, deps);
      connectedHostEmail = hostEmail || resolvedLeaderEmail || '';

      const topic = `DLBC Consultation — ${data.category || 'Pastoral Care'} (${resolvedMemberName})`.slice(0, 180);
      const agenda = [
        `Confidential DLBC Church Connect pastoral consultation.`,
        `Member: ${resolvedMemberName}${resolvedMemberEmail ? ` (${resolvedMemberEmail})` : ''}`,
        `Consultation ID: ${cleanId}`,
      ].join('\n');

      const zoomRes = await fetchFn('https://api.zoom.us/v2/users/me/meetings', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          topic,
          type: 2,
          start_time: startDate.toISOString(),
          duration: durationMins,
          timezone,
          password: passcode,
          agenda,
          settings: {
            host_video: true,
            participant_video: true,
            join_before_host: false,
            waiting_room: true,
            mute_upon_entry: false,
            use_pmi: false,
            approval_type: 2,
          },
        }),
      });

      const bodyText = await zoomRes.text();
      let parsedBody: any = {};
      try {
        parsedBody = JSON.parse(bodyText);
      } catch {}

      if (!zoomRes.ok) {
        if (isZoomInvalidGrantResponse(zoomRes.status, parsedBody || bodyText)) {
          await markLeaderZoomInvalid(firestore, pastorUid);
          throw new LeaderZoomAuthRequiredError(
            'Your Zoom authorization expired or was revoked (invalid_grant). Please reconnect your Zoom account in Settings.'
          );
        }
        const zoomErrMsg = parsedBody?.message || bodyText || `HTTP ${zoomRes.status}`;
        throw new Error(`Zoom meeting creation failed (${zoomRes.status}): ${zoomErrMsg}`);
      }

      createdZoomData = parsedBody;
    } catch (err) {
      await docRef.update({ _meetingLease: null, updatedAt: new Date(nowFn()).toISOString() }).catch(() => {});
      throw err;
    }

    const zoomMeetingId = String(createdZoomData?.id || '').trim();
    const joinUrl = isValidZoomJoinUrl(createdZoomData?.join_url);
    const startUrl = String(createdZoomData?.start_url || joinUrl || '').trim();
    const zoomHostEmail = normalizeEmail(createdZoomData?.host_email) || connectedHostEmail || '';
    const returnedPasscode = String(createdZoomData?.password || passcode);

    if (!zoomMeetingId || !joinUrl) {
      await docRef.update({ _meetingLease: null }).catch(() => {});
      throw new Error('Zoom API did not return a valid meeting ID and join URL.');
    }

    const createdAtIso = String(createdZoomData?.created_at || new Date(nowFn()).toISOString());
    const nowIso = new Date(nowFn()).toISOString();

    // Persist private host start_url + passcode ONLY in backend-only collection
    await firestore
      .collection(PRIVATE_ZOOM_MEETINGS_COLLECTION)
      .doc(cleanId)
      .set({
        consultationId: cleanId,
        zoomMeetingId,
        leaderUid: pastorUid,
        zoomHostEmail,
        encryptedStartUrl: encryptZoomSecret(startUrl),
        encryptedPasscode: encryptZoomSecret(returnedPasscode),
        startUrlFetchedAt: nowFn(),
        createdAt: createdAtIso,
        updatedAt: nowIso,
      });

    // Persist ONLY safe fields to consultations/{id} (NEVER store start_url or passcode!)
    const consultationPatch: Record<string, any> = {
      meetingProvider: 'zoom',
      meetingMethod: 'zoom',
      zoomMeetingId,
      zoomJoinUrl: joinUrl,
      zoomHostEmail,
      zoomCreatedAt: createdAtIso,
      zoomUpdatedAt: nowIso,
      meetingStatus: 'active',
      meetUrl: joinUrl,
      meetingLink: joinUrl,
      hostMeetingLink: null,
      googleMeetUrl: null,
      calendarEventId: zoomMeetingId,
      googleEventId: null,
      eventId: zoomMeetingId,
      meetingHostId: pastorUid,
      meetingHostEmail: zoomHostEmail || null,
      organizerEmail: zoomHostEmail || null,
      meetingOrganizerType: 'leader_oauth',
      meetingSpaceAccessType: 'RESTRICTED',
      meetingLinkStatus: 'active',
      meetingCreatedAt: data.meetingCreatedAt || createdAtIso,
      meeting: {
        provider: 'zoom',
        url: joinUrl,
        externalId: zoomMeetingId,
        organizerEmail: zoomHostEmail || null,
        organizerType: 'leader_oauth',
        accessType: 'RESTRICTED',
        createdAt: data.meeting?.createdAt || createdAtIso,
        createdBy: data.meeting?.createdBy || input.callerUid,
        status: 'active',
      },
      _meetingLease: null,
      updatedAt: nowIso,
    };

    if (status === 'submitted' || status === 'under_review') {
      consultationPatch.status = 'scheduled';
    }

    await docRef.update(consultationPatch);

    return {
      meetingProvider: 'zoom',
      zoomMeetingId,
      joinUrl,
      startUrl,
      hostEmail: zoomHostEmail,
      passcode: returnedPasscode,
      reused: false,
      isHostCaller: true,
      createdAt: createdAtIso,
      updatedAt: nowIso,
    };
  })();

  inFlightZoomMeetingCreate.set(inFlightKey, taskPromise);
  try {
    return await taskPromise;
  } finally {
    inFlightZoomMeetingCreate.delete(inFlightKey);
  }
}

/**
 * Joins an existing Zoom consultation meeting safely:
 * - Member caller: receives ONLY `zoomJoinUrl` (ZERO Zoom OAuth calls, ZERO `start_url`!).
 * - Assigned pastor/leader caller: receives a fresh `start_url` fetched via their individual Zoom OAuth.
 * - No meeting yet: throws `MeetingNotCreatedError` (`MEETING_NOT_CREATED`). Never creates silently on join!
 */
export async function getZoomConsultationMeetingForJoin(
  params: {
    consultationId: string;
    data: Record<string, any>;
    isAssignedLeader: boolean;
    callerUid: string;
  },
  deps?: ZoomDependencies
): Promise<{
  meetingProvider: 'zoom';
  joinUrl: string;
  startUrl?: string;
  zoomMeetingId: string;
  meetingHostEmail: string;
  reused: boolean;
  isHostCaller: boolean;
}> {
  const existing = extractStoredZoomMeeting(params.data);
  if (!existing.zoomMeetingId || !existing.zoomJoinUrl) {
    if (params.isAssignedLeader) {
      throw new MeetingNotCreatedError(
        'This Zoom session has not been created yet. Create the Zoom meeting using your connected Zoom account.',
        true
      );
    }
    throw new MeetingNotCreatedError(
      'This Zoom session has not been created yet. Please ask your assigned pastor or leader to create the meeting.',
      false
    );
  }

  if (!params.isAssignedLeader) {
    // Member: return ONLY join_url — never touch start_url or pastor Zoom OAuth!
    return {
      meetingProvider: 'zoom',
      joinUrl: existing.zoomJoinUrl,
      zoomMeetingId: existing.zoomMeetingId,
      meetingHostEmail: existing.zoomHostEmail,
      reused: true,
      isHostCaller: false,
    };
  }

  const pastorUid = String(
    params.data.pastorId || params.data.leaderId || params.data.assignedPastorId || params.callerUid
  ).trim();

  const { startUrl, hostEmail } = await fetchAndCacheFreshZoomStartUrl(
    {
      consultationId: params.consultationId,
      zoomMeetingId: existing.zoomMeetingId,
      leaderUid: pastorUid,
      fallbackJoinUrl: existing.zoomJoinUrl,
    },
    deps
  );

  return {
    meetingProvider: 'zoom',
    joinUrl: existing.zoomJoinUrl,
    startUrl,
    zoomMeetingId: existing.zoomMeetingId,
    meetingHostEmail: existing.zoomHostEmail || hostEmail,
    reused: true,
    isHostCaller: true,
  };
}

/**
 * Updates schedule of an existing individual-pastor Zoom meeting on reschedule.
 */
export async function updatePastorZoomMeeting(
  params: {
    leaderUid: string;
    zoomMeetingId: string;
    startTimeIso: string;
    durationMinutes?: number;
  },
  deps?: ZoomDependencies
): Promise<void> {
  if (!params.leaderUid || !/^\d{8,14}$/.test(params.zoomMeetingId)) return;
  const fetchFn = deps?.fetchFn || fetch;
  try {
    const { accessToken } = await getPastorZoomAccessToken(params.leaderUid, deps);
    const res = await fetchFn(
      `https://api.zoom.us/v2/meetings/${encodeURIComponent(params.zoomMeetingId)}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          start_time: params.startTimeIso,
          duration: params.durationMinutes || 45,
        }),
      }
    );
    if (!res.ok && res.status !== 204) {
      const txt = await res.text().catch(() => '');
      console.info(`[zoom.ts] Reschedule PATCH notice (${res.status}): ${txt}`);
    }
  } catch (err: any) {
    console.info('[zoom.ts] Best-effort Zoom meeting reschedule notice:', err?.message || err);
  }
}

/**
 * Deletes an existing individual-pastor Zoom meeting on cancellation (best-effort).
 */
export async function deletePastorZoomMeeting(
  params: {
    leaderUid: string;
    zoomMeetingId: string;
  },
  deps?: ZoomDependencies
): Promise<void> {
  if (!params.leaderUid || !/^\d{8,14}$/.test(params.zoomMeetingId)) return;
  const fetchFn = deps?.fetchFn || fetch;
  try {
    const { accessToken } = await getPastorZoomAccessToken(params.leaderUid, deps);
    const res = await fetchFn(
      `https://api.zoom.us/v2/meetings/${encodeURIComponent(params.zoomMeetingId)}`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );
    if (!res.ok && res.status !== 204) {
      const txt = await res.text().catch(() => '');
      console.info(`[zoom.ts] Delete notice (${res.status}): ${txt}`);
    }
  } catch (err: any) {
    console.info('[zoom.ts] Best-effort Zoom meeting delete notice:', err?.message || err);
  }
}
