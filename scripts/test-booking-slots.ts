import assert from 'node:assert/strict';
import { addDays, subDays } from 'date-fns';
import {
  MAX_BOOKING_WEEKS,
  buildSlotDocId,
  computeDaySlotSummary,
  formatDateKey,
  getWeekDays,
  isDayInPast,
  isSlotBookable,
  normalizeSlotLabel,
  toSlotSlug,
} from '../src/lib/slotUtils';
import { adminDb } from '../server/firebaseAdmin';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

function runUnitTests() {
  console.log('1. Running unit tests for 7-day pagination, past-time guardrails & slot inventory...');

  // Simulate Wednesday Dec 2, 2026 at 10:00 AM local time
  const simulatedNow = new Date(2026, 11, 2, 10, 0, 0, 0);
  const week0 = getWeekDays(0, simulatedNow);
  assert.equal(week0.length, 7, 'Week block must contain 7 days');
  assert.equal(formatDateKey(week0[0]), formatDateKey(simulatedNow), 'First day of block must be Today');
  assert.equal(formatDateKey(week0[6]), formatDateKey(addDays(simulatedNow, 6)), 'Last day of block must be Today + 6');

  // Block 0 starts on Today and moves forward; Yesterday must still be marked in the past
  assert.equal(isDayInPast(subDays(simulatedNow, 1), simulatedNow), true, 'Yesterday must be past');
  assert.equal(isDayInPast(week0[0], simulatedNow), false, 'Today (day 0) must NOT be past');
  assert.equal(isDayInPast(week0[1], simulatedNow), false, 'Tomorrow (day 1) must NOT be past');
  assert.equal(isDayInPast(week0[6], simulatedNow), false, 'Today + 6 must NOT be past');

  // Previous week clamps at 0; Next week advances by 7 days
  assert.deepEqual(
    getWeekDays(-2, simulatedNow).map(formatDateKey),
    week0.map(formatDateKey),
    'Negative week offset must clamp to week 0'
  );
  const week1 = getWeekDays(1, simulatedNow);
  assert.equal(
    formatDateKey(week1[0]),
    formatDateKey(addDays(week0[0], 7)),
    'Week 1 must start 7 days after Week 0'
  );
  assert.deepEqual(
    getWeekDays(MAX_BOOKING_WEEKS + 5, simulatedNow).map(formatDateKey),
    getWeekDays(MAX_BOOKING_WEEKS, simulatedNow).map(formatDateKey),
    'Week offset above MAX_BOOKING_WEEKS must clamp cleanly'
  );

  // Today bookings: past blocked, any upcoming future slot allowed (no 1h notice cutoff)
  assert.equal(isSlotBookable('9:00 AM', simulatedNow, simulatedNow), false, 'Past slot today must be blocked');
  assert.equal(isSlotBookable('10:30 AM', simulatedNow, simulatedNow), true, 'Same-day future slot within availability must be bookable');
  assert.equal(isSlotBookable('1:00 PM', simulatedNow, simulatedNow), true, 'Later future slot today must be bookable');

  // Yesterday must never be bookable
  const yesterday = subDays(simulatedNow, 1);
  assert.equal(isSlotBookable('7:00 PM', yesterday, simulatedNow), false, 'Any slot on a past day must be blocked');

  // Normalization equivalence
  assert.equal(normalizeSlotLabel('09:00 AM'), '9:00 AM');
  assert.equal(normalizeSlotLabel('13:00'), '1:00 PM');
  assert.equal(toSlotSlug('9:00 AM'), '0900');
  assert.equal(toSlotSlug('09:00'), '0900');
  assert.equal(
    buildSlotDocId('leader_1', '2026-12-03', '9:00 AM'),
    buildSlotDocId('leader_1', '2026-12-03', '09:00'),
    'Slot doc ID must be identical for equivalent time representations'
  );

  // Live slot subtraction + full state
  const tomorrow = addDays(simulatedNow, 1);
  const baseSummary = computeDaySlotSummary(null, tomorrow, new Set(), simulatedNow);
  assert.equal(baseSummary.availableSlots.length, 7);

  const oneBooked = computeDaySlotSummary(null, tomorrow, new Set(['0900']), simulatedNow);
  assert.equal(oneBooked.availableSlots.length, 6, 'Booking 1 slot must decrement available count by 1');
  assert.equal(oneBooked.availableSlots.includes('9:00 AM'), false);

  const allSlugs = new Set(baseSummary.futureSlots.map(toSlotSlug));
  const fullSummary = computeDaySlotSummary(null, tomorrow, allSlugs, simulatedNow);
  assert.equal(fullSummary.availableSlots.length, 0);
  assert.equal(fullSummary.isFullyBooked, true);

  console.log('   ✓ Unit tests passed');
}

const FIREBASE_WEB_API_KEY = 'AIzaSyD_qDevRG_VtrBh1anEAWRVWgPLtlG9qhg';

async function createEphemeralTestUser(label: string): Promise<{ uid: string; idToken: string }> {
  const email = `tmp_slot_${label}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@example.com`;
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
  assert.equal(res.status, 200, `Failed to sign up ephemeral test user: ${data?.error?.message || res.status}`);
  return { uid: String(data.localId), idToken: String(data.idToken) };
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

async function runApiIntegrationTests() {
  console.log('2. Running API integration tests against live server & Firestore...');
  const testLeaderId = `test_leader_${Date.now()}`;
  const createdConsultationIds: string[] = [];
  const touchedSlotDocIds: string[] = [];
  const ephemeralTokens: string[] = [];

  try {
    // Health check
    const healthRes = await fetch(`${BASE_URL}/api/health`);
    assert.equal(healthRes.status, 200, 'Server health check must succeed');

    // Provision two ephemeral Firebase Auth members and clean them up in finally{}
    const [userA, userB] = await Promise.all([
      createEphemeralTestUser('a'),
      createEphemeralTestUser('b'),
    ]);
    ephemeralTokens.push(userA.idToken, userB.idToken);

    // Unauthenticated create must be blocked cleanly (401)
    const unauthCreateRes = await fetch(`${BASE_URL}/api/consultations/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        memberId: 'spoofed_member',
        leaderId: testLeaderId,
        selectedTime: addDays(new Date(), 2).toISOString(),
        meetingMethod: 'in_person',
      }),
    });
    assert.equal(unauthCreateRes.status, 401, 'Unauthenticated booking creation must return HTTP 401');

    // A. Reject booking in the past (yesterday)
    const pastDate = subDays(new Date(), 1);
    const pastDateKey = formatDateKey(pastDate);
    const pastRes = await fetch(`${BASE_URL}/api/consultations/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userA.idToken}`,
      },
      body: JSON.stringify({
        memberId: userA.uid,
        leaderId: testLeaderId,
        leaderName: 'Test Leader',
        selectedTime: pastDate.toISOString(),
        scheduledStart: pastDate.toISOString(),
        dateKey: pastDateKey,
        timeSlot: '9:00 AM',
        meetingMethod: 'in_person',
      }),
    });
    assert.equal(pastRes.status, 400, 'Booking a past date must return HTTP 400');

    // B. Book a future slot (tomorrow + 1 9:00 AM)
    const targetDay = addDays(new Date(), 2);
    targetDay.setHours(9, 0, 0, 0);
    const targetDateKey = formatDateKey(targetDay);
    const targetIso = targetDay.toISOString();
    const firstSlotId = buildSlotDocId(testLeaderId, targetDateKey, '9:00 AM');
    touchedSlotDocIds.push(firstSlotId);

    const createPayload = {
      memberId: userA.uid,
      memberName: 'Member A',
      leaderId: testLeaderId,
      leaderName: 'Test Leader',
      selectedTime: targetIso,
      scheduledStart: targetIso,
      dateKey: targetDateKey,
      timeSlot: '9:00 AM',
      meetingMethod: 'in_person',
    };

    // Simulate two simultaneous members racing for the exact same slot!
    const [race1, race2] = await Promise.all([
      fetch(`${BASE_URL}/api/consultations/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userA.idToken}`,
        },
        body: JSON.stringify(createPayload),
      }),
      fetch(`${BASE_URL}/api/consultations/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userB.idToken}`,
        },
        body: JSON.stringify({ ...createPayload, memberId: userB.uid, memberName: 'Member B' }),
      }),
    ]);

    const statuses = [race1.status, race2.status].sort();
    assert.deepEqual(statuses, [200, 409], 'Concurrent race for identical slot must yield exactly one 200 and one 409');

    const winnerBody = race1.status === 200 ? await race1.json() : await race2.json();
    const winnerToken = race1.status === 200 ? userA.idToken : userB.idToken;
    const loserToken = race1.status === 200 ? userB.idToken : userA.idToken;
    const firstConsultationId = winnerBody.consultationId as string;
    assert.ok(firstConsultationId, 'Winning request must return consultationId');
    createdConsultationIds.push(firstConsultationId);

    // Non-owner user must receive 403 when attempting to reschedule or cancel another member's booking
    const forbiddenCancelRes = await fetch(`${BASE_URL}/api/consultations/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${loserToken}`,
      },
      body: JSON.stringify({
        consultationId: firstConsultationId,
        cancelledBy: 'member',
      }),
    });
    assert.equal(forbiddenCancelRes.status, 403, 'Unauthorized user cancelling another member consultation must return 403');

    // C. Verify GET /api/consultations/booked-slots lists the reserved slot with zero PII
    const bookedRes = await fetch(
      `${BASE_URL}/api/consultations/booked-slots?leaderId=${encodeURIComponent(
        testLeaderId
      )}&startDate=${encodeURIComponent(targetDateKey)}&endDate=${encodeURIComponent(targetDateKey)}`
    );
    assert.equal(bookedRes.status, 200);
    const bookedBody = await bookedRes.json();
    assert.equal(bookedBody.slots.length, 1);
    assert.equal(bookedBody.slots[0].slotSlug, '0900');
    assert.equal((bookedBody.slots[0] as any).memberName, undefined, 'Booked slots endpoint must not expose member PII');

    // D. Reschedule to 10:30 AM -> must free 9:00 AM and lock 10:30 AM
    const newDay = new Date(targetDay);
    newDay.setHours(10, 30, 0, 0);
    const newSlotId = buildSlotDocId(testLeaderId, targetDateKey, '10:30 AM');
    touchedSlotDocIds.push(newSlotId);

    const pastReschedRes = await fetch(`${BASE_URL}/api/consultations/reschedule`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${winnerToken}`,
      },
      body: JSON.stringify({
        consultationId: firstConsultationId,
        selectedTime: subDays(new Date(), 1).toISOString(),
      }),
    });
    assert.equal(pastReschedRes.status, 400, 'Rescheduling to a past time must return HTTP 400');

    const reschedRes = await fetch(`${BASE_URL}/api/consultations/reschedule`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${winnerToken}`,
      },
      body: JSON.stringify({
        consultationId: firstConsultationId,
        selectedTime: newDay.toISOString(),
        dateKey: targetDateKey,
        timeSlot: '10:30 AM',
        actor: 'member',
      }),
    });
    assert.equal(reschedRes.status, 200, 'Reschedule to open future slot must succeed');

    const bookedAfterResched = await (
      await fetch(
        `${BASE_URL}/api/consultations/booked-slots?leaderId=${encodeURIComponent(testLeaderId)}`
      )
    ).json();
    assert.deepEqual(
      bookedAfterResched.slots.map((s: any) => s.slotSlug),
      ['1030'],
      'Old 9:00 AM slot must be freed and 10:30 AM locked after reschedule'
    );

    // E. Cancel consultation -> must free 10:30 AM so another member can book it
    const cancelRes = await fetch(`${BASE_URL}/api/consultations/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${winnerToken}`,
      },
      body: JSON.stringify({
        consultationId: firstConsultationId,
        cancelledBy: 'member',
        cancellationReason: 'Automated integration test cleanup',
      }),
    });
    assert.equal(cancelRes.status, 200, 'Cancellation must succeed');

    const bookedAfterCancel = await (
      await fetch(
        `${BASE_URL}/api/consultations/booked-slots?leaderId=${encodeURIComponent(testLeaderId)}`
      )
    ).json();
    assert.equal(bookedAfterCancel.slots.length, 0, 'Cancelled appointment must free its slot immediately');

    // Verify slot can now be rebooked
    const rebookRes = await fetch(`${BASE_URL}/api/consultations/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userA.idToken}`,
      },
      body: JSON.stringify({
        memberId: userA.uid,
        memberName: 'Member C',
        leaderId: testLeaderId,
        leaderName: 'Test Leader',
        selectedTime: newDay.toISOString(),
        scheduledStart: newDay.toISOString(),
        dateKey: targetDateKey,
        timeSlot: '10:30 AM',
        meetingMethod: 'in_person',
      }),
    });
    assert.equal(rebookRes.status, 200, 'Freed slot must be bookable again after cancellation');
    const rebookBody = await rebookRes.json();
    createdConsultationIds.push(rebookBody.consultationId);

    console.log('   ✓ API integration tests passed (auth, ownership check, race prevention, reschedule swap, cancel release & rebook)');
  } finally {
    await Promise.all(ephemeralTokens.map((t) => deleteEphemeralTestUser(t)));
    // Cleanup all test documents from Firestore so zero synthetic records remain
    for (const cId of createdConsultationIds) {
      await adminDb.collection('consultations').doc(cId).delete().catch(() => {});
    }
    for (const sId of touchedSlotDocIds) {
      await adminDb.collection('bookedSlots').doc(sId).delete().catch(() => {});
    }
    const leftovers = await adminDb
      .collection('bookedSlots')
      .where('leaderId', '==', testLeaderId)
      .get()
      .catch(() => null);
    if (leftovers) {
      await Promise.all(leftovers.docs.map((d) => d.ref.delete().catch(() => {})));
    }
  }
}

async function main() {
  runUnitTests();
  await runApiIntegrationTests();
  console.log('\nALL SCHEDULING & SLOT GUARDRAIL TESTS PASSED.');
}

main().catch((err) => {
  console.error('\nTEST FAILURE:', err);
  process.exit(1);
});
