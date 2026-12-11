import { useState, useEffect } from 'react';
import { 
  Lock, 
  Video, 
  ArrowRight, 
  Loader2, 
  HeartHandshake,
  Heart,
  ShieldCheck,
  ScrollText,
  MapPin,
  BookOpen
} from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../../lib/AuthContext';
import { db, Consultation } from '../../lib/firebase';
import { collection, query, where, onSnapshot } from 'firebase/firestore';
import JoinSessionButton from '../../components/JoinSessionButton';
import { formatDateTime, getInitials, tertiaryLinkClass } from '../../lib/canonical';
import { StatusBadge } from '../../components/StatusBadge';
import { PageTitle } from '../../components/PageTitle';
import { UpcomingConsultationBanner } from '../../components/UpcomingConsultationBanner';
import { FormatChip } from '../../components/FormatChip';
import { RosterFilterChips, FilterKey, matchesRosterFilter } from '../../components/RosterFilterChips';

const FILTER_EMPTY_NAMES: Record<FilterKey, string> = {
  all: 'all cases',
  scheduled: 'scheduled',
  review: 'pending review',
  completed: 'completed',
  cancelled: 'cancelled',
};

export function MemberSanctuary() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [sessions, setSessions] = useState<Consultation[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<FilterKey>('all');

  useEffect(() => {
    if (!user) {
      setLoading(false);
      return;
    }
    const q = query(
      collection(db, 'consultations'),
      where('memberId', '==', user.uid)
    );
    const unsub = onSnapshot(
      q, 
      (snapshot) => {
        const docs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Consultation));
        // Sort descending so the most recent appointment is at the top
        docs.sort((a, b) => {
          const timeA = a.scheduledStart || a.selectedTime ? new Date(a.scheduledStart || a.selectedTime || '').getTime() : (a.createdAt ? new Date(a.createdAt).getTime() : 0);
          const timeB = b.scheduledStart || b.selectedTime ? new Date(b.scheduledStart || b.selectedTime || '').getTime() : (b.createdAt ? new Date(b.createdAt).getTime() : 0);
          return timeB - timeA;
        });
        setSessions(docs);
        setLoading(false);
      },
      (err) => {
        console.error("Error fetching member sessions:", err);
        setLoading(false);
      }
    );
    return () => unsub();
  }, [user]);

  const filteredSessions = sessions.filter(s => matchesRosterFilter(s.status, filter));

  return (
    <div className="min-h-screen bg-background pb-28 sm:pb-40">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 w-full pt-10 sm:pt-16">
        
        {/* Breadcrumbs */}
        <div className="mb-6 font-sans text-xs font-bold uppercase tracking-widest text-primary-muted flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <span>MEMBER PORTAL &gt; CONSULTATIONS</span>
          <Link 
            to="/member/request" 
            className={tertiaryLinkClass}
          >
            + Request New Consultation
          </Link>
        </div>

        {/* Header */}
        <div className="mb-8 sm:mb-10">
          <PageTitle className="mb-3">
            Consultations
          </PageTitle>
        </div>

        {/* F3: Nearest Upcoming Consultation Banner (re-evaluated on 60-second interval) */}
        <UpcomingConsultationBanner consultations={sessions} role="member" loading={loading} />

        {/* Member Consultations Ledger */}
        <div className="mb-16">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
            <div>
              <h2 className="font-sans text-sm font-bold uppercase tracking-widest text-primary">
                Your Consultations
              </h2>
              <p className="font-sans text-xs text-primary-muted mt-0.5">
                {filteredSessions.length} total
              </p>
            </div>

            {/* F4: RosterFilterChips identically matching pastor roster */}
            <RosterFilterChips activeFilter={filter} onFilterChange={setFilter} />
          </div>

          <div className="bg-surface rounded-xl border border-outline overflow-hidden shadow-sm">
            {/* Mobile Card Layout */}
            <div className="md:hidden divide-y divide-outline">
              {loading ? (
                <div className="px-4 py-12 text-center text-primary-muted text-sm">
                  <Loader2 className="animate-spin mx-auto mb-2 text-primary-muted" size={24} />
                  Loading appointments...
                </div>
              ) : filteredSessions.length === 0 ? (
                <div className="px-4 py-12 text-center text-primary-muted text-sm">
                  No {FILTER_EMPTY_NAMES[filter]} consultations.
                </div>
              ) : (
                filteredSessions.map((session) => {
                  const isInPerson = session.meetingMethod === 'in_person';
                  return (
                    <div key={session.id} className="p-4 space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className="w-9 h-9 rounded-full bg-surface-dim border border-outline text-primary font-sans flex items-center justify-center text-xs font-semibold shrink-0">
                            {getInitials(session.leaderName)}
                          </div>
                          <div className="min-w-0">
                            <p className="font-sans text-sm font-semibold text-primary truncate">
                              {session.leaderName || 'Pastoral Office'}
                            </p>
                            <p className="font-sans text-xs text-primary-muted truncate">
                              {session.category}
                            </p>
                          </div>
                        </div>
                        <StatusBadge status={session.status} />
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-primary-muted">
                        <span className="font-medium text-primary">
                          {session.selectedTime ? `${formatDateTime(session.selectedTime, 'date')} • ${formatDateTime(session.selectedTime, 'time')}` : 'Date Pending'}
                        </span>
                        <FormatChip method={session.meetingProvider || session.meetingMethod} />
                      </div>

                      <div className="flex items-center gap-2 pt-1">
                        {!isInPerson && (session.status === 'scheduled' || session.status === 'confirmed') && (
                          <JoinSessionButton
                            consultationId={session.id}
                            meetingProvider={
                              session.meetingProvider === 'zoom' || session.meetingMethod === 'zoom'
                                ? 'zoom'
                                : 'google_meet'
                            }
                            initialMeetingLink={session.zoomJoinUrl || session.googleMeetUrl || session.meetUrl || session.meetingLink || (session as any).meeting?.url}
                            buttonText="Join"
                            loadingText="Joining..."
                            role="member"
                            icon={<Video size={13} />}
                            showTestButton={false}
                            className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 px-3 py-2 bg-primary text-primary-fg text-xs font-semibold rounded-lg hover:bg-primary/90 transition-colors shadow-sm cursor-pointer disabled:opacity-75 whitespace-nowrap"
                          />
                        )}
                        <Link
                          to={`/member/request/${session.id}`}
                          className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1 px-3 py-2 bg-background hover:bg-surface-dim/70 text-primary text-xs font-semibold rounded-lg border border-outline transition-colors whitespace-nowrap"
                        >
                          Details
                          <ArrowRight size={12} />
                        </Link>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Desktop Table Layout */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left font-sans text-sm">
                <thead>
                  <tr className="border-b border-outline bg-surface-dim/40">
                    <th className="px-6 py-4 font-semibold text-primary-muted text-xs uppercase tracking-wider">Date</th>
                    <th className="px-6 py-4 font-semibold text-primary-muted text-xs uppercase tracking-wider">Counselor</th>
                    <th className="px-6 py-4 font-semibold text-primary-muted text-xs uppercase tracking-wider">Session Category</th>
                    <th className="px-6 py-4 font-semibold text-primary-muted text-xs uppercase tracking-wider">Format</th>
                    <th className="px-6 py-4 font-semibold text-primary-muted text-xs uppercase tracking-wider">Status</th>
                    <th className="w-48 px-6 py-4 font-semibold text-primary-muted text-xs uppercase tracking-wider text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline/60">
                  {loading ? (
                    <tr>
                      <td colSpan={6} className="px-6 py-12 text-center text-primary-muted">
                        <Loader2 className="animate-spin mx-auto mb-2 text-primary-muted" size={24} />
                        Loading appointments...
                      </td>
                    </tr>
                  ) : filteredSessions.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-6 py-12 text-center text-primary-muted text-sm">
                        No {FILTER_EMPTY_NAMES[filter]} consultations.
                      </td>
                    </tr>
                  ) : (
                    filteredSessions.map((session) => {
                      const isInPerson = session.meetingMethod === 'in_person';
                      return (
                        <tr 
                          key={session.id} 
                          className="hover:bg-primary/[0.02] transition-colors group"
                        >
                          <td className="px-6 py-4 text-primary whitespace-nowrap">
                            <div className="font-medium">
                              {session.selectedTime ? formatDateTime(session.selectedTime, 'date') : 'Date Pending'}
                            </div>
                            <div className="text-xs text-primary-muted">
                              {session.selectedTime ? formatDateTime(session.selectedTime, 'time') : 'Awaiting Review'}
                            </div>
                          </td>

                          <td className="px-6 py-4 whitespace-nowrap">
                            <div className="flex items-center gap-2.5">
                              <div className="w-8 h-8 rounded-full bg-surface-dim border border-outline text-primary font-sans flex items-center justify-center text-xs font-semibold">
                                {getInitials(session.leaderName)}
                              </div>
                              <span className="text-primary font-medium">
                                {session.leaderName || 'Pastoral Office'}
                              </span>
                            </div>
                          </td>

                          <td className="px-6 py-4 text-primary whitespace-nowrap">
                            <div className="font-medium">{session.category}</div>
                          </td>

                          <td className="px-6 py-4 whitespace-nowrap text-xs font-medium">
                            <FormatChip method={session.meetingProvider || session.meetingMethod} />
                          </td>

                          <td className="px-6 py-4 whitespace-nowrap">
                            <StatusBadge status={session.status} />
                          </td>

                          <td className="w-48 px-6 py-4 text-right whitespace-nowrap">
                            <div className="flex items-center justify-end gap-2">
                              {!isInPerson && (session.status === 'scheduled' || session.status === 'confirmed') && (
                                <JoinSessionButton
                                  consultationId={session.id}
                                  meetingProvider={
                                    session.meetingProvider === 'zoom' || session.meetingMethod === 'zoom'
                                      ? 'zoom'
                                      : 'google_meet'
                                  }
                                  initialMeetingLink={session.zoomJoinUrl || session.googleMeetUrl || session.meetUrl || session.meetingLink || (session as any).meeting?.url}
                                  buttonText="Join"
                                  loadingText="Joining..."
                                  role="member"
                                  icon={<Video size={13} />}
                                  showTestButton={false}
                                  className="inline-flex items-center justify-center gap-1 px-3 py-1.5 bg-primary text-primary-fg text-xs font-semibold rounded hover:bg-primary/90 transition-colors shadow-sm cursor-pointer disabled:opacity-75 min-w-[64px]"
                                />
                              )}
                              <Link
                                to={`/member/request/${session.id}`}
                                className="inline-flex items-center justify-center gap-1 px-3 py-1.5 bg-background hover:bg-surface-dim/70 text-primary text-xs font-semibold rounded border border-outline transition-colors min-w-[76px]"
                              >
                                Details
                                <ArrowRight size={12} />
                              </Link>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* Pre-Consultation Preparation Guide */}
        <section aria-labelledby="prep-guide-heading" className="mb-12 sm:mb-16">
          <h2 id="prep-guide-heading" className="font-sans text-sm font-bold uppercase tracking-widest text-primary mb-6">
            Consultation Preparation Checklist
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="bg-surface rounded-xl p-6 sm:p-8 border border-outline shadow-sm flex flex-col gap-3">
              <MapPin className="text-secondary mb-1" size={20} />
              <h3 className="font-serif text-xl text-primary">Private Location</h3>
              <p className="font-sans text-sm text-primary-muted leading-relaxed">
                Choose a quiet, undisturbed room to ensure your conversation remains peaceful and completely confidential.
              </p>
            </div>

            <div className="bg-surface rounded-xl p-6 sm:p-8 border border-outline shadow-sm flex flex-col gap-3">
              <BookOpen className="text-secondary mb-1" size={20} />
              <h3 className="font-serif text-xl text-primary">Bible &amp; Notebook</h3>
              <p className="font-sans text-sm text-primary-muted leading-relaxed">
                Keep your Bible and a notepad ready for scriptural guidance, prayer directives, and pastoral insights.
              </p>
            </div>

            <div className="bg-surface rounded-xl p-6 sm:p-8 border border-outline shadow-sm flex flex-col gap-3">
              <Heart className="text-secondary mb-1" size={20} />
              <h3 className="font-serif text-xl text-primary">Prayer &amp; Peace</h3>
              <p className="font-sans text-sm text-primary-muted leading-relaxed">
                Enter your consultation with an open heart. Our pastoral counselors are committed to walking with you in faith.
              </p>
            </div>
          </div>
        </section>

        {/* Trust & Privacy Pillars */}
        <section aria-labelledby="trust-pillars-heading">
          <h2 id="trust-pillars-heading" className="sr-only">Trust &amp; Privacy Pillars</h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="bg-surface rounded-xl p-6 sm:p-8 border border-outline flex flex-col gap-3 shadow-sm">
              <Lock className="text-secondary mb-1" size={20} />
              <h3 className="font-serif text-xl text-primary">Confidential Counsel</h3>
              <p className="font-sans text-sm text-primary-muted leading-relaxed">
                All appointments and spiritual counsel remain strictly protected under pastoral non-disclosure.
              </p>
            </div>
            
            <div className="bg-surface rounded-xl p-6 sm:p-8 border border-outline flex flex-col gap-3 shadow-sm">
              <ShieldCheck className="text-secondary mb-1" size={20} />
              <h3 className="font-serif text-xl text-primary">Immutable Privacy</h3>
              <p className="font-sans text-sm text-primary-muted leading-relaxed">
                Session records and reflection notes are restricted to your secure account and your assigned spiritual counselor.
              </p>
            </div>
            
            <div className="bg-surface rounded-xl p-6 sm:p-8 border border-outline flex flex-col gap-3 shadow-sm">
              <ScrollText className="text-secondary mb-1" size={20} />
              <h3 className="font-serif text-xl text-primary">Pastoral Covenant</h3>
              <p className="font-sans text-sm text-primary-muted leading-relaxed">
                Every counselor on this platform adheres to biblical standards of pastoral confidentiality and care.
              </p>
            </div>
          </div>
        </section>

      </div>
    </div>
  );
}



