import { getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  inMemoryPersistence,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  signInWithRedirect,
  signOut as firebaseSignOut,
  User,
} from 'firebase/auth';

import {
  doc,
  getDoc,
  setDoc,
} from 'firebase/firestore';

import {
  auth,
  db,
  firebaseConfig,
  UserProfile,
  UserRole,
} from './firebase';

export interface ConsultationMeetingResponse {
  meetUrl: string;
  hostMeetingLink?: string;
  eventId: string;
  meetingHostEmail: string;
  reused: boolean;
  role?: 'host' | 'participant';
  meetingProvider?: 'google_meet' | 'zoom';
  zoomJoinUrl?: string;
}

/* -------------------------------------------------------
   In-Memory Google Calendar OAuth Access Token Cache
   (Never stored in localStorage or sessionStorage; cleared on sign-out)
------------------------------------------------------- */

let cachedCalendarAccessToken: string | null = null;
let cachedCalendarAccessTokenExpiresAt = 0;
let cachedCalendarEmail: string | null = null;
let calendarAuthListenerInitialized = false;

function ensureCalendarAuthCleanupListener(): void {
  if (calendarAuthListenerInitialized || typeof window === 'undefined') return;
  calendarAuthListenerInitialized = true;
  onAuthStateChanged(auth, (currentUser) => {
    if (!currentUser) {
      clearCachedGoogleCalendarToken();
    }
  });
}

export function clearCachedGoogleCalendarToken(): void {
  cachedCalendarAccessToken = null;
  cachedCalendarAccessTokenExpiresAt = 0;
  cachedCalendarEmail = null;
}

export function getCachedGoogleCalendarToken(): string | null {
  ensureCalendarAuthCleanupListener();
  if (!cachedCalendarAccessToken) return null;
  if (Date.now() >= cachedCalendarAccessTokenExpiresAt) {
    clearCachedGoogleCalendarToken();
    return null;
  }
  return cachedCalendarAccessToken;
}

export function hasCachedGoogleCalendarToken(): boolean {
  return Boolean(getCachedGoogleCalendarToken());
}

export function getCachedGoogleCalendarEmail(): string | null {
  return getCachedGoogleCalendarToken() ? cachedCalendarEmail : null;
}

function getIsolatedCalendarOAuthAuth() {
  const existing = getApps().find((a) => a.name === 'dlbc-google-calendar-oauth');
  const oauthApp = existing || initializeApp(firebaseConfig, 'dlbc-google-calendar-oauth');
  return getAuth(oauthApp);
}

/**
 * Obtains a Google Calendar OAuth access token directly via Firebase Auth Google popup
 * inside an isolated in-memory auth instance so it never replaces the pastor's primary session
 * and works across dynamic preview URLs, localhost, and production without redirect URI mismatch.
 */
export async function authorizePastorGoogleCalendarPopup(loginHint?: string): Promise<string> {
  ensureCalendarAuthCleanupListener();
  const oauthAuth = getIsolatedCalendarOAuthAuth();
  await setPersistence(oauthAuth, inMemoryPersistence).catch(() => {});

  const provider = new GoogleAuthProvider();
  provider.addScope('https://www.googleapis.com/auth/calendar.events');

  const cleanHint = (loginHint || auth.currentUser?.email || '').trim();
  provider.setCustomParameters({
    prompt: 'consent',
    ...(cleanHint ? { login_hint: cleanHint } : {}),
  });

  try {
    const result = await signInWithPopup(oauthAuth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    const accessToken = credential?.accessToken;

    if (!accessToken) {
      throw new Error('Google did not return a Calendar access token. Please try authorizing again.');
    }

    cachedCalendarAccessToken = accessToken;
    cachedCalendarAccessTokenExpiresAt = Date.now() + 50 * 60 * 1000;
    cachedCalendarEmail = result.user?.email || cleanHint || null;

    return accessToken;
  } catch (err: any) {
    if (err?.code === 'auth/popup-closed-by-user' || err?.code === 'auth/cancelled-popup-request') {
      throw new Error('Google Calendar authorization was cancelled before completing.');
    }
    if (err?.code === 'auth/popup-blocked') {
      throw new Error('Your browser blocked the Google Calendar authorization popup. Please allow popups for this site and try again.');
    }
    if (err?.code === 'auth/unauthorized-domain') {
      throw new Error('This domain is not yet authorized in Firebase Authentication settings for Google Calendar popup.');
    }
    throw err;
  } finally {
    await firebaseSignOut(oauthAuth).catch(() => {});
  }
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

/**
 * Called by an approved pastor or leader from their account settings or prompt.
 *
 * Uses server-side Google OAuth when configured on a stable domain, and seamlessly
 * authorizes via Google Calendar popup when server OAuth is unconfigured or running
 * on an ephemeral preview domain.
 */
export async function connectPastorGoogleCalendar(loginHint?: string): Promise<'redirect' | 'popup'> {
  const headers = await getFirebaseHeaders();
  const isEphemeralPreview =
    typeof window !== 'undefined' && window.location.hostname.endsWith('.run.app');

  if (!isEphemeralPreview) {
    const response = await fetch('/api/google/oauth/start', {
      method: 'POST',
      headers,
    });

    const data = await response.json().catch(() => ({}));

    if (response.ok && data.authorizationUrl) {
      window.location.assign(data.authorizationUrl);
      return 'redirect';
    }

    // If explicitly forbidden (not a pastor/leader), surface that error directly
    if (response.status === 403) {
      throw new Error(data.message || 'Only an approved pastor or leader can connect a calendar.');
    }
  }

  // Fallback / Preview-safe path: browser popup Google Calendar authorization + backfill
  const token = await authorizePastorGoogleCalendarPopup(loginHint);
  await provisionPendingConsultations(token).catch(() => ({ success: true, updatedConsultationsCount: 0 }));
  return 'popup';
}

/**
 * Checks if the current leader/pastor has connected their individual Google Calendar
 * (either via server-stored refresh token or an active in-memory browser Calendar token).
 */
export async function getPastorGoogleCalendarStatus(): Promise<{
  connected: boolean;
  expired?: boolean;
  email?: string | null;
  connectedAt?: string | null;
  oauthConfigured?: boolean;
}> {
  const cachedToken = getCachedGoogleCalendarToken();
  try {
    const headers = await getFirebaseHeaders();
    const response = await fetch('/api/google/oauth/status', {
      method: 'GET',
      headers,
    });
    if (!response.ok) {
      return {
        connected: Boolean(cachedToken),
        email: cachedToken ? cachedCalendarEmail : null,
      };
    }
    const data = await response.json();
    const serverConnected = Boolean(data.connected);
    return {
      connected: serverConnected || Boolean(cachedToken),
      expired: !cachedToken && Boolean(data.expired),
      email: data.email || (cachedToken ? cachedCalendarEmail : null),
      connectedAt: data.connectedAt || null,
      oauthConfigured: Boolean(data.oauthConfigured),
    };
  } catch {
    return {
      connected: Boolean(cachedToken),
      email: cachedToken ? cachedCalendarEmail : null,
    };
  }
}

/**
 * Pastor-only: creates the Google Calendar + Meet event on the assigned pastor's
 * primary calendar via their stored Google OAuth credentials (or interactive browser
 * Google Calendar authorization) and saves it in Firestore.
 * Repeated calls return the saved canonical URL without duplicating events.
 */
export async function createConsultationMeeting(
  consultationId: string,
  options?: { allowInteractiveAuth?: boolean; loginHint?: string }
): Promise<ConsultationMeetingResponse> {
  if (!consultationId?.trim()) {
    throw new Error('Consultation ID is required.');
  }

  const sendCreateRequest = async (googleAccessToken?: string | null) => {
    const headers = await getFirebaseHeaders();
    const response = await fetch(
      `/api/consultations/${encodeURIComponent(consultationId)}/meeting`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(googleAccessToken ? { googleAccessToken } : {}),
      }
    );
    const data = await response.json().catch(() => ({}));
    return { response, data };
  };

  let { response, data } = await sendCreateRequest(getCachedGoogleCalendarToken());

  const needsGoogleAuth =
    !response.ok &&
    response.status === 422 &&
    (data?.code === 'LEADER_GOOGLE_AUTH_REQUIRED' || data?.code === 'MEET_CONFIGURATION_ERROR');

  if (needsGoogleAuth && options?.allowInteractiveAuth !== false) {
    clearCachedGoogleCalendarToken();
    const freshToken = await authorizePastorGoogleCalendarPopup(options?.loginHint);
    ({ response, data } = await sendCreateRequest(freshToken));
    if (response.ok) {
      // Quietly backfill any other pending sessions in the same pastor queue
      void provisionPendingConsultations(freshToken).catch(() => {});
    }
  }

  if (!response.ok) {
    const err: any = new Error(
      data.error || data.message || 'Unable to create the consultation meeting.'
    );
    err.status = response.status;
    err.code = data.code;
    throw err;
  }

  let parsedUrl: URL;

  try {
    parsedUrl = new URL(data.meetUrl);
  } catch {
    throw new Error('The server returned an invalid meeting URL.');
  }

  if (
    parsedUrl.protocol !== 'https:' ||
    parsedUrl.hostname !== 'meet.google.com' ||
    parsedUrl.pathname === '/new' ||
    typeof data.eventId !== 'string' ||
    !data.eventId
  ) {
    throw new Error('A valid consultation meeting was not returned.');
  }

  return {
    meetUrl: data.meetUrl,
    hostMeetingLink: data.hostMeetingLink || data.meetUrl,
    eventId: data.eventId,
    meetingHostEmail: data.meetingHostEmail || '',
    reused: Boolean(data.reused),
  };
}

/**
 * Pastor-only: confirms a consultation and generates its Google Meet link via the Google Calendar API,
 * seamlessly prompting for Google Calendar authorization in the browser if needed.
 */
export async function confirmConsultationMeeting(
  consultationId: string,
  options?: {
    allowInteractiveAuth?: boolean;
    loginHint?: string;
    meetingProvider?: 'google_meet' | 'zoom';
  }
): Promise<any> {
  if (!consultationId?.trim()) {
    throw new Error('Consultation ID is required.');
  }

  const chosenProvider = options?.meetingProvider;

  const sendConfirm = async (googleAccessToken?: string | null) => {
    const headers = await getFirebaseHeaders();
    const res = await fetch('/api/consultations/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        consultationId: consultationId.trim(),
        ...(chosenProvider ? { meetingProvider: chosenProvider } : {}),
        ...(googleAccessToken && chosenProvider !== 'zoom' ? { googleAccessToken } : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  };

  let { res, data } = await sendConfirm(
    chosenProvider === 'zoom' ? null : getCachedGoogleCalendarToken()
  );

  const needsGoogleAuth =
    chosenProvider !== 'zoom' &&
    !res.ok &&
    res.status === 422 &&
    (data?.code === 'LEADER_GOOGLE_AUTH_REQUIRED' ||
      data?.code === 'MEET_LINK_REQUIRED' ||
      data?.code === 'MEET_CONFIGURATION_ERROR');

  if (needsGoogleAuth && options?.allowInteractiveAuth !== false) {
    clearCachedGoogleCalendarToken();
    const freshToken = await authorizePastorGoogleCalendarPopup(options?.loginHint);
    ({ res, data } = await sendConfirm(freshToken));
  }

  if (!res.ok) {
    const err: any = new Error(data?.error || data?.message || 'Failed to confirm consultation.');
    err.status = res.status;
    err.code = data?.code;
    err.provider = chosenProvider;
    throw err;
  }

  return data;
}

/**
 * Retrieves an existing consultation meeting URL for an authorized participant
 * (assigned member or assigned pastor/leader) WITHOUT triggering Google OAuth
 * or creating a Google Calendar event.
 */
export async function joinConsultationMeeting(
  consultationId: string,
  options?: { navigate?: boolean }
): Promise<ConsultationMeetingResponse> {
  if (!consultationId?.trim()) {
    throw new Error('Consultation ID is required.');
  }

  const headers = await getFirebaseHeaders();

  const response = await fetch('/api/consultations/join', {
    method: 'POST',
    headers,
    body: JSON.stringify({ consultationId: consultationId.trim() }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || !data?.meetUrl) {
    const err: any = new Error(
      data.error || data.message || 'Unable to join the consultation meeting.'
    );
    err.status = response.status;
    err.code = data.code;
    err.canCreateMeeting = Boolean(data.canCreateMeeting);
    err.meetingProvider = data.meetingProvider;
    throw err;
  }

  const meeting: ConsultationMeetingResponse = {
    meetUrl: String(data.meetUrl).trim(),
    hostMeetingLink: data.hostMeetingLink ? String(data.hostMeetingLink).trim() : undefined,
    eventId: String(data.eventId || ''),
    meetingHostEmail: String(data.meetingHostEmail || ''),
    reused: Boolean(data.reused),
    role: data.role === 'host' ? 'host' : 'participant',
    meetingProvider: data.meetingProvider === 'zoom' ? 'zoom' : 'google_meet',
    zoomJoinUrl: data.zoomJoinUrl ? String(data.zoomJoinUrl).trim() : undefined,
  };

  if (options?.navigate) {
    window.location.assign(meeting.meetUrl);
  }

  return meeting;
}

/* -------------------------------------------------------
   Firebase Authentication (Sign-in / Sign-out)
   Kept separate from Google Calendar authorization
------------------------------------------------------- */

export const PENDING_GOOGLE_ROLE_KEY = 'dlbc_pending_google_role';

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
  prompt: 'select_account',
});

export function isMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(
    navigator.userAgent
  );
}

export function formatFirebaseAuthError(err: any): string {
  const code = err?.code || '';
  switch (code) {
    case 'auth/popup-closed-by-user':
      return 'Google sign-in was cancelled because the pop-up window was closed before finishing. Please try again.';
    case 'auth/cancelled-popup-request':
      return 'Sign-in was interrupted by another request. Please try signing in again.';
    case 'auth/popup-blocked':
      return 'Your browser blocked the sign-in pop-up. Redirecting you to Google Sign-In...';
    case 'auth/unauthorized-domain':
      return 'This domain is not yet authorized for Google Sign-In in Firebase Authentication settings.';
    case 'auth/account-exists-with-different-credential':
      return 'An account already exists with this email using a different sign-in method. Please sign in with email and password.';
    case 'auth/network-request-failed':
      return 'Network connection error while contacting Google. Please check your internet connection and try again.';
    case 'auth/user-disabled':
      return 'This account has been disabled. Please contact pastoral administration for assistance.';
    default:
      return 'Unable to complete Google Sign-In right now. Please try again or use email sign-in.';
  }
}

export async function ensureGoogleUserProfile(
  firebaseUser: User,
  desiredRole: UserRole = 'member'
): Promise<UserProfile> {
  const cleanEmail = firebaseUser.email?.toLowerCase().trim() || '';

  if (!cleanEmail) {
    throw new Error('Your Google account has no email address.');
  }

  let effectiveDesiredRole = desiredRole;
  if (typeof window !== 'undefined') {
    const storedRole = sessionStorage.getItem(PENDING_GOOGLE_ROLE_KEY) as UserRole | null;
    if (storedRole) {
      effectiveDesiredRole = storedRole;
      sessionStorage.removeItem(PENDING_GOOGLE_ROLE_KEY);
    }
  }

  const uid = firebaseUser.uid;
  const userDocRef = doc(db, 'users', uid);
  const userDoc = await getDoc(userDocRef);

  if (userDoc.exists()) {
    return userDoc.data() as UserProfile;
  }

  const isSpecialRoleRequested =
    effectiveDesiredRole === 'leader' || effectiveDesiredRole === 'pastor';

  const profile: UserProfile = {
    uid,
    displayName:
      firebaseUser.displayName || cleanEmail.split('@')[0] || 'Member',
    email: cleanEmail,
    role: 'member',
    ...(isSpecialRoleRequested
      ? { requestedRole: effectiveDesiredRole, pendingRoleApproval: true }
      : {}),
    photoURL: firebaseUser.photoURL || undefined,
    memberSince: new Date().toISOString(),
  };

  await setDoc(userDocRef, profile);
  return profile;
}

export type GoogleSignInResult =
  | { redirecting: true; user?: undefined; profile?: undefined; accessToken?: undefined }
  | { redirecting?: false; user: User; profile: UserProfile; accessToken: string };

export async function signInWithGoogle(
  desiredRole: UserRole = 'member'
): Promise<GoogleSignInResult> {
  // Persist desired role synchronously before popup/redirect in case redirect reloads page
  if (typeof window !== 'undefined') {
    if (desiredRole === 'leader' || desiredRole === 'pastor') {
      sessionStorage.setItem(PENDING_GOOGLE_ROLE_KEY, desiredRole);
    } else {
      sessionStorage.removeItem(PENDING_GOOGLE_ROLE_KEY);
    }
  }

  // On mobile browsers, go straight to redirect without async calls beforehand
  if (isMobileBrowser()) {
    await signInWithRedirect(auth, googleProvider);
    return { redirecting: true };
  }

  let result;
  try {
    // Invoke signInWithPopup immediately as the first async call in the click handler
    result = await signInWithPopup(auth, googleProvider);
  } catch (err: any) {
    if (
      err?.code === 'auth/popup-blocked' ||
      err?.code === 'auth/operation-not-supported-in-this-environment'
    ) {
      await signInWithRedirect(auth, googleProvider);
      return { redirecting: true };
    }
    throw err;
  }

  const profile = await ensureGoogleUserProfile(result.user, desiredRole);

  return {
    redirecting: false,
    user: result.user,
    profile,
    accessToken: '',
  };
}

/**
 * Calls the backend endpoint to backfill pending Google Meet consultations assigned to
 * the authenticated pastor/leader using their individual connected Google account
 * (or cached in-memory Google Calendar access token).
 */
export async function provisionPendingConsultations(explicitGoogleAccessToken?: string | null): Promise<{
  success: boolean;
  updatedConsultationsCount: number;
}> {
  const headers = await getFirebaseHeaders();
  const googleAccessToken = explicitGoogleAccessToken || getCachedGoogleCalendarToken();
  const response = await fetch('/api/google/provision-pending', {
    method: 'POST',
    headers,
    body: JSON.stringify(googleAccessToken ? { googleAccessToken } : {}),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.success) {
    throw new Error(data?.message || data?.error || 'Unable to provision pending consultation links.');
  }

  return {
    success: true,
    updatedConsultationsCount: Number(data.updatedConsultationsCount || 0),
  };
}

export async function signOutGoogle(): Promise<void> {
  clearCachedGoogleCalendarToken();
  await firebaseSignOut(auth);
}
