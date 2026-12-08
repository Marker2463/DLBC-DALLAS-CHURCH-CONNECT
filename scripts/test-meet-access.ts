import 'dotenv/config';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ConsultationAuthError,
  LeaderGoogleAuthRequiredError,
  MeetDependencies,
  MeetingNotCreatedError,
  MeetSpaceRestrictionError,
  backfillPendingConsultationsWithMeetUrl,
  buildCanonicalMeetingUpdatePayload,
  configureMeetSpaceRestricted,
  createConsultationMeetingAsLeader,
  createHostedMeeting,
  encryptToken,
  formatGoogleOAuthError,
  getConsultationMeetingForJoin,
  getHostOAuth2Client,
  isInvalidGrantError,
  isValidGoogleMeetUrl,
  normalizeGoogleMeetUrl,
  resetMeetCachesForTests,
} from '../src/server/meet';
import { calculateJoinState } from '../src/components/consultation/DarkHeroCard';
import { getNearestUpcomingConsultation } from '../src/lib/canonical';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const FIREBASE_WEB_API_KEY = 'AIzaSyD_qDevRG_VtrBh1anEAWRVWgPLtlG9qhg';

/**
 * Lightweight in-memory Firestore mock supporting doc get/set/update/runTransaction
 * for deterministic automated unit/integration tests without mutating production Firestore.
 */
function createMockFirestore(initialCollections: Record<string, Record<string, Record<string, any>>> = {}) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  for (const [colName, docs] of Object.entries(initialCollections)) {
    const colMap = new Map<string, Record<string, any>>();
    for (const [docId, docData] of Object.entries(docs)) {
      colMap.set(docId, structuredClone(docData));
    }
    store.set(colName, colMap);
  }

  const getCol = (colName: string) => {
    let col = store.get(colName);
    if (!col) {
      col = new Map();
      store.set(colName, col);
    }
    return col;
  };

  const makeDocRef = (colName: string, docId: string): any => ({
    id: docId,
    path: `${colName}/${docId}`,
    get: async () => {
      const data = getCol(colName).get(docId);
      return {
        exists: data !== undefined,
        id: docId,
        data: () => (data !== undefined ? structuredClone(data) : undefined),
      };
    },
    set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
      const col = getCol(colName);
      if (opts?.merge && col.has(docId)) {
        col.set(docId, { ...col.get(docId)!, ...structuredClone(data) });
      } else {
        col.set(docId, structuredClone(data));
      }
    },
    update: async (patch: Record<string, any>) => {
      const col = getCol(colName);
      const current = col.get(docId) || {};
      col.set(docId, { ...current, ...structuredClone(patch) });
    },
  });

  let txQueue: Promise<unknown> = Promise.resolve();

  const firestore: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => makeDocRef(colName, docId),
      where: (field: string, op: string, val: any) => ({
        get: async () => ({
          docs: Array.from(getCol(colName).entries())
            .filter(([, data]) => (op === '==' ? data?.[field] === val : false))
            .map(([id, data]) => ({
              id,
              data: () => structuredClone(data),
              ref: makeDocRef(colName, id),
            })),
        }),
      }),
      get: async () => ({
        docs: Array.from(getCol(colName).entries()).map(([id, data]) => ({
          id,
          data: () => structuredClone(data),
          ref: makeDocRef(colName, id),
        })),
      }),
    }),
    runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const next = txQueue.then(async () => {
        const tx = {
          get: async (ref: any) => ref.get(),
          update: (ref: any, patch: Record<string, any>) => ref.update(patch),
          set: (ref: any, data: Record<string, any>, opts?: any) => ref.set(data, opts),
        };
        return fn(tx);
      });
      txQueue = next.catch(() => {});
      return next;
    },
    _dumpDoc: (colName: string, docId: string) => getCol(colName).get(docId),
  };

  return firestore;
}

function makeFakeOAuthClientFactory(validTokens: Record<string, string>) {
  return (_clientId: string, _clientSecret: string, refreshToken?: string | null) => {
    const client: any = {
      credentials: refreshToken ? { refresh_token: refreshToken } : {},
      setCredentials(creds: Record<string, any>) {
        this.credentials = { ...this.credentials, ...creds };
      },
      async getAccessToken() {
        if (this.credentials.access_token) {
          return { token: this.credentials.access_token };
        }
        const rt = String(this.credentials.refresh_token || '');
        if (validTokens[rt]) {
          return { token: `access:${rt}:${validTokens[rt]}` };
        }
        const err: any = new Error('invalid_grant: Token has been expired or revoked.');
        err.response = { status: 400, data: { error: 'invalid_grant' } };
        throw err;
      },
    };
    return client;
  };
}

async function testUrlValidationAndErrorHelpers() {
  console.log('1. Testing Google Meet URL validation, normalization & error formatting...');
  assert.equal(normalizeGoogleMeetUrl('https://meet.google.com/abc-defg-hij'), 'https://meet.google.com/abc-defg-hij');
  assert.equal(normalizeGoogleMeetUrl('  https://meet.google.com/ABC-defg-HIJ/ '), 'https://meet.google.com/abc-defg-hij');
  assert.equal(normalizeGoogleMeetUrl('https://meet.google.com/new'), null);
  assert.equal(normalizeGoogleMeetUrl('https://meet.google.com/xxx-xxxx-xxx'), null);
  assert.equal(normalizeGoogleMeetUrl('https://meet.google.com/dlb-test-123'), null);
  assert.equal(normalizeGoogleMeetUrl('http://meet.google.com/abc-defg-hij'), null);
  assert.equal(normalizeGoogleMeetUrl('https://evil.example.com/abc-defg-hij'), null);
  assert.equal(isValidGoogleMeetUrl('https://meet.google.com/qwe-rtyu-iop'), true);
  assert.equal(isValidGoogleMeetUrl('https://meet.google.com/new'), false);

  assert.equal(isInvalidGrantError(new Error('invalid_grant')), true);
  assert.equal(
    isInvalidGrantError({ response: { data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } } }),
    true
  );
  assert.equal(isInvalidGrantError(new Error('some unrelated error')), false);
  const formatted = formatGoogleOAuthError(new Error('invalid_grant'));
  assert.ok(formatted instanceof LeaderGoogleAuthRequiredError);
  assert.match(formatted.message, /invalid_grant/);
}

async function testIndividualPastorOAuthOnly() {
  console.log('2. Testing individual pastor OAuth ONLY (no central fallback, invalid_grant & reconnect)...');
  const prevEnv = {
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
  };

  try {
    resetMeetCachesForTests();
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';

    const tokenToEmail: Record<string, string> = {
      'pastor-valid-rt-1': 'pastor.john@dlbc.org',
      'pastor-valid-rt-2': 'pastor.john@dlbc.org',
    };

    const makeDeps = (firestore: any): MeetDependencies => ({
      firestore,
      createOAuth2Client: makeFakeOAuthClientFactory(tokenToEmail),
      verifyAccessToken: async (client: any) => {
        const res = await client.getAccessToken();
        return String(res.token);
      },
      getCalendar: async (client: any) => {
        const token = String((await client.getAccessToken()).token);
        const ownerEmail = token.split(':').pop()!;
        return {
          calendars: {
            get: async ({ calendarId }: any) => {
              assert.equal(calendarId, 'primary');
              return { data: { id: ownerEmail } };
            },
          },
        } as any;
      },
    });

    // Test: Unlinked pastor -> throws LeaderGoogleAuthRequiredError (no central fallback!)
    {
      const fsMock = createMockFirestore();
      await assert.rejects(
        () => getHostOAuth2Client('unlinked-pastor-1', makeDeps(fsMock)),
        (err: any) => err instanceof LeaderGoogleAuthRequiredError && err.statusCode === 422
      );
    }

    // Test: Connected individual pastor -> succeeds on their own primary calendar
    {
      const enc = encryptToken('pastor-valid-rt-1');
      const fsMock = createMockFirestore({
        leaderGoogleAuth: {
          'pastor-linked-1': {
            uid: 'pastor-linked-1',
            email: 'pastor.john@dlbc.org',
            refreshTokenEnc: enc.refreshTokenEnc,
            iv: enc.iv,
            tag: enc.tag,
            invalidGrant: false,
          },
        },
      });
      const res = await getHostOAuth2Client('pastor-linked-1', makeDeps(fsMock));
      assert.equal(res.hostEmail, 'pastor.john@dlbc.org');
    }

    // Test 10: Pastor with invalid_grant fails with LeaderGoogleAuthRequiredError, marks doc invalidGrant: true,
    // and can reconnect with a new refresh token to succeed immediately.
    {
      const fsMock = createMockFirestore({
        leaderGoogleAuth: {
          'pastor-revoked-1': {
            uid: 'pastor-revoked-1',
            email: 'pastor.john@dlbc.org',
            refreshToken: 'revoked-rt',
            invalidGrant: false,
          },
        },
      });

      await assert.rejects(
        () => getHostOAuth2Client('pastor-revoked-1', makeDeps(fsMock)),
        (err: any) => err instanceof LeaderGoogleAuthRequiredError && err.code === 'LEADER_GOOGLE_AUTH_REQUIRED'
      );
      assert.equal(fsMock._dumpDoc('leaderGoogleAuth', 'pastor-revoked-1')?.invalidGrant, true);

      // Reconnect updates leaderGoogleAuth/{uid} with a fresh token and invalidGrant: false
      const newEnc = encryptToken('pastor-valid-rt-2');
      await fsMock.collection('leaderGoogleAuth').doc('pastor-revoked-1').set({
        uid: 'pastor-revoked-1',
        email: 'pastor.john@dlbc.org',
        refreshTokenEnc: newEnc.refreshTokenEnc,
        iv: newEnc.iv,
        tag: newEnc.tag,
        invalidGrant: false,
      });

      const reconnected = await getHostOAuth2Client('pastor-revoked-1', makeDeps(fsMock));
      assert.equal(reconnected.hostEmail, 'pastor.john@dlbc.org');
    }
  } finally {
    resetMeetCachesForTests();
    process.env.GOOGLE_OAUTH_CLIENT_ID = prevEnv.clientId;
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = prevEnv.clientSecret;
  }
}

async function testMeetingLifecycleCreationJoinAndIsolation() {
  console.log('3. Testing Tests 1-12: pastor creation, primary calendar, member invite, Firestore save, zero-OAuth join, isolation & dedupe...');
  const prevEnv = {
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
  };

  try {
    resetMeetCachesForTests();
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';

    const insertCalls: any[] = [];
    const deletedEvents: string[] = [];
    const patchCalls: any[] = [];
    let pollCounter = 0;

    const encPastorToken = encryptToken('pastor-david-rt');
    const sharedFirestore = createMockFirestore({
      leaderGoogleAuth: {
        'leader-uid-1': {
          uid: 'leader-uid-1',
          email: 'pastor.david@dlbc.org',
          refreshTokenEnc: encPastorToken.refreshTokenEnc,
          iv: encPastorToken.iv,
          tag: encPastorToken.tag,
          invalidGrant: false,
        },
      },
      consultations: {
        'consult-lifecycle-1': {
          memberId: 'member-uid-1',
          memberEmail: 'member.grace@dlbc.org',
          memberName: 'Sister Grace',
          leaderId: 'leader-uid-1',
          pastorId: 'leader-uid-1',
          leaderEmail: 'pastor.david@dlbc.org',
          leaderName: 'Pastor David',
          meetingMethod: 'google_meet',
          status: 'scheduled',
          scheduledStart: '2026-12-12T10:00:00Z',
        },
      },
      users: {
        'member-uid-1': { role: 'member', email: 'member.grace@dlbc.org' },
        'leader-uid-1': { role: 'pastor', email: 'pastor.david@dlbc.org' },
        'other-member-uid': { role: 'member', email: 'other.member@dlbc.org' },
        'other-pastor-uid': { role: 'pastor', email: 'other.pastor@dlbc.org' },
      },
    });

    const realSleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

    const makeCreationDeps = (patchShouldFail = false): MeetDependencies => ({
      firestore: sharedFirestore,
      sleepFn: (ms: number) => realSleep(Math.min(ms, 40)),
      createOAuth2Client: makeFakeOAuthClientFactory({
        'pastor-david-rt': 'pastor.david@dlbc.org',
        'pastor-david-new-rt': 'pastor.david@dlbc.org',
      }),
      verifyAccessToken: async (client: any) => {
        const res = await client.getAccessToken();
        return String(res.token);
      },
      getCalendar: async (client: any) => {
        const token = String((await client.getAccessToken()).token);
        const ownerEmail = token.split(':').pop()!;
        return {
          calendars: {
            get: async ({ calendarId }: any) => {
              assert.equal(calendarId, 'primary');
              return { data: { id: ownerEmail } };
            },
          },
          events: {
            insert: async (args: any) => {
              insertCalls.push(args);
              pollCounter = 0;
              await realSleep(40);
              return {
                data: {
                  id: 'evt-pastor-123',
                  organizer: { email: ownerEmail },
                  conferenceData: {
                    createRequest: {
                      requestId: args.requestBody.conferenceData.createRequest.requestId,
                      status: { statusCode: 'pending' },
                    },
                  },
                },
              };
            },
            get: async () => {
              pollCounter += 1;
              return {
                data: {
                  id: 'evt-pastor-123',
                  organizer: { email: ownerEmail },
                  hangoutLink: 'https://meet.google.com/abc-defg-hij',
                  conferenceData: { createRequest: { status: { statusCode: 'success' } } },
                },
              };
            },
            delete: async ({ eventId }: any) => {
              deletedEvents.push(eventId);
              return { data: {} };
            },
          },
        } as any;
      },
      fetchFn: (async (url: any, init?: any) => {
        const u = String(url);
        if (u.startsWith('https://meet.googleapis.com/v2/spaces/') && (!init?.method || init.method === 'GET')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ name: 'spaces/SPACE-1', config: { accessType: 'OPEN' } }),
            text: async () => '{}',
          } as any;
        }
        if (u.includes('updateMask=config.accessType') && init?.method === 'PATCH') {
          const parsed = JSON.parse(String(init.body));
          patchCalls.push({ url: u, body: parsed });
          if (patchShouldFail) {
            return {
              ok: false,
              status: 403,
              text: async () => 'Meet restriction unsupported',
            } as any;
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ name: 'spaces/SPACE-1', config: { accessType: 'RESTRICTED' } }),
          } as any;
        }
        throw new Error(`Unexpected fetch URL in mock: ${u}`);
      }) as typeof fetch,
    });

    // Zero-OAuth join check BEFORE meeting exists:
    // Both member & pastor must get MeetingNotCreatedError without touching Google OAuth!
    const zeroOAuthDeps: MeetDependencies = {
      firestore: sharedFirestore,
      createOAuth2Client: () => {
        throw new Error('Join MUST NOT construct OAuth2 client');
      },
      verifyAccessToken: async () => {
        throw new Error('Join MUST NOT call verifyAccessToken / OAuth refresh');
      },
      getCalendar: async () => {
        throw new Error('Join MUST NOT touch Google Calendar');
      },
    };

    await assert.rejects(
      () =>
        getConsultationMeetingForJoin(
          { consultationId: 'consult-lifecycle-1', callerUid: 'member-uid-1', callerEmail: 'member.grace@dlbc.org', callerEmailVerified: true },
          zeroOAuthDeps
        ),
      (err: any) => err instanceof MeetingNotCreatedError && err.canCreateMeeting === false
    );
    await assert.rejects(
      () =>
        getConsultationMeetingForJoin(
          { consultationId: 'consult-lifecycle-1', callerUid: 'leader-uid-1', callerEmail: 'pastor.david@dlbc.org', callerEmailVerified: true },
          zeroOAuthDeps
        ),
      (err: any) => err instanceof MeetingNotCreatedError && err.canCreateMeeting === true
    );

    // Members and unrelated pastors CANNOT call createConsultationMeetingAsLeader (403)
    await assert.rejects(
      () =>
        createConsultationMeetingAsLeader(
          { consultationId: 'consult-lifecycle-1', callerUid: 'member-uid-1', callerEmail: 'member.grace@dlbc.org', callerEmailVerified: true },
          makeCreationDeps()
        ),
      (err: any) => err instanceof ConsultationAuthError && err.statusCode === 403
    );
    await assert.rejects(
      () =>
        createConsultationMeetingAsLeader(
          { consultationId: 'consult-lifecycle-1', callerUid: 'other-pastor-uid', callerEmail: 'other.pastor@dlbc.org', callerEmailVerified: true },
          makeCreationDeps()
        ),
      (err: any) => err instanceof ConsultationAuthError && err.statusCode === 403
    );

    // Tests 2, 3, 4, 5 & 12:
    // Concurrent pastor creation calls -> creates ONCE on pastor's own primary calendar,
    // invites member's email, enforces RESTRICTED, saves canonical URL in Firestore, no duplicates.
    const [created1, created2] = await Promise.all([
      createConsultationMeetingAsLeader(
        { consultationId: 'consult-lifecycle-1', callerUid: 'leader-uid-1', callerEmail: 'pastor.david@dlbc.org', callerEmailVerified: true },
        makeCreationDeps()
      ),
      createConsultationMeetingAsLeader(
        { consultationId: 'consult-lifecycle-1', callerUid: 'leader-uid-1', callerEmail: 'pastor.david@dlbc.org', callerEmailVerified: true },
        makeCreationDeps()
      ),
    ]);
    // Sequential third call also reuses without inserting
    const created3 = await createConsultationMeetingAsLeader(
      { consultationId: 'consult-lifecycle-1', callerUid: 'leader-uid-1', callerEmail: 'pastor.david@dlbc.org', callerEmailVerified: true },
      makeCreationDeps()
    );

    assert.equal(insertCalls.length, 1, 'Repeated/concurrent creation requests must create ONLY ONE Google Calendar event');
    assert.equal(created1.meetUrl, 'https://meet.google.com/abc-defg-hij');
    assert.equal(created2.meetUrl, created1.meetUrl);
    assert.equal(created3.meetUrl, created1.meetUrl);
    assert.equal(created3.reused, true);
    assert.equal(created1.meetingHostEmail, 'pastor.david@dlbc.org');
    assert.equal(created1.organizerType, 'leader_oauth');
    assert.equal(created1.accessType, 'RESTRICTED');

    // Verify primary calendar + member invitation + RESTRICTED enforcement
    assert.equal(insertCalls[0].calendarId, 'primary');
    assert.equal(insertCalls[0].sendUpdates, 'all');
    const invitedEmails = insertCalls[0].requestBody.attendees.map((a: any) => a.email);
    assert.ok(invitedEmails.includes('member.grace@dlbc.org'), 'Assigned member email must be invited');
    assert.equal(patchCalls.length, 1);
    assert.equal(patchCalls[0].body.config.accessType, 'RESTRICTED');

    // Verify canonical Firestore persistence
    const savedConsult = sharedFirestore._dumpDoc('consultations', 'consult-lifecycle-1');
    assert.equal(savedConsult.meetUrl, 'https://meet.google.com/abc-defg-hij');
    assert.equal(savedConsult.googleMeetUrl, 'https://meet.google.com/abc-defg-hij');
    assert.equal(savedConsult.hostMeetingLink, 'https://meet.google.com/abc-defg-hij');
    assert.equal(savedConsult.meetingLink, 'https://meet.google.com/abc-defg-hij');
    assert.equal(savedConsult.calendarEventId, 'evt-pastor-123');
    assert.equal(savedConsult.meetingHostId, 'leader-uid-1');
    assert.equal(savedConsult.meetingHostEmail, 'pastor.david@dlbc.org');
    assert.equal(savedConsult.meetingOrganizerType, 'leader_oauth');
    assert.equal(savedConsult.meetingSpaceAccessType, 'RESTRICTED');
    assert.equal(savedConsult.meeting?.url, 'https://meet.google.com/abc-defg-hij');

    // Tests 6 & 7: Member and Pastor click Join Meeting -> receive exact same saved URL with ZERO OAuth calls!
    const memberJoin = await getConsultationMeetingForJoin(
      { consultationId: 'consult-lifecycle-1', callerUid: 'member-uid-1', callerEmail: 'member.grace@dlbc.org', callerEmailVerified: true },
      zeroOAuthDeps
    );
    const pastorJoin = await getConsultationMeetingForJoin(
      { consultationId: 'consult-lifecycle-1', callerUid: 'leader-uid-1', callerEmail: 'pastor.david@dlbc.org', callerEmailVerified: true },
      zeroOAuthDeps
    );
    assert.equal(memberJoin.meetUrl, 'https://meet.google.com/abc-defg-hij');
    assert.equal(pastorJoin.meetUrl, 'https://meet.google.com/abc-defg-hij');
    assert.equal(memberJoin.isHostCaller, false);
    assert.equal(pastorJoin.isHostCaller, true);
    assert.equal(memberJoin.reused, true);
    assert.equal(pastorJoin.reused, true);

    // Tests 8 & 9: Unrelated member and unrelated pastor -> HTTP 403 ConsultationAuthError
    await assert.rejects(
      () =>
        getConsultationMeetingForJoin(
          { consultationId: 'consult-lifecycle-1', callerUid: 'other-member-uid', callerEmail: 'other.member@dlbc.org', callerEmailVerified: true },
          zeroOAuthDeps
        ),
      (err: any) => err instanceof ConsultationAuthError && err.statusCode === 403
    );
    await assert.rejects(
      () =>
        getConsultationMeetingForJoin(
          { consultationId: 'consult-lifecycle-1', callerUid: 'other-pastor-uid', callerEmail: 'other.pastor@dlbc.org', callerEmailVerified: true },
          zeroOAuthDeps
        ),
      (err: any) => err instanceof ConsultationAuthError && err.statusCode === 403
    );

    // Test 11: Existing meeting remains joinable by both member and pastor EVEN IF pastor's OAuth doc becomes invalid_grant!
    await sharedFirestore.collection('leaderGoogleAuth').doc('leader-uid-1').set({
      uid: 'leader-uid-1',
      email: 'pastor.david@dlbc.org',
      invalidGrant: true,
    });
    const memberJoinAfterRevoke = await getConsultationMeetingForJoin(
      { consultationId: 'consult-lifecycle-1', callerUid: 'member-uid-1', callerEmail: 'member.grace@dlbc.org', callerEmailVerified: true },
      zeroOAuthDeps
    );
    const pastorJoinAfterRevoke = await getConsultationMeetingForJoin(
      { consultationId: 'consult-lifecycle-1', callerUid: 'leader-uid-1', callerEmail: 'pastor.david@dlbc.org', callerEmailVerified: true },
      zeroOAuthDeps
    );
    assert.equal(memberJoinAfterRevoke.meetUrl, 'https://meet.google.com/abc-defg-hij');
    assert.equal(pastorJoinAfterRevoke.meetUrl, 'https://meet.google.com/abc-defg-hij');

    // Test 10 (continued): Pastor with invalid_grant gets LeaderGoogleAuthRequiredError on a NEW meeting,
    // then reconnects and successfully creates the new meeting.
    await sharedFirestore.collection('consultations').doc('consult-new-2').set({
      memberId: 'member-uid-1',
      memberEmail: 'member.grace@dlbc.org',
      memberName: 'Sister Grace',
      leaderId: 'leader-uid-1',
      pastorId: 'leader-uid-1',
      leaderEmail: 'pastor.david@dlbc.org',
      leaderName: 'Pastor David',
      meetingMethod: 'google_meet',
      status: 'scheduled',
      scheduledStart: '2026-12-14T10:00:00Z',
    });
    await assert.rejects(
      () =>
        createConsultationMeetingAsLeader(
          { consultationId: 'consult-new-2', callerUid: 'leader-uid-1', callerEmail: 'pastor.david@dlbc.org', callerEmailVerified: true },
          makeCreationDeps()
        ),
      (err: any) => err instanceof LeaderGoogleAuthRequiredError && err.statusCode === 422
    );

    // Pastor reconnects in Settings -> valid token saved -> meeting creation succeeds
    const newEnc = encryptToken('pastor-david-new-rt');
    await sharedFirestore.collection('leaderGoogleAuth').doc('leader-uid-1').set({
      uid: 'leader-uid-1',
      email: 'pastor.david@dlbc.org',
      refreshTokenEnc: newEnc.refreshTokenEnc,
      iv: newEnc.iv,
      tag: newEnc.tag,
      invalidGrant: false,
    });
    const newCreated = await createConsultationMeetingAsLeader(
      { consultationId: 'consult-new-2', callerUid: 'leader-uid-1', callerEmail: 'pastor.david@dlbc.org', callerEmailVerified: true },
      makeCreationDeps()
    );
    assert.equal(newCreated.meetUrl, 'https://meet.google.com/abc-defg-hij');
    assert.equal(newCreated.reused, false);

    // Auto-backfill pending consultation assigned only via pastorId (not leaderId) saves link in Firestore
    await sharedFirestore.collection('consultations').doc('consult-pending-auto-1').set({
      memberId: 'member-uid-1',
      memberEmail: 'member.grace@dlbc.org',
      memberName: 'Sister Grace',
      pastorId: 'leader-uid-1',
      leaderEmail: 'pastor.david@dlbc.org',
      leaderName: 'Pastor David',
      meetingMethod: 'google_meet',
      status: 'scheduled',
      scheduledStart: '2026-12-15T10:00:00Z',
    });
    const backfilledCount = await backfillPendingConsultationsWithMeetUrl(
      { hostEmail: 'pastor.david@dlbc.org', leaderUid: 'leader-uid-1', actorUid: 'leader-uid-1' },
      makeCreationDeps()
    );
    assert.equal(backfilledCount, 1);
    const autoSaved = sharedFirestore._dumpDoc('consultations', 'consult-pending-auto-1');
    assert.equal(autoSaved?.meetUrl, 'https://meet.google.com/abc-defg-hij');
    assert.equal(autoSaved?.googleMeetUrl, 'https://meet.google.com/abc-defg-hij');
    assert.equal(autoSaved?.meetingLinkStatus, 'active');

    // Second backfill run must be idempotent (0 newly created)
    const secondBackfill = await backfillPendingConsultationsWithMeetUrl(
      { hostEmail: 'pastor.david@dlbc.org', leaderUid: 'leader-uid-1', actorUid: 'leader-uid-1' },
      makeCreationDeps()
    );
    assert.equal(secondBackfill, 0);

    // Verify best-effort restriction keeps the real Calendar-generated Meet link when spaces.patch returns 403,
    // while strict requireSpaceRestriction: true rolls back the orphaned Calendar event.
    const consumerGmailHosted = await createHostedMeeting(
      {
        consultationId: 'consult-gmail-best-effort',
        leaderUid: 'leader-uid-1',
        startIso: '2026-12-10T16:00:00Z',
        endIso: '2026-12-10T16:45:00Z',
        memberEmail: 'member.grace@dlbc.org',
        leaderEmail: 'pastor.david@dlbc.org',
      },
      makeCreationDeps(true)
    );
    assert.equal(consumerGmailHosted.meetUrl, 'https://meet.google.com/abc-defg-hij');

    await assert.rejects(
      () =>
        createHostedMeeting(
          {
            consultationId: 'consult-fail-restrict',
            leaderUid: 'leader-uid-1',
            startIso: '2026-12-10T16:00:00Z',
            endIso: '2026-12-10T16:45:00Z',
            memberEmail: 'member.grace@dlbc.org',
            leaderEmail: 'pastor.david@dlbc.org',
            requireSpaceRestriction: true,
          },
          makeCreationDeps(true)
        ),
      (err: any) => err instanceof MeetSpaceRestrictionError
    );
    assert.ok(deletedEvents.includes('evt-pastor-123'), 'Orphaned calendar event must be deleted when strict RESTRICTED fails');
    await assert.rejects(
      () => configureMeetSpaceRestricted({} as any, 'https://meet.google.com/new', undefined, makeCreationDeps(false)),
      (err: any) => err instanceof MeetSpaceRestrictionError
    );
  } finally {
    resetMeetCachesForTests();
    process.env.GOOGLE_OAUTH_CLIENT_ID = prevEnv.clientId;
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = prevEnv.clientSecret;
  }
}

async function testCanonicalPayloadAndJoinWindow() {
  console.log('4. Testing canonical Firestore payload & unrestricted join window...');
  const payload = buildCanonicalMeetingUpdatePayload({
    meetUrl: 'https://meet.google.com/abc-defg-hij',
    eventId: 'evt-123',
    meetingHostId: 'leader-uid-1',
    meetingHostEmail: 'pastor.david@dlbc.org',
    organizerType: 'leader_oauth',
    cohostAssigned: false,
    accessType: 'RESTRICTED',
  });
  assert.equal(payload.googleMeetUrl, 'https://meet.google.com/abc-defg-hij');
  assert.equal(payload.hostMeetingLink, 'https://meet.google.com/abc-defg-hij');
  assert.equal(payload.meetUrl, 'https://meet.google.com/abc-defg-hij');
  assert.equal(payload.meetingLink, 'https://meet.google.com/abc-defg-hij');
  assert.equal(payload.calendarEventId, 'evt-123');
  assert.equal(payload.googleEventId, 'evt-123');
  assert.equal(payload.organizerEmail, 'pastor.david@dlbc.org');
  assert.equal(payload.meetingOrganizerType, 'leader_oauth');
  assert.equal(payload.meetingSpaceAccessType, 'RESTRICTED');
  assert.equal(payload.meeting?.url, 'https://meet.google.com/abc-defg-hij');
  assert.equal(payload.meeting?.accessType, 'RESTRICTED');

  const now = new Date('2026-12-02T12:00:00Z');
  const farFutureStart = '2026-12-10T15:00:00Z';
  const farFutureEnd = '2026-12-10T15:45:00Z';
  const pastStart = '2026-11-01T10:00:00Z';
  const pastEnd = '2026-11-01T10:45:00Z';

  assert.equal(calculateJoinState('scheduled', farFutureStart, farFutureEnd, 45, now), 'joinable');
  assert.equal(calculateJoinState('scheduled', pastStart, pastEnd, 45, now), 'joinable');
  assert.equal(calculateJoinState('confirmed', farFutureStart, farFutureEnd, 45, now), 'joinable');
  assert.equal(calculateJoinState('completed', farFutureStart, farFutureEnd, 45, now), 'ended');
  assert.equal(calculateJoinState('cancelled', farFutureStart, farFutureEnd, 45, now), 'ended');

  const pastActiveBanner = getNearestUpcomingConsultation(
    [{ id: 'past-active-1', status: 'scheduled', scheduledStart: pastStart, scheduledEnd: pastEnd }],
    now.getTime()
  );
  assert.equal(pastActiveBanner?.id, 'past-active-1');
}

function testArchitectureAndSecurityAudit() {
  console.log('5. Auditing codebase: zero central office fallback, zero OPEN access, frontend separation, and firestore.rules...');
  const meetSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/server/meet.ts'), 'utf8');
  const routesSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/googleMeetRoutes.ts'), 'utf8');
  const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  const clientSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/googleMeetClient.ts'), 'utf8');
  const memberDetailSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/member/RequestDetail.tsx'), 'utf8');
  const settingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Settings.tsx'), 'utf8');
  const hostCardSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/GoogleHostAccountCard.tsx'), 'utf8');
  const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

  const allBackend = meetSrc + routesSrc + serverSrc;
  // Zero central pastoral office fallback
  assert.equal(/GOOGLE_OAUTH_REFRESH_TOKEN/.test(allBackend), false, 'GOOGLE_OAUTH_REFRESH_TOKEN must be completely removed');
  assert.equal(/GOOGLE_MEET_ORGANIZER_EMAIL/.test(allBackend), false, 'GOOGLE_MEET_ORGANIZER_EMAIL must be completely removed');
  assert.equal(/getCentralPastoralOAuth2Client/.test(allBackend), false, 'getCentralPastoralOAuth2Client must be completely removed');
  assert.equal(/central_office/.test(allBackend), false, 'central_office organizerType must be completely removed');
  assert.equal(/usedCentralFallback/.test(allBackend), false, 'usedCentralFallback must be completely removed');
  assert.equal(/HostAccountMissingError/.test(allBackend), false, 'Legacy HostAccountMissingError must not exist');

  // Zero OPEN Meet space configuration
  assert.equal(/accessType:\s*['"]OPEN['"]/.test(allBackend), false, 'Never configure Meet space accessType OPEN');
  assert.equal(/configureMeetSpaceOpen/.test(allBackend), false);

  // Required OAuth parameters in start route
  assert.equal(routesSrc.includes('https://www.googleapis.com/auth/calendar.events'), true);
  assert.equal(routesSrc.includes('https://www.googleapis.com/auth/calendar.readonly'), true);
  assert.equal(routesSrc.includes('https://www.googleapis.com/auth/meetings.space.settings'), true);
  assert.equal(/access_type:\s*'offline'/.test(routesSrc), true);
  assert.equal(/prompt:\s*'consent'/.test(routesSrc), true);

  // Frontend separation: joinConsultationMeeting NEVER calls createConsultationMeeting; member page NEVER calls createConsultationMeeting
  const joinFnSlice = clientSrc.slice(clientSrc.indexOf('export async function joinConsultationMeeting'));
  assert.equal(joinFnSlice.includes('/api/consultations/join'), true);
  assert.equal(joinFnSlice.includes('createConsultationMeeting('), false, 'joinConsultationMeeting must never call createConsultationMeeting');
  assert.equal(memberDetailSrc.includes('createConsultationMeeting'), false, 'Member page must never call createConsultationMeeting');

  // Zero central pastoral office UI text
  assert.equal(/Central Office Ready|central pastoral office/i.test(settingsSrc + hostCardSrc), false);

  // Firestore rules protection
  assert.equal(/match \/leaderGoogleAuth\/\{uid\}\s*\{\s*allow read, write: if false;/.test(rulesSrc), true);
  assert.equal(/match \/_privateGoogleOAuth\/\{uid\}\s*\{\s*allow read, write: if false;/.test(rulesSrc), true);
  assert.equal(/match \/googleOAuthStates\/\{stateId\}\s*\{\s*allow read, write: if false;/.test(rulesSrc), true);
  assert.equal(/isAssignedConsultationParticipant\(resource\.data\)/.test(rulesSrc), true);
}

async function createEphemeralTestUser(label: string): Promise<{ uid: string; idToken: string; email: string }> {
  const email = `tmp_meet_${label}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@example.com`;
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${FIREBASE_WEB_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'TmpPassword!987654',
        returnSecureToken: true,
      }),
    }
  );
  const data = await res.json();
  assert.equal(res.status, 200, `Failed to sign up ephemeral user: ${data?.error?.message || res.status}`);
  return { uid: String(data.localId), idToken: String(data.idToken), email };
}

async function deleteEphemeralTestUser(idToken: string): Promise<void> {
  await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:delete?key=${FIREBASE_WEB_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    }
  ).catch(() => {});
}

async function postJson(pathUrl: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE_URL}${pathUrl}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function testLiveEndpointSecurityAndParticipantAuth() {
  console.log('6. Testing live HTTP auth (401), participant isolation (403), join vs create separation, and canonical join sync (200)...');

  // Unauthenticated endpoints must all return 401
  const noAuthJoin = await postJson('/api/consultations/join', { consultationId: 'sample-consultation' });
  assert.equal(noAuthJoin.status, 401);

  const bypassJoin = await postJson('/api/consultations/join', {
    consultationId: 'sample-consultation',
    isTestAccess: true,
    storedMeetingLink: 'https://evil.example.com/phish',
  });
  assert.equal(bypassJoin.status, 401);

  const badTokenJoin = await postJson(
    '/api/consultations/join',
    { consultationId: 'sample-consultation' },
    { Authorization: 'Bearer invalid.jwt.token' }
  );
  assert.equal(badTokenJoin.status, 401);

  assert.equal((await postJson('/api/consultations/sample-consultation/meeting', {})).status, 401);
  assert.equal((await postJson('/api/google/oauth/start', {})).status, 401);
  assert.equal(
    (await postJson('/api/consultations/meeting-link', {
      consultationId: 'sample-consultation',
      meetUrl: 'https://meet.google.com/abc-defg-hij',
    })).status,
    401
  );
  assert.equal(
    (await postJson('/api/calendar/schedule', {
      consultationId: 'sample-consultation',
      selectedTime: new Date(Date.now() + 86400000).toISOString(),
    })).status,
    401
  );
  assert.equal((await postJson('/api/consultations/confirm', { consultationId: 'sample-consultation' })).status, 401);
  assert.equal((await postJson('/api/consultations/create', { memberId: 'spoofed' })).status, 401);

  // Authenticated real Firebase users tested against live backend routes
  const users = await Promise.all([
    createEphemeralTestUser('member'),
    createEphemeralTestUser('assigned_pastor'),
    createEphemeralTestUser('wrong_member'),
    createEphemeralTestUser('unassigned_pastor'),
  ]);
  const [memberUser, assignedPastor, wrongMember, unassignedPastor] = users;
  const createdIds: string[] = [];

  try {
    const slotBaseDate = new Date(Date.now() + 4 * 86400000);
    const pad = (n: number) => String(n).padStart(2, '0');
    const dateKey = `${slotBaseDate.getFullYear()}-${pad(slotBaseDate.getMonth() + 1)}-${pad(slotBaseDate.getDate())}`;

    // A. Create live Google Meet consultation as memberUser with assignedPastor
    // Must succeed cleanly with meetingLinkStatus: 'pending' and NO auto-creation under member identity
    const meetStart = new Date(slotBaseDate);
    meetStart.setHours(10, 30, 0, 0);
    const createMeetRes = await postJson(
      '/api/consultations/create',
      {
        memberId: memberUser.uid,
        memberEmail: memberUser.email,
        memberName: 'Live Meet Member',
        leaderId: assignedPastor.uid,
        leaderEmail: assignedPastor.email,
        leaderName: 'Live Assigned Pastor',
        dateKey,
        timeSlot: '10:30 AM',
        selectedTime: meetStart.toISOString(),
        scheduledStart: meetStart.toISOString(),
        meetingMethod: 'google_meet',
        category: 'Spiritual Guidance',
      },
      { Authorization: `Bearer ${memberUser.idToken}` }
    );
    assert.equal(createMeetRes.status, 200, `Failed to create live Google Meet consultation: ${JSON.stringify(createMeetRes.json)}`);
    const meetConsultId = String(createMeetRes.json.consultationId);
    createdIds.push(meetConsultId);
    assert.equal(createMeetRes.json.meetingLink, null, 'Member booking must not trigger central or member Meet creation');

    // Member calling /api/consultations/:id/meeting MUST get 403 (pastor-only!)
    assert.equal(
      (await postJson(`/api/consultations/${meetConsultId}/meeting`, {}, { Authorization: `Bearer ${memberUser.idToken}` })).status,
      403,
      'Assigned member must get 403 on pastor-only POST /api/consultations/:id/meeting'
    );

    // Wrong member and unassigned pastor MUST get 403 across join, /meeting, and /meeting-link endpoints
    assert.equal(
      (await postJson('/api/consultations/join', { consultationId: meetConsultId }, { Authorization: `Bearer ${wrongMember.idToken}` })).status,
      403,
      'Wrong member must get 403 on /api/consultations/join'
    );
    assert.equal(
      (await postJson('/api/consultations/join', { consultationId: meetConsultId }, { Authorization: `Bearer ${unassignedPastor.idToken}` })).status,
      403,
      'Unassigned pastor must get 403 on /api/consultations/join'
    );
    assert.equal(
      (await postJson(`/api/consultations/${meetConsultId}/meeting`, {}, { Authorization: `Bearer ${unassignedPastor.idToken}` })).status,
      403,
      'Unassigned pastor must get 403 on /api/consultations/:id/meeting'
    );
    assert.equal(
      (await postJson(
        '/api/consultations/meeting-link',
        { consultationId: meetConsultId, meetUrl: 'https://meet.google.com/qwe-rtyu-iop' },
        { Authorization: `Bearer ${unassignedPastor.idToken}` }
      )).status,
      403,
      'Unassigned pastor must get 403 on /api/consultations/meeting-link'
    );

    // Before pastor creates the meeting, assigned member clicking Join Meeting gets 422 MEETING_NOT_CREATED (NEVER triggers OAuth!)
    const joinBeforeCreated = await postJson(
      '/api/consultations/join',
      { consultationId: meetConsultId },
      { Authorization: `Bearer ${memberUser.idToken}` }
    );
    assert.equal(joinBeforeCreated.status, 422);
    assert.equal(joinBeforeCreated.json.code, 'MEETING_NOT_CREATED');
    assert.equal(joinBeforeCreated.json.canCreateMeeting, false);

    // Assigned pastor without connected Google account trying POST /meeting gets 422 LEADER_GOOGLE_AUTH_REQUIRED
    const pastorCreateWithoutOAuth = await postJson(
      `/api/consultations/${meetConsultId}/meeting`,
      {},
      { Authorization: `Bearer ${assignedPastor.idToken}` }
    );
    assert.equal(pastorCreateWithoutOAuth.status, 422);
    assert.equal(pastorCreateWithoutOAuth.json.code, 'LEADER_GOOGLE_AUTH_REQUIRED');

    // Save canonical link as the assigned pastor and verify BOTH assigned participants join the exact same room anytime
    const expectedCanonicalUrl = 'https://meet.google.com/qwe-rtyu-iop';
    const setLinkRes = await postJson(
      '/api/consultations/meeting-link',
      { consultationId: meetConsultId, meetUrl: expectedCanonicalUrl },
      { Authorization: `Bearer ${assignedPastor.idToken}` }
    );
    assert.equal(setLinkRes.status, 200, `Expected 200 from /api/consultations/meeting-link: ${JSON.stringify(setLinkRes.json)}`);

    // Both assigned member and assigned pastor retrieve the exact same canonical URL via /join,
    // and pastor reuses it on /meeting without OAuth; member remains 403 on pastor-only /meeting!
    const [memberJoin, pastorJoin, memberMeetingEndpoint, pastorMeetingEndpoint] = await Promise.all([
      postJson('/api/consultations/join', { consultationId: meetConsultId }, { Authorization: `Bearer ${memberUser.idToken}` }),
      postJson('/api/consultations/join', { consultationId: meetConsultId }, { Authorization: `Bearer ${assignedPastor.idToken}` }),
      postJson(`/api/consultations/${meetConsultId}/meeting`, {}, { Authorization: `Bearer ${memberUser.idToken}` }),
      postJson(`/api/consultations/${meetConsultId}/meeting`, {}, { Authorization: `Bearer ${assignedPastor.idToken}` }),
    ]);

    assert.equal(memberJoin.status, 200);
    assert.equal(pastorJoin.status, 200);
    assert.equal(memberMeetingEndpoint.status, 403, 'Member must still be 403 on pastor-only /meeting');
    assert.equal(pastorMeetingEndpoint.status, 200);
    assert.equal(memberJoin.json.meetUrl, expectedCanonicalUrl);
    assert.equal(pastorJoin.json.meetUrl, expectedCanonicalUrl);
    assert.equal(pastorMeetingEndpoint.json.meetUrl, expectedCanonicalUrl);
    assert.equal(memberJoin.json.role, 'participant');
    assert.equal(pastorJoin.json.role, 'host');

    // Wrong member and unassigned pastor remain blocked (403) even after the link is saved
    assert.equal(
      (await postJson('/api/consultations/join', { consultationId: meetConsultId }, { Authorization: `Bearer ${wrongMember.idToken}` })).status,
      403
    );
    assert.equal(
      (await postJson('/api/consultations/join', { consultationId: meetConsultId }, { Authorization: `Bearer ${unassignedPastor.idToken}` })).status,
      403
    );
  } finally {
    await Promise.all(
      createdIds.map((cId) =>
        postJson(
          '/api/consultations/cancel',
          { consultationId: cId, cancelledBy: 'member', cancellationReason: 'Automated test cleanup' },
          { Authorization: `Bearer ${memberUser.idToken}` }
        ).catch(() => {})
      )
    );
    await Promise.all(users.map((u) => deleteEphemeralTestUser(u.idToken)));
  }

  // Booked-slots rate-limit header check & SPA check
  const bookedSlotsRes = await fetch(`${BASE_URL}/api/consultations/booked-slots?leaderId=test`);
  assert.equal(bookedSlotsRes.status, 200);
  assert.ok(bookedSlotsRes.headers.get('ratelimit-limit'), 'RateLimit-Limit header must be present on API responses');

  const settingsPageRes = await fetch(`${BASE_URL}/settings`);
  assert.equal(settingsPageRes.status, 200);
}

async function main() {
  await testUrlValidationAndErrorHelpers();
  await testIndividualPastorOAuthOnly();
  await testMeetingLifecycleCreationJoinAndIsolation();
  await testCanonicalPayloadAndJoinWindow();
  testArchitectureAndSecurityAudit();
  await testLiveEndpointSecurityAndParticipantAuth();
  console.log('\nALL 12 INDIVIDUAL PASTOR OAUTH, ISOLATION, JOIN/CREATE SEPARATION & SECURITY TESTS PASSED.');
}

main().catch((err) => {
  console.error('Verification test failed:', err);
  process.exit(1);
});
