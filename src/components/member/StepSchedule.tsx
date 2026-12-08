import { useState, useEffect, useMemo, useCallback } from 'react';
import { db, UserProfile, LeaderAvailability } from '../../lib/firebase';
import { collection, getDocs, onSnapshot, query, where } from 'firebase/firestore';
import {
  Loader2,
  Calendar as CalendarIcon,
  Clock,
  Check,
  User,
  CheckCircle2,
  ChevronRight,
  ChevronLeft,
  X,
} from 'lucide-react';
import { addDays, differenceInCalendarDays, format, isSameDay, startOfDay } from 'date-fns';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { getInitials } from '../../lib/canonical';
import {
  MAX_BOOKING_WEEKS,
  computeDaySlotSummary,
  formatDateKey,
  getWeekDays,
  isDayInPast,
  isSlotBookable,
  normalizeSlotLabel,
  toSlotSlug,
} from '../../lib/slotUtils';

interface StepScheduleProps {
  onSlotSelected: (
    leaderId: string,
    leaderName: string,
    selectedDate: Date,
    timeSlot: string,
    leaderEmail?: string
  ) => void;
  selectedLeaderId: string | null;
  selectedTimeSlot: string | null;
  selectedDate: Date | null;
  category?: string;
}

function getCategoryFilter(cat?: string): string {
  if (!cat) return 'All Leaders';
  const lower = cat.toLowerCase();
  if (lower.includes('youth')) return 'Youth Ministry';
  if (lower.includes('children') || lower.includes('child')) return 'Children Care';
  if (
    lower.includes('marriage') ||
    lower.includes('spiritual') ||
    lower.includes('bereavement') ||
    lower.includes('transition')
  ) {
    return 'Pastoral Counsel';
  }
  return 'All Leaders';
}

export function StepSchedule({
  onSlotSelected,
  selectedLeaderId,
  selectedTimeSlot,
  selectedDate,
  category,
}: StepScheduleProps) {
  const prefersReducedMotion = useReducedMotion();

  const [leaders, setLeaders] = useState<
    { profile: UserProfile; availability: LeaderAvailability | null }[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<string>(() => getCategoryFilter(category));
  const [activeLeaderId, setActiveLeaderId] = useState<string | null>(selectedLeaderId);

  // Live clock tick so Today's past/cutoff slots disappear automatically as time advances
  const [now, setNow] = useState<Date>(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  // 7-day block pagination (0 = Today through Today + 6 days)
  const [weekOffset, setWeekOffset] = useState<number>(() => {
    if (!selectedDate) return 0;
    const diffDays = differenceInCalendarDays(startOfDay(selectedDate), startOfDay(new Date()));
    const diffWeeks = Math.floor(Math.max(0, diffDays) / 7);
    return Math.max(0, Math.min(MAX_BOOKING_WEEKS, diffWeeks));
  });
  const [slideDirection, setSlideDirection] = useState<1 | -1>(1);

  const visibleWeekDays = useMemo(() => getWeekDays(weekOffset, now), [weekOffset, now]);

  const [activeDay, setActiveDay] = useState<Date>(() => {
    if (selectedDate && !isDayInPast(selectedDate, new Date())) {
      return selectedDate;
    }
    return new Date();
  });

  // Track booked slots per dateKey -> Set<slotSlug> for the active leader
  const [apiBookedByDate, setApiBookedByDate] = useState<Record<string, string[]>>({});
  const [snapshotBookedByDate, setSnapshotBookedByDate] = useState<Record<string, string[]>>({});
  const [loadingSlots, setLoadingSlots] = useState(false);

  // Sync filter if category changes
  useEffect(() => {
    if (category) {
      setFilter(getCategoryFilter(category));
    }
  }, [category]);

  useEffect(() => {
    async function fetchLeadersAndAvailability() {
      try {
        const usersRef = collection(db, 'users');
        const q = query(usersRef, where('role', 'in', ['leader', 'pastor']));
        const usersSnap = await getDocs(q);

        const leadersData: UserProfile[] = [];
        usersSnap.forEach((docSnap) => {
          const data = docSnap.data() as UserProfile;
          if (data.role !== 'leader' && data.role !== 'pastor') return;

          const lowerName = (data.displayName || '').toLowerCase();
          const lowerEmail = (data.email || '').toLowerCase();
          if (
            lowerName.includes('dummy') ||
            lowerName.includes('test leader') ||
            lowerName.includes('mock') ||
            lowerEmail.includes('dummy') ||
            lowerEmail.includes('fake')
          ) {
            return;
          }
          leadersData.push(data);
        });

        const availabilityRef = collection(db, 'availability');
        const availabilitySnap = await getDocs(availabilityRef);

        const availabilityMap = new Map<string, LeaderAvailability>();
        availabilitySnap.forEach((docSnap) => {
          availabilityMap.set(docSnap.id, docSnap.data() as LeaderAvailability);
        });

        const combined = leadersData.map((leader) => ({
          profile: leader,
          availability: availabilityMap.get(leader.uid) || null,
        }));

        setLeaders(combined);

        if (!selectedLeaderId && combined.length > 0) {
          const initialFilter = getCategoryFilter(category);
          const initialMatch = combined.find((l) => {
            if (initialFilter === 'Youth Ministry') {
              return (
                l.profile.leaderType === 'youth' ||
                (l.profile.displayName || '').toLowerCase().includes('youth')
              );
            }
            if (initialFilter === 'Children Care') {
              return (
                l.profile.leaderType === 'children' ||
                (l.profile.displayName || '').toLowerCase().includes('children')
              );
            }
            if (initialFilter === 'Pastoral Counsel') {
              return l.profile.role === 'pastor' || l.profile.leaderType === 'pastoral';
            }
            return true;
          });
          setActiveLeaderId((initialMatch || combined[0]).profile.uid);
        }
      } catch (err) {
        console.error('Failed to fetch leaders:', err);
      } finally {
        setLoading(false);
      }
    }
    fetchLeadersAndAvailability();
  }, [category, selectedLeaderId]);

  const filteredLeaders = useMemo(() => {
    const list = leaders.filter((l) => {
      if (filter === 'All Leaders') return true;
      if (filter === 'Youth Ministry') {
        return (
          l.profile.leaderType === 'youth' ||
          (l.profile.displayName || '').toLowerCase().includes('youth') ||
          (l.profile.displayName || '').toLowerCase().includes('grace')
        );
      }
      if (filter === 'Children Care') {
        return (
          l.profile.leaderType === 'children' ||
          (l.profile.displayName || '').toLowerCase().includes('children')
        );
      }
      if (filter === 'Pastoral Counsel') {
        return (
          l.profile.role === 'pastor' ||
          l.profile.leaderType === 'pastoral' ||
          !l.profile.leaderType
        );
      }
      return true;
    });

    return list.length > 0 ? list : leaders;
  }, [leaders, filter]);

  useEffect(() => {
    if (filteredLeaders.length > 0) {
      const isCurrentInFiltered = filteredLeaders.some((l) => l.profile.uid === activeLeaderId);
      if (!isCurrentInFiltered) {
        setActiveLeaderId(filteredLeaders[0].profile.uid);
      }
    }
  }, [filteredLeaders, activeLeaderId]);

  const currentLeader =
    leaders.find((l) => l.profile.uid === (activeLeaderId || selectedLeaderId)) ||
    filteredLeaders[0];
  const currentLeaderId = currentLeader?.profile.uid || null;

  // Fetch booked slots from backend API (covers atomic bookedSlots + any legacy consultations)
  const fetchBookedSlotsFromApi = useCallback(async (leaderId: string, baseDate: Date) => {
    setLoadingSlots(true);
    try {
      const rangeStart = formatDateKey(startOfDay(baseDate));
      const rangeEnd = formatDateKey(
        addDays(startOfDay(baseDate), (MAX_BOOKING_WEEKS + 1) * 7)
      );
      const res = await fetch(
        `/api/consultations/booked-slots?leaderId=${encodeURIComponent(
          leaderId
        )}&startDate=${encodeURIComponent(rangeStart)}&endDate=${encodeURIComponent(rangeEnd)}`
      );
      if (!res.ok) return;
      const data = await res.json();
      if (data?.success && Array.isArray(data.slots)) {
        const map: Record<string, string[]> = {};
        for (const s of data.slots) {
          if (!s?.dateKey || !s?.slotSlug) continue;
          if (!map[s.dateKey]) map[s.dateKey] = [];
          if (!map[s.dateKey].includes(s.slotSlug)) {
            map[s.dateKey].push(s.slotSlug);
          }
        }
        setApiBookedByDate(map);
      }
    } catch (err) {
      console.warn('Booked slots fetch warning:', err);
    } finally {
      setLoadingSlots(false);
    }
  }, []);

  useEffect(() => {
    if (!currentLeaderId) {
      setApiBookedByDate({});
      setSnapshotBookedByDate({});
      return;
    }

    fetchBookedSlotsFromApi(currentLeaderId, now);

    // Live Firestore listener on non-PII bookedSlots for instant real-time updates
    const bookedQ = query(
      collection(db, 'bookedSlots'),
      where('leaderId', '==', currentLeaderId)
    );
    const unsub = onSnapshot(
      bookedQ,
      (snap) => {
        const liveMap: Record<string, string[]> = {};
        snap.forEach((docSnap) => {
          const d = docSnap.data();
          if (d?.status !== 'booked' || !d?.dateKey) return;
          const slug = d.slotSlug || (d.timeSlot ? toSlotSlug(d.timeSlot) : null);
          if (!slug) return;
          if (!liveMap[d.dateKey]) liveMap[d.dateKey] = [];
          if (!liveMap[d.dateKey].includes(slug)) {
            liveMap[d.dateKey].push(slug);
          }
        });
        setSnapshotBookedByDate(liveMap);
        // Re-sync API map when Firestore snapshot updates (catches cancellations releasing slots)
        fetchBookedSlotsFromApi(currentLeaderId, new Date());
      },
      () => {
        // Fallback silently to API polling/fetch if rules disallow direct snapshot
      }
    );

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        fetchBookedSlotsFromApi(currentLeaderId, new Date());
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      unsub();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [currentLeaderId, fetchBookedSlotsFromApi]);

  // Combined booked slot slugs lookup by dateKey
  const getBookedSetForDate = useCallback(
    (date: Date): Set<string> => {
      const key = formatDateKey(date);
      const merged = new Set<string>();
      for (const s of apiBookedByDate[key] || []) merged.add(s);
      for (const s of snapshotBookedByDate[key] || []) merged.add(s);
      return merged;
    },
    [apiBookedByDate, snapshotBookedByDate]
  );

  // Per-day availability summaries for current 7-day block
  const weekSummaries = useMemo(() => {
    return visibleWeekDays.map((date) => {
      const bookedSet = getBookedSetForDate(date);
      return {
        date,
        dateKey: formatDateKey(date),
        summary: computeDaySlotSummary(currentLeader?.availability, date, bookedSet, now),
      };
    });
  }, [visibleWeekDays, getBookedSetForDate, currentLeader, now]);

  // Ensure activeDay always belongs to the visible 7-day block and is never a past day
  useEffect(() => {
    const isActiveInWindow = visibleWeekDays.some((d) => isSameDay(d, activeDay));
    const activeIsPast = isDayInPast(activeDay, now);

    if (!isActiveInWindow || activeIsPast) {
      const firstOpen = weekSummaries.find(
        (item) => !item.summary.isPastDay && item.summary.availableSlots.length > 0
      );
      const firstFuture = weekSummaries.find((item) => !item.summary.isPastDay);
      if (firstOpen) {
        setActiveDay(firstOpen.date);
      } else if (firstFuture) {
        setActiveDay(firstFuture.date);
      }
    }
  }, [visibleWeekDays, weekSummaries, activeDay, now]);

  const activeDayBookedSet = useMemo(
    () => getBookedSetForDate(activeDay),
    [getBookedSetForDate, activeDay]
  );

  const activeDaySummary = useMemo(
    () =>
      computeDaySlotSummary(
        currentLeader?.availability,
        activeDay,
        activeDayBookedSet,
        now
      ),
    [currentLeader, activeDay, activeDayBookedSet, now]
  );

  // Search forward (current + subsequent 7-day blocks) for the next open slot day
  const nextAvailableTarget = useMemo(() => {
    if (!currentLeader) return null;
    for (let offset = weekOffset; offset <= MAX_BOOKING_WEEKS; offset++) {
      const days = getWeekDays(offset, now);
      for (const d of days) {
        if (isDayInPast(d, now)) continue;
        if (offset === weekOffset && d.getTime() <= activeDay.getTime() && !isSameDay(d, activeDay)) {
          continue;
        }
        if (isSameDay(d, activeDay)) continue;
        const bookedSet = getBookedSetForDate(d);
        const s = computeDaySlotSummary(currentLeader.availability, d, bookedSet, now);
        if (s.availableSlots.length > 0) {
          return { date: d, weekOffset: offset };
        }
      }
    }
    return null;
  }, [currentLeader, weekOffset, activeDay, getBookedSetForDate, now]);

  const handleGoPrevWeek = () => {
    if (weekOffset <= 0) return;
    setSlideDirection(-1);
    setWeekOffset((prev) => Math.max(0, prev - 1));
  };

  const handleGoNextWeek = () => {
    if (weekOffset >= MAX_BOOKING_WEEKS) return;
    setSlideDirection(1);
    setWeekOffset((prev) => Math.min(MAX_BOOKING_WEEKS, prev + 1));
  };

  const handleJumpToToday = () => {
    if (weekOffset === 0 && isSameDay(activeDay, now)) return;
    setSlideDirection(-1);
    setWeekOffset(0);
    setActiveDay(now);
  };

  const handleJumpToNextAvailable = () => {
    if (!nextAvailableTarget) return;
    if (nextAvailableTarget.weekOffset !== weekOffset) {
      setSlideDirection(nextAvailableTarget.weekOffset > weekOffset ? 1 : -1);
      setWeekOffset(nextAvailableTarget.weekOffset);
    }
    setActiveDay(nextAvailableTarget.date);
  };

  const handleSelectLeader = (leaderId: string) => {
    setActiveLeaderId(leaderId);
    if (selectedDate && selectedTimeSlot && !isDayInPast(selectedDate, now) && isSlotBookable(selectedTimeSlot, selectedDate, now)) {
      const leader = leaders.find((l) => l.profile.uid === leaderId);
      if (leader) {
        onSlotSelected(
          leaderId,
          leader.profile.displayName,
          selectedDate,
          selectedTimeSlot,
          leader.profile.email
        );
      }
    }
  };

  const handleSelectTime = (time: string) => {
    if (!currentLeader) return;
    if (isDayInPast(activeDay, now) || !isSlotBookable(time, activeDay, now)) {
      return;
    }
    const normalized = normalizeSlotLabel(time);
    if (activeDayBookedSet.has(toSlotSlug(normalized))) {
      return;
    }
    onSlotSelected(
      currentLeader.profile.uid,
      currentLeader.profile.displayName,
      activeDay,
      normalized,
      currentLeader.profile.email
    );
  };

  const weekRangeLabel = useMemo(() => {
    const first = visibleWeekDays[0];
    const last = visibleWeekDays[visibleWeekDays.length - 1];
    if (!first || !last) return '';
    if (format(first, 'MMM') === format(last, 'MMM')) {
      return `${format(first, 'MMM d')} – ${format(last, 'd, yyyy')}`;
    }
    return `${format(first, 'MMM d')} – ${format(last, 'MMM d, yyyy')}`;
  }, [visibleWeekDays]);

  const bookedCountOnActiveDay = Math.max(
    0,
    activeDaySummary.futureSlots.length - activeDaySummary.availableSlots.length
  );

  if (loading) {
    return (
      <div className="flex justify-center items-center py-24">
        <Loader2 className="animate-spin text-primary/40 mr-2" size={28} />
        <span className="font-sans text-sm text-primary-muted">
          Loading counselors &amp; schedules...
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-8">
      {/* Header Banner */}
      <div>
        <h2 className="font-serif text-3xl text-primary mb-2">
          Select Spiritual Leader &amp; Schedule
        </h2>
        <p className="font-sans text-sm text-primary-muted max-w-xl">
          {category ? `Showing counselors tailored for ${category}. ` : ''}
          Choose a pastoral counselor, browse upcoming 7-day schedules, and select an open future time.
        </p>
      </div>

      {/* Filter Tabs */}
      <div className="flex flex-wrap gap-2">
        {['All Leaders', 'Pastoral Counsel', 'Youth Ministry', 'Children Care'].map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => setFilter(f)}
            className={`px-4 py-2 rounded-xl font-sans text-xs font-semibold uppercase tracking-wider transition-all cursor-pointer ${
              filter === f
                ? 'bg-primary text-primary-fg shadow-sm'
                : 'bg-surface border border-outline text-primary-muted hover:text-primary hover:bg-surface-dim'
            }`}
          >
            {f}
          </button>
        ))}
      </div>

      {/* Selected Appointment Confirmation Callout */}
      {selectedLeaderId && selectedDate && selectedTimeSlot && (
        <div className="bg-emerald-50 border border-emerald-200/80 rounded-2xl p-4 sm:p-5 flex items-center justify-between gap-3 shadow-sm animate-in fade-in duration-200">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-emerald-600 text-white flex items-center justify-center shrink-0">
              <CheckCircle2 size={18} />
            </div>
            <div className="min-w-0">
              <span className="block font-sans text-[11px] text-emerald-800 font-bold uppercase tracking-widest">
                Appointment Selected
              </span>
              <span className="font-sans text-sm text-emerald-950 font-medium break-words">
                {leaders.find((l) => l.profile.uid === selectedLeaderId)?.profile.displayName ||
                  'Selected Pastor'}{' '}
                • {format(selectedDate, 'EEE, MMM d')} at {selectedTimeSlot}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onSlotSelected('', '', new Date(), '')}
            className="text-emerald-800 hover:text-emerald-950 p-2 rounded-lg hover:bg-emerald-100 transition-colors cursor-pointer shrink-0"
            title="Clear Selection"
            aria-label="Clear Selection"
          >
            <X size={18} />
          </button>
        </div>
      )}

      {/* Two-Column Structured Booking Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
        {/* Left Column: Leader Selection (5 Cols) */}
        <div className="lg:col-span-5 flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <h3 className="font-sans text-xs font-bold uppercase tracking-widest text-primary-muted">
              1. Choose Spiritual Leader ({filteredLeaders.length})
            </h3>
          </div>

          <div className="space-y-3">
            {filteredLeaders.map((leader) => {
              const isSelected = (activeLeaderId || selectedLeaderId) === leader.profile.uid;
              const hasConfirmedSlot =
                selectedLeaderId === leader.profile.uid && Boolean(selectedTimeSlot);

              return (
                <div
                  key={leader.profile.uid}
                  role="button"
                  tabIndex={0}
                  onClick={() => handleSelectLeader(leader.profile.uid)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleSelectLeader(leader.profile.uid);
                    }
                  }}
                  className={`p-4 rounded-2xl border transition-all cursor-pointer flex items-center justify-between gap-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                    isSelected
                      ? 'bg-surface border-primary ring-2 ring-primary/15 shadow-md'
                      : 'bg-surface/85 hover:bg-surface border-outline hover:border-control/60 shadow-sm'
                  }`}
                >
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div
                      className={`w-12 h-12 rounded-xl flex items-center justify-center font-serif text-lg font-bold shrink-0 transition-colors ${
                        isSelected ? 'bg-primary text-primary-fg' : 'bg-surface-dim text-primary'
                      }`}
                    >
                      {leader.profile.displayName ? (
                        getInitials(leader.profile.displayName)
                      ) : (
                        <User size={18} />
                      )}
                    </div>
                    <div className="min-w-0">
                      <h4 className="font-serif text-base text-primary font-semibold truncate">
                        {leader.profile.displayName}
                      </h4>
                      <p className="font-sans text-xs text-primary-muted truncate capitalize">
                        {leader.profile.leaderType
                          ? `${leader.profile.leaderType} Ministry`
                          : leader.profile.role === 'pastor'
                          ? 'Pastoral Counselor'
                          : 'Ministry Leader'}
                      </p>
                      <span className="inline-flex items-center gap-1.5 mt-1 text-xs font-medium text-emerald-700">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-600"></span>
                        Accepting bookings
                      </span>
                    </div>
                  </div>

                  <div className="shrink-0">
                    {hasConfirmedSlot ? (
                      <span className="w-7 h-7 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center">
                        <Check size={14} />
                      </span>
                    ) : isSelected ? (
                      <span className="w-7 h-7 rounded-full bg-primary text-primary-fg flex items-center justify-center">
                        <Check size={14} />
                      </span>
                    ) : (
                      <span className="w-7 h-7 rounded-full bg-surface-dim text-primary-muted flex items-center justify-center">
                        <ChevronRight size={14} />
                      </span>
                    )}
                  </div>
                </div>
              );
            })}

            {filteredLeaders.length === 0 && (
              <div className="bg-surface rounded-2xl p-8 border border-outline text-center font-sans text-sm text-primary-muted italic">
                No leaders match this category filter.
              </div>
            )}
          </div>
        </div>

        {/* Right Column: Interactive Schedule & Timeslots (7 Cols) */}
        <div className="lg:col-span-7 flex flex-col gap-6">
          <div className="bg-surface rounded-2xl p-5 sm:p-6 md:p-8 border border-outline shadow-sm flex flex-col gap-6">
            {/* Header info of selected counselor */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-primary/10 pb-4">
              <div className="min-w-0">
                <h3 className="font-sans text-xs font-bold uppercase tracking-widest text-primary-muted">
                  2. Select Consultation Date &amp; Time
                </h3>
                <p className="font-serif text-lg text-primary font-semibold mt-1 break-words">
                  Schedule with {currentLeader?.profile.displayName || 'Spiritual Counselor'}
                </p>
              </div>
              <div className="shrink-0 flex items-center gap-2 text-xs font-sans font-semibold text-primary-muted tabular-nums whitespace-nowrap">
                <CalendarIcon size={14} className="text-primary shrink-0" />
                <span>{weekRangeLabel || format(activeDay, 'MMMM yyyy')}</span>
              </div>
            </div>

            {/* 7-Day Window Selector with Smooth Pagination (CSS selector 1) */}
            <div>
              <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                <div className="flex items-center gap-2.5">
                  <label className="font-sans text-xs font-bold uppercase tracking-wider text-primary-muted">
                    Select A Day
                  </label>
                  {weekOffset > 0 && (
                    <button
                      type="button"
                      onClick={handleJumpToToday}
                      className="text-xs font-sans font-semibold text-primary hover:underline cursor-pointer"
                    >
                      Back to Today
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-2" role="group" aria-label="Browse 7-day calendar blocks">
                  <button
                    type="button"
                    onClick={handleGoPrevWeek}
                    disabled={weekOffset <= 0}
                    aria-label="Previous 7 days"
                    className="min-h-[36px] px-2.5 sm:px-3 py-1.5 rounded-lg border border-outline bg-background text-primary text-xs font-sans font-semibold inline-flex items-center gap-1 hover:bg-surface-dim hover:border-control/60 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-background"
                  >
                    <ChevronLeft size={14} />
                    <span className="hidden sm:inline">Previous 7 Days</span>
                    <span className="sm:hidden">Prev 7d</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleGoNextWeek}
                    disabled={weekOffset >= MAX_BOOKING_WEEKS}
                    aria-label="Next"
                    className="min-h-[36px] px-2.5 sm:px-3 py-1.5 rounded-lg border border-outline bg-background text-primary text-xs font-sans font-semibold inline-flex items-center gap-1 hover:bg-surface-dim hover:border-control/60 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-background"
                  >
                    <span>Next</span>
                    <ChevronRight size={14} />
                  </button>
                </div>
              </div>

              <div className="overflow-hidden">
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={weekOffset}
                    initial={
                      prefersReducedMotion
                        ? { opacity: 0 }
                        : { opacity: 0, x: slideDirection * 18 }
                    }
                    animate={{ opacity: 1, x: 0 }}
                    exit={
                      prefersReducedMotion
                        ? { opacity: 0 }
                        : { opacity: 0, x: slideDirection * -18 }
                    }
                    transition={{
                      duration: prefersReducedMotion ? 0.01 : 0.18,
                      ease: [0.22, 1, 0.36, 1],
                    }}
                    className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-2 will-change-transform"
                  >
                    {weekSummaries.map(({ date, dateKey, summary }) => {
                      const isDaySelected = !summary.isPastDay && isSameDay(date, activeDay);
                      const isToday = isSameDay(date, now);
                      const availableCount = summary.availableSlots.length;
                      const isDisabled = summary.isPastDay;

                      let availabilityLabel = '';
                      if (summary.isPastDay) {
                        availabilityLabel = 'Past';
                      } else if (summary.isUnavailableDay) {
                        availabilityLabel = 'Off';
                      } else if (summary.isFullyBooked) {
                        availabilityLabel = 'Full';
                      } else if (availableCount === 1) {
                        availabilityLabel = '1 slot';
                      } else {
                        availabilityLabel = `${availableCount} slots`;
                      }

                      return (
                        <button
                          key={dateKey}
                          type="button"
                          disabled={isDisabled}
                          aria-disabled={isDisabled}
                          aria-pressed={isDaySelected}
                          aria-label={`${isToday ? 'Today, ' : ''}${format(
                            date,
                            'EEEE, MMMM d'
                          )}, ${availabilityLabel}`}
                          onClick={() => {
                            if (!isDisabled) setActiveDay(date);
                          }}
                          className={`min-h-[80px] p-2.5 sm:p-3 rounded-xl flex flex-col items-center justify-center transition-colors text-center border ${
                            summary.isPastDay
                              ? 'bg-surface-dim/50 border-outline text-primary-subtle opacity-60 cursor-not-allowed'
                              : isDaySelected
                              ? 'bg-primary text-primary-fg border-primary shadow-sm cursor-pointer'
                              : availableCount === 0
                              ? 'bg-background/70 hover:bg-background border-outline text-primary-muted cursor-pointer'
                              : 'bg-background hover:bg-surface-dim hover:border-control/60 border-outline text-primary cursor-pointer'
                          }`}
                        >
                          <span
                            className={`block font-sans text-[11px] font-bold uppercase tracking-wider ${
                              summary.isPastDay
                                ? 'text-primary-subtle'
                                : isDaySelected
                                ? 'text-primary-fg/90'
                                : isToday
                                ? 'text-secondary font-bold'
                                : 'text-primary-muted'
                            }`}
                          >
                            {isToday ? 'Today' : format(date, 'EEE')}
                          </span>
                          <span
                            className={`block font-serif text-sm sm:text-base font-bold my-0.5 tabular-nums ${
                              summary.isPastDay
                                ? 'text-primary-subtle line-through'
                                : isDaySelected
                                ? 'text-primary-fg'
                                : 'text-primary'
                            }`}
                          >
                            {format(date, 'MMM d')}
                          </span>
                          {/* Live open slot count (CSS selectors 3 & 4) */}
                          <span
                            className={`block font-sans text-[11px] font-medium tabular-nums ${
                              summary.isPastDay
                                ? 'text-primary-subtle'
                                : isDaySelected
                                ? availableCount > 0
                                  ? 'text-emerald-300 font-semibold'
                                  : 'text-primary-fg/80'
                                : availableCount > 0
                                ? 'text-emerald-700 font-semibold'
                                : summary.isFullyBooked
                                ? 'text-amber-800'
                                : 'text-primary-muted/80'
                            }`}
                          >
                            {availabilityLabel}
                          </span>
                        </button>
                      );
                    })}
                  </motion.div>
                </AnimatePresence>
              </div>
            </div>

            {/* Time Slot Selection Grid (CSS selector 2) */}
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <label
                  aria-label={`Available times for ${format(activeDay, 'EEE, MMM d')}`}
                  className="font-sans text-xs font-bold uppercase tracking-wider text-primary-muted block"
                >
                  Available Times — {format(activeDay, 'EEE, MMM d')}
                </label>

                <div className="flex items-center gap-3 text-xs font-sans text-primary-muted tabular-nums">
                  {loadingSlots && (
                    <span className="inline-flex items-center gap-1 text-primary-muted">
                      <Loader2 size={12} className="animate-spin" /> Syncing
                    </span>
                  )}
                  {!activeDaySummary.isPastDay &&
                    !activeDaySummary.isUnavailableDay &&
                    activeDaySummary.futureSlots.length > 0 && (
                      <span>
                        {activeDaySummary.availableSlots.length} open
                        {bookedCountOnActiveDay > 0
                          ? ` · ${bookedCountOnActiveDay} booked`
                          : ''}
                      </span>
                    )}
                </div>
              </div>

              {/* Slot buttons or helpful empty state */}
              <div>
                {activeDaySummary.availableSlots.length > 0 ? (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {activeDaySummary.availableSlots.map((slot) => {
                      const isTimeSelected =
                        selectedLeaderId === currentLeader?.profile.uid &&
                        selectedDate &&
                        isSameDay(selectedDate, activeDay) &&
                        normalizeSlotLabel(selectedTimeSlot || '') === slot;

                      return (
                        <button
                          key={slot}
                          type="button"
                          onClick={() => handleSelectTime(slot)}
                          className={`min-h-[48px] py-3 px-4 rounded-xl font-sans text-sm font-semibold tabular-nums transition-all flex items-center justify-center gap-2 border cursor-pointer ${
                            isTimeSelected
                              ? 'bg-primary text-primary-fg border-primary shadow-md ring-2 ring-primary/20'
                              : 'bg-background hover:bg-surface-dim text-primary border-outline hover:border-control/60 shadow-sm'
                          }`}
                        >
                          <Clock
                            size={15}
                            className={isTimeSelected ? 'text-primary-fg' : 'text-primary-muted'}
                          />
                          <span>{slot}</span>
                          {isTimeSelected && <Check size={14} className="text-primary-fg ml-0.5" />}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="bg-background rounded-xl p-6 sm:p-7 border border-outline text-center">
                    <Clock className="mx-auto mb-2.5 text-primary-muted/70" size={22} />
                    <p className="font-serif text-base text-primary font-medium mb-1">
                      {activeDaySummary.isPastDay
                        ? 'Past dates cannot be booked'
                        : activeDaySummary.isFullyBooked
                        ? `All slots reserved for ${format(activeDay, 'EEE, MMM d')}`
                        : !activeDaySummary.isUnavailableDay && isSameDay(activeDay, now)
                        ? `No upcoming slots remain today (${format(activeDay, 'EEE, MMM d')})`
                        : `No times scheduled on ${format(activeDay, 'EEE, MMM d')}`}
                    </p>
                    <p className="font-sans text-xs text-primary-muted mb-4 max-w-md mx-auto leading-relaxed">
                      {activeDaySummary.isFullyBooked
                        ? 'Every session with this counselor on this day has already been booked. Choose another date or counselor.'
                        : !activeDaySummary.isUnavailableDay && isSameDay(activeDay, now)
                        ? 'All scheduled availability for today has already passed. Browse upcoming days to schedule your session.'
                        : `${currentLeader?.profile.displayName || 'This counselor'} is unavailable on this date. Please select another day.`}
                    </p>
                    {nextAvailableTarget && (
                      <button
                        type="button"
                        onClick={handleJumpToNextAvailable}
                        className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-primary-fg text-xs font-semibold hover:bg-primary/90 transition-colors cursor-pointer"
                      >
                        <span>
                          Jump to Next Available ({format(nextAvailableTarget.date, 'EEE, MMM d')})
                        </span>
                        <ChevronRight size={14} />
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Privacy & Confidentiality Footnote */}
            <div className="pt-4 border-t border-primary/10 flex flex-wrap items-center justify-between gap-2 text-xs text-primary-muted">
              <span className="flex items-center gap-1.5 font-medium">
                <CheckCircle2 size={13} className="text-primary shrink-0" /> Pastoral Confidentiality Guaranteed
              </span>
              <span className="whitespace-nowrap">All sessions 45 minutes</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
