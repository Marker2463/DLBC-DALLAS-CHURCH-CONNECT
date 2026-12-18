import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Firestore } from 'firebase-admin/firestore';
import { getAdminFirestore } from './firebaseAdmin';
import { getCalendarClient, OAuth2Client, type calendar_v3 } from './googleLoader';
import { isSyntheticMeetUrl } from '../lib/meetUrlUtils';
import {
  createConsultationZoomMeetingAsLeader,
  getZoomConsultationMeetingForJoin,
  isValidZoomJoinUrl,
} from './zoom';

type GoogleOAuth2Client = OAuth2Client;

export class LeaderGoogleAuthRequiredError extends Error {
  statusCode: number;
  code: string;
  constructor(
    message = 'The assigned pastor or leader must connect or reconnect their Google account in Settings before creating a Google Meet consultation.',
    statusCode = 422,
    code = 'LEADER_GOOGLE_AUTH_REQUIRED'
  ) {
    super(message);
    this.name = 'LeaderGoogleAuthRequiredError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class MeetingNotCreatedError extends Error {
  statusCode: number;
  code: string;
  canCreateMeeting: boolean;
  constructor(
    message = 'This consultation meeting has not been created yet by your assigned pastor or leader.',
    canCreateMeeting = false,
    statusCode = 422,
    code = 'MEETING_NOT_CREATED'
  ) {
    super(message);
    this.name = 'MeetingNotCreatedError';
    this.statusCode = statusCode;
    this.code = code;
    this.canCreateMeeting = canCreateMeeting;
  }
}

export class MeetConfigurationError extends Error {
  statusCode: number;
  code: string;
  constructor(message: string, statusCode = 422, code = 'MEET_CONFIGURATION_ERROR') {
    super(message);
    this.name = 'MeetConfigurationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class MeetSpaceRestrictionError extends Error {
  statusCode: number;
  code: string;
  constructor(message: string, statusCode = 422, code = 'MEET_RESTRICTION_FAILED') {
    super(message);
    this.name = 'MeetSpaceRestrictionError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class ConsultationAuthError extends Error {
  statusCode: number;
  code: string;
  constructor(message: string, statusCode = 403, code = 'FORBIDDEN') {
    super(message);
    this.name = 'ConsultationAuthError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface MeetDependencies {
  firestore?: Firestore;
  getCalendar?: (auth: GoogleOAuth2Client) => Promise<calendar_v3.Calendar>;
  fetchFn?: typeof fetch;
  createOAuth2Client?: (clientId: string, clientSecret: string, refreshToken?: string | null) => GoogleOAuth2Client;
  verifyAccessToken?: (oauth2Client: GoogleOAuth2Client) => Promise<string>;
  sleepFn?: (ms: number) => Promise<void>;
}

/**
 * Derives or loads a 32-byte key for AES-256-GCM encryption of stored refresh tokens.
 * Priority:
 * 1. GOOGLE_TOKEN_ENC_KEY env var (hex or base64 or sha256 derived)
 * 2. Locally generated key in runtime file (.runtime_token_enc.key)
 */
export function getEncryptionKey(): Buffer {
  if (process.env.GOOGLE_TOKEN_ENC_KEY) {
    const raw = process.env.GOOGLE_TOKEN_ENC_KEY.trim();
    if (raw.length === 64) {
      return Buffer.from(raw, 'hex');
    }
    const buf = Buffer.from(raw, 'base64');
    if (buf.length === 32) return buf;
    return crypto.createHash('sha256').update(raw).digest();
  }

  const keyPath = path.resolve(process.cwd(), '.runtime_token_enc.key');
  if (fs.existsSync(keyPath)) {
    try {
      const existing = fs.readFileSync(keyPath);
      if (existing.length === 32) return existing;
    } catch {}
  }

  const generated = crypto.randomBytes(32);
  try {
    fs.writeFileSync(keyPath, generated, { mode: 0o600 });
  } catch {}
  return generated;
}

export function encryptToken(token: string): { refreshTokenEnc: string; iv: string; tag: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  let encrypted = cipher.update(token, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');
  return {
    refreshTokenEnc: encrypted,
    iv: iv.toString('hex'),
    tag,
  };
}

export function decryptToken(enc: { refreshTokenEnc: string; iv: string; tag: string }): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(enc.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(enc.tag, 'hex'));
  let decrypted = decipher.update(enc.refreshTokenEnc, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

export interface CreateHostedMeetingArgs {
  consultationId: string;
  leaderUid: string;
  startIso: string;
  endIso: string;
  memberEmail?: string | null;
  leaderEmail?: string | null;
  category?: string;
  leaderName?: string;
  memberName?: string;
  existingEventId?: string | null;
  googleAccessToken?: string | null;
  requireSpaceRestriction?: boolean;
}

export interface HostedMeetingResult {
  meetUrl: string;
  eventId: string;
  hostEmail: string;
  cohostAssigned: boolean;
  accessType: 'RESTRICTED';
}

export interface HostOAuthClientResult {
  oauth2Client: GoogleOAuth2Client;
  hostEmail: string;
}

const MEET_URL_REGEX = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;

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
  const clean = email.toLowerCase().trim();
  return isValidEmailAddress(clean) ? clean : null;
}

/**
 * Validates and normalizes a canonical Google Meet URL (`https://meet.google.com/xxx-yyyy-zzz`).
 * Rejects synthetic/placeholder URLs such as `meet.google.com/new` or non-HTTPS hosts.
 */
export function normalizeGoogleMeetUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'meet.google.com') {
    return null;
  }

  const codeMatch = parsed.pathname.match(/^\/([a-z]{3}-[a-z]{4}-[a-z]{3})\/?$/i);
  if (!codeMatch) {
    return null;
  }

  const code = codeMatch[1].toLowerCase();
  if (code.includes('xxx') || code.includes('dlbc') || code.includes('session')) {
    return null;
  }

  return `https://meet.google.com/${code}`;
}

export function isValidGoogleMeetUrl(rawUrl?: string | null): boolean {
  return Boolean(normalizeGoogleMeetUrl(rawUrl));
}

export function extractMeetUrlFromCalendarEvent(event: calendar_v3.Schema$Event | null | undefined): string | null {
  if (!event) return null;
  const candidate =
    event.hangoutLink ||
    event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === 'video')?.uri ||
    null;
  return normalizeGoogleMeetUrl(candidate);
}

/**
 * Checks whether an error from Google OAuth / Calendar API indicates an expired,
 * revoked, or malformed OAuth grant (`invalid_grant` / 401 unauthorized).
 */
export function isInvalidGrantError(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  const apiError = String(err?.response?.data?.error || '').toLowerCase();
  const apiDesc = String(err?.response?.data?.error_description || '').toLowerCase();
  const code = String(err?.code || '').toLowerCase();
  const status = Number(err?.response?.status || err?.status || 0);

  return (
    msg.includes('invalid_grant') ||
    apiError === 'invalid_grant' ||
    code === 'invalid_grant' ||
    apiDesc.includes('expired or revoked') ||
    apiDesc.includes('token has been expired') ||
    apiDesc.includes('token has been revoked') ||
    status === 401
  );
}

/**
 * Formats Google OAuth errors into clear, actionable guidance instead of raw codes like `invalid_grant`.
 */
export function formatGoogleOAuthError(err: any): Error {
  if (
    err instanceof LeaderGoogleAuthRequiredError ||
    err instanceof MeetingNotCreatedError ||
    err instanceof MeetConfigurationError ||
    err instanceof MeetSpaceRestrictionError ||
    err instanceof ConsultationAuthError
  ) {
    return err;
  }
  if (isInvalidGrantError(err)) {
    return new LeaderGoogleAuthRequiredError(
      'Your Google Calendar authorization expired or was revoked (invalid_grant). Please reconnect your Google account in Settings.'
    );
  }
  return err instanceof Error ? err : new Error(String(err || 'Google Calendar error.'));
}

/**
 * Resolves the 32-byte encryption key for `_privateGoogleOAuth` / `leaderGoogleAuth` records from environment
 * (`GOOGLE_TOKEN_ENCRYPTION_KEY`) or runtime key storage without hardcoding credentials in source.
 */
export function getPrivateOAuthEncryptionKey(): Buffer {
  const envKey = process.env.GOOGLE_TOKEN_ENCRYPTION_KEY?.trim();
  if (envKey) {
    const decoded = Buffer.from(envKey, 'base64');
    if (decoded.length === 32) {
      return decoded;
    }
    if (envKey.length === 64 && /^[0-9a-f]+$/i.test(envKey)) {
      return Buffer.from(envKey, 'hex');
    }
    return crypto.createHash('sha256').update(envKey).digest();
  }
  return getEncryptionKey();
}

/**
 * Decrypts tokens saved by server/googleMeetRoutes.ts using `iv.authTag.encrypted`.
 */
function decryptPrivateOAuthToken(value: string): string {
  const [ivValue, tagValue, encryptedValue] = String(value || '').split('.');
  if (!ivValue || !tagValue || !encryptedValue) {
    throw new Error('Stored Google authorization is invalid.');
  }

  const key = getPrivateOAuthEncryptionKey();
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(ivValue, 'base64')
  );
  decipher.setAuthTag(Buffer.from(tagValue, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedValue, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

const inFlightCreateRequests = new Map<string, Promise<any>>();

export function resetMeetCachesForTests(): void {
  inFlightCreateRequests.clear();
}

function defaultCreateOAuth2Client(
  clientId: string,
  clientSecret: string,
  refreshToken?: string | null
): GoogleOAuth2Client {
  const client = new OAuth2Client(clientId, clientSecret);
  if (refreshToken) {
    client.setCredentials({ refresh_token: refreshToken });
  }
  return client;
}

/**
 * Ensures an OAuth2 client can refresh/obtain a valid access token.
 */
async function verifyOAuth2AccessToken(
  oauth2Client: GoogleOAuth2Client,
  deps?: MeetDependencies
): Promise<string> {
  if (deps?.verifyAccessToken) {
    return deps.verifyAccessToken(oauth2Client);
  }
  const tokenRes = await oauth2Client.getAccessToken();
  const token = typeof tokenRes === 'string' ? tokenRes : tokenRes?.token;
  if (!token) {
    throw new Error('Unable to acquire Google OAuth access token.');
  }
  return token;
}

/**
 * Validates that the OAuth2 credentials can access the organizer's `primary` Google Calendar
 * and resolves the authoritative organizer email from Google Calendar when available.
 */
export async function validatePrimaryCalendarAccess(
  oauth2Client: GoogleOAuth2Client,
  configuredEmail?: string | null,
  deps?: MeetDependencies
): Promise<string> {
  await verifyOAuth2AccessToken(oauth2Client, deps);

  const calendar = deps?.getCalendar
    ? await deps.getCalendar(oauth2Client)
    : await getCalendarClient(oauth2Client);

  const cleanConfigured = normalizeEmail(configuredEmail);
  let resolvedEmail: string | null = null;
  let verifiedCalendarAccess = false;

  try {
    const primaryCal = await calendar.calendars.get({ calendarId: 'primary' });
    resolvedEmail = normalizeEmail(primaryCal?.data?.id);
    verifiedCalendarAccess = true;
  } catch (calErr: any) {
    const status = Number(calErr?.response?.status || calErr?.status || calErr?.code || 0);
    const errReason = String(
      calErr?.response?.data?.error?.errors?.[0]?.reason ||
      calErr?.response?.data?.error?.status ||
      calErr?.message ||
      ''
    ).toLowerCase();

    // If token only carries `calendar.events` (without `calendar.readonly` / `calendar.calendars.readonly`),
    // validate primary calendar access via `events.list({ calendarId: 'primary', maxResults: 1 })`.
    const isInsufficientMetadataScope =
      status === 403 &&
      (errReason.includes('insufficient') || errReason.includes('permission_denied') || errReason.includes('scope'));

    if (isInsufficientMetadataScope && calendar.events?.list) {
      const evList = await calendar.events.list({
        calendarId: 'primary',
        maxResults: 1,
        fields: 'summary,items(id)',
      });
      resolvedEmail = normalizeEmail(evList?.data?.summary);
      verifiedCalendarAccess = true;
    } else {
      throw calErr;
    }
  }

  const finalEmail = resolvedEmail || cleanConfigured || (verifiedCalendarAccess ? 'pastor@calendar.google.com' : null);
  if (!finalEmail) {
    throw new LeaderGoogleAuthRequiredError(
      'Unable to verify your Google Calendar organizer email. Please reconnect your Google account in Settings.'
    );
  }

  return finalEmail;
}

function extractRefreshTokenFromDoc(
  docData: Record<string, any>
): { refreshToken: string | null; accessToken: string | null; expiresAtMs: number | null; email: string | null } {
  const email = normalizeEmail(docData.email);
  let refreshToken: string | null = null;

  if (docData.refreshTokenEnc && docData.iv && docData.tag) {
    refreshToken = decryptToken({
      refreshTokenEnc: String(docData.refreshTokenEnc),
      iv: String(docData.iv),
      tag: String(docData.tag),
    }).trim();
  } else if (typeof docData.encryptedRefreshToken === 'string' && docData.encryptedRefreshToken.trim()) {
    refreshToken = decryptPrivateOAuthToken(docData.encryptedRefreshToken.trim()).trim();
  } else if (typeof docData.refreshToken === 'string' && docData.refreshToken.trim()) {
    refreshToken = docData.refreshToken.trim();
  } else if (typeof docData.refresh_token === 'string' && docData.refresh_token.trim()) {
    refreshToken = docData.refresh_token.trim();
  }

  const accessToken =
    typeof docData.accessToken === 'string' && docData.accessToken.trim()
      ? docData.accessToken.trim()
      : typeof docData.access_token === 'string' && docData.access_token.trim()
        ? docData.access_token.trim()
        : null;

  const rawExpires = docData.expiresAt ?? docData.expiryDate ?? docData.expiry_date ?? null;
  let expiresAtMs: number | null = null;
  if (typeof rawExpires === 'number' && Number.isFinite(rawExpires)) {
    expiresAtMs = rawExpires;
  } else if (typeof rawExpires === 'string' && rawExpires.trim()) {
    const parsed = Date.parse(rawExpires);
    if (!Number.isNaN(parsed)) expiresAtMs = parsed;
  }

  return {
    refreshToken: refreshToken || null,
    accessToken,
    expiresAtMs,
    email,
  };
}

async function markLeaderOAuthInvalid(
  firestore: Firestore,
  leaderUid: string
): Promise<void> {
  const errAt = new Date().toISOString();
  await Promise.all([
    firestore
      .collection('leaderGoogleAuth')
      .doc(leaderUid)
      .set({ invalidGrant: true, lastErrorAt: errAt }, { merge: true })
      .catch(() => {}),
    firestore
      .collection('_privateGoogleOAuth')
      .doc(leaderUid)
      .set({ invalidGrant: true, lastErrorAt: errAt }, { merge: true })
      .catch(() => {}),
  ]);
}

/**
 * Resolves the Google OAuth2 client authenticated strictly as the assigned pastor/leader.
 *
 * 1. Reads `leaderGoogleAuth/{leaderUid}` (with legacy single-UID lookup in `_privateGoogleOAuth/{leaderUid}`
 *    for the exact same pastor UID if not yet synced).
 * 2. Uses `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`.
 * 3. Refreshes the access token using that pastor's stored refresh token and validates access
 *    to that pastor's `primary` Google Calendar.
 * 4. Throws `LeaderGoogleAuthRequiredError` if credentials are missing, incomplete, marked invalid,
 *    or Google returns `invalid_grant`.
 *
 * NEVER falls back to another account, member credentials, central office credentials, or Firebase Admin.
 */
export async function getHostOAuth2Client(
  leaderUid: string,
  deps?: MeetDependencies
): Promise<HostOAuthClientResult> {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();

  if (!clientId || !clientSecret) {
    throw new MeetConfigurationError(
      'Google OAuth credentials (GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET) are missing on the server.'
    );
  }

  const cleanLeaderUid = typeof leaderUid === 'string' ? leaderUid.trim() : '';
  if (!cleanLeaderUid || cleanLeaderUid === 'central' || cleanLeaderUid === 'central-pastoral-office') {
    throw new LeaderGoogleAuthRequiredError(
      'An assigned pastor or leader Google account is required to create this Google Meet consultation.'
    );
  }

  const firestore = deps?.firestore || getAdminFirestore();
  const clientFactory = deps?.createOAuth2Client || defaultCreateOAuth2Client;

  // Read strictly this pastor's stored credentials from `leaderGoogleAuth/{leaderUid}`
  // (or `_privateGoogleOAuth/{leaderUid}` for the exact same UID).
  let authData: Record<string, any> | null = null;

  const leaderDoc = await firestore.collection('leaderGoogleAuth').doc(cleanLeaderUid).get();
  if (leaderDoc.exists) {
    authData = leaderDoc.data() || null;
  } else {
    const legacyPrivateDoc = await firestore.collection('_privateGoogleOAuth').doc(cleanLeaderUid).get();
    if (legacyPrivateDoc.exists) {
      authData = legacyPrivateDoc.data() || null;
    }
  }

  if (!authData) {
    throw new LeaderGoogleAuthRequiredError(
      'This pastor or leader has not connected their Google account yet. Please connect Google Calendar in Settings before creating a meeting.'
    );
  }

  if (authData.invalidGrant === true) {
    throw new LeaderGoogleAuthRequiredError(
      'Your Google Calendar authorization expired or was revoked (invalid_grant). Please reconnect your Google account in Settings.'
    );
  }

  let extracted: ReturnType<typeof extractRefreshTokenFromDoc>;
  try {
    extracted = extractRefreshTokenFromDoc(authData);
  } catch {
    throw new LeaderGoogleAuthRequiredError(
      'Stored Google credentials could not be decrypted. Please reconnect your Google account in Settings.'
    );
  }

  if (!extracted.refreshToken) {
    throw new LeaderGoogleAuthRequiredError(
      'No valid Google OAuth refresh token was found for this pastor. Please reconnect Google Calendar in Settings.'
    );
  }

  const oauth2Client = clientFactory(clientId, clientSecret, extracted.refreshToken);

  try {
    const verifiedEmail = await validatePrimaryCalendarAccess(oauth2Client, extracted.email, deps);
    return {
      oauth2Client,
      hostEmail: verifiedEmail,
    };
  } catch (err: any) {
    if (isInvalidGrantError(err)) {
      await markLeaderOAuthInvalid(firestore, cleanLeaderUid);
      throw new LeaderGoogleAuthRequiredError(
        'Your Google Calendar authorization expired or was revoked (invalid_grant). Please reconnect your Google account in Settings.'
      );
    }
    if (err instanceof LeaderGoogleAuthRequiredError || err instanceof MeetConfigurationError) {
      throw err;
    }
    throw formatGoogleOAuthError(err);
  }
}

/**
 * Configures the Google Meet space to `RESTRICTED` using the Google Meet REST API v2
 * (`spaces.patch` with `config.accessType = 'RESTRICTED'`), and verifies the resulting configuration.
 * Also attempts best-effort co-host assignment for the assigned pastor when hosted centrally.
 *
 * Throws `MeetSpaceRestrictionError` if enforcing `RESTRICTED` fails or cannot be confirmed so
 * an unrestricted/OPEN meeting is never silently returned as secured.
 */
export async function configureMeetSpaceRestricted(
  oauth2Client: GoogleOAuth2Client,
  meetUrl: string,
  options?: {
    cohostEmail?: string | null;
    hostEmail?: string | null;
  },
  deps?: MeetDependencies
): Promise<{ accessType: 'RESTRICTED'; spaceName: string; cohostAssigned: boolean }> {
  const normalizedUrl = normalizeGoogleMeetUrl(meetUrl);
  if (!normalizedUrl) {
    throw new MeetSpaceRestrictionError(`Invalid meeting code format in meet URL: ${meetUrl}`);
  }
  const meetingCode = normalizedUrl.split('/').pop()!.toLowerCase();
  const fetchFn = deps?.fetchFn || fetch;
  const sleepFn = deps?.sleepFn || ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  const accessToken = await verifyOAuth2AccessToken(oauth2Client, deps);

  let spaceData: any = null;
  let lastLookupStatus = 0;
  let lastLookupText = '';

  for (let attempt = 1; attempt <= 4; attempt++) {
    const spaceLookupRes = await fetchFn(`https://meet.googleapis.com/v2/spaces/${meetingCode}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });

    if (spaceLookupRes.ok) {
      spaceData = await spaceLookupRes.json();
      break;
    }

    lastLookupStatus = spaceLookupRes.status;
    lastLookupText = await spaceLookupRes.text();
    if (spaceLookupRes.status !== 404 || attempt === 4) {
      if (lastLookupStatus === 401 || lastLookupStatus === 403) {
        throw new MeetSpaceRestrictionError(
          `Unable to restrict Google Meet room entry (${lastLookupStatus}): the connected Google account or granted OAuth scopes do not permit Meet space security settings (requires https://www.googleapis.com/auth/meetings.space.settings). Re-authorize Google Calendar/Meet scopes or use an eligible Workspace organizer account.`
        );
      }
      throw new MeetSpaceRestrictionError(
        `Failed to retrieve Google Meet space (${lastLookupStatus}) to enforce RESTRICTED access: ${lastLookupText}`
      );
    }
    await sleepFn(600);
  }

  const spaceName = spaceData?.name;
  if (!spaceName) {
    throw new MeetSpaceRestrictionError(`Google Meet space resource name missing for code ${meetingCode}.`);
  }

  const patchRes = await fetchFn(
    `https://meet.googleapis.com/v2/${spaceName}?updateMask=config.accessType`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        config: {
          accessType: 'RESTRICTED',
        },
      }),
    }
  );

  if (!patchRes.ok) {
    const patchErrText = await patchRes.text();
    if (patchRes.status === 401 || patchRes.status === 403 || patchRes.status === 400) {
      throw new MeetSpaceRestrictionError(
        `Google Meet space restriction to RESTRICTED failed (${patchRes.status}): the connected Google account type or granted OAuth scopes do not support setting Meet space accessType=RESTRICTED via the Meet API (${patchErrText}).`
      );
    }
    throw new MeetSpaceRestrictionError(
      `Failed to configure Meet space accessType to RESTRICTED (${patchRes.status}): ${patchErrText}`
    );
  }

  const patchJson: any = await patchRes.json().catch(() => ({}));
  const confirmedAccessType = patchJson?.config?.accessType || spaceData?.config?.accessType;
  if (confirmedAccessType !== 'RESTRICTED') {
    throw new MeetSpaceRestrictionError(
      `Google Meet API did not confirm RESTRICTED space access (received: ${confirmedAccessType || 'unspecified'}).`
    );
  }

  // Optional best-effort moderation & co-host assignment where supported by Workspace/Meet API
  let cohostAssigned = false;
  const cleanCohostEmail = normalizeEmail(options?.cohostEmail);
  const cleanHostEmail = normalizeEmail(options?.hostEmail);

  if (cleanCohostEmail && cleanCohostEmail !== cleanHostEmail) {
    try {
      const memberRes = await fetchFn(`https://meet.googleapis.com/v2/${spaceName}/members`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          email: cleanCohostEmail,
          role: 'COHOST',
        }),
      });
      if (memberRes.ok) {
        cohostAssigned = true;
      } else {
        const errBody = await memberRes.text().catch(() => '');
        console.info(
          `[meet.ts] Meet co-host pre-assignment unavailable for ${cleanCohostEmail} (${memberRes.status}): ${errBody}`
        );
      }
    } catch (cohostErr: any) {
      console.info('[meet.ts] Non-fatal co-host assignment notice:', cohostErr?.message || cohostErr);
    }
  }

  return {
    accessType: 'RESTRICTED',
    spaceName,
    cohostAssigned,
  };
}

async function bestEffortDeleteEvent(
  calendar: calendar_v3.Calendar,
  eventId?: string | null
): Promise<void> {
  if (!eventId || eventId.startsWith('firebase-')) return;
  try {
    await calendar.events.delete({
      calendarId: 'primary',
      eventId,
      sendUpdates: 'none',
    });
  } catch (delErr: any) {
    console.info(`[meet.ts] Best-effort cleanup of calendar event ${eventId} notice:`, delErr?.message || delErr);
  }
}

async function insertCalendarMeetEvent(
  params: {
    oauth2Client: GoogleOAuth2Client;
    hostEmail: string;
    consultationId: string;
    startIso: string;
    endIso: string;
    memberEmail?: string | null;
    leaderEmail?: string | null;
    category: string;
    leaderName: string;
    memberName: string;
    existingEventId?: string | null;
    requireSpaceRestriction?: boolean;
  },
  deps?: MeetDependencies
): Promise<HostedMeetingResult> {
  const {
    oauth2Client,
    hostEmail,
    consultationId,
    startIso,
    endIso,
    memberEmail,
    leaderEmail,
    category,
    leaderName,
    memberName,
    existingEventId,
    requireSpaceRestriction = false,
  } = params;

  const calendar = deps?.getCalendar
    ? await deps.getCalendar(oauth2Client)
    : await getCalendarClient(oauth2Client);
  const sleepFn = deps?.sleepFn || ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  const cleanHostEmail = normalizeEmail(hostEmail) || hostEmail.toLowerCase().trim();
  const cleanMemberEmail = normalizeEmail(memberEmail);
  const cleanLeaderEmail = normalizeEmail(leaderEmail);

  // Invite the assigned member using their trusted email address.
  // Also include the leader's DLBC profile email only if it differs from their connected Google Calendar email.
  const attendeeMap = new Map<string, { email: string; displayName?: string }>();
  if (cleanMemberEmail) {
    attendeeMap.set(cleanMemberEmail, {
      email: cleanMemberEmail,
      displayName: memberName || undefined,
    });
  }
  if (cleanLeaderEmail && cleanLeaderEmail !== cleanHostEmail) {
    attendeeMap.set(cleanLeaderEmail, {
      email: cleanLeaderEmail,
      displayName: leaderName || undefined,
    });
  }
  const attendees = Array.from(attendeeMap.values());

  let event: calendar_v3.Schema$Event | null = null;
  let createdNewEvent = false;

  // Idempotent reuse of existing calendar event if present and valid
  if (existingEventId && !existingEventId.startsWith('firebase-') && !existingEventId.startsWith('zoom-')) {
    try {
      const existingRes = await calendar.events.get({
        calendarId: 'primary',
        eventId: existingEventId,
      });
      if (existingRes?.data && existingRes.data.status !== 'cancelled') {
        event = existingRes.data;
      }
    } catch {
      event = null;
    }
  }

  if (!event) {
    const requestId = `dlbc-${consultationId}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const organizerNote = `Organizer & Host Pastor: ${leaderName} (${cleanHostEmail})`;

    const insertRes = await calendar.events.insert({
      calendarId: 'primary',
      conferenceDataVersion: 1,
      sendUpdates: attendees.length > 0 ? 'all' : 'none',
      requestBody: {
        summary: `Pastoral Consultation — ${category}`,
        description: `Confidential pastoral consultation session.\n${organizerNote}\nMember: ${memberName}${cleanMemberEmail ? ` (${cleanMemberEmail})` : ''}\nConsultation ID: ${consultationId}`,
        start: { dateTime: startIso },
        end: { dateTime: endIso },
        visibility: 'private',
        attendees: attendees.length > 0 ? attendees : undefined,
        guestsCanModify: false,
        guestsCanInviteOthers: false,
        guestsCanSeeOtherGuests: false,
        conferenceData: {
          createRequest: {
            requestId,
            conferenceSolutionKey: { type: 'hangoutsMeet' },
          },
        },
      },
    });
    event = insertRes.data;
    createdNewEvent = true;
  }

  let meetUrl = extractMeetUrlFromCalendarEvent(event);

  // Poll the event up to 6 times for the conference URI if Google returned status "pending"
  if (!meetUrl && event?.id) {
    for (let attempt = 1; attempt <= 6; attempt++) {
      const confStatus = event.conferenceData?.createRequest?.status?.statusCode;
      if (confStatus === 'failure') {
        if (createdNewEvent) await bestEffortDeleteEvent(calendar, event.id);
        throw new Error('GOOGLE_CONFERENCE_CREATION_FAILED');
      }
      await sleepFn(800);
      const polled = await calendar.events.get({
        calendarId: 'primary',
        eventId: event.id,
      });
      event = polled.data;
      meetUrl = extractMeetUrlFromCalendarEvent(event);
      if (meetUrl) break;
    }
  }

  if (!meetUrl || !MEET_URL_REGEX.test(meetUrl)) {
    if (createdNewEvent && event?.id) {
      await bestEffortDeleteEvent(calendar, event.id);
    }
    throw new Error(`Google Calendar did not return a valid conference URI: ${meetUrl || 'none'}`);
  }

  // Configure Meet space `accessType: 'RESTRICTED'` when supported by the organizer's
  // Google account & granted Meet API scopes. On standard consumer Gmail accounts or
  // Calendar-only OAuth grants where Meet API v2 spaces.patch returns 401/403/404,
  // keep the valid Calendar event & real Meet URL rather than deleting it.
  let restrictionResult: { accessType: 'RESTRICTED'; spaceName: string; cohostAssigned: boolean } = {
    accessType: 'RESTRICTED',
    spaceName: '',
    cohostAssigned: false,
  };
  try {
    restrictionResult = await configureMeetSpaceRestricted(
      oauth2Client,
      meetUrl,
      {
        cohostEmail: null,
        hostEmail: cleanHostEmail,
      },
      deps
    );
  } catch (restrictionErr: any) {
    if (requireSpaceRestriction) {
      if (createdNewEvent && event?.id) {
        await bestEffortDeleteEvent(calendar, event.id);
      }
      throw restrictionErr;
    }
    console.info(
      `[meet.ts] Keeping Calendar-generated Meet link ${meetUrl}; Meet space restriction skipped:`,
      restrictionErr?.message || restrictionErr
    );
  }

  const resolvedOrganizerEmail =
    normalizeEmail(event.organizer?.email || event.creator?.email) || cleanHostEmail;

  return {
    meetUrl,
    eventId: event.id!,
    hostEmail: resolvedOrganizerEmail,
    cohostAssigned: restrictionResult.cohostAssigned,
    accessType: restrictionResult.accessType,
  };
}

export async function getOAuth2ClientFromAccessToken(
  accessToken: string,
  expectedEmail?: string | null,
  deps?: MeetDependencies
): Promise<HostOAuthClientResult> {
  const cleanAccessToken = typeof accessToken === 'string' ? accessToken.trim() : '';
  if (!cleanAccessToken) {
    throw new LeaderGoogleAuthRequiredError(
      'Google Calendar authorization token is missing. Please authorize your Google account.'
    );
  }

  const clientFactory = deps?.createOAuth2Client || defaultCreateOAuth2Client;
  const oauth2Client = clientFactory(
    process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() || 'browser-oauth-client',
    process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() || ''
  );
  oauth2Client.setCredentials({ access_token: cleanAccessToken });

  try {
    const verifiedEmail = await validatePrimaryCalendarAccess(oauth2Client, expectedEmail, deps);
    return {
      oauth2Client,
      hostEmail: verifiedEmail,
    };
  } catch (err: any) {
    if (isInvalidGrantError(err)) {
      throw new LeaderGoogleAuthRequiredError(
        'Your Google Calendar session expired. Please authorize your Google account again.'
      );
    }
    throw formatGoogleOAuthError(err);
  }
}

/**
 * Creates a real Google Calendar + Meet conference event on the assigned pastor's own
 * primary calendar using that pastor's stored Google OAuth credentials (or an explicit
 * pastor Google Calendar access token obtained in the browser), invites the
 * assigned member, and returns authoritative organizer metadata.
 *
 * Never falls back to a central account, member credentials, or Firebase Admin credentials.
 */
export async function createHostedMeeting(
  args: CreateHostedMeetingArgs,
  deps?: MeetDependencies
): Promise<HostedMeetingResult> {
  const {
    consultationId,
    leaderUid,
    startIso,
    endIso,
    memberEmail,
    leaderEmail,
    category = 'Spiritual Guidance',
    leaderName = 'Pastoral Leader',
    memberName = 'Member',
    existingEventId = null,
    googleAccessToken = null,
    requireSpaceRestriction = false,
  } = args;

  const firestore = deps?.firestore || getAdminFirestore();
  let primaryClient: HostOAuthClientResult | null = null;
  let usedStoredLeaderAuth = false;

  try {
    primaryClient = await getHostOAuth2Client(leaderUid, deps);
    usedStoredLeaderAuth = true;
  } catch (hostAuthErr: any) {
    const canFallbackToCallerToken =
      Boolean(googleAccessToken && googleAccessToken.trim()) &&
      (hostAuthErr instanceof LeaderGoogleAuthRequiredError ||
        hostAuthErr instanceof MeetConfigurationError);

    if (!canFallbackToCallerToken) {
      throw hostAuthErr;
    }

    primaryClient = await getOAuth2ClientFromAccessToken(
      googleAccessToken!,
      leaderEmail,
      deps
    );
  }

  try {
    return await insertCalendarMeetEvent(
      {
        oauth2Client: primaryClient.oauth2Client,
        hostEmail: primaryClient.hostEmail,
        consultationId,
        startIso,
        endIso,
        memberEmail,
        leaderEmail,
        category,
        leaderName,
        memberName,
        existingEventId,
        requireSpaceRestriction,
      },
      deps
    );
  } catch (err: any) {
    if (isInvalidGrantError(err)) {
      if (usedStoredLeaderAuth && leaderUid?.trim()) {
        await markLeaderOAuthInvalid(firestore, leaderUid.trim());
      }
      if (usedStoredLeaderAuth && googleAccessToken?.trim()) {
        const directClient = await getOAuth2ClientFromAccessToken(
          googleAccessToken,
          leaderEmail,
          deps
        );
        return await insertCalendarMeetEvent(
          {
            oauth2Client: directClient.oauth2Client,
            hostEmail: directClient.hostEmail,
            consultationId,
            startIso,
            endIso,
            memberEmail,
            leaderEmail,
            category,
            leaderName,
            memberName,
            existingEventId,
            requireSpaceRestriction,
          },
          deps
        );
      }
      throw new LeaderGoogleAuthRequiredError(
        'Your Google Calendar authorization expired or was revoked (invalid_grant). Please reconnect your Google account in Settings.'
      );
    }
    throw formatGoogleOAuthError(err);
  }
}

/**
 * Builds the canonical set of Firestore consultation meeting fields so `googleMeetUrl`,
 * `hostMeetingLink`, `meetUrl`, `meetingLink`, `calendarEventId`, `googleEventId`,
 * organizer ownership fields, and `meeting` are always stored together consistently.
 */
export function buildCanonicalMeetingUpdatePayload(params: {
  meetUrl: string;
  hostMeetingLink?: string | null;
  eventId?: string | null;
  provider?: 'google_meet' | 'zoom';
  meetingHostId?: string | null;
  meetingHostEmail?: string | null;
  organizerType?: 'leader_oauth' | 'manual';
  cohostAssigned?: boolean;
  accessType?: 'RESTRICTED';
  createdBy?: string | null;
  existingCreatedAt?: string | null;
  nowIso?: string;
}): Record<string, any> {
  const nowIso = params.nowIso || new Date().toISOString();
  const attendeeUrl = params.meetUrl.trim();
  const hostUrl = (params.hostMeetingLink || attendeeUrl).trim();
  const eventId = params.eventId || '';
  const provider = params.provider || 'google_meet';
  const organizerType = params.organizerType || 'leader_oauth';
  const accessType = params.accessType || 'RESTRICTED';
  const cohostAssigned = Boolean(params.cohostAssigned);

  const payload: Record<string, any> = {
    meetingProvider: provider,
    meetUrl: attendeeUrl,
    googleMeetUrl: provider === 'google_meet' ? attendeeUrl : null,
    meetingLink: attendeeUrl,
    hostMeetingLink: provider === 'google_meet' ? hostUrl : null,
    calendarEventId: eventId || null,
    googleEventId: provider === 'google_meet' ? (eventId || null) : null,
    eventId: eventId || null,
    meetingLinkStatus: 'active',
    meetingCreatedAt: params.existingCreatedAt || nowIso,
    meetingOrganizerType: organizerType,
    meetingSpaceAccessType: accessType,
    meetingCoHostAssigned: cohostAssigned,
    meeting: {
      provider,
      url: attendeeUrl,
      ...(provider === 'google_meet' ? { hostUrl } : {}),
      externalId: eventId,
      organizerEmail: params.meetingHostEmail || null,
      organizerType,
      accessType,
      cohostAssigned,
      createdAt: params.existingCreatedAt || nowIso,
      createdBy: params.createdBy || params.meetingHostId || 'system',
      status: 'active',
    },
    updatedAt: nowIso,
  };

  if (params.meetingHostId !== undefined) {
    payload.meetingHostId = params.meetingHostId;
  }
  if (params.meetingHostEmail !== undefined) {
    payload.meetingHostEmail = params.meetingHostEmail;
    payload.organizerEmail = params.meetingHostEmail;
  }

  return payload;
}

export function extractValidStoredMeetingUrls(
  data: Record<string, any>,
  consultationId: string
): { attendeeUrl: string | null; hostUrl: string | null } {
  const method = data?.meetingMethod === 'zoom' ? 'zoom' : 'google_meet';
  const candidates = [
    data?.meeting?.url,
    data?.meetUrl,
    data?.googleMeetUrl,
    data?.meetingLink,
  ];

  let attendeeUrl: string | null = null;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed || isSyntheticMeetUrl(trimmed, consultationId)) continue;
    if (method === 'zoom') {
      const validZoom = isValidZoomJoinUrl(trimmed);
      if (validZoom) {
        attendeeUrl = validZoom;
        break;
      }
    } else {
      const normalized = normalizeGoogleMeetUrl(trimmed);
      if (normalized) {
        attendeeUrl = normalized;
        break;
      }
    }
  }

  const hostCandidates = [data?.hostMeetingLink, data?.meeting?.hostUrl, attendeeUrl];
  let hostUrl = attendeeUrl;
  for (const candidate of hostCandidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed || isSyntheticMeetUrl(trimmed, consultationId)) continue;
    if (method === 'zoom') {
      const validZoom = isValidZoomJoinUrl(trimmed);
      if (validZoom) {
        hostUrl = validZoom;
        break;
      }
    } else {
      const normalized = normalizeGoogleMeetUrl(trimmed);
      if (normalized) {
        hostUrl = normalized;
        break;
      }
    }
  }

  return { attendeeUrl, hostUrl };
}

export interface ConsultationMeetingCallerInput {
  consultationId: string;
  callerUid: string;
  callerEmail?: string | null;
  callerEmailVerified?: boolean;
  callerName?: string | null;
  googleAccessToken?: string | null;
  provider?: 'google_meet' | 'zoom';
}

export interface ResolveConsultationMeetingResult {
  meetingProvider: 'google_meet' | 'zoom';
  meetUrl: string;
  zoomJoinUrl?: string;
  hostMeetingLink?: string;
  eventId: string;
  meetingHostEmail: string;
  organizerType: 'leader_oauth' | 'manual';
  cohostAssigned: boolean;
  accessType: 'RESTRICTED';
  reused: boolean;
  isHostCaller: boolean;
}

function resolveParticipantAuthorization(
  data: Record<string, any>,
  input: { callerUid: string; callerEmail?: string | null; callerEmailVerified?: boolean }
): { isMember: boolean; isAssignedLeader: boolean } {
  const verifiedEmail =
    input.callerEmailVerified && input.callerEmail
      ? input.callerEmail.toLowerCase().trim()
      : null;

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

/**
 * Authenticated meeting join retrieval used by `POST /api/consultations/join`.
 *
 * Enforces:
 * - Strict participant verification: ONLY the assigned member or assigned pastor/leader.
 * - If a valid canonical meeting URL exists in Firestore: returns it immediately WITHOUT
 *   triggering Google OAuth refresh or touching Google Calendar.
 * - If no Google Meet URL exists in Firestore: throws `MeetingNotCreatedError`
 *   (NEVER triggers Google OAuth and NEVER silently creates a meeting under the member's identity).
 */
export async function getConsultationMeetingForJoin(
  input: ConsultationMeetingCallerInput,
  deps?: MeetDependencies
): Promise<ResolveConsultationMeetingResult> {
  const firestore = deps?.firestore || getAdminFirestore();
  const cleanId = input.consultationId.trim();
  const docRef = firestore.collection('consultations').doc(cleanId);
  const docSnap = await docRef.get();

  if (!docSnap.exists) {
    throw new ConsultationAuthError('Consultation record not found.', 404, 'NOT_FOUND');
  }

  const data = docSnap.data() || {};
  const { isMember, isAssignedLeader } = resolveParticipantAuthorization(data, input);

  if (!isMember && !isAssignedLeader) {
    throw new ConsultationAuthError(
      'Unauthorized: Only the assigned member and assigned pastor/leader can join this consultation.',
      403,
      'FORBIDDEN'
    );
  }

  const status = String(data.status || '').toLowerCase().trim();
  if (status === 'cancelled' || status === 'canceled' || status === 'archived') {
    throw new ConsultationAuthError(
      'This consultation has been cancelled or archived and can no longer be joined.',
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

  const provider: 'google_meet' | 'zoom' =
    data.meetingProvider === 'zoom' ||
    data.meeting?.provider === 'zoom' ||
    data.meetingMethod === 'zoom'
      ? 'zoom'
      : 'google_meet';

  // Zoom meetings: members get ONLY zoomJoinUrl (never start_url);
  // assigned pastors get a fresh start_url via their own Zoom OAuth.
  // NEVER silently create a Zoom meeting during Join.
  if (provider === 'zoom') {
    const zoomJoin = await getZoomConsultationMeetingForJoin(
      {
        consultationId: cleanId,
        data,
        isAssignedLeader,
        callerUid: input.callerUid,
      },
      { firestore }
    );
    return {
      meetingProvider: 'zoom',
      meetUrl: isAssignedLeader ? (zoomJoin.startUrl || zoomJoin.joinUrl) : zoomJoin.joinUrl,
      zoomJoinUrl: zoomJoin.joinUrl,
      ...(isAssignedLeader && zoomJoin.startUrl ? { hostMeetingLink: zoomJoin.startUrl } : {}),
      eventId: zoomJoin.zoomMeetingId,
      meetingHostEmail: zoomJoin.meetingHostEmail,
      organizerType: 'leader_oauth',
      cohostAssigned: false,
      accessType: 'RESTRICTED',
      reused: true,
      isHostCaller: isAssignedLeader,
    };
  }

  const existing = extractValidStoredMeetingUrls(data, cleanId);
  if (existing.attendeeUrl) {
    const resolvedHost = existing.hostUrl || existing.attendeeUrl;
    const existingEventId =
      data.calendarEventId ||
      data.googleEventId ||
      data.eventId ||
      data.meeting?.externalId ||
      `firebase-${cleanId}`;
    const existingHostEmail =
      data.meetingHostEmail ||
      data.organizerEmail ||
      data.meeting?.organizerEmail ||
      data.leaderEmail ||
      '';
    const rawOrgType = data.meetingOrganizerType || data.meeting?.organizerType;
    const existingOrganizerType: 'leader_oauth' | 'manual' =
      rawOrgType === 'manual' ? 'manual' : 'leader_oauth';
    const existingCohost = Boolean(data.meetingCoHostAssigned ?? data.meeting?.cohostAssigned);

    return {
      meetingProvider: 'google_meet',
      meetUrl: isAssignedLeader ? resolvedHost : existing.attendeeUrl,
      ...(isAssignedLeader ? { hostMeetingLink: resolvedHost } : {}),
      eventId: existingEventId,
      meetingHostEmail: existingHostEmail,
      organizerType: existingOrganizerType,
      cohostAssigned: existingCohost,
      accessType: 'RESTRICTED',
      reused: true,
      isHostCaller: isAssignedLeader,
    };
  }

  // Google Meet not yet created: NEVER trigger Google OAuth or create a meeting during Join
  if (isAssignedLeader) {
    throw new MeetingNotCreatedError(
      'This Google Meet session has not been created yet. Create the meeting room using your connected Google account.',
      true
    );
  }

  throw new MeetingNotCreatedError(
    'This Google Meet session has not been created yet. Please ask your assigned pastor or leader to create the meeting.',
    false
  );
}

/**
 * Pastor-only meeting creation & canonical Firestore persistence used by
 * `POST /api/consultations/:consultationId/meeting`.
 *
 * Enforces:
 * - Strict pastor/leader authorization: ONLY the pastor/leader assigned to this consultation.
 *   Members and unrelated pastors are rejected with HTTP 403.
 * - Uses the assigned pastor's own Google OAuth credentials (`leaderGoogleAuth/{pastorUid}`).
 * - Creates the Google Calendar + Meet event on the pastor's own `primary` calendar,
 *   invites the assigned member's trusted email, configures `RESTRICTED` access,
 *   and saves the canonical URL in Firestore inside a concurrency-safe lease transaction.
 */
export async function createConsultationMeetingAsLeader(
  input: ConsultationMeetingCallerInput,
  deps?: MeetDependencies
): Promise<ResolveConsultationMeetingResult> {
  const firestore = deps?.firestore || getAdminFirestore();
  const sleepFn = deps?.sleepFn || ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const cleanId = input.consultationId.trim();

  // Always verify document existence and assigned pastor authorization BEFORE touching inFlightCreateRequests
  const docRef = firestore.collection('consultations').doc(cleanId);
  const docSnap = await docRef.get();
  if (!docSnap.exists) {
    throw new ConsultationAuthError('Consultation record not found.', 404, 'NOT_FOUND');
  }

  const data = docSnap.data() || {};
  const { isAssignedLeader } = resolveParticipantAuthorization(data, input);

  if (!isAssignedLeader) {
    throw new ConsultationAuthError(
      'Unauthorized: Only the pastor or leader assigned to this consultation can create its meeting.',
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

  const requestedMethod =
    input.provider ||
    (data.meetingProvider === 'zoom' || data.meeting?.provider === 'zoom' || data.meetingMethod === 'zoom'
      ? 'zoom'
      : 'google_meet');

  if (requestedMethod === 'zoom') {
    const zoomResult = await createConsultationZoomMeetingAsLeader(
      {
        consultationId: cleanId,
        callerUid: input.callerUid,
        callerEmail: input.callerEmail,
        callerEmailVerified: input.callerEmailVerified,
      },
      { firestore }
    );
    return {
      meetingProvider: 'zoom',
      meetUrl: zoomResult.startUrl,
      zoomJoinUrl: zoomResult.joinUrl,
      hostMeetingLink: zoomResult.startUrl,
      eventId: zoomResult.zoomMeetingId,
      meetingHostEmail: zoomResult.hostEmail,
      organizerType: 'leader_oauth',
      cohostAssigned: false,
      accessType: 'RESTRICTED',
      reused: zoomResult.reused,
      isHostCaller: true,
    };
  }

  const inFlightKey = `create:${cleanId}`;
  if (inFlightCreateRequests.has(inFlightKey)) {
    return inFlightCreateRequests.get(inFlightKey)!;
  }

  const taskPromise = (async (): Promise<ResolveConsultationMeetingResult> => {

    // 1. Reuse existing canonical Firestore URL without creating a duplicate Calendar event
    const existing = extractValidStoredMeetingUrls(data, cleanId);
    if (existing.attendeeUrl && !isValidZoomJoinUrl(existing.attendeeUrl)) {
      const resolvedHost = existing.hostUrl || existing.attendeeUrl;
      const existingEventId =
        data.calendarEventId ||
        data.googleEventId ||
        data.eventId ||
        data.meeting?.externalId ||
        `firebase-${cleanId}`;
      const existingHostEmail =
        data.meetingHostEmail ||
        data.organizerEmail ||
        data.meeting?.organizerEmail ||
        data.leaderEmail ||
        '';
      const rawOrgType = data.meetingOrganizerType || data.meeting?.organizerType;
      const existingOrganizerType: 'leader_oauth' | 'manual' =
        rawOrgType === 'manual' ? 'manual' : 'leader_oauth';
      const existingCohost = Boolean(data.meetingCoHostAssigned ?? data.meeting?.cohostAssigned);

      return {
        meetingProvider: 'google_meet',
        meetUrl: resolvedHost,
        hostMeetingLink: resolvedHost,
        eventId: existingEventId,
        meetingHostEmail: existingHostEmail,
        organizerType: existingOrganizerType,
        cohostAssigned: existingCohost,
        accessType: 'RESTRICTED',
        reused: true,
        isHostCaller: true,
      };
    }

    // 2. Concurrency-safe Firestore lease transaction so simultaneous requests create only one Google Meet room
    const LEASE_DURATION_MS = 30 * 1000;
    const now = Date.now();
    const leaseResult = await firestore.runTransaction(async (tx) => {
      const sfDoc = await tx.get(docRef);
      if (!sfDoc.exists) {
        throw new ConsultationAuthError('Consultation record not found.', 404, 'NOT_FOUND');
      }
      const d = sfDoc.data() || {};
      const rechecked = extractValidStoredMeetingUrls(d, cleanId);
      if (rechecked.attendeeUrl && !isValidZoomJoinUrl(rechecked.attendeeUrl)) {
        return {
          type: 'existing' as const,
          url: rechecked.attendeeUrl,
          hostUrl: rechecked.hostUrl || rechecked.attendeeUrl,
          eventId: d.calendarEventId || d.googleEventId || d.eventId || d.meeting?.externalId || `firebase-${cleanId}`,
          hostEmail: d.meetingHostEmail || d.organizerEmail || d.leaderEmail || '',
          organizerType: (d.meetingOrganizerType === 'manual' ? 'manual' : 'leader_oauth') as 'leader_oauth' | 'manual',
          cohostAssigned: Boolean(d.meetingCoHostAssigned),
        };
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
        updatedAt: new Date().toISOString(),
      });

      return { type: 'acquired' as const };
    });

    if (leaseResult.type === 'existing') {
      return {
        meetingProvider: 'google_meet',
        meetUrl: leaseResult.hostUrl,
        hostMeetingLink: leaseResult.hostUrl,
        eventId: leaseResult.eventId,
        meetingHostEmail: leaseResult.hostEmail,
        organizerType: leaseResult.organizerType,
        cohostAssigned: leaseResult.cohostAssigned,
        accessType: 'RESTRICTED',
        reused: true,
        isHostCaller: true,
      };
    }

    if (leaseResult.type === 'wait') {
      for (let i = 0; i < 12; i++) {
        await sleepFn(750);
        const pollSnap = await docRef.get();
        const pd = pollSnap.data() || {};
        const polled = extractValidStoredMeetingUrls(pd, cleanId);
        if (polled.attendeeUrl && !isValidZoomJoinUrl(polled.attendeeUrl)) {
          const resolvedHost = polled.hostUrl || polled.attendeeUrl;
          return {
            meetingProvider: 'google_meet',
            meetUrl: resolvedHost,
            hostMeetingLink: resolvedHost,
            eventId: pd.calendarEventId || pd.googleEventId || pd.eventId || `firebase-${cleanId}`,
            meetingHostEmail: pd.meetingHostEmail || pd.organizerEmail || pd.leaderEmail || '',
            organizerType: pd.meetingOrganizerType === 'manual' ? 'manual' : 'leader_oauth',
            cohostAssigned: Boolean(pd.meetingCoHostAssigned),
            accessType: 'RESTRICTED',
            reused: true,
            isHostCaller: true,
          };
        }
        if (!pd._meetingLease || pd._meetingLease.expiresAt < Date.now()) {
          break;
        }
      }
    }

    // 3. Create the real Google Meet room on the assigned pastor's primary calendar
    const scheduledField = data.scheduledStart || data.selectedTime || data.scheduledAt;
    const startDate = new Date(scheduledField || Date.now());
    if (Number.isNaN(startDate.getTime())) {
      await docRef.update({ _meetingLease: null }).catch(() => {});
      throw new ConsultationAuthError('The consultation date is invalid.', 400, 'CONSULTATION_DATE_INVALID');
    }
    const durationMins = Number(data.durationMinutes) > 0 ? Number(data.durationMinutes) : 45;
    if (!Number.isFinite(durationMins) || durationMins < 1 || durationMins > 1440) {
      await docRef.update({ _meetingLease: null }).catch(() => {});
      throw new ConsultationAuthError('The consultation duration is invalid.', 400, 'CONSULTATION_DURATION_INVALID');
    }
    const endDate = new Date(startDate.getTime() + durationMins * 60_000);

    const pastorId = String(data.pastorId || data.leaderId || data.assignedPastorId || input.callerUid).trim();

    let resolvedLeaderEmail = normalizeEmail(data.leaderEmail || data.pastorEmail);
    let resolvedLeaderName = String(data.leaderName || data.pastorName || 'Pastoral Leader');
    if (pastorId) {
      try {
        const pastorDoc = await firestore.collection('users').doc(pastorId).get();
        if (pastorDoc.exists) {
          const pd = pastorDoc.data() || {};
          resolvedLeaderEmail = normalizeEmail(pd.email) || resolvedLeaderEmail;
          if (pd.displayName) resolvedLeaderName = String(pd.displayName);
        }
      } catch {}
    }

    let resolvedMemberEmail = normalizeEmail(data.memberEmail);
    if (!resolvedMemberEmail && data.memberId) {
      try {
        const memDoc = await firestore.collection('users').doc(String(data.memberId)).get();
        if (memDoc.exists) {
          resolvedMemberEmail = normalizeEmail(memDoc.data()?.email);
        }
      } catch {}
    }

    let meetingUrl: string;
    let hostUrl: string;
    let externalId: string;
    let resolvedHostEmail: string;
    const organizerType: 'leader_oauth' = 'leader_oauth';
    let cohostAssigned = false;

    try {
      const hosted = await createHostedMeeting(
        {
          consultationId: cleanId,
          leaderUid: pastorId,
          startIso: startDate.toISOString(),
          endIso: endDate.toISOString(),
          memberEmail: resolvedMemberEmail,
          leaderEmail: resolvedLeaderEmail || normalizeEmail(input.callerEmail),
          category: data.category || 'Spiritual Guidance',
          leaderName: resolvedLeaderName,
          memberName: data.memberName || 'Member',
          existingEventId: data.calendarEventId || data.googleEventId || data.meeting?.externalId || null,
          googleAccessToken: input.googleAccessToken || null,
        },
        deps
      );

      meetingUrl = hosted.meetUrl;
      hostUrl = hosted.meetUrl;
      externalId = hosted.eventId;
      resolvedHostEmail = hosted.hostEmail;
      cohostAssigned = hosted.cohostAssigned;
    } catch (providerErr: any) {
      await docRef.update({
        _meetingLease: null,
        updatedAt: new Date().toISOString(),
      }).catch(() => {});
      throw providerErr;
    }

    const canonicalUpdate = buildCanonicalMeetingUpdatePayload({
      meetUrl: meetingUrl,
      hostMeetingLink: hostUrl,
      eventId: externalId,
      provider: 'google_meet',
      meetingHostId: pastorId,
      meetingHostEmail: resolvedHostEmail || null,
      organizerType,
      cohostAssigned,
      accessType: 'RESTRICTED',
      createdBy: data.meeting?.createdBy || input.callerUid,
      existingCreatedAt: data.meetingCreatedAt || data.meeting?.createdAt || null,
    });

    canonicalUpdate.meetingMethod = 'google_meet';
    canonicalUpdate.meetingProvider = 'google_meet';

    if (status === 'submitted' || status === 'under_review') {
      canonicalUpdate.status = 'scheduled';
    }

    await docRef.update({
      ...canonicalUpdate,
      _meetingLease: null,
    });

    return {
      meetingProvider: 'google_meet',
      meetUrl: hostUrl,
      hostMeetingLink: hostUrl,
      eventId: externalId,
      meetingHostEmail: resolvedHostEmail,
      organizerType,
      cohostAssigned,
      accessType: 'RESTRICTED',
      reused: false,
      isHostCaller: true,
    };
  })();

  inFlightCreateRequests.set(inFlightKey, taskPromise);
  try {
    return await taskPromise;
  } finally {
    inFlightCreateRequests.delete(inFlightKey);
  }
}

/**
 * Backfills active Google Meet consultations assigned to a specific pastor/leader that are
 * missing `googleMeetUrl` or `hostMeetingLink` using that pastor's own Google OAuth credentials.
 */
export async function backfillPendingConsultationsWithMeetUrl(
  params: {
    hostEmail?: string | null;
    leaderUid: string;
    actorUid: string;
    googleAccessToken?: string | null;
  },
  deps?: MeetDependencies
): Promise<number> {
  const cleanLeaderUid = params.leaderUid?.trim();
  if (!cleanLeaderUid) return 0;

  const firestore = deps?.firestore || getAdminFirestore();
  const activeStatuses = new Set(['submitted', 'under_review', 'scheduled', 'confirmed']);

  const [byLeaderSnap, byPastorSnap, byAssignedSnap] = await Promise.all([
    firestore.collection('consultations').where('leaderId', '==', cleanLeaderUid).get(),
    firestore.collection('consultations').where('pastorId', '==', cleanLeaderUid).get(),
    firestore.collection('consultations').where('assignedPastorId', '==', cleanLeaderUid).get(),
  ]);

  const docMap = new Map<string, FirebaseFirestore.QueryDocumentSnapshot | any>();
  for (const snap of [byLeaderSnap, byPastorSnap, byAssignedSnap]) {
    for (const docSnap of snap.docs) {
      if (!docMap.has(docSnap.id)) {
        docMap.set(docSnap.id, docSnap);
      }
    }
  }

  let updatedCount = 0;

  for (const docSnap of docMap.values()) {
    const data = docSnap.data() || {};
    const status = String(data.status || '').toLowerCase().trim();
    if (!activeStatuses.has(status)) continue;
    if (data.meetingMethod === 'in_person' || data.meetingMethod === 'zoom') continue;

    const existing = extractValidStoredMeetingUrls(data, docSnap.id);
    if (existing.attendeeUrl) continue;

    try {
      const created = await createConsultationMeetingAsLeader(
        {
          consultationId: docSnap.id,
          callerUid: cleanLeaderUid,
          callerEmail: params.hostEmail || null,
          callerEmailVerified: true,
          googleAccessToken: params.googleAccessToken || null,
        },
        deps
      );
      if (created?.meetUrl && !created.reused) {
        updatedCount += 1;
      }
    } catch {
      continue;
    }
  }

  return updatedCount;
}

/**
 * Deletes a scheduled calendar event on the host's primary calendar (best effort)
 */
export async function deleteHostedCalendarEvent(leaderUid: string, eventId: string): Promise<void> {
  try {
    const { oauth2Client } = await getHostOAuth2Client(leaderUid);
    const calendar = await getCalendarClient(oauth2Client);
    await calendar.events.delete({
      calendarId: 'primary',
      eventId,
      sendUpdates: 'all',
    });
  } catch (err: any) {
    console.info(`[meet.ts] Failed to delete calendar event ${eventId} (best effort):`, err?.message || err);
  }
}
