import 'dotenv/config';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ConsultationAuthError,
  MeetingNotCreatedError,
  createConsultationMeetingAsLeader,
  getConsultationMeetingForJoin,
  resetMeetCachesForTests,
} from '../src/server/meet';
import {
  LEADER_ZOOM_AUTH_COLLECTION,
  LeaderZoomAuthRequiredError,
  PRIVATE_ZOOM_MEETINGS_COLLECTION,
  ZoomConfigurationError,
  ZoomDependencies,
  createConsultationZoomMeetingAsLeader,
  decryptZoomSecret,
  deletePastorZoomMeeting,
  encryptZoomSecret,
  exchangeZoomAuthCode,
  getPastorZoomAccessToken,
  getZoomConsultationMeetingForJoin,
  isValidZoomJoinUrl,
  resetZoomCachesForTests,
  resolveZoomRedirectUri,
  updatePastorZoomMeeting,
} from '../src/server/zoom';
import { isZoomMeetingUrl, validateMeetingUrl } from '../src/lib/meetingValidation';

function createMockFirestore(
  initialCollections: Record<string, Record<string, Record<string, any>>> = {}
) {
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
    delete: async () => {
      getCol(colName).delete(docId);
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

async function runTests() {
  process.env.ZOOM_CLIENT_ID = 'test-zoom-client-id';
  process.env.ZOOM_CLIENT_SECRET = 'test-zoom-client-secret';
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-google-client-id';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-google-client-secret';

  // 1. Encrypted secret roundtrip
  console.log('1. Verifying Zoom secret encryption & decryption...');
  const encryptedRt = encryptZoomSecret('zoom-rt-secret-value-123');
  assert.equal(encryptedRt.includes('zoom-rt-secret-value-123'), false, 'Ciphertext must not expose plaintext');
  assert.equal(decryptZoomSecret(encryptedRt), 'zoom-rt-secret-value-123');

  // 2. OAuth code exchange & user profile lookup
  console.log('2. Verifying Zoom authorization_code exchange and host profile lookup...');
  const exchangeFetch: typeof fetch = (async (url: string, init?: any) => {
    if (String(url) === 'https://zoom.us/oauth/token') {
      assert.equal(String(init?.method).toUpperCase(), 'POST');
      assert.equal(
        String(init?.headers?.Authorization || '').startsWith('Basic '),
        true,
        'Zoom token request must use HTTP Basic auth'
      );
      return new Response(
        JSON.stringify({
          access_token: 'zoom-access-init-1',
          refresh_token: 'zoom-refresh-init-1',
          expires_in: 3600,
          scope: 'meeting:write:meeting meeting:read:meeting user:read:user',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (String(url) === 'https://api.zoom.us/v2/users/me') {
      assert.equal(init?.headers?.Authorization, 'Bearer zoom-access-init-1');
      return new Response(
        JSON.stringify({ id: 'z-user-101', email: 'pastor.david@dlbc.org' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404 });
  }) as any;

  const exchanged = await exchangeZoomAuthCode(
    { code: 'auth-code-1', redirectUri: 'https://example.com/api/zoom/oauth/callback' },
    { fetchFn: exchangeFetch, nowFn: () => 1_700_000_000_000 }
  );
  assert.equal(exchanged.accessToken, 'zoom-access-init-1');
  assert.equal(exchanged.refreshToken, 'zoom-refresh-init-1');
  assert.equal(exchanged.email, 'pastor.david@dlbc.org');
  assert.equal(exchanged.zoomUserId, 'z-user-101');

  // 3. Missing pastor Zoom auth throws 422 LeaderZoomAuthRequiredError (no central fallback)
  console.log('3. Verifying missing individual pastor Zoom auth rejects cleanly with 422 (zero central fallback)...');
  resetZoomCachesForTests();
  const emptyDb = createMockFirestore();
  await assert.rejects(
    () => getPastorZoomAccessToken('pastor-missing', { firestore: emptyDb }),
    (err: any) => err instanceof LeaderZoomAuthRequiredError && err.statusCode === 422
  );
  await assert.rejects(
    () => getPastorZoomAccessToken('central', { firestore: emptyDb }),
    (err: any) => err instanceof LeaderZoomAuthRequiredError && err.statusCode === 422
  );

  // 4. Expired access token refreshes, persists ROTATED refresh_token, and serializes concurrent calls
  console.log('4. Verifying Zoom token refresh + rotated refresh_token persistence + concurrent refresh serialization...');
  resetZoomCachesForTests();
  let refreshCallCount = 0;
  const refreshDb = createMockFirestore({
    [LEADER_ZOOM_AUTH_COLLECTION]: {
      'pastor-1': {
        leaderUid: 'pastor-1',
        email: 'pastor1@dlbc.org',
        zoomUserId: 'zu-1',
        encryptedAccessToken: encryptZoomSecret('expired-access-token'),
        encryptedRefreshToken: encryptZoomSecret('rt-initial-1'),
        expiresAt: 1_700_000_000_000 - 10_000, // already expired
        invalidGrant: false,
      },
    },
  });

  const refreshFetch: typeof fetch = (async (url: string, init?: any) => {
    if (String(url) === 'https://zoom.us/oauth/token') {
      refreshCallCount += 1;
      await new Promise((r) => setTimeout(r, 25));
      const bodyStr = String(init?.body || '');
      assert.equal(bodyStr.includes('grant_type=refresh_token'), true);
      assert.equal(bodyStr.includes('refresh_token=rt-initial-1'), true);
      return new Response(
        JSON.stringify({
          access_token: 'fresh-access-2',
          refresh_token: 'rt-rotated-2',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404 });
  }) as any;

  const [tokA, tokB] = await Promise.all([
    getPastorZoomAccessToken('pastor-1', {
      firestore: refreshDb,
      fetchFn: refreshFetch,
      nowFn: () => 1_700_000_000_000,
    }),
    getPastorZoomAccessToken('pastor-1', {
      firestore: refreshDb,
      fetchFn: refreshFetch,
      nowFn: () => 1_700_000_000_000,
    }),
  ]);

  assert.equal(refreshCallCount, 1, 'Concurrent refreshes must coalesce into 1 Zoom token API call');
  assert.equal(tokA.accessToken, 'fresh-access-2');
  assert.equal(tokB.accessToken, 'fresh-access-2');

  const updatedAuthDoc = refreshDb._dumpDoc(LEADER_ZOOM_AUTH_COLLECTION, 'pastor-1');
  assert.equal(
    decryptZoomSecret(updatedAuthDoc.encryptedRefreshToken),
    'rt-rotated-2',
    'Rotated Zoom refresh_token must be encrypted and persisted immediately'
  );
  assert.equal(decryptZoomSecret(updatedAuthDoc.encryptedAccessToken), 'fresh-access-2');

  // 5. invalid_grant marks doc invalidGrant: true and blocks further calls until reconnect
  console.log('5. Verifying invalid_grant handling marks pastor Zoom auth invalid and requires reconnect...');
  resetZoomCachesForTests();
  const invalidDb = createMockFirestore({
    [LEADER_ZOOM_AUTH_COLLECTION]: {
      'pastor-revoked': {
        leaderUid: 'pastor-revoked',
        email: 'revoked@dlbc.org',
        encryptedAccessToken: encryptZoomSecret('stale'),
        encryptedRefreshToken: encryptZoomSecret('revoked-rt'),
        expiresAt: 1000,
        invalidGrant: false,
      },
    },
  });
  let revokedFetchCalls = 0;
  const revokedFetch: typeof fetch = (async () => {
    revokedFetchCalls += 1;
    return new Response(
      JSON.stringify({ reason: 'Invalid refresh token', error: 'invalid_grant' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }) as any;

  await assert.rejects(
    () =>
      getPastorZoomAccessToken('pastor-revoked', {
        firestore: invalidDb,
        fetchFn: revokedFetch,
        nowFn: () => 1_700_000_000_000,
      }),
    (err: any) => err instanceof LeaderZoomAuthRequiredError && err.statusCode === 422
  );
  assert.equal(invalidDb._dumpDoc(LEADER_ZOOM_AUTH_COLLECTION, 'pastor-revoked').invalidGrant, true);

  // Subsequent call short-circuits cleanly without extra Zoom calls
  await assert.rejects(
    () =>
      getPastorZoomAccessToken('pastor-revoked', {
        firestore: invalidDb,
        fetchFn: revokedFetch,
        nowFn: () => 1_700_000_000_000,
      }),
    (err: any) => err instanceof LeaderZoomAuthRequiredError && err.statusCode === 422
  );
  assert.equal(revokedFetchCalls, 1);

  // 6. Pastor-only meeting creation, RBAC checks, safe fields & private start_url/passcode isolation, and concurrency dedupe
  console.log('6. Verifying Zoom creation RBAC, meeting security settings, start_url isolation, and concurrency dedupe...');
  resetZoomCachesForTests();
  let createMeetingHttpCalls = 0;
  let capturedCreatePayload: any = null;
  let capturedCreateBearer = '';

  const fullDb = createMockFirestore({
    [LEADER_ZOOM_AUTH_COLLECTION]: {
      'pastor-host': {
        leaderUid: 'pastor-host',
        email: 'pastor.host@dlbc.org',
        zoomUserId: 'zoom-host-1',
        encryptedAccessToken: encryptZoomSecret('pastor-host-access-tok'),
        encryptedRefreshToken: encryptZoomSecret('pastor-host-rt-tok'),
        expiresAt: 2_000_000_000_000,
        invalidGrant: false,
      },
    },
    users: {
      'member-1': {
        uid: 'member-1',
        email: 'alice.member@example.com',
        displayName: 'Alice Member',
        role: 'member',
      },
      'pastor-host': {
        uid: 'pastor-host',
        email: 'pastor.host@dlbc.org',
        displayName: 'Pastor Host',
        role: 'pastor',
      },
    },
    consultations: {
      'consult-zoom-1': {
        id: 'consult-zoom-1',
        memberId: 'member-1',
        memberName: 'Alice Member',
        leaderId: 'pastor-host',
        leaderName: 'Pastor Host',
        category: 'Spiritual Guidance',
        status: 'submitted',
        selectedTime: '2026-12-20T15:00:00.000Z',
        durationMinutes: 45,
        meetingMethod: 'zoom',
      },
      'consult-uncreated': {
        id: 'consult-uncreated',
        memberId: 'member-1',
        memberName: 'Alice Member',
        leaderId: 'pastor-host',
        leaderName: 'Pastor Host',
        category: 'Prayer',
        status: 'scheduled',
        selectedTime: '2026-12-21T15:00:00.000Z',
        meetingMethod: 'zoom',
        meetingProvider: 'zoom',
      },
    },
  });

  const meetingFetch: typeof fetch = (async (url: string, init?: any) => {
    const urlStr = String(url);
    const method = String(init?.method || 'GET').toUpperCase();
    if (urlStr === 'https://api.zoom.us/v2/users/me/meetings' && method === 'POST') {
      createMeetingHttpCalls += 1;
      capturedCreateBearer = String(init?.headers?.Authorization || '');
      capturedCreatePayload = JSON.parse(String(init?.body || '{}'));
      await new Promise((r) => setTimeout(r, 25));
      return new Response(
        JSON.stringify({
          id: 89412345678,
          join_url: 'https://us06web.zoom.us/j/89412345678?pwd=encryptedJoinParam',
          start_url: 'https://us06web.zoom.us/s/89412345678?zak=TOP_SECRET_HOST_ZAK_TOKEN',
          host_email: 'pastor.host@dlbc.org',
          password: capturedCreatePayload.password,
          created_at: '2026-12-10T20:00:00Z',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr === 'https://api.zoom.us/v2/meetings/89412345678' && method === 'GET') {
      return new Response(
        JSON.stringify({
          id: 89412345678,
          join_url: 'https://us06web.zoom.us/j/89412345678?pwd=encryptedJoinParam',
          start_url: 'https://us06web.zoom.us/s/89412345678?zak=FRESH_HOST_ZAK_TOKEN',
          host_email: 'pastor.host@dlbc.org',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr === 'https://api.zoom.us/v2/meetings/89412345678' && method === 'PATCH') {
      return new Response(null, { status: 204 });
    }
    if (urlStr === 'https://api.zoom.us/v2/meetings/89412345678' && method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    return new Response('{}', { status: 404 });
  }) as any;

  const meetingDeps: ZoomDependencies = {
    firestore: fullDb,
    fetchFn: meetingFetch,
    nowFn: () => 1_700_000_000_000,
    sleepFn: async () => {},
  };

  // Member cannot create Zoom meeting -> 403
  await assert.rejects(
    () =>
      createConsultationZoomMeetingAsLeader(
        {
          consultationId: 'consult-zoom-1',
          callerUid: 'member-1',
          callerEmail: 'alice.member@example.com',
          callerEmailVerified: true,
        },
        meetingDeps
      ),
    (err: any) => err instanceof ConsultationAuthError && err.statusCode === 403
  );

  // Wrong pastor cannot create Zoom meeting -> 403
  await assert.rejects(
    () =>
      createConsultationZoomMeetingAsLeader(
        {
          consultationId: 'consult-zoom-1',
          callerUid: 'other-pastor',
          callerEmail: 'other@dlbc.org',
          callerEmailVerified: true,
        },
        meetingDeps
      ),
    (err: any) => err instanceof ConsultationAuthError && err.statusCode === 403
  );

  // Concurrent assigned pastor creation calls produce ONLY ONE Zoom meeting
  const [created1, created2] = await Promise.all([
    createConsultationZoomMeetingAsLeader(
      {
        consultationId: 'consult-zoom-1',
        callerUid: 'pastor-host',
        callerEmail: 'pastor.host@dlbc.org',
        callerEmailVerified: true,
      },
      meetingDeps
    ),
    createConsultationZoomMeetingAsLeader(
      {
        consultationId: 'consult-zoom-1',
        callerUid: 'pastor-host',
        callerEmail: 'pastor.host@dlbc.org',
        callerEmailVerified: true,
      },
      meetingDeps
    ),
  ]);

  assert.equal(createMeetingHttpCalls, 1, 'Concurrent creation must produce only ONE Zoom meeting');
  assert.equal(capturedCreateBearer, 'Bearer pastor-host-access-tok');
  assert.equal(capturedCreatePayload.type, 2);
  assert.equal(capturedCreatePayload.duration, 45);
  assert.equal(capturedCreatePayload.settings.waiting_room, true);
  assert.equal(capturedCreatePayload.settings.join_before_host, false);
  assert.equal(capturedCreatePayload.settings.use_pmi, false);
  assert.equal(capturedCreatePayload.settings.host_video, true);
  assert.equal(capturedCreatePayload.settings.participant_video, true);
  assert.equal(String(capturedCreatePayload.password || '').length >= 8, true);

  assert.equal(created1.zoomMeetingId, '89412345678');
  assert.equal(created2.zoomMeetingId, '89412345678');
  assert.equal(created1.joinUrl, 'https://us06web.zoom.us/j/89412345678?pwd=encryptedJoinParam');

  // Verify consultations/{id} NEVER stores start_url or passcode!
  const savedConsult = fullDb._dumpDoc('consultations', 'consult-zoom-1');
  const serializedConsult = JSON.stringify(savedConsult);
  assert.equal(serializedConsult.includes('TOP_SECRET_HOST_ZAK_TOKEN'), false, 'start_url must NEVER be persisted in consultations doc');
  assert.equal(serializedConsult.includes('/s/89412345678'), false, 'start_url must NEVER be persisted in consultations doc');
  assert.equal('zoomStartUrl' in savedConsult, false);
  assert.equal('zoomPasscode' in savedConsult, false);
  assert.equal(savedConsult.hostMeetingLink, null);
  assert.equal(savedConsult.meetingProvider, 'zoom');
  assert.equal(savedConsult.zoomMeetingId, '89412345678');
  assert.equal(savedConsult.zoomJoinUrl, 'https://us06web.zoom.us/j/89412345678?pwd=encryptedJoinParam');
  assert.equal(savedConsult.status, 'scheduled');

  // Verify _privateZoomMeetings/{id} stores encrypted start_url and encrypted passcode
  const privDoc = fullDb._dumpDoc(PRIVATE_ZOOM_MEETINGS_COLLECTION, 'consult-zoom-1');
  assert.equal(Boolean(privDoc?.encryptedStartUrl), true);
  assert.equal(Boolean(privDoc?.encryptedPasscode), true);
  assert.equal(privDoc.encryptedStartUrl.includes('TOP_SECRET_HOST_ZAK_TOKEN'), false);
  assert.equal(
    decryptZoomSecret(privDoc.encryptedStartUrl),
    'https://us06web.zoom.us/s/89412345678?zak=TOP_SECRET_HOST_ZAK_TOKEN'
  );

  // 7. Join flow security: missing meeting -> 422 (no silent creation); member -> join_url only; pastor -> fresh start_url; stranger -> 403
  console.log('7. Verifying join isolation: 422 on uncreated, member gets join_url only (zero OAuth), pastor gets fresh start_url, stranger gets 403...');
  await assert.rejects(
    () =>
      getConsultationMeetingForJoin(
        {
          consultationId: 'consult-uncreated',
          callerUid: 'member-1',
          callerEmail: 'alice.member@example.com',
          callerEmailVerified: true,
        },
        { firestore: fullDb }
      ),
    (err: any) => err instanceof MeetingNotCreatedError && err.statusCode === 422 && err.canCreateMeeting === false
  );
  assert.equal(createMeetingHttpCalls, 1, 'Member join must NEVER silently create a Zoom meeting');

  // Member join succeeds even with zero Zoom OAuth token (never calls pastor Zoom API)
  const memberJoined = await getZoomConsultationMeetingForJoin(
    {
      consultationId: 'consult-zoom-1',
      data: savedConsult,
      isAssignedLeader: false,
      callerUid: 'member-1',
    },
    {
      firestore: fullDb,
      fetchFn: (async () => {
        throw new Error('Member join must NEVER invoke Zoom HTTP APIs');
      }) as any,
    }
  );
  assert.equal(memberJoined.joinUrl, 'https://us06web.zoom.us/j/89412345678?pwd=encryptedJoinParam');
  assert.equal(memberJoined.startUrl, undefined, 'Member join MUST NOT receive start_url');
  assert.equal(memberJoined.isHostCaller, false);

  // Assigned pastor join receives fresh start_url via their Zoom OAuth
  const pastorJoined = await getZoomConsultationMeetingForJoin(
    {
      consultationId: 'consult-zoom-1',
      data: savedConsult,
      isAssignedLeader: true,
      callerUid: 'pastor-host',
    },
    meetingDeps
  );
  assert.equal(pastorJoined.isHostCaller, true);
  assert.equal(
    pastorJoined.startUrl,
    'https://us06web.zoom.us/s/89412345678?zak=FRESH_HOST_ZAK_TOKEN'
  );

  // Unassigned user -> 403
  await assert.rejects(
    () =>
      getConsultationMeetingForJoin(
        {
          consultationId: 'consult-zoom-1',
          callerUid: 'random-stranger',
          callerEmail: 'stranger@example.com',
          callerEmailVerified: true,
        },
        { firestore: fullDb }
      ),
    (err: any) => err instanceof ConsultationAuthError && err.statusCode === 403
  );

  // 8. Reschedule & delete Zoom meetings via assigned pastor's token
  console.log('8. Verifying reschedule & delete Zoom meetings use assigned pastor OAuth...');
  let patchCalled = false;
  let deleteCalled = false;
  const lifecycleFetch: typeof fetch = (async (url: string, init?: any) => {
    const m = String(init?.method || '').toUpperCase();
    assert.equal(init?.headers?.Authorization, 'Bearer pastor-host-access-tok');
    if (String(url).includes('/v2/meetings/89412345678') && m === 'PATCH') {
      patchCalled = true;
      return new Response(null, { status: 204 });
    }
    if (String(url).includes('/v2/meetings/89412345678') && m === 'DELETE') {
      deleteCalled = true;
      return new Response(null, { status: 204 });
    }
    return new Response('{}', { status: 404 });
  }) as any;

  await updatePastorZoomMeeting(
    {
      leaderUid: 'pastor-host',
      zoomMeetingId: '89412345678',
      startTimeIso: '2026-12-22T16:00:00.000Z',
      durationMinutes: 45,
    },
    { firestore: fullDb, fetchFn: lifecycleFetch }
  );
  await deletePastorZoomMeeting(
    { leaderUid: 'pastor-host', zoomMeetingId: '89412345678' },
    { firestore: fullDb, fetchFn: lifecycleFetch }
  );
  assert.equal(patchCalled, true);
  assert.equal(deleteCalled, true);

  // 9. Missing ZOOM_CLIENT_ID/SECRET throws clear ZoomConfigurationError
  console.log('9. Verifying ZoomConfigurationError when env vars are missing...');
  const savedId = process.env.ZOOM_CLIENT_ID;
  delete process.env.ZOOM_CLIENT_ID;
  await assert.rejects(
    () => getPastorZoomAccessToken('pastor-host', { firestore: fullDb }),
    (err: any) => err instanceof ZoomConfigurationError && err.statusCode === 503
  );
  process.env.ZOOM_CLIENT_ID = savedId;

  // 10. Provider routing parity: createConsultationMeetingAsLeader does NOT create both meetings
  console.log('10. Verifying single-provider creation via createConsultationMeetingAsLeader...');
  resetMeetCachesForTests();
  const routedDb = createMockFirestore({
    ...fullDb,
    consultations: {
      'consult-gm-unchanged': {
        id: 'consult-gm-unchanged',
        memberId: 'member-1',
        leaderId: 'pastor-host',
        category: 'Counseling',
        status: 'scheduled',
        selectedTime: '2026-12-25T15:00:00.000Z',
        meetingMethod: 'google_meet',
        googleMeetUrl: 'https://meet.google.com/abc-defg-hij',
        googleEventId: 'evt-gm-1',
        meetingHostEmail: 'pastor.host@dlbc.org',
      },
    },
  });
  const gmReused = await createConsultationMeetingAsLeader(
    {
      consultationId: 'consult-gm-unchanged',
      callerUid: 'pastor-host',
      callerEmail: 'pastor.host@dlbc.org',
      callerEmailVerified: true,
    },
    { firestore: routedDb }
  );
  assert.equal(gmReused.meetUrl, 'https://meet.google.com/abc-defg-hij');
  assert.equal(routedDb._dumpDoc('consultations', 'consult-gm-unchanged').zoomMeetingId, undefined);

  // 11. Codebase Security & Rules Static Audit
  console.log('11. Auditing firestore.rules, backend Zoom routes, and frontend Zoom UI separation...');
  const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const zoomSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/server/zoom.ts'), 'utf8');
  const zoomRoutesSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/zoomOAuthRoutes.ts'), 'utf8');
  const joinBtnSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/JoinSessionButton.tsx'), 'utf8');
  const memberDetailSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/member/RequestDetail.tsx'), 'utf8');
  const settingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Settings.tsx'), 'utf8');
  const pastorDetailSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/pastor/RequestDetail.tsx'), 'utf8');

  assert.equal(/match \/leaderZoomAuth\/\{uid\}\s*\{\s*allow read, write: if false;/.test(rulesSrc), true);
  assert.equal(/match \/zoomOAuthStates\/\{stateId\}\s*\{\s*allow read, write: if false;/.test(rulesSrc), true);
  assert.equal(/match \/_privateZoomMeetings\/\{consultationId\}\s*\{\s*allow read, write: if false;/.test(rulesSrc), true);
  assert.equal(rulesSrc.includes("'zoomStartUrl'"), true);
  assert.equal(rulesSrc.includes("'zoomPasscode'"), true);
  assert.equal(rulesSrc.includes("'meetingProvider'"), true);
  assert.equal(/ZOOM_ACCOUNT_ID/.test(zoomSrc + zoomRoutesSrc), false, 'Server-to-Server central Zoom account ID must not exist');
  assert.equal(zoomRoutesSrc.includes('/zoom/oauth/start'), true);
  assert.equal(zoomRoutesSrc.includes('/zoom/oauth/callback'), true);
  assert.equal(zoomRoutesSrc.includes('/zoom/oauth/status'), true);
  assert.equal(zoomRoutesSrc.includes('/zoom/oauth/disconnect'), true);
  assert.equal(zoomRoutesSrc.includes('/consultations/:consultationId/zoom-meeting'), true);
  assert.equal(settingsSrc.includes('Zoom Hosting'), true);
  assert.equal(pastorDetailSrc.includes('Meeting Provider'), true);
  assert.equal(joinBtnSrc.includes('createConsultationZoomMeeting'), true);
  assert.equal(memberDetailSrc.includes('/api/zoom/breakout-rooms'), false);
  assert.equal(memberDetailSrc.includes('createConsultationZoomMeeting'), false);

  // 12. Live HTTP check if dev server is listening
  console.log('12. Checking unauthenticated HTTP protection on live Zoom routes (if server is up)...');
  const serverBase = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
  try {
    const statusRes = await fetch(`${serverBase}/api/zoom/oauth/status`);
    assert.equal(statusRes.status, 401, '/api/zoom/oauth/status without Bearer token must return 401');

    const startRes = await fetch(`${serverBase}/api/zoom/oauth/start`);
    assert.equal(startRes.status, 401, '/api/zoom/oauth/start without Bearer token must return 401');

    const createRes = await fetch(`${serverBase}/api/consultations/test-id/zoom-meeting`, {
      method: 'POST',
    });
    assert.equal(createRes.status, 401, '/api/consultations/:id/zoom-meeting without Bearer token must return 401');

    const cbRes = await fetch(`${serverBase}/api/zoom/oauth/callback?state=invalid&code=abc`);
    assert.equal(cbRes.status >= 400 && cbRes.status < 500, true, 'Invalid Zoom OAuth callback state must reject cleanly');
    console.log('    Live HTTP checks passed.');
  } catch (err: any) {
    if (err?.cause?.code === 'ECONNREFUSED') {
      console.log('    Skipped live HTTP check (dev server not running on port 3000).');
    } else {
      throw err;
    }
  }

  // 13. Zoom OAuth Redirect URI resolution (dev preview vs production separation)
  console.log('13. Verifying ZOOM_REDIRECT_URI and separate dev/prod OAuth redirect URI selection...');
  const aiStudioPreviewOrigin = 'https://ais-dev-2u7h72henqhoihyyqutb25-306127627821.us-east5.run.app';
  const expectedPreviewCallback = `${aiStudioPreviewOrigin}/api/zoom/oauth/callback`;

  assert.equal(
    resolveZoomRedirectUri({
      env: { NODE_ENV: 'development', APP_URL: aiStudioPreviewOrigin },
    }),
    expectedPreviewCallback,
    'Dev preview without explicit ZOOM_REDIRECT_URI must resolve from AI Studio APP_URL'
  );

  assert.equal(
    resolveZoomRedirectUri({
      env: {
        NODE_ENV: 'development',
        APP_URL: 'http://localhost:3000',
        ZOOM_REDIRECT_URI: expectedPreviewCallback,
      },
    }),
    expectedPreviewCallback,
    'Explicit ZOOM_REDIRECT_URI must override localhost fallback'
  );

  const sharedEnv = {
    ZOOM_REDIRECT_URI_DEV: expectedPreviewCallback,
    ZOOM_REDIRECT_URI_PROD: 'https://connect.dlbcdallas.org/api/zoom/oauth/callback',
    ZOOM_REDIRECT_URI: 'https://fallback.dlbcdallas.org/api/zoom/oauth/callback',
  };

  assert.equal(
    resolveZoomRedirectUri({ env: { ...sharedEnv, NODE_ENV: 'development' } }),
    expectedPreviewCallback,
    'Development environment must prefer ZOOM_REDIRECT_URI_DEV'
  );

  assert.equal(
    resolveZoomRedirectUri({ env: { ...sharedEnv, NODE_ENV: 'production' } }),
    'https://connect.dlbcdallas.org/api/zoom/oauth/callback',
    'Production environment must prefer ZOOM_REDIRECT_URI_PROD'
  );

  assert.equal(
    resolveZoomRedirectUri({
      env: {
        NODE_ENV: 'development',
        APP_URL: aiStudioPreviewOrigin,
        ZOOM_REDIRECT_URI_DEV: 'https://YOUR_API_DOMAIN/api/zoom/oauth/callback',
        ZOOM_REDIRECT_URI: 'MY_APP_URL',
      },
    }),
    expectedPreviewCallback,
    'Placeholder values must be ignored cleanly'
  );

  assert.throws(
    () =>
      resolveZoomRedirectUri({
        env: { NODE_ENV: 'production', ZOOM_REDIRECT_URI_PROD: 'http://localhost:3000/api/zoom/oauth/callback' },
      }),
    (err: any) => err instanceof ZoomConfigurationError,
    'Production must reject localhost Zoom redirect URIs'
  );

  // 14. Strict URL sanitization, ReDoS-free checks & breakout room removal
  console.log('14. Verifying strict URL host validation, ReDoS-safe patterns, and removed breakout room files...');
  assert.equal(isValidZoomJoinUrl('https://zoom.us/j/89412345678'), 'https://zoom.us/j/89412345678');
  assert.equal(isValidZoomJoinUrl('https://us06web.zoom.us/j/89412345678?pwd=abc'), 'https://us06web.zoom.us/j/89412345678?pwd=abc');
  assert.equal(isValidZoomJoinUrl('https://dlbc.zoomgov.com/j/89412345678'), 'https://dlbc.zoomgov.com/j/89412345678');
  assert.equal(isValidZoomJoinUrl('https://evil-zoom.us/j/89412345678'), null);
  assert.equal(isValidZoomJoinUrl('https://zoom.us.evil.com/j/89412345678'), null);
  assert.equal(isValidZoomJoinUrl('https://evil.com/zoom.us/j/89412345678'), null);
  assert.equal(isValidZoomJoinUrl('https://user:pass@zoom.us/j/89412345678'), null);
  assert.equal(isValidZoomJoinUrl('http://zoom.us/j/89412345678'), null);

  assert.equal(isZoomMeetingUrl('https://us06web.zoom.us/j/89412345678'), true);
  assert.equal(isZoomMeetingUrl('https://evil-zoom.us/j/89412345678'), false);
  assert.equal(isZoomMeetingUrl('https://evil.com/?u=zoom.us'), false);

  assert.equal(validateMeetingUrl('https://meet.google.com/abc-defg-hij'), true);
  assert.equal(validateMeetingUrl('https://meet.google.com/new'), false);
  assert.equal(validateMeetingUrl('https://meet.google.com/new/abc'), false);
  assert.equal(validateMeetingUrl('https://evil-zoom.us/j/123'), false);
  assert.equal(validateMeetingUrl('https://zoom.us.evil.org/j/123'), false);
  assert.equal(validateMeetingUrl('https://us06web.zoom.us/j/123'), true);

  assert.equal(fs.existsSync(path.resolve(process.cwd(), 'server/zoomBreakoutRoutes.ts')), false);
  assert.equal(fs.existsSync(path.resolve(process.cwd(), 'src/server/zoomBreakout.ts')), false);
  assert.equal(fs.existsSync(path.resolve(process.cwd(), 'src/lib/zoom.ts')), false);

  console.log('\nAll Zoom OAuth and consultation meeting tests passed!');
}

runTests().catch((err) => {
  console.error('\nTEST FAILURE:', err);
  process.exit(1);
});
