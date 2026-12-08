import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  ConsultationAuthError,
  LeaderGoogleAuthRequiredError,
  MeetConfigurationError,
  MeetDependencies,
  MeetingNotCreatedError,
  MeetSpaceRestrictionError,
  backfillPendingConsultationsWithMeetUrl,
  createConsultationMeetingAsLeader,
  createHostedMeeting,
  encryptToken,
  formatGoogleOAuthError,
  getConsultationMeetingForJoin,
  getHostOAuth2Client,
  getPrivateOAuthEncryptionKey,
  isInvalidGrantError,
  resetMeetCachesForTests,
} from '../src/server/meet';

function encryptPrivateFormat(token: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getPrivateOAuthEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join('.');
}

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

function makeDeps(options: {
  firestore: any;
  tokenToEmail: Record<string, string>;
  invalidClientTokens?: Set<string>;
  failInsertForTokens?: Set<string>;
  restrictedOk?: boolean;
  onGetAccessToken?: (rt: string) => void;
  onInsert?: (args: { calendarId: string; organizerEmail: string; requestBody: any }) => void;
}): MeetDependencies {
  let insertSeq = 0;

  return {
    firestore: options.firestore,
    sleepFn: async () => {},
    createOAuth2Client: (_clientId, _clientSecret, refreshToken) => {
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
          options.onGetAccessToken?.(rt);

          if (options.invalidClientTokens?.has(rt)) {
            const err: any = new Error('invalid_client: The OAuth client was not found.');
            err.response = {
              status: 401,
              data: { error: 'invalid_client', error_description: 'The OAuth client was not found.' },
            };
            throw err;
          }

          if (options.tokenToEmail[rt]) {
            return { token: `access::${rt}::${options.tokenToEmail[rt]}` };
          }

          const err: any = new Error('invalid_grant: Token has been expired or revoked.');
          err.response = {
            status: 400,
            data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
          };
          throw err;
        },
      };
      return client;
    },
    verifyAccessToken: async (client: any) => {
      const res = await client.getAccessToken();
      return String(res.token);
    },
    getCalendar: async (client: any) => {
      const token = String((await client.getAccessToken()).token);
      const parts = token.split('::');
      const rt = parts[1] || '';
      const ownerEmail = parts[2] || 'unknown@dlbc.org';

      return {
        calendars: {
          get: async ({ calendarId }: any) => {
            assert.equal(calendarId, 'primary');
            return { data: { id: ownerEmail } };
          },
        },
        events: {
          insert: async (args: any) => {
            if (options.failInsertForTokens?.has(rt)) {
              const err: any = new Error('invalid_grant: Token has been expired or revoked.');
              err.response = {
                status: 400,
                data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
              };
              throw err;
            }
            insertSeq += 1;
            const letter = String.fromCharCode(97 + ((insertSeq - 1) % 26));
            const meetUrl = `https://meet.google.com/${letter}bc-defg-hi${letter}`;
            options.onInsert?.({
              calendarId: args.calendarId,
              organizerEmail: ownerEmail,
              requestBody: args.requestBody,
            });
            return {
              data: {
                id: `evt-${rt || 'custom'}-${insertSeq}`,
                organizer: { email: ownerEmail },
                hangoutLink: meetUrl,
                conferenceData: { createRequest: { status: { statusCode: 'success' } } },
              },
            };
          },
          get: async ({ eventId }: any) => ({
            data: {
              id: eventId,
              organizer: { email: ownerEmail },
              hangoutLink: 'https://meet.google.com/abc-defg-hia',
            },
          }),
          delete: async () => ({ data: {} }),
        },
      } as any;
    },
    fetchFn: (async (url: string, init?: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (url.startsWith('https://meet.googleapis.com/v2/spaces/') && !url.endsWith('/members') && method === 'GET') {
        const code = url.split('/').pop()!;
        return new Response(
          JSON.stringify({ name: `spaces/${code}`, config: { accessType: 'OPEN' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('?updateMask=config.accessType') && method === 'PATCH') {
        if (options.restrictedOk === false) {
          return new Response(
            JSON.stringify({ error: { code: 403, message: 'Workspace Meet settings unavailable' } }),
            { status: 403, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({ name: 'spaces/abc-defg-hia', config: { accessType: 'RESTRICTED' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as any,
  };
}

async function runTests() {
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';
  process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

  // 1. Valid individual pastor credentials in leaderGoogleAuth & legacy single-UID _privateGoogleOAuth
  {
    resetMeetCachesForTests();
    const fs = createMockFirestore({
      leaderGoogleAuth: {
        'pastor-1': {
          email: 'pastor.one@dlbc.org',
          ...encryptToken('rt-pastor-1'),
        },
      },
      _privateGoogleOAuth: {
        'pastor-2': {
          email: 'pastor.two@dlbc.org',
          encryptedRefreshToken: encryptPrivateFormat('rt-pastor-2'),
        },
      },
    });
    const deps = makeDeps({
      firestore: fs,
      tokenToEmail: {
        'rt-pastor-1': 'pastor.one@dlbc.org',
        'rt-pastor-2': 'pastor.two@dlbc.org',
      },
    });

    const p1 = await getHostOAuth2Client('pastor-1', deps);
    assert.equal(p1.hostEmail, 'pastor.one@dlbc.org');

    const p2 = await getHostOAuth2Client('pastor-2', deps);
    assert.equal(p2.hostEmail, 'pastor.two@dlbc.org');

    await assert.rejects(() => getHostOAuth2Client('central', deps), LeaderGoogleAuthRequiredError);
    await assert.rejects(() => getHostOAuth2Client('', deps), LeaderGoogleAuthRequiredError);
    await assert.rejects(() => getHostOAuth2Client('pastor-missing', deps), LeaderGoogleAuthRequiredError);
    console.log('✓ Test 1 passed: Individual pastor OAuth resolution works without central fallback');
  }

  // 2. Revoked token marks invalidGrant: true, throws LeaderGoogleAuthRequiredError, never leaks tokens
  {
    resetMeetCachesForTests();
    const secretToken = 'secret-rt-revoked-pastor-999';
    const fs = createMockFirestore({
      leaderGoogleAuth: {
        'pastor-revoked': {
          email: 'revoked.pastor@dlbc.org',
          ...encryptToken(secretToken),
        },
      },
    });
    let attempts = 0;
    const deps = makeDeps({
      firestore: fs,
      tokenToEmail: {},
      onGetAccessToken: () => {
        attempts += 1;
      },
    });

    let capturedErr: any;
    try {
      await getHostOAuth2Client('pastor-revoked', deps);
    } catch (err) {
      capturedErr = err;
    }

    assert.ok(capturedErr instanceof LeaderGoogleAuthRequiredError);
    assert.ok(!capturedErr.message.includes(secretToken));
    assert.ok(!capturedErr.message.includes('test-client-secret'));
    assert.equal(attempts, 1);

    const updatedDoc = fs._dumpDoc('leaderGoogleAuth', 'pastor-revoked');
    assert.equal(updatedDoc?.invalidGrant, true);

    // Subsequent attempt skips refresh call completely while invalidGrant === true
    await assert.rejects(() => getHostOAuth2Client('pastor-revoked', deps), LeaderGoogleAuthRequiredError);
    assert.equal(attempts, 1, 'Must not retry refresh token marked invalidGrant: true');
    console.log('✓ Test 2 passed: invalid_grant marks invalidGrant flag, skips retries, and never leaks tokens');
  }

  // 3. createHostedMeeting creates on pastor primary calendar, invites member, enforces RESTRICTED
  {
    resetMeetCachesForTests();
    const fs = createMockFirestore({
      leaderGoogleAuth: {
        'pastor-host': {
          email: 'host.pastor@dlbc.org',
          ...encryptToken('rt-host'),
        },
      },
    });
    const inserted: any[] = [];
    const deps = makeDeps({
      firestore: fs,
      tokenToEmail: { 'rt-host': 'host.pastor@dlbc.org' },
      onInsert: (ev) => inserted.push(ev),
    });

    const res = await createHostedMeeting(
      {
        consultationId: 'consult-abc',
        leaderUid: 'pastor-host',
        startIso: '2026-12-20T14:00:00.000Z',
        endIso: '2026-12-20T14:45:00.000Z',
        memberEmail: 'member.jane@dlbc.org',
        leaderEmail: 'host.pastor@dlbc.org',
        category: 'Family Guidance',
      },
      deps
    );

    assert.equal(res.accessType, 'RESTRICTED');
    assert.equal(res.hostEmail, 'host.pastor@dlbc.org');
    assert.match(res.meetUrl, /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0].calendarId, 'primary');
    assert.deepEqual(
      inserted[0].requestBody.attendees.map((a: any) => a.email),
      ['member.jane@dlbc.org']
    );

    // Best-effort keeps Calendar-generated Meet link if Meet v2 spaces.patch returns 403 (consumer Gmail / Calendar-only grant),
    // while requireSpaceRestriction: true throws MeetSpaceRestrictionError.
    const restrictedFailDeps = makeDeps({
      firestore: fs,
      tokenToEmail: { 'rt-host': 'host.pastor@dlbc.org' },
      restrictedOk: false,
    });
    const bestEffortRes = await createHostedMeeting(
      {
        consultationId: 'consult-best-effort-restrict',
        leaderUid: 'pastor-host',
        startIso: '2026-12-20T14:00:00.000Z',
        endIso: '2026-12-20T14:45:00.000Z',
        memberEmail: 'member.jane@dlbc.org',
      },
      restrictedFailDeps
    );
    assert.match(bestEffortRes.meetUrl, /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);

    await assert.rejects(
      () =>
        createHostedMeeting(
          {
            consultationId: 'consult-fail-restrict',
            leaderUid: 'pastor-host',
            startIso: '2026-12-20T14:00:00.000Z',
            endIso: '2026-12-20T14:45:00.000Z',
            memberEmail: 'member.jane@dlbc.org',
            requireSpaceRestriction: true,
          },
          restrictedFailDeps
        ),
      MeetSpaceRestrictionError
    );

    // Browser-authorized googleAccessToken fallback creates real Meet link and saves to Firestore
    // even when GOOGLE_OAUTH_CLIENT_ID and leaderGoogleAuth/{uid} are absent
    const prevClientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    const browserFs = createMockFirestore({
      consultations: {
        'consult-browser-token': {
          memberId: 'mem-browser',
          memberEmail: 'bob@dlbc.org',
          memberName: 'Bob',
          leaderId: 'pastor-unlinked',
          pastorId: 'pastor-unlinked',
          leaderEmail: 'pastor.unlinked@dlbc.org',
          status: 'scheduled',
          meetingMethod: 'google_meet',
          selectedTime: '2026-12-08T15:00:00.000Z',
        },
      },
    });
    const browserCreated = await createConsultationMeetingAsLeader(
      {
        consultationId: 'consult-browser-token',
        callerUid: 'pastor-unlinked',
        callerEmail: 'pastor.unlinked@dlbc.org',
        callerEmailVerified: true,
        googleAccessToken: 'browser-oauth-access-token-123',
      },
      makeDeps({
        firestore: browserFs,
        tokenToEmail: {},
        restrictedOk: false,
      })
    );
    process.env.GOOGLE_OAUTH_CLIENT_ID = prevClientId;
    assert.match(browserCreated.meetUrl, /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    const savedDoc = browserFs._dumpDoc('consultations', 'consult-browser-token');
    assert.equal(savedDoc?.meetUrl, browserCreated.meetUrl);
    assert.equal(savedDoc?.googleMeetUrl, browserCreated.meetUrl);
    assert.equal(savedDoc?.meetingLinkStatus, 'active');

    const joinedByMember = await getConsultationMeetingForJoin(
      {
        consultationId: 'consult-browser-token',
        callerUid: 'mem-browser',
        callerEmail: 'bob@dlbc.org',
        callerEmailVerified: true,
      },
      makeDeps({ firestore: browserFs, tokenToEmail: {} })
    );
    assert.equal(joinedByMember.meetUrl, browserCreated.meetUrl);
    console.log('✓ Test 3 passed: createHostedMeeting & browser googleAccessToken fallback persist real Meet links to Firebase');
  }

  // 4. Concurrency-safe leader creation, strict participant auth, and zero-OAuth join reuse
  {
    resetMeetCachesForTests();
    const fs = createMockFirestore({
      leaderGoogleAuth: {
        'pastor-1': {
          email: 'pastor1@dlbc.org',
          ...encryptToken('rt-p1'),
        },
      },
      users: {
        'pastor-1': { email: 'pastor1@dlbc.org', displayName: 'Pastor One' },
        'member-1': { email: 'member1@dlbc.org', displayName: 'Member One' },
      },
      consultations: {
        'consult-race': {
          memberId: 'member-1',
          memberEmail: 'member1@dlbc.org',
          memberName: 'Member One',
          pastorId: 'pastor-1',
          leaderId: 'pastor-1',
          leaderEmail: 'pastor1@dlbc.org',
          status: 'scheduled',
          meetingMethod: 'google_meet',
          selectedTime: '2026-12-25T15:00:00.000Z',
        },
      },
    });

    let insertCount = 0;
    const deps = makeDeps({
      firestore: fs,
      tokenToEmail: { 'rt-p1': 'pastor1@dlbc.org' },
      onInsert: () => {
        insertCount += 1;
      },
    });

    // Unauthorized concurrent member call + authorized pastor calls in parallel
    const [memErr, p1Result, p2Result] = await Promise.all([
      createConsultationMeetingAsLeader(
        {
          consultationId: 'consult-race',
          callerUid: 'member-1',
          callerEmail: 'member1@dlbc.org',
          callerEmailVerified: true,
        },
        deps
      ).catch((e) => e),
      createConsultationMeetingAsLeader(
        {
          consultationId: 'consult-race',
          callerUid: 'pastor-1',
          callerEmail: 'pastor1@dlbc.org',
          callerEmailVerified: true,
        },
        deps
      ),
      createConsultationMeetingAsLeader(
        {
          consultationId: 'consult-race',
          callerUid: 'pastor-1',
          callerEmail: 'pastor1@dlbc.org',
          callerEmailVerified: true,
        },
        deps
      ),
    ]);

    assert.ok(memErr instanceof ConsultationAuthError);
    assert.equal(memErr.statusCode, 403);
    assert.equal(insertCount, 1, 'Parallel leader creation calls must coalesce into one Calendar event');
    assert.equal(p1Result.meetUrl, p2Result.meetUrl);

    // Join must reuse Firestore canonical URL with ZERO OAuth calls
    let oauthRefreshCount = 0;
    const zeroOAuthDeps = makeDeps({
      firestore: fs,
      tokenToEmail: {},
      onGetAccessToken: () => {
        oauthRefreshCount += 1;
      },
    });
    const memberJoin = await getConsultationMeetingForJoin(
      {
        consultationId: 'consult-race',
        callerUid: 'member-1',
        callerEmail: 'member1@dlbc.org',
        callerEmailVerified: true,
      },
      zeroOAuthDeps
    );
    assert.equal(memberJoin.meetUrl, p1Result.meetUrl);
    assert.equal(oauthRefreshCount, 0);

    await assert.rejects(
      () =>
        getConsultationMeetingForJoin(
          {
            consultationId: 'consult-race',
            callerUid: 'intruder-uid',
            callerEmail: 'intruder@dlbc.org',
            callerEmailVerified: true,
          },
          zeroOAuthDeps
        ),
      ConsultationAuthError
    );
    console.log('✓ Test 4 passed: Parallel creation safety, strict auth, and zero-OAuth join reuse verified');
  }

  // 5. Auto-backfill populates missing Meet links across leaderId/pastorId/assignedPastorId idempotently
  {
    resetMeetCachesForTests();
    const fs = createMockFirestore({
      leaderGoogleAuth: {
        'pastor-auto': {
          email: 'auto.pastor@dlbc.org',
          ...encryptToken('rt-auto'),
        },
      },
      users: {
        'pastor-auto': { email: 'auto.pastor@dlbc.org', displayName: 'Pastor Auto' },
      },
      consultations: {
        'c-by-pastorId': {
          memberId: 'm1',
          memberEmail: 'm1@dlbc.org',
          pastorId: 'pastor-auto',
          status: 'confirmed',
          meetingMethod: 'google_meet',
          selectedTime: '2026-12-28T10:00:00.000Z',
        },
        'c-by-assignedPastorId': {
          memberId: 'm2',
          memberEmail: 'm2@dlbc.org',
          assignedPastorId: 'pastor-auto',
          status: 'submitted',
          meetingMethod: 'google_meet',
          selectedTime: '2026-12-28T11:00:00.000Z',
        },
        'c-in-person': {
          memberId: 'm3',
          memberEmail: 'm3@dlbc.org',
          leaderId: 'pastor-auto',
          status: 'scheduled',
          meetingMethod: 'in_person',
          selectedTime: '2026-12-28T12:00:00.000Z',
        },
      },
    });

    const deps = makeDeps({
      firestore: fs,
      tokenToEmail: { 'rt-auto': 'auto.pastor@dlbc.org' },
    });

    const firstCount = await backfillPendingConsultationsWithMeetUrl(
      { leaderUid: 'pastor-auto', actorUid: 'pastor-auto', hostEmail: 'auto.pastor@dlbc.org' },
      deps
    );
    assert.equal(firstCount, 2, 'Should auto-generate Meet links for both pending Google Meet consultations');

    const doc1 = fs._dumpDoc('consultations', 'c-by-pastorId');
    const doc2 = fs._dumpDoc('consultations', 'c-by-assignedPastorId');
    const doc3 = fs._dumpDoc('consultations', 'c-in-person');
    assert.match(doc1?.meetUrl || '', /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    assert.match(doc2?.googleMeetUrl || '', /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    assert.equal(doc1?.meetingLinkStatus, 'active');
    assert.equal(doc2?.status, 'scheduled');
    assert.equal(doc3?.meetUrl, undefined);

    const secondCount = await backfillPendingConsultationsWithMeetUrl(
      { leaderUid: 'pastor-auto', actorUid: 'pastor-auto', hostEmail: 'auto.pastor@dlbc.org' },
      deps
    );
    assert.equal(secondCount, 0, 'Repeat backfill must be idempotent');
    console.log('✓ Test 5 passed: Auto-backfill generates & saves Meet links idempotently');
  }

  // 6. Error classification helpers and config validation
  {
    assert.equal(isInvalidGrantError({ response: { status: 400, data: { error: 'invalid_grant' } } }), true);
    assert.equal(isInvalidGrantError({ message: 'Token has been expired or revoked' }), false);
    assert.equal(isInvalidGrantError({ response: { status: 400, data: { error_description: 'Token has been revoked.' } } }), true);
    assert.ok(formatGoogleOAuthError({ response: { data: { error: 'invalid_grant' } } }) instanceof LeaderGoogleAuthRequiredError);
    assert.ok(new MeetingNotCreatedError('not ready', false).canCreateMeeting === false);

    const savedClientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    const emptyFs = createMockFirestore();
    await assert.rejects(() => getHostOAuth2Client('pastor-1', { firestore: emptyFs }), MeetConfigurationError);
    process.env.GOOGLE_OAUTH_CLIENT_ID = savedClientId;
    console.log('✓ Test 6 passed: Error helpers and missing OAuth client config check passed');
  }

  console.log('\nALL 6 GOOGLE MEET OAUTH & AUTO-GENERATION FLOW TESTS PASSED.');
}

runTests().catch((err) => {
  console.error('OAuth flow test failed:', err);
  process.exit(1);
});
