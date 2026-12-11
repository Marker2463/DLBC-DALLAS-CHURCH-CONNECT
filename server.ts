import express from "express";
import rateLimit from "express-rate-limit";
import path from "path";
import dotenv from "dotenv";
import { getCalendarClient, OAuth2Client } from "./src/server/googleLoader";
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import googleMeetRoutes from "./server/googleMeetRoutes";
import zoomOAuthRoutes from "./server/zoomOAuthRoutes";
import {
  buildCanonicalMeetingUpdatePayload,
  ConsultationAuthError,
  createConsultationMeetingAsLeader,
  createHostedMeeting,
  getConsultationMeetingForJoin,
  getHostOAuth2Client,
  HostedMeetingResult,
  isInvalidGrantError,
  LeaderGoogleAuthRequiredError,
  MeetConfigurationError,
  MeetingNotCreatedError,
  MeetSpaceRestrictionError,
  normalizeGoogleMeetUrl,
} from "./src/server/meet";
import {
  createConsultationZoomMeetingAsLeader,
  deletePastorZoomMeeting,
  LeaderZoomAuthRequiredError,
  updatePastorZoomMeeting,
  ZoomConfigurationError,
} from "./src/server/zoom";
import { isSyntheticMeetUrl } from "./src/lib/meetUrlUtils";
import {
  buildSlotDocId,
  getDateKeyAndSlotInTimeZone,
  normalizeSlotLabel,
  parseTimeParts,
  toSlotSlug,
} from "./src/lib/slotUtils";

dotenv.config();

class SlotConflictError extends Error {
  statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'SlotConflictError';
  }
}

class RequestValidationError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'RequestValidationError';
    this.statusCode = statusCode;
  }
}

function resolveSlotMetadata(
  leaderId: string | null,
  isoOrDate: string | Date,
  explicitDateKey?: string | null,
  explicitTimeSlot?: string | null
) {
  const startDate = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(startDate.getTime())) {
    throw new RequestValidationError('Invalid consultation start date or time.', 400);
  }

  let dateKey: string | null = null;
  let timeSlot: string | null = null;
  let slotSlug: string | null = null;

  if (
    explicitDateKey &&
    /^\d{4}-\d{2}-\d{2}$/.test(explicitDateKey.trim()) &&
    explicitTimeSlot &&
    parseTimeParts(explicitTimeSlot)
  ) {
    dateKey = explicitDateKey.trim();
    timeSlot = normalizeSlotLabel(explicitTimeSlot);
    slotSlug = toSlotSlug(timeSlot);
  } else {
    const derived = getDateKeyAndSlotInTimeZone(startDate);
    if (derived) {
      dateKey = derived.dateKey;
      timeSlot = derived.timeSlot;
      slotSlug = derived.slotSlug;
    }
  }

  const slotDocId =
    leaderId && dateKey && slotSlug
      ? buildSlotDocId(leaderId, dateKey, slotSlug)
      : null;

  return {
    startDate,
    dateKey,
    timeSlot,
    slotSlug,
    slotDocId,
  };
}

function isConsultationActiveStatus(status: unknown): boolean {
  const normalized = String(status || '').toLowerCase().trim();
  return !['cancelled', 'canceled', 'completed', 'archived'].includes(normalized);
}

function isValidSessionMeetingUrl(rawUrl: unknown, consultationId: string, method?: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || isSyntheticMeetUrl(trimmed, consultationId)) return null;

  if (method === 'zoom') {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase().endsWith('zoom.us')) {
        return trimmed;
      }
    } catch {
      return null;
    }
    return null;
  }

  // Accept valid Google Meet links (`https://meet.google.com/xxx-yyyy-zzz`) or Zoom URLs
  const meetNormalized = normalizeGoogleMeetUrl(trimmed);
  if (meetNormalized) return meetNormalized;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase().endsWith('zoom.us')) {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

function extractStoredConsultationUrls(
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
    const valid = isValidSessionMeetingUrl(candidate, consultationId, method);
    if (valid) {
      attendeeUrl = valid;
      break;
    }
  }

  const hostCandidates = [
    data?.hostMeetingLink,
    data?.meeting?.hostUrl,
    attendeeUrl,
  ];
  let hostUrl: string | null = attendeeUrl;
  for (const candidate of hostCandidates) {
    const valid = isValidSessionMeetingUrl(candidate, consultationId, method);
    if (valid) {
      hostUrl = valid;
      break;
    }
  }

  return { attendeeUrl, hostUrl };
}

// Rate limit & server-side helpers (meet provisioning & in-flight locks live in src/server/meet.ts)
const rateLimitValidateConfig = {
  trustProxy: false,
  xForwardedForHeader: false,
  forwardedHeader: false,
};

const apiGeneralRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  requestPropertyName: 'apiRateLimit',
  validate: rateLimitValidateConfig,
  message: { success: false, error: 'Too many requests. Please try again later.' },
});

const consultationReadRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  validate: rateLimitValidateConfig,
  message: { success: false, error: 'Too many schedule lookup requests. Please try again later.' },
});

const consultationMutationRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 40,
  standardHeaders: true,
  legacyHeaders: false,
  validate: rateLimitValidateConfig,
  message: { success: false, error: 'Too many consultation requests. Please try again later.' },
});

const consultationJoinRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  validate: rateLimitValidateConfig,
  message: { success: false, error: 'Too many consultation join requests. Please try again later.' },
});

const adminOperationRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  validate: rateLimitValidateConfig,
  message: { success: false, error: 'Too many administrative requests. Please try again later.' },
});

function getAdminFirestore() {
  if (!getApps().length) {
    const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
    const privateKey = process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n');
    const projectId = "dlbc-dallas-church-connect";

    if (clientEmail && privateKey) {
      initializeApp({
        credential: cert({
          projectId,
          clientEmail,
          privateKey,
        }),
        projectId,
      });
    } else {
      initializeApp({ projectId: "dlbc-dallas-church-connect" });
    }
  }
  const app = getApps()[0];
  const firestore = getFirestore(app, "ai-studio-dlbcchurchconnec-d51b846f-e39f-40ba-8929-2e22d9a82610");
  return firestore;
}

function getAdminAuth() {
  getAdminFirestore();
  return getAuth(getApps()[0]);
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Trust Cloud Run / GCP reverse proxy for client IP resolution and rate limiters
  app.set('trust proxy', 1);

  // Security Headers Middleware (Configured safely for AI Studio preview & iframe embedding)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json());
  app.use("/api", apiGeneralRateLimit);

  // Mount Canonical Google Meet & Individual Zoom Pastor OAuth Routes
  app.use("/api", googleMeetRoutes);
  app.use("/api", zoomOAuthRoutes);

  // Health check endpoint
  app.get("/api/health", consultationReadRateLimit, (req, res) => {
    res.json({ status: "ok" });
  });

  // Public (non-PII) booked slot inventory for a pastoral leader across a date window
  app.get("/api/consultations/booked-slots", consultationReadRateLimit, async (req, res) => {
    try {
      const leaderId = typeof req.query.leaderId === 'string' ? req.query.leaderId.trim() : '';
      const startDate = typeof req.query.startDate === 'string' ? req.query.startDate.trim() : '';
      const endDate = typeof req.query.endDate === 'string' ? req.query.endDate.trim() : '';

      if (!leaderId || leaderId.includes('/') || leaderId.length > 128) {
        return res.status(400).json({ success: false, error: "Invalid or missing leaderId query parameter." });
      }

      const firestore = getAdminFirestore();
      const slotMap = new Map<string, { dateKey: string; timeSlot: string; slotSlug: string }>();

      const isWithinWindow = (dKey: string) => {
        if (startDate && dKey < startDate) return false;
        if (endDate && dKey > endDate) return false;
        return true;
      };

      // 1. Read authoritative atomic locks in bookedSlots
      const bookedSnap = await firestore
        .collection('bookedSlots')
        .where('leaderId', '==', leaderId)
        .get();

      bookedSnap.forEach((docSnap) => {
        const d = docSnap.data();
        if (d?.status !== 'booked' || !d?.dateKey || !d?.slotSlug) return;
        if (!isWithinWindow(d.dateKey)) return;
        const key = `${d.dateKey}_${d.slotSlug}`;
        slotMap.set(key, {
          dateKey: d.dateKey,
          timeSlot: normalizeSlotLabel(d.timeSlot || ''),
          slotSlug: d.slotSlug,
        });
      });

      // 2. Reconcile any legacy active consultations lacking a bookedSlots document (returns zero PII)
      const consultSnap = await firestore
        .collection('consultations')
        .where('leaderId', '==', leaderId)
        .get();

      consultSnap.forEach((docSnap) => {
        const d = docSnap.data();
        if (!isConsultationActiveStatus(d?.status)) return;
        const iso = d?.scheduledStart || d?.selectedTime;
        let dateKey: string | null = typeof d?.dateKey === 'string' ? d.dateKey : null;
        let timeSlot: string | null = typeof d?.timeSlot === 'string' ? normalizeSlotLabel(d.timeSlot) : null;
        let slotSlug: string | null = typeof d?.slotSlug === 'string' ? d.slotSlug : (timeSlot ? toSlotSlug(timeSlot) : null);

        if ((!dateKey || !timeSlot || !slotSlug) && iso) {
          const derived = getDateKeyAndSlotInTimeZone(iso);
          if (derived) {
            dateKey = dateKey || derived.dateKey;
            timeSlot = timeSlot || derived.timeSlot;
            slotSlug = slotSlug || derived.slotSlug;
          }
        }

        if (!dateKey || !timeSlot || !slotSlug) return;
        if (!isWithinWindow(dateKey)) return;
        const key = `${dateKey}_${slotSlug}`;
        if (!slotMap.has(key)) {
          slotMap.set(key, { dateKey, timeSlot, slotSlug });
        }
      });

      return res.json({
        success: true,
        leaderId,
        slots: Array.from(slotMap.values()),
      });
    } catch (err: any) {
      console.error("[/api/consultations/booked-slots] Error:", err);
      return res.status(500).json({
        success: false,
        error: err?.message || "Failed to load booked slots.",
      });
    }
  });

  // Canonical Backend Consultation Creation Flow
  // Enforces authentication, future-only time validation, and atomic Firestore slot reservation to prevent double-booking.
  app.post("/api/consultations/create", consultationMutationRateLimit, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      if (!bearerToken) {
        return res.status(401).json({ success: false, error: 'Authentication token is required.' });
      }

      let callerUid: string;
      let callerEmail: string | null = null;
      let callerEmailVerified = false;
      let callerDisplayName: string | null = null;
      try {
        const decoded = await getAdminAuth().verifyIdToken(bearerToken);
        callerUid = decoded.uid;
        callerEmail = decoded.email ? decoded.email.toLowerCase().trim() : null;
        callerEmailVerified = decoded.email_verified === true;
        callerDisplayName = decoded.name || null;
      } catch {
        return res.status(401).json({ success: false, error: 'Invalid or expired authentication token.' });
      }

      const {
        memberName,
        memberEmail,
        leaderId,
        leaderName,
        leaderEmail,
        pastorId,
        pastorName,
        pastorEmail,
        category,
        urgency,
        reason,
        selectedTime,
        scheduledStart,
        scheduledEnd,
        dateKey: bodyDateKey,
        timeSlot: bodyTimeSlot,
        meetingMethod,
        meetingLocation,
        maskIdentity,
      } = req.body;

      // Always bind consultation ownership to the authenticated caller UID
      const memberId = callerUid;

      const rawStartTime = scheduledStart || selectedTime;
      if (!rawStartTime) {
        return res.status(400).json({ success: false, error: "Please select a valid consultation date and time." });
      }

      const parsedStart = new Date(rawStartTime);
      if (Number.isNaN(parsedStart.getTime())) {
        return res.status(400).json({ success: false, error: "Invalid consultation date or time." });
      }

      // Guardrail 1: Never allow booking dates or times in the past
      if (parsedStart.getTime() <= Date.now()) {
        return res.status(400).json({
          success: false,
          code: 'PAST_TIME_NOT_ALLOWED',
          error: "Cannot book a date or time in the past. Please select an upcoming time slot.",
        });
      }

      const firestore = getAdminFirestore();
      const consultationsCol = firestore.collection('consultations');
      const docRef = consultationsCol.doc();
      const consultationId = docRef.id;

      // 1. Resolve pastor/leader info
      const effectivePastorId = pastorId || leaderId || null;
      let resolvedPastorEmail = pastorEmail || leaderEmail ? (pastorEmail || leaderEmail).toLowerCase().trim() : null;
      let resolvedPastorName = pastorName || leaderName || 'Assigned Pastor';

      if (!resolvedPastorEmail && effectivePastorId) {
        try {
          const leaderUserSnap = await firestore.collection('users').doc(effectivePastorId).get();
          if (leaderUserSnap.exists) {
            const uData = leaderUserSnap.data();
            resolvedPastorEmail = uData?.email ? uData.email.toLowerCase().trim() : null;
            if (!resolvedPastorName && uData?.displayName) {
              resolvedPastorName = uData.displayName;
            }
          }
        } catch (uErr) {
          console.warn("[/api/consultations/create] Error looking up leader user doc:", uErr);
        }
      }

      let cleanMemberEmail =
        (callerEmailVerified ? callerEmail : null) ||
        (memberEmail ? String(memberEmail).toLowerCase().trim() : null);
      if (!cleanMemberEmail) {
        try {
          const memUserSnap = await firestore.collection('users').doc(callerUid).get();
          if (memUserSnap.exists && memUserSnap.data()?.email) {
            cleanMemberEmail = String(memUserSnap.data()!.email).toLowerCase().trim();
          }
        } catch {}
      }
      const cleanMemberName = maskIdentity ? 'Anonymous' : (memberName || callerDisplayName || 'Member');
      const chosenMethod = meetingMethod || 'google_meet';
      const finalStartTime = parsedStart.toISOString();
      const finalEndTime = scheduledEnd && !Number.isNaN(new Date(scheduledEnd).getTime())
        ? new Date(scheduledEnd).toISOString()
        : new Date(parsedStart.getTime() + 45 * 60000).toISOString();

      const slotMeta = resolveSlotMetadata(
        effectivePastorId,
        parsedStart,
        bodyDateKey,
        bodyTimeSlot
      );

      // Guardrail 2: Respect leader blackout dates and disabled weekly schedule days if configured
      if (effectivePastorId && slotMeta.dateKey) {
        try {
          const availSnap = await firestore.collection('availability').doc(effectivePastorId).get();
          if (availSnap.exists) {
            const avail = availSnap.data() || {};
            if (Array.isArray(avail.blackoutDates) && avail.blackoutDates.includes(slotMeta.dateKey)) {
              return res.status(400).json({
                success: false,
                code: 'DAY_UNAVAILABLE',
                error: "The selected counselor is unavailable on that date.",
              });
            }
            const weekdayName = new Intl.DateTimeFormat('en-US', {
              weekday: 'long',
              timeZone: 'UTC',
            }).format(new Date(`${slotMeta.dateKey}T12:00:00Z`));
            const daySchedule = avail.weeklySchedule?.[weekdayName];
            if (daySchedule && daySchedule.enabled === false) {
              return res.status(400).json({
                success: false,
                code: 'DAY_UNAVAILABLE',
                error: `The selected counselor does not accept consultations on ${weekdayName}.`,
              });
            }
          }
        } catch (availErr) {
          console.warn("[/api/consultations/create] Availability check notice:", availErr);
        }
      }

      const shortCode = Math.random().toString(36).substring(2, 8).toUpperCase();
      const nowIso = new Date().toISOString();

      const consultationData: any = {
        id: consultationId,
        memberId,
        memberEmail: cleanMemberEmail,
        memberName: cleanMemberName,
        leaderId: effectivePastorId,
        leaderName: resolvedPastorName,
        leaderEmail: resolvedPastorEmail,
        pastorId: effectivePastorId,
        pastorName: resolvedPastorName,
        pastorEmail: resolvedPastorEmail,
        category: category || 'Spiritual Guidance',
        urgency: urgency || 'standard',
        reason: reason || '',
        attachments: [],
        selectedTime: finalStartTime,
        scheduledStart: finalStartTime,
        scheduledEnd: finalEndTime,
        dateKey: slotMeta.dateKey,
        timeSlot: slotMeta.timeSlot,
        slotSlug: slotMeta.slotSlug,
        slotDocId: slotMeta.slotDocId,
        durationMinutes: 45,
        status: 'scheduled',
        isLocked: false,
        shortCode,
        meetingMethod: chosenMethod,
        meetingProvider: chosenMethod === 'in_person' ? null : (chosenMethod === 'zoom' ? 'zoom' : 'google_meet'),
        meetingLocation: chosenMethod === 'in_person' ? (meetingLocation || 'DLBC Dallas Church Sanctuary / Pastoral Suite') : null,
        meetingLink: null,
        hostMeetingLink: null,
        meetUrl: null,
        googleMeetUrl: null,
        calendarEventId: null,
        googleEventId: null,
        meetingHostId: effectivePastorId,
        meetingHostEmail: resolvedPastorEmail,
        meetingLinkStatus: chosenMethod === 'in_person' ? 'active' : 'pending',
        meeting: null,
        journeyTimeline: [
          {
            status: 'Request Submitted & Scheduled',
            timestamp: nowIso,
            description: chosenMethod === 'in_person'
              ? `In-person consultation confirmed at ${meetingLocation || 'DLBC Dallas Sanctuary'}.`
              : chosenMethod === 'zoom'
                ? `Consultation confirmed. Zoom meeting will be hosted through the assigned pastor's connected Zoom account.`
                : `Consultation confirmed. Video meeting will be hosted through the assigned pastor's Google account.`
          }
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      // Guardrail 3: Atomic Firestore Transaction to prevent concurrent double-booking
      await firestore.runTransaction(async (tx) => {
        const slotRef = slotMeta.slotDocId
          ? firestore.collection('bookedSlots').doc(slotMeta.slotDocId)
          : null;

        const slotSnap = slotRef ? await tx.get(slotRef) : null;
        const existingConsultsSnap = effectivePastorId
          ? await tx.get(consultationsCol.where('leaderId', '==', effectivePastorId))
          : null;

        if (slotSnap?.exists && slotSnap.data()?.status === 'booked') {
          throw new SlotConflictError(
            'This time slot was just reserved by another member. Please choose another available time.'
          );
        }

        if (existingConsultsSnap) {
          for (const existingDoc of existingConsultsSnap.docs) {
            const ed = existingDoc.data();
            if (!isConsultationActiveStatus(ed?.status)) continue;

            const existingSlotMatch =
              slotMeta.dateKey &&
              slotMeta.slotSlug &&
              ed?.dateKey === slotMeta.dateKey &&
              (ed?.slotSlug === slotMeta.slotSlug ||
                (ed?.timeSlot && toSlotSlug(ed.timeSlot) === slotMeta.slotSlug));

            const existingStartMs = new Date(ed?.scheduledStart || ed?.selectedTime || '').getTime();
            const exactInstantMatch =
              !Number.isNaN(existingStartMs) &&
              Math.abs(existingStartMs - parsedStart.getTime()) < 60_000;

            if (existingSlotMatch || exactInstantMatch) {
              throw new SlotConflictError(
                'This time slot is already booked. Please choose another available time.'
              );
            }
          }
        }

        tx.set(docRef, consultationData);

        if (slotRef && slotMeta.slotDocId && effectivePastorId && slotMeta.dateKey && slotMeta.timeSlot && slotMeta.slotSlug) {
          tx.set(slotRef, {
            slotDocId: slotMeta.slotDocId,
            leaderId: effectivePastorId,
            dateKey: slotMeta.dateKey,
            timeSlot: slotMeta.timeSlot,
            slotSlug: slotMeta.slotSlug,
            scheduledStart: finalStartTime,
            consultationId,
            status: 'booked',
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        }
      });

      // Auto-generate video meeting after atomic slot lock succeeds using ONLY the assigned pastor's own OAuth credentials
      let meetUrl: string | null = null;
      let hostUrl: string | null = null;
      let eventId: string | null = null;
      let hostedEmail: string | null = consultationData.meetingHostEmail || resolvedPastorEmail || null;
      let cohostAssigned = false;

      if (chosenMethod === 'zoom' && effectivePastorId) {
        try {
          const zoomRes = await createConsultationZoomMeetingAsLeader({
            consultationId,
            callerUid: effectivePastorId,
            callerEmail: resolvedPastorEmail,
            callerEmailVerified: true,
          });
          meetUrl = zoomRes.joinUrl;
          eventId = zoomRes.zoomMeetingId;
          hostedEmail = zoomRes.hostEmail || hostedEmail;
          Object.assign(consultationData, {
            meetingProvider: 'zoom',
            zoomMeetingId: zoomRes.zoomMeetingId,
            zoomJoinUrl: zoomRes.joinUrl,
            zoomHostEmail: zoomRes.hostEmail,
            zoomCreatedAt: zoomRes.createdAt,
            zoomUpdatedAt: zoomRes.updatedAt,
            meetingStatus: 'active',
            meetUrl: zoomRes.joinUrl,
            meetingLink: zoomRes.joinUrl,
            hostMeetingLink: null,
            calendarEventId: zoomRes.zoomMeetingId,
            eventId: zoomRes.zoomMeetingId,
            meetingHostId: effectivePastorId,
            meetingHostEmail: hostedEmail,
            meetingLinkStatus: 'active',
            meeting: {
              provider: 'zoom',
              url: zoomRes.joinUrl,
              externalId: zoomRes.zoomMeetingId,
              organizerEmail: hostedEmail,
              organizerType: 'leader_oauth',
              accessType: 'RESTRICTED',
              createdAt: zoomRes.createdAt,
              createdBy: effectivePastorId,
              status: 'active',
            },
          });
        } catch (zoomPrepErr: any) {
          console.info(
            '[/api/consultations/create] Deferred Zoom meeting creation until pastor connects Zoom account:',
            zoomPrepErr?.message || zoomPrepErr
          );
        }
      } else if (chosenMethod === 'google_meet' && effectivePastorId) {
        try {
          const hosted = await createHostedMeeting({
            consultationId,
            leaderUid: effectivePastorId,
            startIso: finalStartTime,
            endIso: finalEndTime,
            memberEmail: cleanMemberEmail,
            leaderEmail: resolvedPastorEmail,
            category: category || 'Spiritual Guidance',
            leaderName: resolvedPastorName,
            memberName: cleanMemberName,
          });
          meetUrl = hosted.meetUrl;
          hostUrl = hosted.meetUrl;
          eventId = hosted.eventId;
          hostedEmail = hosted.hostEmail;
          cohostAssigned = hosted.cohostAssigned;
        } catch (meetPrepErr: any) {
          console.info(
            '[/api/consultations/create] Deferred Google Meet auto-generation until pastor links Google account:',
            meetPrepErr?.message || meetPrepErr
          );
        }
      }

      if (chosenMethod === 'google_meet' && meetUrl) {
        const canonicalUpdate = buildCanonicalMeetingUpdatePayload({
          meetUrl,
          hostMeetingLink: hostUrl || meetUrl,
          eventId,
          provider: 'google_meet',
          meetingHostId: effectivePastorId,
          meetingHostEmail: hostedEmail,
          organizerType: 'leader_oauth',
          cohostAssigned,
          accessType: 'RESTRICTED',
          createdBy: effectivePastorId || memberId,
          existingCreatedAt: nowIso,
        });
        Object.assign(consultationData, canonicalUpdate);
        await docRef.update(canonicalUpdate);
      }

      return res.json({
        success: true,
        consultationId,
        meetingLink: meetUrl,
        consultation: consultationData,
      });
    } catch (err: any) {
      if (err instanceof SlotConflictError) {
        return res.status(409).json({
          success: false,
          code: 'SLOT_ALREADY_BOOKED',
          error: err.message,
        });
      }
      if (err instanceof RequestValidationError) {
        return res.status(err.statusCode).json({
          success: false,
          error: err.message,
        });
      }
      console.error("[/api/consultations/create] Error creating consultation:", err);
      return res.status(500).json({
        success: false,
        error: err?.message || "Failed to create consultation.",
      });
    }
  });



  app.post("/api/calendar/schedule", consultationMutationRateLimit, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      if (!bearerToken) {
        return res.status(401).json({ success: false, error: 'Authentication token is required.' });
      }
      let callerUid: string;
      let callerEmail: string | null = null;
      let callerEmailVerified = false;
      try {
        const decoded = await getAdminAuth().verifyIdToken(bearerToken);
        callerUid = decoded.uid;
        callerEmail = decoded.email ? decoded.email.toLowerCase().trim() : null;
        callerEmailVerified = decoded.email_verified === true;
      } catch {
        return res.status(401).json({ success: false, error: 'Invalid or expired authentication token.' });
      }

      const verifiedEmail = callerEmailVerified && callerEmail ? callerEmail : null;
      const { consultationId, title, memberEmail, leaderEmail, selectedTime } = req.body;

      if (!selectedTime && !consultationId) {
        return res.status(400).json({ success: false, error: "Missing required appointment fields (consultationId or selectedTime)." });
      }

      if (consultationId && typeof consultationId === 'string') {
        const firestore = getAdminFirestore();
        const docRef = firestore.collection('consultations').doc(consultationId.trim());
        const snap = await docRef.get();
        if (!snap.exists) {
          return res.status(404).json({ success: false, error: 'Consultation record not found.' });
        }

        const googleAccessToken =
          typeof req.body?.googleAccessToken === 'string' && req.body.googleAccessToken.trim()
            ? req.body.googleAccessToken.trim()
            : typeof req.headers['x-google-access-token'] === 'string' && req.headers['x-google-access-token'].trim()
              ? req.headers['x-google-access-token'].trim()
              : null;

        const result = await createConsultationMeetingAsLeader({
          consultationId: consultationId.trim(),
          callerUid,
          callerEmail,
          callerEmailVerified,
          googleAccessToken,
        });

        return res.json({
          success: true,
          eventId: result.eventId,
          calendarEventId: result.eventId,
          googleMeetUrl: result.meetUrl,
          hostMeetingLink: result.hostMeetingLink,
          meetUrl: result.meetUrl,
          meetingHostEmail: result.meetingHostEmail,
          organizerType: result.organizerType,
          cohostAssigned: result.cohostAssigned,
          accessType: result.accessType,
        });
      }

      // Direct non-consultation calendar scheduling requires an explicit staff role
      const firestore = getAdminFirestore();
      const userSnap = await firestore.collection('users').doc(callerUid).get();
      const callerRole = userSnap.exists ? String(userSnap.data()?.role || 'member').toLowerCase() : 'member';
      const isStaff =
        ['pastor', 'leader', 'admin'].includes(callerRole) ||
        (verifiedEmail === 'markeroladipo@gmail.com');

      if (!isStaff) {
        return res.status(403).json({
          success: false,
          error: 'Only authorized pastors, leaders, or admins can schedule standalone calendar events.',
        });
      }

      const startTime = new Date(selectedTime);
      if (Number.isNaN(startTime.getTime())) {
        return res.status(400).json({ success: false, error: 'Invalid selectedTime value.' });
      }
      const endTime = new Date(startTime.getTime() + 45 * 60000);

      const hosted: HostedMeetingResult = await createHostedMeeting({
        consultationId: `sched-${Date.now()}`,
        leaderUid: callerUid,
        startIso: startTime.toISOString(),
        endIso: endTime.toISOString(),
        memberEmail: memberEmail || null,
        leaderEmail: leaderEmail || verifiedEmail || null,
        category: title || 'Pastoral Consultation',
        leaderName: 'Pastoral Leader',
        memberName: 'Member',
      });

      return res.json({
        success: true,
        eventId: hosted.eventId,
        calendarEventId: hosted.eventId,
        googleMeetUrl: hosted.meetUrl,
        hostMeetingLink: hosted.meetUrl,
        meetUrl: hosted.meetUrl,
        meetingHostEmail: hosted.hostEmail,
        organizerType: 'leader_oauth',
        cohostAssigned: hosted.cohostAssigned,
        accessType: hosted.accessType,
      });
    } catch (error: any) {
      if (error instanceof ConsultationAuthError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      if (error instanceof LeaderGoogleAuthRequiredError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      if (error instanceof MeetConfigurationError || error instanceof MeetSpaceRestrictionError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      if (isInvalidGrantError(error)) {
        return res.status(422).json({
          success: false,
          code: 'LEADER_GOOGLE_AUTH_REQUIRED',
          error: 'Your Google Calendar authorization expired or was revoked (invalid_grant). Please reconnect your Google account in Settings.',
        });
      }
      const errMsg = error?.response?.data?.error?.message || error?.message || "Failed to schedule Google Calendar event.";
      console.info("[/api/calendar/schedule] Error:", errMsg);
      return res.status(422).json({
        success: false,
        code: 'LEADER_GOOGLE_AUTH_REQUIRED',
        error: errMsg,
      });
    }
  });

  app.put("/api/calendar/update", consultationMutationRateLimit, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      if (!bearerToken) {
        return res.status(401).json({ success: false, error: 'Authentication token is required.' });
      }

      let callerUid: string;
      let callerEmail: string | null = null;
      let callerEmailVerified = false;
      try {
        const decoded = await getAdminAuth().verifyIdToken(bearerToken);
        callerUid = decoded.uid;
        callerEmail = decoded.email ? decoded.email.toLowerCase().trim() : null;
        callerEmailVerified = decoded.email_verified === true;
      } catch {
        return res.status(401).json({ success: false, error: 'Invalid or expired authentication token.' });
      }

      const firestore = getAdminFirestore();
      let isAuthorizedStaff = callerEmailVerified && callerEmail === 'markeroladipo@gmail.com';
      if (!isAuthorizedStaff) {
        const uSnap = await firestore.collection('users').doc(callerUid).get();
        const role = uSnap.exists ? String(uSnap.data()?.role || '') : '';
        isAuthorizedStaff = role === 'pastor' || role === 'leader' || role === 'admin';
      }
      if (!isAuthorizedStaff) {
        return res.status(403).json({
          success: false,
          error: 'Only authorized pastors, leaders, or admins can update calendar events.',
        });
      }

      const { eventId, selectedTime, leaderId } = req.body;
      if (!eventId || !selectedTime || typeof eventId !== 'string') {
        return res.status(400).json({ success: false, error: "Missing required fields (eventId, selectedTime)." });
      }

      const startTime = new Date(selectedTime);
      if (Number.isNaN(startTime.getTime())) {
        return res.status(400).json({ success: false, error: "Invalid selectedTime value." });
      }
      const endTime = new Date(startTime.getTime() + 45 * 60000);

      const { oauth2Client } = await getHostOAuth2Client(
        typeof leaderId === 'string' && leaderId.trim() ? leaderId.trim() : callerUid
      );
      const calendar = await getCalendarClient(oauth2Client);

      const response = await calendar.events.patch({
        calendarId: "primary",
        eventId,
        sendUpdates: "all",
        requestBody: {
          start: { dateTime: startTime.toISOString(), timeZone: "UTC" },
          end: { dateTime: endTime.toISOString(), timeZone: "UTC" }
        },
      });

      return res.json({ success: true, eventId: response.data.id });
    } catch (error: any) {
      if (error instanceof LeaderGoogleAuthRequiredError || error instanceof MeetConfigurationError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      console.error("Google Calendar Update Error:", error);
      const errMsg = error?.response?.data?.error?.message || error?.message || "Failed to update Google Calendar event.";
      return res.status(500).json({ success: false, error: errMsg });
    }
  });

  app.post("/api/consultations/confirm", consultationMutationRateLimit, async (req, res) => {
    try {
      const {
        consultationId,
        selectedTime,
        meetingMethod,
        meetingProvider,
        provider: bodyProvider,
        googleAccessToken: bodyGoogleAccessToken,
      } = req.body;
      const googleAccessToken =
        typeof bodyGoogleAccessToken === 'string' && bodyGoogleAccessToken.trim()
          ? bodyGoogleAccessToken.trim()
          : typeof req.headers['x-google-access-token'] === 'string' && req.headers['x-google-access-token'].trim()
            ? req.headers['x-google-access-token'].trim()
            : null;
      if (!consultationId) {
        return res.status(400).json({ success: false, error: 'Missing consultationId' });
      }

      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
      const idToken = bearerToken || req.body.idToken;
      if (!idToken) {
        return res.status(401).json({ success: false, error: 'Authentication token is required.' });
      }

      let callerUid: string;
      let callerEmail: string | null = null;
      let callerEmailVerified = false;
      let callerName: string | null = null;
      try {
        const decoded = await getAdminAuth().verifyIdToken(idToken);
        callerUid = decoded.uid;
        callerEmail = decoded.email ? decoded.email.toLowerCase().trim() : null;
        callerEmailVerified = decoded.email_verified === true;
        callerName = decoded.name || null;
      } catch (authErr: any) {
        console.warn('[server.ts] confirm verifyIdToken failed:', authErr?.message);
        return res.status(401).json({ success: false, error: 'Invalid or expired authentication token.' });
      }

      const verifiedCallerEmail = callerEmailVerified && callerEmail ? callerEmail : null;
      const firestore = getAdminFirestore();
      const docRef = firestore.collection('consultations').doc(consultationId);
      const docSnap = await docRef.get();
      if (!docSnap.exists) {
        return res.status(404).json({ success: false, error: 'Consultation record not found.' });
      }

      const data = docSnap.data() || {};

      // Verify caller is assigned leader/pastor or admin (only confirm unassigned if verified staff)
      const isAssignedLeader =
        data.leaderId === callerUid ||
        data.pastorId === callerUid ||
        data.assignedPastorId === callerUid ||
        Boolean(
          verifiedCallerEmail && (
            data.leaderEmail?.toLowerCase().trim() === verifiedCallerEmail ||
            data.pastorEmail?.toLowerCase().trim() === verifiedCallerEmail
          )
        );
      const hasAssignedLeader = Boolean(data.leaderId || data.pastorId || data.assignedPastorId);

      let isAdminUser = verifiedCallerEmail === 'markeroladipo@gmail.com';
      let isStaffUser = isAdminUser;
      try {
        const uSnap = await firestore.collection('users').doc(callerUid).get();
        if (uSnap.exists) {
          const uData = uSnap.data();
          callerName = callerName || uData?.displayName || null;
          if (uData?.role === 'admin') {
            isAdminUser = true;
            isStaffUser = true;
          } else if (uData?.role === 'pastor' || uData?.role === 'leader') {
            isStaffUser = true;
          }
        }
      } catch (uErr) {
        console.warn('[server.ts] confirm role lookup warning:', uErr);
      }

      if (!isAssignedLeader && !isAdminUser && !(isStaffUser && !hasAssignedLeader)) {
        return res.status(403).json({
          success: false,
          error: 'Only the assigned pastor/leader or an admin can confirm this consultation.',
        });
      }

      if (String(data.status || '').toLowerCase().trim() === 'cancelled') {
        return res.status(400).json({
          success: false,
          error: 'Cancelled consultations cannot be confirmed.',
        });
      }

      const resolvedTime = selectedTime || data.selectedTime || data.scheduledStart || data.scheduledAt || new Date().toISOString();
      const startDate = new Date(resolvedTime);
      if (Number.isNaN(startDate.getTime())) {
        return res.status(400).json({ success: false, error: 'Invalid consultation start date/time.' });
      }

      const durationMinutes = Number(data.durationMinutes) > 0 ? Number(data.durationMinutes) : 45;
      const endDate = new Date(startDate.getTime() + durationMinutes * 60_000);
      const startIso = startDate.toISOString();
      const endIso = endDate.toISOString();
      const nowIso = new Date().toISOString();

      const rawMethod = meetingProvider || bodyProvider || meetingMethod || data.meetingProvider || data.meetingMethod || 'google_meet';
      const resolvedMethod = (rawMethod === 'zoom' ? 'zoom' : rawMethod === 'in_person' ? 'in_person' : 'google_meet') as 'google_meet' | 'zoom' | 'in_person';
      const resolvedLeaderUid = data.leaderId || data.pastorId || data.assignedPastorId || callerUid;
      const resolvedLeaderName = data.leaderName || data.pastorName || callerName || 'Pastoral Leader';
      const resolvedLeaderEmail = data.leaderEmail || data.pastorEmail || verifiedCallerEmail || null;

      let trustedMemberEmail = data.memberEmail || null;
      if (!trustedMemberEmail && data.memberId) {
        try {
          const memSnap = await firestore.collection('users').doc(String(data.memberId)).get();
          if (memSnap.exists && memSnap.data()?.email) {
            trustedMemberEmail = String(memSnap.data()!.email).toLowerCase().trim();
          }
        } catch {}
      }

      let meetUrl: string | null = null;
      let hostUrl: string | null = null;
      let eventId: string | null = data.calendarEventId || data.googleEventId || data.meeting?.externalId || null;
      let hostEmail: string | null = data.meetingHostEmail || resolvedLeaderEmail || null;
      const organizerType: 'leader_oauth' | 'manual' =
        data.meetingOrganizerType === 'manual' ? 'manual' : 'leader_oauth';
      let cohostAssigned = false;

      const { attendeeUrl: storedExistingMeet, hostUrl: storedExistingHost } =
        extractStoredConsultationUrls(data, consultationId);

      const existingTimeline = Array.isArray(data.journeyTimeline) ? data.journeyTimeline : [];
      const alreadyHasConfirmedStep = existingTimeline.some(
        (step: any) => step?.status === 'Pastor Confirmed'
      );
      const updatedTimeline = alreadyHasConfirmedStep
        ? existingTimeline
        : [
            ...existingTimeline,
            {
              status: 'Pastor Confirmed',
              timestamp: nowIso,
              description:
                resolvedMethod === 'in_person'
                  ? `In-person pastoral consultation confirmed at ${data.meetingLocation || 'Church Sanctuary'}.`
                  : resolvedMethod === 'zoom'
                    ? 'Consultation confirmed by the pastor/leader and Zoom session created.'
                    : 'Consultation confirmed by the pastor/leader and video session link generated.',
            },
          ];

      const baseUpdatePayload: Record<string, any> = {
        status: 'scheduled',
        isLocked: true,
        meetingMethod: resolvedMethod,
        meetingProvider: resolvedMethod === 'in_person' ? null : resolvedMethod,
        scheduledStart: startIso,
        scheduledEnd: endIso,
        selectedTime: resolvedTime,
        leaderId: data.leaderId || resolvedLeaderUid,
        pastorId: data.pastorId || resolvedLeaderUid,
        leaderName: data.leaderName || resolvedLeaderName,
        leaderEmail: resolvedLeaderEmail,
        confirmedAt: data.confirmedAt || nowIso,
        confirmedBy: callerUid,
        journeyTimeline: updatedTimeline,
        updatedAt: nowIso,
      };

      if (resolvedMethod === 'in_person') {
        baseUpdatePayload.meetingLocation = data.meetingLocation || 'Church Sanctuary';
        await docRef.update(baseUpdatePayload);
      } else if (resolvedMethod === 'zoom') {
        // Persist schedule/provider choice first so Zoom creation uses exact confirmed start time
        await docRef.update(baseUpdatePayload);
        const zoomRes = await createConsultationZoomMeetingAsLeader({
          consultationId,
          callerUid,
          callerEmail,
          callerEmailVerified,
          callerIsAdmin: isAdminUser,
        });
        meetUrl = zoomRes.joinUrl;
        hostUrl = zoomRes.startUrl;
        eventId = zoomRes.zoomMeetingId;
        hostEmail = zoomRes.hostEmail || hostEmail;
      } else {
        if (storedExistingMeet && isValidSessionMeetingUrl(storedExistingMeet, consultationId, 'google_meet')) {
          meetUrl = storedExistingMeet;
          hostUrl = storedExistingHost || storedExistingMeet;
          cohostAssigned = Boolean(data.meetingCoHostAssigned);
        } else {
          const hosted = await createHostedMeeting({
            consultationId,
            leaderUid: resolvedLeaderUid,
            startIso,
            endIso,
            memberEmail: trustedMemberEmail,
            leaderEmail: resolvedLeaderEmail || verifiedCallerEmail,
            category: data.category || 'Spiritual Guidance',
            leaderName: resolvedLeaderName,
            memberName: data.memberName || 'Member',
            googleAccessToken,
          });
          meetUrl = hosted.meetUrl;
          hostUrl = hosted.meetUrl;
          eventId = hosted.eventId;
          hostEmail = hosted.hostEmail;
          cohostAssigned = hosted.cohostAssigned;
        }

        if (meetUrl) {
          Object.assign(
            baseUpdatePayload,
            buildCanonicalMeetingUpdatePayload({
              meetUrl,
              hostMeetingLink: hostUrl || meetUrl,
              eventId: eventId || `firebase-confirm-${consultationId}`,
              provider: 'google_meet',
              meetingHostId: resolvedLeaderUid,
              meetingHostEmail: hostEmail,
              organizerType,
              cohostAssigned,
              accessType: 'RESTRICTED',
              createdBy: callerUid,
              existingCreatedAt: data.meetingCreatedAt || data.meeting?.createdAt || null,
              nowIso,
            })
          );
        }
        await docRef.update(baseUpdatePayload);
      }

      return res.json({
        success: true,
        consultationId,
        meetingProvider: resolvedMethod === 'in_person' ? null : resolvedMethod,
        meetUrl,
        zoomJoinUrl: resolvedMethod === 'zoom' ? meetUrl : undefined,
        googleMeetUrl: resolvedMethod === 'google_meet' ? meetUrl : undefined,
        hostMeetingLink: hostUrl || meetUrl,
        startUrl: resolvedMethod === 'zoom' ? hostUrl : undefined,
        meetingLink: meetUrl,
        eventId,
        meetingHostEmail: hostEmail,
        organizerType,
        cohostAssigned,
        accessType: 'RESTRICTED',
      });
    } catch (error: any) {
      if (error instanceof LeaderGoogleAuthRequiredError) {
        console.info('[/api/consultations/confirm] Pastor Google auth required:', error.message);
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      if (error instanceof LeaderZoomAuthRequiredError || error instanceof ZoomConfigurationError) {
        console.info('[/api/consultations/confirm] Pastor Zoom auth/config notice:', error.message);
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      if (error instanceof MeetConfigurationError || error instanceof MeetSpaceRestrictionError) {
        console.info('[/api/consultations/confirm] Google Meet setup/restriction notice:', error.message);
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      const isGrantErr = isInvalidGrantError(error);
      if (isGrantErr) {
        return res.status(422).json({
          success: false,
          code: 'LEADER_GOOGLE_AUTH_REQUIRED',
          error: 'Your Google Calendar authorization expired or was revoked (invalid_grant). Please reconnect your Google account in Settings.',
        });
      }
      console.error('Server error in confirm route:', error);
      return res.status(500).json({
        success: false,
        error: error?.message || 'Failed to confirm consultation.',
      });
    }
  });

  /**
   * POST /api/consultations/meeting-link
   * Allows the assigned pastor/leader (or admin) to save or update a verified Google Meet link
   * straight into Firebase `consultations/{consultationId}` so both member and pastor can join securely.
   */
  app.post("/api/consultations/meeting-link", consultationMutationRateLimit, async (req, res) => {
    try {
      const consultationId = typeof req.body?.consultationId === 'string' ? req.body.consultationId.trim() : '';
      const rawMeetUrl = typeof req.body?.meetUrl === 'string' ? req.body.meetUrl.trim() : '';

      if (!consultationId || consultationId.includes('/') || consultationId.length > 128) {
        return res.status(400).json({ success: false, error: 'Valid consultationId is required.' });
      }

      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      if (!bearerToken) {
        return res.status(401).json({ success: false, error: 'Authentication token is required.' });
      }

      let callerUid: string;
      let callerEmail: string | null = null;
      let callerEmailVerified = false;
      try {
        const decoded = await getAdminAuth().verifyIdToken(bearerToken);
        callerUid = decoded.uid;
        callerEmail = decoded.email ? decoded.email.toLowerCase().trim() : null;
        callerEmailVerified = decoded.email_verified === true;
      } catch {
        return res.status(401).json({ success: false, error: 'Invalid or expired authentication token.' });
      }

      const verifiedCallerEmail = callerEmailVerified && callerEmail ? callerEmail : null;
      const normalizedMeetUrl = normalizeGoogleMeetUrl(rawMeetUrl);
      if (!normalizedMeetUrl) {
        return res.status(400).json({
          success: false,
          error: 'Please enter a valid Google Meet URL (e.g. https://meet.google.com/abc-defg-hij).',
        });
      }

      const firestore = getAdminFirestore();
      const docRef = firestore.collection('consultations').doc(consultationId);
      const docSnap = await docRef.get();
      if (!docSnap.exists) {
        return res.status(404).json({ success: false, error: 'Consultation record not found.' });
      }

      const data = docSnap.data() || {};
      const statusNormalized = String(data.status || '').toLowerCase().trim();
      if (statusNormalized === 'cancelled' || statusNormalized === 'canceled' || statusNormalized === 'archived') {
        return res.status(400).json({
          success: false,
          error: 'Cancelled or archived consultations cannot be updated.',
        });
      }

      const isAssignedLeader =
        data.leaderId === callerUid ||
        data.pastorId === callerUid ||
        data.assignedPastorId === callerUid ||
        Boolean(
          verifiedCallerEmail &&
            (data.leaderEmail?.toLowerCase().trim() === verifiedCallerEmail ||
              data.pastorEmail?.toLowerCase().trim() === verifiedCallerEmail)
        );
      const hasAssignedLeader = Boolean(data.leaderId || data.pastorId || data.assignedPastorId);

      let isAdminUser = verifiedCallerEmail === 'markeroladipo@gmail.com';
      let isStaffUser = isAdminUser;
      const uSnap = await firestore.collection('users').doc(callerUid).get();
      const role = uSnap.exists ? String(uSnap.data()?.role || '') : '';
      if (role === 'admin') {
        isAdminUser = true;
        isStaffUser = true;
      } else if (role === 'pastor' || role === 'leader') {
        isStaffUser = true;
      }

      if (!isAssignedLeader && !isAdminUser && !(isStaffUser && !hasAssignedLeader)) {
        return res.status(403).json({
          success: false,
          error: 'Only the assigned pastor/leader or an admin can update this meeting link.',
        });
      }

      const nowIso = new Date().toISOString();
      const eventId = data.calendarEventId || data.googleEventId || `firebase-direct-${consultationId}`;

      await docRef.update(
        buildCanonicalMeetingUpdatePayload({
          meetUrl: normalizedMeetUrl,
          hostMeetingLink: normalizedMeetUrl,
          eventId,
          provider: 'google_meet',
          meetingHostId: data.leaderId || data.pastorId || callerUid,
          meetingHostEmail: data.meetingHostEmail || data.leaderEmail || verifiedCallerEmail || null,
          organizerType: 'manual',
          createdBy: data.meeting?.createdBy || callerUid,
          existingCreatedAt: data.meetingCreatedAt || data.meeting?.createdAt || null,
          nowIso,
        })
      );

      return res.json({
        success: true,
        consultationId,
        meetUrl: normalizedMeetUrl,
        googleMeetUrl: normalizedMeetUrl,
        hostMeetingLink: normalizedMeetUrl,
        meetingLink: normalizedMeetUrl,
      });
    } catch (error: any) {
      console.error('[/api/consultations/meeting-link] Error:', error);
      return res.status(500).json({
        success: false,
        error: error?.message || 'Failed to save Google Meet link.',
      });
    }
  });

  app.post("/api/consultations/join", consultationJoinRateLimit, async (req, res) => {
    try {
      const consultationId = typeof req.body?.consultationId === 'string' ? req.body.consultationId.trim() : '';
      if (!consultationId || consultationId.includes('/') || consultationId.length > 128) {
        return res.status(400).json({ success: false, error: 'Missing or invalid consultationId' });
      }

      // 1. ALWAYS verify Firebase ID Token BEFORE accessing Firestore or provisioning meetings
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      const idToken = bearerToken || (typeof req.body?.idToken === 'string' ? req.body.idToken.trim() : null);

      if (!idToken) {
        return res.status(401).json({ success: false, error: 'Authentication token is required.' });
      }

      let callerUid: string;
      let callerEmail: string | null = null;
      let callerEmailVerified = false;
      let callerName: string | null = null;
      try {
        const decoded = await getAdminAuth().verifyIdToken(idToken);
        callerUid = decoded.uid;
        callerEmail = decoded.email ? decoded.email.toLowerCase().trim() : null;
        callerEmailVerified = decoded.email_verified === true;
        callerName = decoded.name || null;
      } catch (authErr: any) {
        console.warn('[server.ts] verifyIdToken failed:', authErr?.message);
        return res.status(401).json({ success: false, error: 'Invalid or expired authentication token.' });
      }

      const result = await getConsultationMeetingForJoin({
        consultationId,
        callerUid,
        callerEmail,
        callerEmailVerified,
        callerName,
      });

      const joinResponse: Record<string, any> = {
        success: true,
        meetingProvider: result.meetingProvider,
        url: result.meetUrl,
        meetUrl: result.meetUrl,
        meetingLink: result.zoomJoinUrl || result.meetUrl,
        eventId: result.eventId,
        meetingHostEmail: result.meetingHostEmail,
        organizerType: result.organizerType,
        cohostAssigned: result.cohostAssigned,
        accessType: result.accessType,
        role: result.isHostCaller ? 'host' : 'participant',
        reused: result.reused,
      };

      if (result.meetingProvider === 'google_meet') {
        joinResponse.googleMeetUrl = result.meetUrl;
      } else {
        joinResponse.zoomJoinUrl = result.zoomJoinUrl || result.meetUrl;
      }

      if (result.isHostCaller && result.hostMeetingLink) {
        joinResponse.hostMeetingLink = result.hostMeetingLink;
        if (result.meetingProvider === 'zoom') {
          joinResponse.startUrl = result.hostMeetingLink;
        }
      }

      return res.json(joinResponse);
    } catch (error: any) {
      if (error instanceof ConsultationAuthError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      if (error instanceof MeetingNotCreatedError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          canCreateMeeting: error.canCreateMeeting,
          error: error.message,
        });
      }
      if (error instanceof LeaderZoomAuthRequiredError || error instanceof ZoomConfigurationError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      if (error instanceof MeetConfigurationError || error instanceof MeetSpaceRestrictionError) {
        console.info('[/api/consultations/join] Meet config/restriction notice:', error.message);
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      console.error('Server error in join route:', error);
      return res.status(500).json({ success: false, error: error?.message || 'Unable to join consultation session' });
    }
  });

  app.post("/api/consultations/reschedule", consultationMutationRateLimit, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      if (!bearerToken) {
        return res.status(401).json({ success: false, error: 'Authentication token is required.' });
      }

      let callerUid: string;
      let callerEmail: string | null = null;
      let callerEmailVerified = false;
      try {
        const decoded = await getAdminAuth().verifyIdToken(bearerToken);
        callerUid = decoded.uid;
        callerEmail = decoded.email ? decoded.email.toLowerCase().trim() : null;
        callerEmailVerified = decoded.email_verified === true;
      } catch {
        return res.status(401).json({ success: false, error: 'Invalid or expired authentication token.' });
      }

      const { consultationId, selectedTime, dateKey: bodyDateKey, timeSlot: bodyTimeSlot, actor } = req.body;
      if (!consultationId || typeof consultationId !== 'string' || consultationId.includes('/') || consultationId.length > 128 || !selectedTime) {
        return res.status(400).json({ success: false, error: "Missing or invalid fields (consultationId, selectedTime)." });
      }

      const startTime = new Date(selectedTime);
      if (Number.isNaN(startTime.getTime())) {
        return res.status(400).json({ success: false, error: "Invalid rescheduled date or time." });
      }

      if (startTime.getTime() <= Date.now()) {
        return res.status(400).json({
          success: false,
          code: 'PAST_TIME_NOT_ALLOWED',
          error: "Cannot reschedule a consultation to a past date or time.",
        });
      }

      const firestore = getAdminFirestore();
      const verifiedCallerEmail = callerEmailVerified && callerEmail ? callerEmail : null;
      let isAdminCaller = verifiedCallerEmail === 'markeroladipo@gmail.com';
      if (!isAdminCaller) {
        const uSnap = await firestore.collection('users').doc(callerUid).get();
        if (uSnap.exists && uSnap.data()?.role === 'admin') {
          isAdminCaller = true;
        }
      }

      const docRef = firestore.collection('consultations').doc(consultationId);
      const nowIso = new Date().toISOString();

      let externalId: string | undefined;
      let provider: string = 'google_meet';
      let zoomLeaderUid: string | null = null;
      let durationMinutes = 45;
      const startIso = startTime.toISOString();

      await firestore.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists) {
          throw new RequestValidationError("Consultation not found.", 404);
        }

        const data = snap.data() || {};
        const isParticipant =
          isAdminCaller ||
          data.memberId === callerUid ||
          data.leaderId === callerUid ||
          data.pastorId === callerUid ||
          data.assignedPastorId === callerUid ||
          Boolean(
            verifiedCallerEmail &&
              (data.memberEmail?.toLowerCase().trim() === verifiedCallerEmail ||
                data.leaderEmail?.toLowerCase().trim() === verifiedCallerEmail ||
                data.pastorEmail?.toLowerCase().trim() === verifiedCallerEmail)
          );
        if (!isParticipant) {
          throw new RequestValidationError("Only the consultation member, assigned pastor/leader, or an admin can reschedule this session.", 403);
        }

        if (!isConsultationActiveStatus(data.status)) {
          throw new RequestValidationError("Cancelled or completed consultations cannot be rescheduled.", 400);
        }

        externalId = data.zoomMeetingId || data.meeting?.externalId || data.calendarEventId || data.googleEventId;
        provider = data.meetingProvider || data.meeting?.provider || (data.meetingMethod === 'zoom' ? 'zoom' : 'google_meet');
        zoomLeaderUid = data.pastorId || data.leaderId || data.assignedPastorId || null;
        durationMinutes = Number(data.durationMinutes) > 0 ? Number(data.durationMinutes) : 45;

        const leaderId = data.leaderId || data.pastorId || null;
        const newSlotMeta = resolveSlotMetadata(leaderId, startTime, bodyDateKey, bodyTimeSlot);

        const oldSlotDocId: string | null =
          data.slotDocId ||
          (leaderId && (data.scheduledStart || data.selectedTime)
            ? resolveSlotMetadata(
                leaderId,
                data.scheduledStart || data.selectedTime,
                data.dateKey,
                data.timeSlot
              ).slotDocId
            : null);

        const oldSlotRef = oldSlotDocId
          ? firestore.collection('bookedSlots').doc(oldSlotDocId)
          : null;
        const newSlotRef = newSlotMeta.slotDocId
          ? firestore.collection('bookedSlots').doc(newSlotMeta.slotDocId)
          : null;

        const oldSlotSnap = oldSlotRef ? await tx.get(oldSlotRef) : null;
        const newSlotSnap =
          newSlotRef && newSlotMeta.slotDocId !== oldSlotDocId
            ? await tx.get(newSlotRef)
            : oldSlotSnap;

        const leaderConsultsSnap = leaderId
          ? await tx.get(firestore.collection('consultations').where('leaderId', '==', leaderId))
          : null;

        // Check conflict against new slot if changing slot
        if (newSlotMeta.slotDocId !== oldSlotDocId && newSlotSnap?.exists) {
          const nd = newSlotSnap.data();
          if (nd?.status === 'booked' && nd?.consultationId !== consultationId) {
            throw new SlotConflictError(
              "That time slot is already booked. Please choose another available time."
            );
          }
        }

        if (leaderConsultsSnap) {
          for (const otherDoc of leaderConsultsSnap.docs) {
            if (otherDoc.id === consultationId) continue;
            const od = otherDoc.data();
            if (!isConsultationActiveStatus(od?.status)) continue;

            const slotMatch =
              newSlotMeta.dateKey &&
              newSlotMeta.slotSlug &&
              od?.dateKey === newSlotMeta.dateKey &&
              (od?.slotSlug === newSlotMeta.slotSlug ||
                (od?.timeSlot && toSlotSlug(od.timeSlot) === newSlotMeta.slotSlug));

            const otherMs = new Date(od?.scheduledStart || od?.selectedTime || '').getTime();
            const instantMatch =
              !Number.isNaN(otherMs) && Math.abs(otherMs - startTime.getTime()) < 60_000;

            if (slotMatch || instantMatch) {
              throw new SlotConflictError(
                "That time slot is already booked. Please choose another available time."
              );
            }
          }
        }

        // Release old slot if changing
        if (
          oldSlotRef &&
          oldSlotDocId !== newSlotMeta.slotDocId &&
          oldSlotSnap?.exists &&
          (!oldSlotSnap.data()?.consultationId || oldSlotSnap.data()?.consultationId === consultationId)
        ) {
          tx.delete(oldSlotRef);
        }

        // Claim new slot
        if (
          newSlotRef &&
          newSlotMeta.slotDocId &&
          leaderId &&
          newSlotMeta.dateKey &&
          newSlotMeta.timeSlot &&
          newSlotMeta.slotSlug
        ) {
          tx.set(newSlotRef, {
            slotDocId: newSlotMeta.slotDocId,
            leaderId,
            dateKey: newSlotMeta.dateKey,
            timeSlot: newSlotMeta.timeSlot,
            slotSlug: newSlotMeta.slotSlug,
            scheduledStart: startIso,
            consultationId,
            status: 'booked',
            createdAt:
              newSlotMeta.slotDocId === oldSlotDocId && oldSlotSnap?.exists
                ? oldSlotSnap.data()?.createdAt || nowIso
                : nowIso,
            updatedAt: nowIso,
          });
        }

        const endTime = new Date(startTime.getTime() + durationMinutes * 60000);
        const existingTimeline = Array.isArray(data.journeyTimeline) ? data.journeyTimeline : [];
        const formattedNewTime = new Intl.DateTimeFormat('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        }).format(startTime);

        tx.update(docRef, {
          scheduledStart: startIso,
          selectedTime: startIso,
          scheduledEnd: endTime.toISOString(),
          dateKey: newSlotMeta.dateKey,
          timeSlot: newSlotMeta.timeSlot,
          slotSlug: newSlotMeta.slotSlug,
          slotDocId: newSlotMeta.slotDocId,
          originallyRequestedTime:
            data.originallyRequestedTime || data.scheduledStart || data.selectedTime || null,
          journeyTimeline: [
            ...existingTimeline,
            {
              status: 'Rescheduled',
              timestamp: nowIso,
              description: `Meeting rescheduled to ${formattedNewTime} by ${actor === 'leader' ? 'pastor/leader' : 'member'}.`,
            },
          ],
          updatedAt: nowIso,
        });
      });

      // Update provider if meeting exists; meeting URL does NOT change
      if (externalId) {
        try {
          if (provider === 'zoom' && zoomLeaderUid) {
            await updatePastorZoomMeeting({
              leaderUid: zoomLeaderUid,
              zoomMeetingId: externalId,
              startTimeIso: startIso,
              durationMinutes,
            });
          }
        } catch (updateErr: any) {
          console.warn("[server.ts] Provider update on reschedule warning:", updateErr?.message);
        }
      }

      return res.json({ success: true, scheduledStart: startIso });
    } catch (error: any) {
      if (error instanceof SlotConflictError) {
        return res.status(409).json({ success: false, code: 'SLOT_ALREADY_BOOKED', error: error.message });
      }
      if (error instanceof RequestValidationError) {
        return res.status(error.statusCode).json({ success: false, error: error.message });
      }
      console.error("Reschedule Error:", error);
      return res.status(500).json({ success: false, error: error?.message || "Failed to reschedule consultation." });
    }
  });

  app.post("/api/consultations/cancel", consultationMutationRateLimit, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      if (!bearerToken) {
        return res.status(401).json({ success: false, error: 'Authentication token is required.' });
      }

      let callerUid: string;
      let callerEmail: string | null = null;
      let callerEmailVerified = false;
      try {
        const decoded = await getAdminAuth().verifyIdToken(bearerToken);
        callerUid = decoded.uid;
        callerEmail = decoded.email ? decoded.email.toLowerCase().trim() : null;
        callerEmailVerified = decoded.email_verified === true;
      } catch {
        return res.status(401).json({ success: false, error: 'Invalid or expired authentication token.' });
      }

      const verifiedCallerEmail = callerEmailVerified && callerEmail ? callerEmail : null;
      const { consultationId, cancelledBy, reason, cancellationReason } = req.body;
      if (!consultationId || typeof consultationId !== 'string' || consultationId.includes('/') || consultationId.length > 128) {
        return res.status(400).json({ success: false, error: "Missing or invalid consultationId." });
      }

      const firestore = getAdminFirestore();
      let isAdminCaller = verifiedCallerEmail === 'markeroladipo@gmail.com';
      if (!isAdminCaller) {
        const uSnap = await firestore.collection('users').doc(callerUid).get();
        if (uSnap.exists && uSnap.data()?.role === 'admin') {
          isAdminCaller = true;
        }
      }

      const docRef = firestore.collection('consultations').doc(consultationId);
      const nowIso = new Date().toISOString();

      let externalId: string | undefined;
      let provider: string = 'google_meet';
      let zoomLeaderUid: string | null = null;

      await firestore.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists) {
          throw new RequestValidationError("Consultation not found.", 404);
        }

        const data = snap.data() || {};
        const isParticipant =
          isAdminCaller ||
          data.memberId === callerUid ||
          data.leaderId === callerUid ||
          data.pastorId === callerUid ||
          data.assignedPastorId === callerUid ||
          Boolean(
            verifiedCallerEmail &&
              (data.memberEmail?.toLowerCase().trim() === verifiedCallerEmail ||
                data.leaderEmail?.toLowerCase().trim() === verifiedCallerEmail ||
                data.pastorEmail?.toLowerCase().trim() === verifiedCallerEmail)
          );
        if (!isParticipant) {
          throw new RequestValidationError("Only the consultation member, assigned pastor/leader, or an admin can cancel this consultation.", 403);
        }

        externalId = data.zoomMeetingId || data.meeting?.externalId || data.calendarEventId || data.googleEventId;
        provider = data.meetingProvider || data.meeting?.provider || (data.meetingMethod === 'zoom' ? 'zoom' : 'google_meet');
        zoomLeaderUid = data.pastorId || data.leaderId || data.assignedPastorId || null;

        const leaderId = data.leaderId || data.pastorId || null;
        let derivedSlotDocId: string | null = data.slotDocId || null;
        if (!derivedSlotDocId && leaderId && (data.scheduledStart || data.selectedTime)) {
          try {
            derivedSlotDocId = resolveSlotMetadata(
              leaderId,
              data.scheduledStart || data.selectedTime,
              data.dateKey,
              data.timeSlot
            ).slotDocId;
          } catch {
            derivedSlotDocId = null;
          }
        }

        const slotRef = derivedSlotDocId
          ? firestore.collection('bookedSlots').doc(derivedSlotDocId)
          : null;
        const slotSnap = slotRef ? await tx.get(slotRef) : null;

        // Also locate any bookedSlots lock referencing this consultationId
        const linkedSlotsSnap = await tx.get(
          firestore.collection('bookedSlots').where('consultationId', '==', consultationId)
        );

        // Release slot locks owned by this consultation so the slot immediately becomes bookable again
        if (
          slotRef &&
          slotSnap?.exists &&
          (!slotSnap.data()?.consultationId || slotSnap.data()?.consultationId === consultationId)
        ) {
          tx.delete(slotRef);
        }
        linkedSlotsSnap.docs.forEach((sDoc) => {
          tx.delete(sDoc.ref);
        });

        if (String(data.status || '').toLowerCase().trim() === 'cancelled') {
          return;
        }

        const finalReason = cancellationReason || reason || '';
        const actor = cancelledBy === 'member' ? 'member' : 'leader';

        const updatedTimeline = [
          ...(data.journeyTimeline || []),
          {
            status: 'Cancelled',
            timestamp: nowIso,
            description: `Consultation was cancelled by ${actor === 'member' ? 'the member' : 'the pastor/leader'}.${finalReason ? ` Reason: ${finalReason}` : ''}`
          }
        ];

        tx.update(docRef, {
          status: 'cancelled',
          cancelledAt: nowIso,
          cancelledBy: actor,
          cancellationReason: finalReason || null,
          meetingLinkStatus: 'expired',
          'meeting.status': 'inactive',
          journeyTimeline: updatedTimeline,
          updatedAt: nowIso,
        });
      });

      if (externalId) {
        try {
          if (provider === 'zoom' && zoomLeaderUid) {
            await deletePastorZoomMeeting({
              leaderUid: zoomLeaderUid,
              zoomMeetingId: externalId,
            });
          }
        } catch (delErr: any) {
          console.warn("[server.ts] Provider deletion on cancel warning:", delErr?.message);
        }
      }

      return res.json({ success: true });
    } catch (error: any) {
      if (error instanceof RequestValidationError) {
        return res.status(error.statusCode).json({ success: false, error: error.message });
      }
      console.error("Cancel Error:", error);
      return res.status(500).json({ success: false, error: error?.message || "Failed to cancel consultation." });
    }
  });

  // Standalone instant test room creation to verify Google Meet immediately (authenticated staff only)
  app.post("/api/consultations/create-test-meeting", adminOperationRateLimit, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      if (!bearerToken) {
        return res.status(401).json({ success: false, error: 'Authentication token is required.' });
      }
      let callerUid: string;
      let callerEmail: string | null = null;
      try {
        const decoded = await getAdminAuth().verifyIdToken(bearerToken);
        callerUid = decoded.uid;
        callerEmail = decoded.email_verified === true && decoded.email
          ? decoded.email.toLowerCase().trim()
          : null;
        const uSnap = await getAdminFirestore().collection('users').doc(decoded.uid).get();
        const role = uSnap.exists ? String(uSnap.data()?.role || '') : '';
        if (!['pastor', 'leader', 'admin'].includes(role) && callerEmail !== 'markeroladipo@gmail.com') {
          return res.status(403).json({ success: false, error: 'Only pastors, leaders, or admins can create test meetings.' });
        }
      } catch {
        return res.status(401).json({ success: false, error: 'Invalid or expired authentication token.' });
      }

      const { userDisplayName } = req.body;
      const startTime = new Date();
      const endTime = new Date(startTime.getTime() + 45 * 60000);

      const hosted: HostedMeetingResult = await createHostedMeeting({
        consultationId: `test-${Date.now()}`,
        leaderUid: callerUid,
        startIso: startTime.toISOString(),
        endIso: endTime.toISOString(),
        leaderEmail: callerEmail,
        category: 'Room Connection Test',
        leaderName: userDisplayName || 'Pastoral Leader',
        memberName: 'Test Participant',
      });

      return res.json({
        success: true,
        meetUrl: hosted.meetUrl,
        eventId: hosted.eventId,
        accessType: hosted.accessType,
        meetingHostEmail: hosted.hostEmail,
      });
    } catch (err: any) {
      if (err instanceof LeaderGoogleAuthRequiredError || err instanceof MeetConfigurationError || err instanceof MeetSpaceRestrictionError) {
        return res.status(err.statusCode).json({
          success: false,
          code: err.code,
          error: err.message,
        });
      }
      console.error('Test meeting creation error:', err);
      return res.status(500).json({ success: false, error: err.message || 'Failed to create test meeting.' });
    }
  });

  // Bulk cleanup endpoint to purge legacy synthetic fake links from Firestore (admin only)
  app.post("/api/consultations/cleanup-synthetic-links", adminOperationRateLimit, async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      if (!bearerToken) {
        return res.status(401).json({ success: false, error: 'Authentication token is required.' });
      }
      try {
        const decoded = await getAdminAuth().verifyIdToken(bearerToken);
        const uSnap = await getAdminFirestore().collection('users').doc(decoded.uid).get();
        const role = uSnap.exists ? String(uSnap.data()?.role || '') : '';
        const verifiedEmail = decoded.email_verified === true && decoded.email
          ? decoded.email.toLowerCase().trim()
          : null;
        if (role !== 'admin' && verifiedEmail !== 'markeroladipo@gmail.com') {
          return res.status(403).json({ success: false, error: 'Admin authorization required.' });
        }
      } catch {
        return res.status(401).json({ success: false, error: 'Invalid or expired authentication token.' });
      }

      const firestore = getAdminFirestore();
      const snapshot = await firestore.collection('consultations').get();
      let cleaned = 0;
      const batch = firestore.batch();
      snapshot.forEach(docSnap => {
        const data = docSnap.data();
        const existing = data.meetUrl || data.googleMeetUrl || data.meetingLink;
        if (existing && isSyntheticMeetUrl(existing, docSnap.id)) {
          console.warn(`[Batch Cleanup] Purging fake link for ${docSnap.id}: ${existing}`);
          batch.update(docSnap.ref, {
            meetUrl: null,
            googleMeetUrl: null,
            meetingLink: null,
            meetingLinkStatus: 'pending',
            updatedAt: new Date().toISOString()
          });
          cleaned++;
        }
      });
      if (cleaned > 0) {
        await batch.commit();
      }
      return res.json({ success: true, cleanedCount: cleaned });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Ensure ANY unmatched /api/* route returns JSON 404, never falling through to HTML
  app.all("/api/*", consultationReadRateLimit, (req, res) => {
    res.status(404).json({
      success: false,
      error: `API route not found: ${req.method} ${req.originalUrl || req.url}`,
    });
  });

  // Vite middleware for development (initialized asynchronously so port 3000 binds immediately)
  if (process.env.NODE_ENV !== "production") {
    const viteMiddlewaresPromise = import("vite").then(async ({ createServer: createViteServer }) => {
      const vite = await createViteServer({
        server: { middlewareMode: true, hmr: false, ws: false, watch: null },
        appType: "spa",
      });
      return vite.middlewares;
    });
    viteMiddlewaresPromise.catch((viteErr) => {
      console.error("[Vite Middleware Init Error]:", viteErr);
    });

    app.use(async (req, res, next) => {
      try {
        const middlewares = await viteMiddlewaresPromise;
        return middlewares(req, res, next);
      } catch (err) {
        return next(err);
      }
    });
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    const spaFallbackRateLimit = rateLimit({
      windowMs: 60_000,
      limit: 100,
      standardHeaders: true,
      legacyHeaders: false,
      validate: {
        trustProxy: false,
        xForwardedForHeader: false,
        forwardedHeader: false,
      },
    });
    app.get("*", spaFallbackRateLimit, (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Global JSON error handler for Express
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error("[Express Global Error]:", err);
    if (res.headersSent) {
      return next(err);
    }
    res.status(err.status || 500).json({
      success: false,
      error: err.message || "Internal server error",
    });
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
