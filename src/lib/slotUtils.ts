import { addDays, format, isBefore, isSameDay, startOfDay } from 'date-fns';
import type { LeaderAvailability } from './firebase';

export const MIN_LEAD_HOURS = 0;
export const MAX_BOOKING_WEEKS = 8;
export const CHURCH_TIME_ZONE = 'America/Chicago';

export const DEFAULT_SLOTS = [
  '9:00 AM',
  '10:30 AM',
  '1:00 PM',
  '2:30 PM',
  '4:00 PM',
  '5:30 PM',
  '7:00 PM',
] as const;

export const SUNDAY_DEFAULT_SLOTS = [
  '2:00 PM',
  '3:30 PM',
  '5:00 PM',
] as const;

/**
 * Parse a time slot string like "9:00 AM", "09:00 AM", or "14:30" into 24-hour { hours, minutes }.
 */
export function parseTimeParts(slotStr: string): { hours: number; minutes: number } | null {
  if (!slotStr || typeof slotStr !== 'string') return null;
  const trimmed = slotStr.trim();

  const match12 = trimmed.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (match12) {
    let hours = parseInt(match12[1], 10);
    const minutes = parseInt(match12[2], 10);
    const period = match12[3].toUpperCase();
    if (hours < 1 || hours > 12 || minutes < 0 || minutes > 59) return null;
    if (period === 'PM' && hours < 12) hours += 12;
    if (period === 'AM' && hours === 12) hours = 0;
    return { hours, minutes };
  }

  const match24 = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (match24) {
    const hours = parseInt(match24[1], 10);
    const minutes = parseInt(match24[2], 10);
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
    return { hours, minutes };
  }

  return null;
}

/**
 * Normalizes any valid slot label ("09:00 AM", "14:30") into canonical 12-hour format ("9:00 AM", "2:30 PM").
 */
export function normalizeSlotLabel(slotStr: string): string {
  const parts = parseTimeParts(slotStr);
  if (!parts) return slotStr.trim().replace(/^0(?=\d:)/, '');
  const period = parts.hours >= 12 ? 'PM' : 'AM';
  const hour12 = parts.hours % 12 === 0 ? 12 : parts.hours % 12;
  const mins = String(parts.minutes).padStart(2, '0');
  return `${hour12}:${mins} ${period}`;
}

/**
 * Canonical 24-hour HHmm slug for Firestore document IDs and deduplication (e.g. "9:00 AM" -> "0900").
 */
export function toSlotSlug(slotStr: string): string {
  const parts = parseTimeParts(slotStr);
  if (parts) {
    return `${String(parts.hours).padStart(2, '0')}${String(parts.minutes).padStart(2, '0')}`;
  }
  return slotStr.replace(/[^a-zA-Z0-9]/g, '').toUpperCase() || 'SLOT';
}

/**
 * Apply a slot string onto baseDate using local hours & minutes.
 */
export function parseSlotToDate(slotStr: string, baseDate: Date): Date {
  const result = new Date(baseDate);
  const parts = parseTimeParts(slotStr);
  if (parts) {
    result.setHours(parts.hours, parts.minutes, 0, 0);
  }
  return result;
}

export function formatDateKey(date: Date): string {
  return format(date, 'yyyy-MM-dd');
}

/**
 * Convert a Date/ISO timestamp to dateKey + normalized 12h slot in a given IANA timezone (defaults to CHURCH_TIME_ZONE).
 */
export function getDateKeyAndSlotInTimeZone(
  dateInput: Date | string,
  timeZone: string = CHURCH_TIME_ZONE
): { dateKey: string; timeSlot: string; slotSlug: string } | null {
  const d = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  if (Number.isNaN(d.getTime())) return null;

  const dateKey = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);

  const timeFormatted = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(d);

  const timeSlot = normalizeSlotLabel(timeFormatted);
  return {
    dateKey,
    timeSlot,
    slotSlug: toSlotSlug(timeSlot),
  };
}

export function sanitizeFirestoreIdSegment(value: string): string {
  const cleaned = String(value || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.slice(0, 64) || 'default';
}

export function buildSlotDocId(leaderId: string, dateKey: string, slotOrSlug: string): string {
  const cleanLeader = sanitizeFirestoreIdSegment(leaderId);
  const cleanDate = sanitizeFirestoreIdSegment(dateKey);
  const slug = /^[0-9]{4}$/.test(slotOrSlug) ? slotOrSlug : toSlotSlug(slotOrSlug);
  return `${cleanLeader}_${cleanDate}_${slug}`;
}

/**
 * True when the calendar day is strictly before today's calendar date.
 */
export function isDayInPast(date: Date, now: Date = new Date()): boolean {
  return isBefore(startOfDay(date), startOfDay(now));
}

/**
 * True when the date is not in the past, and if today, the slot time is strictly in the future
 * (any upcoming time within consultant availability, plus optional minLeadHours if provided).
 */
export function isSlotBookable(
  slotStr: string,
  date: Date,
  now: Date = new Date(),
  minLeadHours: number = MIN_LEAD_HOURS
): boolean {
  if (isDayInPast(date, now)) {
    return false;
  }
  const slotDate = parseSlotToDate(slotStr, date);
  if (Number.isNaN(slotDate.getTime())) {
    return false;
  }
  if (isSameDay(date, now)) {
    const cutoffMs = now.getTime() + minLeadHours * 60 * 60 * 1000;
    return slotDate.getTime() > cutoffMs;
  }
  return true;
}

/**
 * Returns a 7-day block starting from today (weekOffset = 0) and moving forward in 7-day steps.
 */
export function getWeekDays(weekOffset: number, baseNow: Date = new Date()): Date[] {
  const safeOffset = Math.max(0, Math.min(MAX_BOOKING_WEEKS, Math.floor(weekOffset)));
  const todayStart = startOfDay(baseNow);
  const blockStart = addDays(todayStart, safeOffset * 7);
  return Array.from({ length: 7 }, (_, i) => addDays(blockStart, i));
}

export interface DaySlotSummary {
  /** Slots enabled for the leader before subtracting past times or bookings */
  configuredSlots: string[];
  /** Slots strictly in the future (before subtracting bookings) */
  futureSlots: string[];
  /** Open, unbooked, future slots ready to book */
  availableSlots: string[];
  /** True when calendar day is before today */
  isPastDay: boolean;
  /** True when blocked by blackoutDates or leader weeklySchedule disabled */
  isUnavailableDay: boolean;
  /** True when there were future slots configured, but every one is already booked */
  isFullyBooked: boolean;
}

/**
 * Computes normalized, deduplicated, future-filtered, and reservation-checked availability for a day.
 */
export function computeDaySlotSummary(
  availability: LeaderAvailability | null | undefined,
  date: Date,
  bookedSlotSlugs: Set<string> = new Set(),
  now: Date = new Date(),
  minLeadHours: number = MIN_LEAD_HOURS
): DaySlotSummary {
  const isPastDay = isDayInPast(date, now);
  if (isPastDay) {
    return {
      configuredSlots: [],
      futureSlots: [],
      availableSlots: [],
      isPastDay: true,
      isUnavailableDay: false,
      isFullyBooked: false,
    };
  }

  const dateKey = formatDateKey(date);
  const dayName = format(date, 'EEEE');
  let rawSlots: string[] = [...DEFAULT_SLOTS];
  let isUnavailableDay = false;

  if (availability) {
    if (availability.blackoutDates?.includes(dateKey)) {
      isUnavailableDay = true;
      rawSlots = [];
    } else {
      const daySchedule = availability.weeklySchedule?.[dayName];
      if (daySchedule) {
        if (!daySchedule.enabled) {
          isUnavailableDay = true;
          rawSlots = [];
        } else if (daySchedule.slots && daySchedule.slots.length > 0) {
          rawSlots = daySchedule.slots;
        }
      } else if (dayName === 'Sunday') {
        rawSlots = [...SUNDAY_DEFAULT_SLOTS];
      }
    }
  } else if (dayName === 'Sunday') {
    rawSlots = [...SUNDAY_DEFAULT_SLOTS];
  }

  // Deduplicate & normalize order-preserving
  const seen = new Set<string>();
  const configuredSlots: string[] = [];
  for (const s of rawSlots) {
    const normalized = normalizeSlotLabel(s);
    const slug = toSlotSlug(normalized);
    if (!seen.has(slug)) {
      seen.add(slug);
      configuredSlots.push(normalized);
    }
  }

  const futureSlots = configuredSlots.filter((slot) =>
    isSlotBookable(slot, date, now, minLeadHours)
  );

  const availableSlots = futureSlots.filter(
    (slot) => !bookedSlotSlugs.has(toSlotSlug(slot))
  );

  const isFullyBooked =
    !isUnavailableDay && futureSlots.length > 0 && availableSlots.length === 0;

  return {
    configuredSlots,
    futureSlots,
    availableSlots,
    isPastDay: false,
    isUnavailableDay,
    isFullyBooked,
  };
}
