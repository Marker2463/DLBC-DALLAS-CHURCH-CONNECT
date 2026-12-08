import { useState, useEffect } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { useAuth } from '../lib/AuthContext';
import {
  Calendar,
  CheckCircle2,
  ShieldCheck,
  UserCheck,
  RefreshCw,
  Info,
  ArrowLeft,
  Video,
  AlertCircle,
} from 'lucide-react';
import { QuoteInline } from '../components/Quotes';
import { Popover } from '../components/ui/Popover';
import { useToast } from '../components/ui/ToastProvider';
import {
  connectPastorGoogleCalendar,
  getPastorGoogleCalendarStatus,
  provisionPendingConsultations,
} from '../lib/googleMeetClient';

export default function Settings() {
  const { user, role } = useAuth();
  const { showToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const googleCalendarQuery = searchParams.get('googleCalendar');

  const [connecting, setConnecting] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(true);
  const [status, setStatus] = useState<{
    connected: boolean;
    expired?: boolean;
    email?: string | null;
    connectedAt?: string | null;
  }>({ connected: false, expired: false });

  const [syncingPending, setSyncingPending] = useState(false);

  const effectiveRole = role || user?.role;
  const isLeaderOrPastor =
    effectiveRole === 'pastor' ||
    effectiveRole === 'leader' ||
    effectiveRole === 'admin';

  useEffect(() => {
    if (!googleCalendarQuery) return;

    if (googleCalendarQuery === 'connected') {
      showToast({
        variant: 'success',
        title: 'Google Calendar Connected',
        message:
          'Your individual Google Calendar is now authorized for creating and hosting consultation meetings.',
      });
    } else if (googleCalendarQuery === 'wrong-account') {
      showToast({
        variant: 'warning',
        title: 'Account Email Mismatch',
        message: `Please authorize using a valid Google account (${user?.email || 'your Google email'}).`,
      });
    } else {
      showToast({
        variant: 'error',
        title: 'Authorization Not Completed',
        message: `Google Calendar authorization failed or was cancelled (${googleCalendarQuery}).`,
      });
    }

    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('googleCalendar');
    setSearchParams(nextParams, { replace: true });
  }, [googleCalendarQuery, searchParams, setSearchParams, showToast, user?.email]);

  const fetchStatus = async () => {
    setCheckingStatus(true);
    try {
      const res = await getPastorGoogleCalendarStatus();
      setStatus({
        connected: Boolean(res.connected),
        expired: Boolean(res.expired),
        email: res.email || null,
        connectedAt: res.connectedAt || null,
      });
    } catch (err: any) {
      console.warn('Failed to fetch Google Calendar status:', err);
      setStatus({ connected: false, expired: false });
    } finally {
      setCheckingStatus(false);
    }
  };

  useEffect(() => {
    if (user && isLeaderOrPastor) {
      fetchStatus();
    } else {
      setCheckingStatus(false);
    }
  }, [user, isLeaderOrPastor]);

  const handleSyncPending = async () => {
    setSyncingPending(true);
    try {
      const result = await provisionPendingConsultations();
      showToast({
        variant: 'success',
        title: 'Consultations Synced',
        message:
          result.updatedConsultationsCount > 0
            ? `Created Google Meet rooms for ${result.updatedConsultationsCount} pending consultation${result.updatedConsultationsCount === 1 ? '' : 's'} using your connected Google account.`
            : 'All active Google Meet consultations assigned to you already have meeting links.',
      });
      await fetchStatus();
    } catch (err: any) {
      showToast({
        variant: 'error',
        title: 'Sync Failed',
        message: err?.message || 'Unable to generate consultation links via Google Calendar.',
      });
    } finally {
      setSyncingPending(false);
    }
  };

  const handleConnect = async () => {
    setConnecting(true);
    try {
      const mode = await connectPastorGoogleCalendar(user?.email || undefined);
      if (mode === 'popup') {
        await fetchStatus();
        showToast({
          variant: 'success',
          title: 'Google Calendar Connected',
          message:
            'Your individual Google Calendar is now authorized and pending consultation Meet links have been synced to Firebase.',
        });
        setConnecting(false);
      }
    } catch (err: any) {
      showToast({
        variant: 'error',
        title: 'Authorization Failed',
        message: err.message || 'Failed to start Google Calendar authorization.',
      });
      setConnecting(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto w-full px-4 sm:px-6 py-10 md:py-16 pb-28 sm:pb-32">
      {/* Back button */}
      <div className="mb-6">
        <Link
          to={isLeaderOrPastor ? '/pastor/dashboard' : '/member/dashboard'}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary/70 hover:text-primary transition-colors min-h-[36px]"
        >
          <ArrowLeft size={14} />
          <span>Back to Dashboard</span>
        </Link>
      </div>

      {/* Header */}
      <div className="mb-8">
        <h1 className="font-serif text-3xl sm:text-4xl text-primary tracking-tight mb-2">
          Account &amp; Pastoral Settings
        </h1>
        <QuoteInline
          quote="Let all things be done decently and in order."
          citation="1 Corinthians 14:40"
        />
      </div>

      {/* Main Settings Card */}
      <div className="space-y-6 sm:space-y-8">
        {/* User Identity Card */}
        <section className="bg-surface rounded-xl p-5 sm:p-8 halo-border">
          <h2 className="font-serif text-xl text-primary mb-4 flex items-center gap-2">
            <UserCheck size={20} className="text-primary-muted shrink-0" />
            <span>Profile Identity</span>
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm font-sans">
            <div className="min-w-0">
              <p className="text-xs text-primary-muted font-semibold uppercase tracking-wider mb-1">
                Display Name
              </p>
              <p className="font-semibold text-primary break-words">{user?.displayName || 'User'}</p>
            </div>
            <div className="min-w-0">
              <p className="text-xs text-primary-muted font-semibold uppercase tracking-wider mb-1">
                Email Address
              </p>
              <p className="font-mono text-primary break-all">{user?.email || 'None'}</p>
            </div>
            <div>
              <p className="text-xs text-primary-muted font-semibold uppercase tracking-wider mb-1">
                Assigned Role
              </p>
              <span className="inline-block px-2.5 py-0.5 rounded text-xs font-bold uppercase tracking-wider bg-primary/10 text-primary">
                {effectiveRole || 'member'}
              </span>
            </div>
            <div>
              <p className="text-xs text-primary-muted font-semibold uppercase tracking-wider mb-1">
                Account Status
              </p>
              <span className="inline-flex items-center gap-1 text-emerald-700 text-xs font-semibold">
                <CheckCircle2 size={14} /> Active &amp; Verified
              </span>
            </div>
          </div>
        </section>

        {/* Google Calendar Connection Card (Pastors & Leaders Only) */}
        {isLeaderOrPastor ? (
          <section className="bg-surface rounded-xl p-5 sm:p-8 halo-border">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-primary/10 pb-5 mb-6">
              <div className="flex items-start sm:items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-full bg-blue-50 border border-blue-200 flex items-center justify-center text-blue-600 shrink-0">
                  <Calendar size={20} />
                </div>
                <div className="min-w-0">
                  <h2 className="font-serif text-xl text-primary leading-snug">
                    Google Calendar &amp; Meet Hosting
                  </h2>
                  <p className="text-xs text-primary-muted mt-0.5">
                    Connect your individual Google account to create Google Meet sessions on your primary calendar
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {checkingStatus ? (
                  <span className="inline-flex items-center gap-1.5 text-xs text-primary-muted">
                    <RefreshCw size={13} className="animate-spin" /> Checking status...
                  </span>
                ) : status.connected ? (
                  <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800 border border-emerald-200 whitespace-nowrap">
                    <CheckCircle2 size={13} className="text-emerald-600" /> Google Account Connected
                  </span>
                ) : status.expired ? (
                  <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold bg-amber-100 text-amber-900 border border-amber-200 whitespace-nowrap">
                    <AlertCircle size={13} className="text-amber-700" /> Reconnection Required
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-200 whitespace-nowrap">
                    <AlertCircle size={13} className="text-amber-600" /> Not Connected
                  </span>
                )}

                <Popover
                  title="How Consultation Meetings Work"
                  triggerLabel="How it works"
                  align="right"
                  widthClass="sm:w-96"
                  triggerContent={
                    <>
                      <ShieldCheck size={14} className="shrink-0 text-emerald-700" />
                      <span>How it works</span>
                    </>
                  }
                >
                  <p>
                    Each pastor or leader uses their own connected Google account to create Google Meet consultations on their primary Google Calendar.
                  </p>
                  <ul className="list-disc list-inside space-y-1.5">
                    <li>The assigned member is automatically invited using their verified email address and Meet access is restricted to invited participants.</li>
                    <li>Once created and saved in Firebase, both you and the assigned member join that same link directly without needing to re-authorize Google.</li>
                  </ul>
                </Popover>
              </div>
            </div>

            <div className="space-y-6">
              {status.connected ? (
                <div className="space-y-4">
                  <div className="p-4 rounded-lg bg-emerald-50/70 border border-emerald-200 text-xs text-emerald-950 font-sans space-y-1">
                    <p className="break-all">
                      <strong>Connected Google Account:</strong>{' '}
                      <span className="font-mono">{status.email || user?.email}</span>
                    </p>
                    {status.connectedAt && (
                      <p className="text-emerald-800">
                        <strong>Authorized:</strong>{' '}
                        {new Date(status.connectedAt).toLocaleDateString(undefined, {
                          month: 'short',
                          day: 'numeric',
                          year: 'numeric',
                        })}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap gap-3">
                    <button
                      type="button"
                      onClick={handleConnect}
                      disabled={connecting || syncingPending}
                      className="inline-flex min-h-[42px] w-full sm:w-auto items-center justify-center gap-2 px-4 py-2.5 rounded-lg border border-primary/20 hover:bg-primary/5 text-primary text-xs font-semibold uppercase tracking-wider transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw size={14} className={connecting ? 'animate-spin' : ''} />
                      <span>{connecting ? 'Redirecting to Google...' : 'Reconnect Google Calendar'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleSyncPending}
                      disabled={syncingPending || connecting}
                      className="inline-flex min-h-[42px] w-full sm:w-auto items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-[#1c202e] hover:bg-[#1c202e]/90 text-white text-xs font-semibold uppercase tracking-wider transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Video size={14} />
                      <span>{syncingPending ? 'Creating Pending Links...' : 'Create Links for Pending Sessions'}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-50/70 px-3.5 py-3 border border-amber-200">
                    <span className="inline-flex items-start gap-2 text-xs font-medium text-amber-950">
                      <AlertCircle size={15} className="shrink-0 text-amber-700 mt-0.5" />
                      <span>
                        {status.expired && status.email
                          ? `Your Google Calendar authorization for ${status.email} expired or was revoked. Reconnect your Google account to create new meetings. Existing saved meetings remain joinable.`
                          : 'Connect your Google Calendar account so you can create Google Meet sessions on your primary calendar and invite assigned members.'}
                      </span>
                    </span>
                  </div>

                  <div className="flex flex-wrap gap-3">
                    <button
                      type="button"
                      onClick={handleConnect}
                      disabled={connecting}
                      className="inline-flex min-h-[44px] w-full sm:w-auto items-center justify-center gap-2 px-5 py-3 rounded-lg bg-[#1c202e] hover:bg-[#1c202e]/90 text-white text-xs font-semibold uppercase tracking-wider transition-all cursor-pointer active:scale-95 disabled:opacity-50"
                    >
                      <Calendar size={15} />
                      <span>
                        {connecting
                          ? 'Redirecting to Google...'
                          : status.expired
                            ? 'Reconnect Google Calendar'
                            : 'Connect Google Calendar'}
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>
        ) : (
          <section className="bg-surface rounded-xl p-5 sm:p-8 halo-border">
            <div className="flex items-start gap-3 text-sm text-primary-muted">
              <Info size={18} className="shrink-0 text-primary-muted mt-0.5" />
              <div>
                <h3 className="font-semibold text-primary mb-1">Congregational Membership</h3>
                <p className="text-xs leading-relaxed">
                  Meeting links for your scheduled spiritual consultations appear directly in your Member Sanctuary dashboard and session detail pages.
                </p>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
