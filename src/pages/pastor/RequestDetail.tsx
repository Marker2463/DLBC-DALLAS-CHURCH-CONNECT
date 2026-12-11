import { useParams, useNavigate } from 'react-router-dom';
import { useState, useEffect, useRef } from 'react';
import { 
  Check, 
  Video, 
  CheckCircle2, 
  Loader2, 
  Calendar as CalendarIcon, 
  ExternalLink,
  Copy,
  MapPin,
  X,
  Edit2,
  Save,
  AlertCircle
} from 'lucide-react';
import { useAuth } from '../../lib/AuthContext';
import { db, Consultation } from '../../lib/firebase';
import { doc, onSnapshot, updateDoc } from 'firebase/firestore';
import { generateGoogleCalendarUrl } from '../../lib/calendarHelper';
import JoinSessionButton from '../../components/JoinSessionButton';
import { formatDateTime, getInitials, formatMeetingMethod } from '../../lib/canonical';
import { CancelConsultationModal } from '../../components/CancelConsultationModal';
import { useToast } from '../../components/ui/ToastProvider';
import {
  confirmConsultationMeeting,
  connectPastorGoogleCalendar,
  createConsultationMeeting,
  getPastorGoogleCalendarStatus,
} from '../../lib/googleMeetClient';
import {
  connectPastorZoomPopup,
  createConsultationZoomMeeting,
  getPastorZoomStatus,
  type PastorZoomStatus,
} from '../../lib/zoomMeetClient';

// Shared Consultation Components
import { 
  ConsultationDetailLayout, 
  PageHeader, 
  Card, 
  MetaRow, 
  Timeline, 
  calculateJoinState,
  BUFFER_MINUTES_BEFORE_START 
} from '../../components/consultation';

export function PastorRequestDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { user, firebaseUser } = useAuth();
  const { showToast } = useToast();
  
  const [consultation, setConsultation] = useState<Consultation | null>(null);
  const [loading, setLoading] = useState(true);
  const [now, setNow] = useState(new Date());

  // Meeting provider selection & OAuth connection states
  const [selectedProvider, setSelectedProvider] = useState<'google_meet' | 'zoom'>('google_meet');
  const [providerInitialized, setProviderInitialized] = useState(false);
  const [zoomStatus, setZoomStatus] = useState<PastorZoomStatus | null>(null);
  const [isSubmittingFinalize, setIsSubmittingFinalize] = useState(false);
  const [needsMeetSetup, setNeedsMeetSetup] = useState(false);
  const [needsZoomSetup, setNeedsZoomSetup] = useState(false);
  const [isConnectingZoom, setIsConnectingZoom] = useState(false);

  // Meeting copy & direct Firebase Meet link edit state
  const [copiedLink, setCopiedLink] = useState(false);
  const [isEditingMeetLink, setIsEditingMeetLink] = useState(false);
  const [meetLinkDraft, setMeetLinkDraft] = useState('');
  const [isSavingMeetLink, setIsSavingMeetLink] = useState(false);

  useEffect(() => {
    const interval = setInterval(() => setNow(new Date()), 30000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!user) return;
    getPastorZoomStatus()
      .then((res) => setZoomStatus(res))
      .catch(() => {});
  }, [user]);

  useEffect(() => {
    if (!id || !user) {
      if (!user) setLoading(false);
      return;
    }
    const unsub = onSnapshot(
      doc(db, 'consultations', id),
      (docSnap) => {
        if (docSnap.exists()) {
          const data = docSnap.data() as Consultation;
          const consultObj = { ...data, id: docSnap.id };
          setConsultation(consultObj);
          const storedProvider =
            consultObj.meetingProvider === 'zoom' || consultObj.meetingMethod === 'zoom'
              ? 'zoom'
              : 'google_meet';
          setProviderInitialized((alreadyInit) => {
            if (!alreadyInit) {
              setSelectedProvider(storedProvider);
              return true;
            }
            // If a meeting link already exists on the document, keep UI synced to that provider
            if (consultObj.zoomMeetingId || consultObj.zoomJoinUrl) {
              setSelectedProvider('zoom');
            } else if (consultObj.googleEventId || consultObj.googleMeetUrl) {
              setSelectedProvider('google_meet');
            }
            return alreadyInit;
          });
        }
        setLoading(false);
      },
      (err) => {
        console.error("Pastor consultation subscription error:", err);
        setLoading(false);
      }
    );
    return () => unsub();
  }, [id, user]);

  const rawMeetingLink =
    consultation?.zoomJoinUrl ||
    consultation?.meetUrl ||
    consultation?.googleMeetUrl ||
    consultation?.meetingLink ||
    (consultation as any)?.meeting?.url;
  const meetingLink = rawMeetingLink ? rawMeetingLink.trim() : null;
  const effectiveProvider: 'google_meet' | 'zoom' =
    consultation?.zoomMeetingId || consultation?.zoomJoinUrl
      ? 'zoom'
      : consultation?.googleEventId || consultation?.googleMeetUrl
        ? 'google_meet'
        : selectedProvider;
  const autoProvisionedIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!id || !consultation || meetingLink) return;
    const status = String(consultation.status || '').toLowerCase().trim();
    if (status === 'cancelled' || status === 'canceled' || status === 'completed' || status === 'archived') return;
    if (consultation.meetingMethod === 'in_person' || consultation.meetingMethod === 'zoom' || consultation.meetingProvider === 'zoom') return;
    if (autoProvisionedIdRef.current === id) return;
    autoProvisionedIdRef.current = id;

    let cancelled = false;
    (async () => {
      try {
        const oauthStatus = await getPastorGoogleCalendarStatus();
        if (cancelled) return;
        if (!oauthStatus.connected) {
          setNeedsMeetSetup(true);
          return;
        }
        setIsCreatingMeetLink(true);
        await createConsultationMeeting(id, {
          allowInteractiveAuth: false,
          loginHint: user?.email,
        });
        if (!cancelled) {
          setNeedsMeetSetup(false);
        }
      } catch (err: any) {
        if (!cancelled && err?.status === 422 && err?.code === 'LEADER_GOOGLE_AUTH_REQUIRED') {
          setNeedsMeetSetup(true);
        }
      } finally {
        if (!cancelled) {
          setIsCreatingMeetLink(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [id, consultation, meetingLink, user?.email]);

  const scheduledTimeIso = consultation?.scheduledStart || consultation?.selectedTime;
  const joinState = calculateJoinState(
    consultation?.status,
    scheduledTimeIso,
    consultation?.scheduledEnd,
    consultation?.durationMinutes || 45,
    now,
    BUFFER_MINUTES_BEFORE_START
  );

  const [isCreatingMeetLink, setIsCreatingMeetLink] = useState(false);

  /**
   * Finalize & Confirm Consultation on the server using the selected provider (Google Meet or Zoom)
   */
  const handleFinalizeMeeting = async () => {
    if (!consultation || !id) return;
    setIsSubmittingFinalize(true);

    try {
      const currentUser = firebaseUser;
      if (!currentUser) {
        throw new Error('Please sign in again before confirming.');
      }

      const providerForConfirm =
        consultation.meetingMethod === 'in_person' ? undefined : effectiveProvider;

      await confirmConsultationMeeting(id, {
        allowInteractiveAuth: true,
        loginHint: user?.email,
        meetingProvider: providerForConfirm,
      });

      setNeedsMeetSetup(false);
      setNeedsZoomSetup(false);
      showToast({
        variant: 'success',
        title: 'Appointment Confirmed',
        message:
          providerForConfirm === 'zoom'
            ? 'The consultation is scheduled and your Zoom meeting has been created.'
            : 'The consultation is scheduled and the Google Meet link is saved in Firebase.',
      });
    } catch (err: any) {
      if (
        err?.status === 422 &&
        (err?.code === 'LEADER_ZOOM_AUTH_REQUIRED' || err?.code === 'ZOOM_CONFIGURATION_ERROR')
      ) {
        setNeedsZoomSetup(true);
        showToast({
          variant: 'warning',
          title: 'Zoom Account Connection Required',
          message:
            err?.message ||
            'Please connect or reconnect your individual Zoom account to create this Zoom meeting.',
        });
        return;
      }
      if (
        err?.status === 422 &&
        (err?.code === 'LEADER_GOOGLE_AUTH_REQUIRED' ||
          err?.code === 'MEET_LINK_REQUIRED' ||
          err?.code === 'MEET_CONFIGURATION_ERROR')
      ) {
        setNeedsMeetSetup(true);
        showToast({
          variant: 'warning',
          title: 'Google Account Connection Required',
          message:
            err?.message ||
            'Please authorize your Google Calendar account to generate the Google Meet session.',
        });
        return;
      }
      console.error("Failed to finalize meeting:", err);
      showToast({
        variant: 'error',
        title: 'Confirmation Failed',
        message: err?.message || 'Failed to confirm appointment. Please try again.',
      });
    } finally {
      setIsSubmittingFinalize(false);
    }
  };

  const handleCreateMeetLink = async () => {
    if (!id) return;
    setIsCreatingMeetLink(true);
    try {
      if (effectiveProvider === 'zoom') {
        await createConsultationZoomMeeting(id);
        setNeedsZoomSetup(false);
        setIsEditingMeetLink(false);
        showToast({
          variant: 'success',
          title: 'Zoom Meeting Created',
          message: 'Scheduled under your Zoom account with waiting room and passcode enabled.',
        });
        return;
      }

      await createConsultationMeeting(id, {
        allowInteractiveAuth: true,
        loginHint: user?.email,
      });
      setNeedsMeetSetup(false);
      setIsEditingMeetLink(false);
      showToast({
        variant: 'success',
        title: 'Google Meet Room Created',
        message: 'Created on your primary Google Calendar and saved to Firebase.',
      });
    } catch (err: any) {
      if (
        err?.status === 422 &&
        (err?.code === 'LEADER_ZOOM_AUTH_REQUIRED' || err?.code === 'ZOOM_CONFIGURATION_ERROR')
      ) {
        setNeedsZoomSetup(true);
        showToast({
          variant: 'warning',
          title: 'Connect Zoom Account',
          message:
            err?.message ||
            'Please connect or reconnect your Zoom account to create this meeting.',
          action: {
            label: 'Connect Zoom',
            onClick: () => {
              void handleConnectZoomAccount();
            },
          },
        });
      } else if (err?.status === 422 && err?.code === 'LEADER_GOOGLE_AUTH_REQUIRED') {
        setNeedsMeetSetup(true);
        showToast({
          variant: 'warning',
          title: 'Connect Google Calendar',
          message:
            err?.message ||
            'Please connect or reconnect your Google account to create this meeting.',
          action: {
            label: 'Connect Google',
            onClick: () => {
              void handleConnectGoogleAccount();
            },
          },
        });
      } else {
        showToast({
          variant: 'error',
          title: 'Meeting Creation Failed',
          message: err?.message || 'Unable to create the consultation meeting.',
        });
      }
    } finally {
      setIsCreatingMeetLink(false);
    }
  };

  const handleConnectGoogleAccount = async () => {
    setIsSubmittingFinalize(true);
    try {
      const mode = await connectPastorGoogleCalendar(user?.email);
      if (mode === 'popup') {
        setNeedsMeetSetup(false);
        if (id && !meetingLink) {
          await createConsultationMeeting(id, {
            allowInteractiveAuth: false,
            loginHint: user?.email,
          });
        }
        showToast({
          variant: 'success',
          title: 'Google Calendar Connected',
          message: 'Your Google Meet link has been generated and saved to Firebase.',
        });
      }
    } catch (err: any) {
      showToast({
        variant: 'error',
        title: 'Google Authorization Failed',
        message: err?.message || 'Unable to open Google Calendar authorization.',
      });
    } finally {
      setIsSubmittingFinalize(false);
    }
  };

  const handleConnectZoomAccount = async () => {
    setIsConnectingZoom(true);
    try {
      const mode = await connectPastorZoomPopup();
      const updatedStatus = await getPastorZoomStatus();
      setZoomStatus(updatedStatus);
      if (mode === 'popup') {
        setNeedsZoomSetup(false);
        if (id && !meetingLink) {
          if (isConfirmed) {
            await createConsultationZoomMeeting(id);
          } else {
            await confirmConsultationMeeting(id, { meetingProvider: 'zoom' });
          }
        }
        showToast({
          variant: 'success',
          title: 'Zoom Account Connected',
          message: 'Your individual Zoom meeting has been created and saved.',
        });
      }
    } catch (err: any) {
      showToast({
        variant: 'error',
        title: 'Zoom Authorization Failed',
        message: err?.message || 'Unable to authorize your Zoom account.',
      });
    } finally {
      setIsConnectingZoom(false);
    }
  };

  const handleMarkCompleted = async () => {
    if (!consultation || !id) return;
    try {
      await updateDoc(doc(db, 'consultations', id), {
        status: 'completed',
        journeyTimeline: [
          ...(consultation.journeyTimeline || []),
          { 
            status: 'Completed', 
            timestamp: new Date().toISOString(), 
            description: 'The pastoral consultation session has concluded.' 
          }
        ]
      });
      showToast({
        variant: 'success',
        title: 'Session Completed',
        message: 'Consultation has been marked as completed.',
      });
    } catch (err) {
      console.error("Failed to mark consultation completed:", err);
      showToast({
        variant: 'error',
        title: 'Update Failed',
        message: 'Unable to update consultation status. Please try again.',
      });
    }
  };

  const [isCancelModalOpen, setIsCancelModalOpen] = useState(false);

  const handleConfirmCancel = async (reason: string) => {
    if (!consultation || !id) return;
    setIsSubmittingFinalize(true);
    try {
      const currentUser = firebaseUser;
      if (!currentUser) {
        throw new Error('Please sign in again before cancelling.');
      }
      const idToken = await currentUser.getIdToken();
      const res = await fetch('/api/consultations/cancel', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          consultationId: id,
          cancelledBy: 'leader',
          cancellationReason: reason,
        }),
      });
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.error || "Failed to cancel consultation.");
      }
      showToast({
        variant: 'info',
        title: 'Consultation Cancelled',
        message: 'The consultation request has been cancelled.',
      });
    } catch (err: unknown) {
      console.error("Failed to cancel consultation:", err);
      throw err;
    } finally {
      setIsSubmittingFinalize(false);
    }
  };

  const handleSaveDirectMeetLink = async (): Promise<boolean> => {
    if (!id || !meetLinkDraft.trim()) return false;
    setIsSavingMeetLink(true);
    try {
      const currentUser = firebaseUser;
      if (!currentUser) {
        throw new Error('Please sign in again before saving.');
      }
      const idToken = await currentUser.getIdToken();
      const res = await fetch('/api/consultations/meeting-link', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          consultationId: id,
          meetUrl: meetLinkDraft.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || 'Unable to save Google Meet link.');
      }
      setIsEditingMeetLink(false);
      setMeetLinkDraft('');
      showToast({
        variant: 'success',
        title: 'Google Meet Link Saved',
        message: 'Stored in Firebase. Both you and the member can now join securely.',
      });
      return true;
    } catch (err: any) {
      showToast({
        variant: 'error',
        title: 'Save Failed',
        message: err?.message || 'Unable to save Google Meet link.',
      });
      return false;
    } finally {
      setIsSavingMeetLink(false);
    }
  };

  const handleCopyLink = () => {
    if (!meetingLink) return;
    navigator.clipboard.writeText(meetingLink);
    setCopiedLink(true);
    showToast({
      variant: 'success',
      title: 'Link Copied',
      message:
        effectiveProvider === 'zoom'
          ? 'Zoom participant join URL copied to clipboard.'
          : 'Google Meet URL copied to clipboard.',
      duration: 3000,
    });
    setTimeout(() => setCopiedLink(false), 2500);
  };
  
  if (loading) {
    return (
      <div className="flex justify-center items-center min-h-[50vh] bg-[#faf8f5]">
        <Loader2 className="animate-spin text-primary/40" size={40} />
      </div>
    );
  }

  if (!consultation) {
    return (
      <div className="min-h-[50vh] flex flex-col items-center justify-center p-8 text-center bg-[#faf8f5]">
        <h1 className="font-serif text-3xl text-primary mb-3">Consultation Not Found</h1>
        <p className="font-sans text-sm text-primary-muted max-w-md mb-6">
          The requested pastoral consultation record could not be found or has been archived.
        </p>
        <button
          onClick={() => navigate('/pastor/dashboard')}
          className="px-5 py-2.5 bg-primary text-white rounded-lg font-sans text-sm font-semibold hover:bg-primary/90 transition-colors cursor-pointer"
        >
          Return to Dashboard
        </button>
      </div>
    );
  }

  const isConfirmed =
    consultation.status === 'scheduled' ||
    consultation.status === 'confirmed' ||
    consultation.status === 'completed';
  const googleCalUrl = generateGoogleCalendarUrl(consultation);

  const renderProviderSelector = () => {
    if (consultation.meetingMethod === 'in_person' || meetingLink) return null;
    return (
      <div className="mb-5">
        <span className="block text-xs uppercase tracking-wider text-stone-300 font-semibold mb-2">
          Meeting Provider
        </span>
        <div className="inline-grid grid-cols-2 gap-2 p-1 rounded-xl bg-white/10 border border-white/15 w-full sm:w-auto">
          <button
            type="button"
            onClick={() => {
              setSelectedProvider('google_meet');
              setNeedsZoomSetup(false);
            }}
            className={`min-h-[38px] px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer flex items-center justify-center gap-1.5 ${
              effectiveProvider === 'google_meet'
                ? 'bg-white text-[#1c202e] shadow-sm'
                : 'text-stone-200 hover:bg-white/10'
            }`}
          >
            <CalendarIcon size={13} />
            <span>Google Meet</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setSelectedProvider('zoom');
              setNeedsMeetSetup(false);
              setIsEditingMeetLink(false);
            }}
            className={`min-h-[38px] px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer flex items-center justify-center gap-1.5 ${
              effectiveProvider === 'zoom'
                ? 'bg-white text-[#1c202e] shadow-sm'
                : 'text-stone-200 hover:bg-white/10'
            }`}
          >
            <Video size={13} />
            <span>Zoom</span>
          </button>
        </div>
        {effectiveProvider === 'zoom' && zoomStatus && (
          <p className="mt-2 text-xs text-stone-300 flex items-center gap-1.5">
            {zoomStatus.connected ? (
              <>
                <CheckCircle2 size={13} className="text-emerald-400 shrink-0" />
                <span>Zoom connected ({zoomStatus.email || 'your account'})</span>
              </>
            ) : (
              <>
                <AlertCircle size={13} className="text-amber-300 shrink-0" />
                <span>
                  {zoomStatus.expired
                    ? 'Zoom authorization expired — reconnect required.'
                    : 'Zoom not connected yet — connect your individual Zoom account to host.'}
                </span>
              </>
            )}
          </p>
        )}
      </div>
    );
  };

  // 1. Page Header (shared component)
  const pageHeader = (
    <PageHeader
      role="pastor"
      consultationId={consultation.id}
      category={consultation.category}
      personName={consultation.memberName}
      status={consultation.status}
      dashboardUrl="/pastor/dashboard"
    />
  );

  // 2. Dark Hero Card
  const heroCard = (
    <>
      {/* Primary Action Card: If Not Yet Confirmed */}
      {!isConfirmed && consultation.status !== 'cancelled' && (
        <div className="bg-[#1c202e] rounded-2xl p-5 sm:p-8 text-white shadow-xl border border-white/10 relative overflow-hidden">
          <div className="relative z-10">
            <h2 className="font-serif text-2xl sm:text-3xl text-white mb-3">
              Confirm &amp; Finalize This Meeting
            </h2>
            
            <p className="font-sans text-sm text-stone-300 leading-relaxed mb-6 max-w-2xl">
              Confirm the requested appointment details and format to finalize the session.
            </p>

            <div className="bg-white/10 rounded-xl p-4 sm:p-5 border border-white/15 mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 text-sm font-sans">
              <div>
                <span className="block text-xs uppercase tracking-wider text-stone-300 font-semibold mb-1">Requested Date &amp; Time</span>
                <span className="font-bold text-white text-base">
                  {consultation.selectedTime 
                    ? formatDateTime(consultation.selectedTime, 'long')
                    : 'No specific time selected'}
                </span>
              </div>
              <div>
                <span className="block text-xs uppercase tracking-wider text-stone-300 font-semibold mb-1">Requested Format</span>
                <span className="font-medium text-white/95 capitalize flex items-center gap-1.5">
                  {consultation.meetingMethod === 'in_person' ? (
                    <>
                      <MapPin size={14} className="text-stone-300 shrink-0" />
                      {formatMeetingMethod(consultation.meetingMethod)} ({consultation.meetingLocation || 'Sanctuary / Office'})
                    </>
                  ) : (
                    <>
                      <Video size={14} className="text-stone-300 shrink-0" />
                      {formatMeetingMethod(effectiveProvider)} Video Call
                    </>
                  )}
                </span>
              </div>
            </div>

            {renderProviderSelector()}

            <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-3">
              <button
                type="button"
                onClick={() => handleFinalizeMeeting()}
                disabled={isSubmittingFinalize || isConnectingZoom}
                className="min-h-[44px] w-full sm:w-auto inline-flex items-center justify-center gap-2 bg-white text-[#1c202e] hover:bg-white/90 font-sans text-sm font-bold px-6 py-3 rounded-xl transition-all shadow-md active-sink cursor-pointer disabled:opacity-50"
              >
                {isSubmittingFinalize ? (
                  <>
                    <Loader2 size={18} className="animate-spin text-primary" />
                    <span>Confirming...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 size={18} className="text-emerald-700" />
                    <span>
                      {consultation.meetingMethod === 'in_person'
                        ? 'Confirm Requested Appointment'
                        : effectiveProvider === 'zoom'
                          ? 'Confirm & Create Zoom Meeting'
                          : 'Confirm Requested Appointment'}
                    </span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => setIsCancelModalOpen(true)}
                disabled={isSubmittingFinalize}
                className="min-h-[44px] w-full sm:w-auto inline-flex items-center justify-center gap-2 bg-white/10 hover:bg-white/20 text-white border border-white/20 font-sans text-sm font-semibold px-6 py-3 rounded-xl transition-colors cursor-pointer disabled:opacity-50"
              >
                <X size={16} />
                <span>Cancel Request</span>
              </button>
            </div>

            {needsZoomSetup && consultation.meetingMethod !== 'in_person' && effectiveProvider === 'zoom' && (
              <div className="mt-5 p-4 rounded-xl bg-white/10 border border-white/20 space-y-3">
                <p className="font-sans text-xs text-stone-200 leading-relaxed">
                  Your individual Zoom account must be connected to schedule this Zoom consultation under your host permissions.
                </p>
                <div className="flex flex-col sm:flex-row gap-2.5">
                  <button
                    type="button"
                    onClick={handleConnectZoomAccount}
                    disabled={isConnectingZoom || isSubmittingFinalize}
                    className="min-h-[42px] px-4 py-2 bg-white text-[#1c202e] hover:bg-white/90 rounded-lg text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                  >
                    {isConnectingZoom ? <Loader2 size={14} className="animate-spin" /> : <Video size={14} />}
                    <span>
                      {isConnectingZoom
                        ? 'Connecting to Zoom...'
                        : zoomStatus?.expired
                          ? 'Reconnect Zoom'
                          : 'Connect Zoom'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate('/settings')}
                    className="min-h-[42px] px-4 py-2 bg-white/10 hover:bg-white/20 text-white border border-white/20 rounded-lg text-xs font-semibold uppercase tracking-wider transition-colors cursor-pointer shrink-0"
                  >
                    Open Settings
                  </button>
                </div>
              </div>
            )}

            {needsMeetSetup && consultation.meetingMethod !== 'in_person' && effectiveProvider !== 'zoom' && (
              <div className="mt-5 p-4 rounded-xl bg-white/10 border border-white/20 space-y-3">
                <p className="font-sans text-xs text-stone-200 leading-relaxed">
                  Your individual Google Calendar account must be connected to create the Google Meet room and invite the member, or you can paste a Google Meet link directly below:
                </p>
                <div className="flex flex-col sm:flex-row gap-2.5">
                  <button
                    type="button"
                    onClick={handleConnectGoogleAccount}
                    disabled={isSubmittingFinalize}
                    className="min-h-[42px] px-4 py-2 bg-white text-[#1c202e] hover:bg-white/90 rounded-lg text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                  >
                    <CalendarIcon size={14} />
                    <span>Connect Google Calendar</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate('/settings')}
                    className="min-h-[42px] px-4 py-2 bg-white/10 hover:bg-white/20 text-white border border-white/20 rounded-lg text-xs font-semibold uppercase tracking-wider transition-colors cursor-pointer shrink-0"
                  >
                    Open Settings
                  </button>
                </div>
                <div className="flex flex-col sm:flex-row gap-2.5 pt-2 border-t border-white/10">
                  <label htmlFor="preconfirm-meet-link-input" className="sr-only">
                    Google Meet URL
                  </label>
                  <input
                    id="preconfirm-meet-link-input"
                    type="url"
                    value={meetLinkDraft}
                    onChange={(e) => setMeetLinkDraft(e.target.value)}
                    placeholder="https://meet.google.com/abc-defg-hij"
                    className="flex-1 min-h-[42px] bg-black/30 border border-white/20 rounded-lg px-3.5 py-2 text-xs sm:text-sm font-mono text-white placeholder:text-white/40 focus:outline-none focus:border-white/50"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      const saved = await handleSaveDirectMeetLink();
                      if (saved) {
                        await handleFinalizeMeeting();
                      }
                    }}
                    disabled={isSavingMeetLink || isSubmittingFinalize || !meetLinkDraft.trim()}
                    className="min-h-[42px] px-4 py-2 bg-white/90 text-[#1c202e] hover:bg-white rounded-lg text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                  >
                    <Save size={14} />
                    <span>Save Link &amp; Confirm</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Confirmed Active Meeting Card */}
      {isConfirmed && (
        <div className={`rounded-2xl p-5 sm:p-8 text-white shadow-xl border border-white/10 relative overflow-hidden ${
          joinState === 'ended' ? 'bg-[#252834]' : 'bg-[#1c202e]'
        }`}>
          <div className="relative z-10">
            <div className="flex flex-wrap items-center justify-between gap-4 mb-4">
              <div className="flex items-center gap-2 font-sans text-xs uppercase tracking-widest text-stone-300 font-semibold">
                {joinState === 'ended' ? (
                  <span>SESSION ENDED</span>
                ) : consultation.meetingMethod === 'in_person' ? (
                  <>
                    <MapPin size={15} className="text-stone-300" />
                    <span>{formatMeetingMethod(consultation.meetingMethod)} Consultation</span>
                  </>
                ) : (
                  <>
                    <Video size={15} className="text-stone-300" />
                    <span>{formatMeetingMethod(effectiveProvider)} Consultation</span>
                  </>
                )}
              </div>
            </div>

            <h2 className="font-serif text-2xl sm:text-3xl text-white mb-2 break-words">
              Session with {consultation.memberName || 'Member'}
            </h2>

            <p className="font-sans text-sm text-stone-300 mb-6">
              {consultation.selectedTime 
                ? formatDateTime(consultation.selectedTime, 'long')
                : 'Time pending'}
            </p>

            {/* Meeting Provider & Calendar Actions */}
            <div className="bg-white/5 rounded-xl p-4 sm:p-6 border border-white/10 space-y-4">
              {consultation.meetingMethod === 'in_person' ? (
                <div className="flex items-center gap-3">
                  <MapPin size={20} className="text-stone-300 shrink-0" />
                  <div>
                    <span className="block text-xs uppercase tracking-wider text-stone-300 font-semibold">Location</span>
                    <span className="font-semibold text-white text-base">
                      {consultation.meetingLocation || 'DLBC Church Sanctuary / Pastoral Suite'}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  {renderProviderSelector()}

                  {effectiveProvider === 'zoom' && consultation.zoomMeetingId && (
                    <div className="bg-white/10 rounded-lg px-4 py-3 border border-white/15 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                      <div className="min-w-0">
                        <span className="block text-xs uppercase tracking-wider text-stone-300 font-semibold">
                          Scheduled Zoom Meeting
                        </span>
                        <span className="font-sans text-sm font-semibold text-white break-words">
                          Hosted by {consultation.zoomHostEmail || consultation.meetingHostEmail || 'Assigned Pastor'}
                        </span>
                      </div>
                      <span className="font-mono text-xs text-stone-200 shrink-0">
                        ID {consultation.zoomMeetingId} · Waiting Room On
                      </span>
                    </div>
                  )}

                  <div>
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <span className="block text-xs uppercase tracking-wider text-stone-300 font-semibold">
                        {effectiveProvider === 'zoom'
                          ? 'Official Zoom Join Link'
                          : 'Official Google Meet Link'}
                      </span>
                      {effectiveProvider !== 'zoom' && consultation.status !== 'cancelled' && (
                        <button
                          type="button"
                          onClick={() => {
                            setMeetLinkDraft(meetingLink || '');
                            setIsEditingMeetLink((prev) => !prev);
                          }}
                          className="inline-flex items-center gap-1 text-xs font-semibold text-stone-200 hover:text-white underline underline-offset-4 cursor-pointer"
                        >
                          <Edit2 size={12} />
                          <span>{isEditingMeetLink ? 'Cancel' : (meetingLink ? 'Update Link' : 'Set Meet Link')}</span>
                        </button>
                      )}
                    </div>
                    <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                      <div className="bg-black/30 px-3.5 py-2.5 rounded-lg border border-white/10 text-white font-mono text-xs sm:text-sm select-all flex-grow min-w-0 truncate">
                        {meetingLink ||
                          (effectiveProvider === 'zoom'
                            ? 'No Zoom meeting created yet — click Create Zoom Meeting to schedule under your Zoom account'
                            : 'No Google Meet link saved yet — click Create Google Meet Link to generate via Google API')}
                      </div>

                      {!meetingLink && consultation.status !== 'cancelled' && (
                        <button
                          type="button"
                          onClick={handleCreateMeetLink}
                          disabled={isCreatingMeetLink || isConnectingZoom}
                          className="min-h-[44px] w-full sm:w-auto px-3.5 py-2 bg-white text-[#1c202e] hover:bg-white/90 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer shrink-0 disabled:opacity-50"
                        >
                          {isCreatingMeetLink ? <Loader2 size={14} className="animate-spin" /> : <Video size={14} />}
                          <span>
                            {isCreatingMeetLink
                              ? 'Creating...'
                              : effectiveProvider === 'zoom'
                                ? 'Create Zoom Meeting'
                                : 'Create Google Meet Link'}
                          </span>
                        </button>
                      )}

                      {meetingLink && (
                        <button
                          type="button"
                          onClick={handleCopyLink}
                          className="min-h-[44px] w-full sm:w-auto px-3.5 py-2 bg-white/10 hover:bg-white/20 text-white rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer border border-white/15 shrink-0"
                        >
                          {copiedLink ? <Check size={14} className="text-emerald-400" /> : <Copy size={14} />}
                          <span>{copiedLink ? 'Copied' : 'Copy Link'}</span>
                        </button>
                      )}
                    </div>

                    {effectiveProvider === 'zoom' && needsZoomSetup && !meetingLink && consultation.status !== 'cancelled' && (
                      <div className="mt-3 p-3.5 rounded-lg bg-white/10 border border-white/20 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                        <p className="text-xs text-stone-200">
                          Connect your individual Zoom account to schedule and host this consultation.
                        </p>
                        <div className="flex flex-wrap gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={handleConnectZoomAccount}
                            disabled={isConnectingZoom}
                            className="min-h-[38px] px-3.5 py-1.5 bg-white text-[#1c202e] hover:bg-white/90 rounded-lg text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                          >
                            {isConnectingZoom ? <Loader2 size={13} className="animate-spin" /> : <Video size={13} />}
                            <span>{zoomStatus?.expired ? 'Reconnect Zoom' : 'Connect Zoom'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => navigate('/settings')}
                            className="min-h-[38px] px-3 py-1.5 bg-white/10 hover:bg-white/20 text-white border border-white/20 rounded-lg text-xs font-semibold uppercase tracking-wider cursor-pointer"
                          >
                            Settings
                          </button>
                        </div>
                      </div>
                    )}

                    {effectiveProvider !== 'zoom' && isEditingMeetLink && consultation.status !== 'cancelled' && (
                      <div className="mt-3 flex flex-col sm:flex-row gap-2.5">
                        <label htmlFor="consultation-meet-link-input" className="sr-only">
                          Google Meet URL for this consultation
                        </label>
                        <input
                          id="consultation-meet-link-input"
                          type="url"
                          value={meetLinkDraft}
                          onChange={(e) => setMeetLinkDraft(e.target.value)}
                          placeholder="https://meet.google.com/abc-defg-hij"
                          className="flex-1 min-h-[42px] bg-black/30 border border-white/20 rounded-lg px-3.5 py-2 text-xs sm:text-sm font-mono text-white placeholder:text-white/40 focus:outline-none focus:border-white/50"
                        />
                        <button
                          type="button"
                          onClick={handleSaveDirectMeetLink}
                          disabled={isSavingMeetLink || !meetLinkDraft.trim()}
                          className="min-h-[42px] px-4 py-2 bg-white text-[#1c202e] hover:bg-white/90 rounded-lg text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                        >
                          {isSavingMeetLink ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                          <span>{isSavingMeetLink ? 'Saving...' : 'Save to Firebase'}</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="pt-4 border-t border-white/10 flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-3">
                {/* Direct Launch for Online Meetings */}
                {consultation.meetingMethod !== 'in_person' && joinState !== 'ended' && (
                  <JoinSessionButton
                    consultationId={consultation.id}
                    initialMeetingLink={meetingLink}
                    meetingProvider={effectiveProvider}
                    buttonText={
                      effectiveProvider === 'zoom'
                        ? 'Start & Host Zoom Meeting'
                        : 'Start & Host Meeting'
                    }
                    loadingText="Connecting..."
                    role="pastor"
                    icon={<Video size={16} />}
                    showTestButton={false}
                    className="min-h-[44px] w-full sm:w-auto bg-white text-[#1c202e] hover:bg-white/90 px-6 py-3 rounded-xl font-sans text-sm font-bold flex items-center justify-center gap-2 transition-colors active-sink cursor-pointer disabled:opacity-50 whitespace-nowrap"
                  />
                )}

                {/* 1-Click Google Calendar Sync */}
                <a
                  href={googleCalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-h-[44px] w-full sm:w-auto bg-white/10 hover:bg-white/20 text-white px-5 py-3 rounded-xl font-sans text-sm font-semibold flex items-center justify-center gap-2 transition-colors border border-white/20 cursor-pointer whitespace-nowrap"
                >
                  <CalendarIcon size={16} />
                  <span>Add to Google Calendar</span>
                  <ExternalLink size={14} className="text-stone-300" />
                </a>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );

  // 3. Member's Reason & Details Card (main column, below hero)
  const reasonCard = (
    <Card className="p-6 sm:p-8">
      <h2 className="font-serif text-2xl text-primary mb-6">
        Member's Reason for Consultation
      </h2>
      
      <div className="flex items-start gap-4 mb-6">
        <div className="w-12 h-12 rounded-full bg-surface-dim flex items-center justify-center font-sans font-semibold text-primary shrink-0 uppercase text-sm border border-primary/10">
          {getInitials(consultation.memberName)}
        </div>
        <div>
          <h3 className="font-sans text-base font-semibold text-primary">{consultation.memberName}</h3>
          <p className="font-sans text-xs text-primary-muted">
            {consultation.memberEmail || 'Member'}
          </p>
        </div>
      </div>

      <div className="prose prose-sm font-sans text-primary mb-8 border-l-2 border-primary/20 pl-6 py-2 italic whitespace-pre-wrap bg-[#faf8f5] rounded-r-lg">
        "{consultation.reason && consultation.reason.trim() && consultation.reason !== 'No description provided.'
          ? consultation.reason 
          : 'No additional details provided.'}"
      </div>
      
      <MetaRow
        urgency={consultation.urgency}
        category={consultation.category}
        stage={consultation.status}
      />
    </Card>
  );

  // 4. Sidebar Card 1: Pastoral Controls
  const sessionControls = (
    <Card className="p-6">
      <h2 className="font-sans text-sm font-semibold text-primary mb-4 border-b border-primary/10 pb-2">
        Pastoral Controls
      </h2>
      
      <div className="space-y-3">
        {!isConfirmed && consultation.status !== 'cancelled' && (
          <button
            type="button"
            onClick={() => handleFinalizeMeeting()}
            disabled={isSubmittingFinalize}
            className="w-full min-h-[44px] bg-[#1c202e] hover:bg-[#1c202e]/90 text-white py-3 px-4 rounded-lg font-sans text-sm font-semibold transition-all flex items-center justify-center gap-2 shadow-sm active-sink cursor-pointer disabled:opacity-50"
          >
            {isSubmittingFinalize ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <CheckCircle2 size={16} className="text-emerald-400" />
            )}
            <span>Confirm Appointment</span>
          </button>
        )}

        {consultation.status !== 'cancelled' && consultation.status !== 'completed' && (
          <button
            type="button"
            onClick={() => setIsCancelModalOpen(true)}
            disabled={isSubmittingFinalize}
            className="w-full min-h-[44px] bg-stone-100 hover:bg-stone-200 text-stone-700 py-3 px-4 rounded-lg font-sans text-sm font-medium transition-colors flex items-center justify-center gap-2 border border-stone-300 cursor-pointer disabled:opacity-50"
          >
            <X size={16} />
            <span>Cancel Consultation</span>
          </button>
        )}

        {isConfirmed && consultation.status !== 'completed' && consultation.status !== 'cancelled' && (
          <button 
            type="button"
            onClick={handleMarkCompleted} 
            className="w-full min-h-[44px] bg-primary hover:bg-primary/90 text-white py-3 px-4 rounded-lg font-sans text-sm font-medium transition-colors flex items-center justify-center gap-2 active-sink cursor-pointer"
          >
            <Check size={16} />
            <span>Mark as Completed</span>
          </button>
        )}

        <a
          href={googleCalUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="w-full min-h-[44px] bg-surface hover:bg-primary/5 text-primary py-3 px-4 rounded-lg font-sans text-sm font-medium transition-colors flex items-center justify-center gap-2 border border-primary/10 cursor-pointer"
        >
          <CalendarIcon size={16} />
          <span>Add to Google Calendar</span>
        </a>
      </div>
    </Card>
  );

  // 5. Sidebar Card 2: CONSULTATION JOURNEY
  const journeyTimeline = (
    <Card className="p-6">
      <h2 className="font-sans text-xs text-primary-muted uppercase tracking-widest font-semibold mb-6">
        CONSULTATION JOURNEY
      </h2>
      
      <Timeline
        events={consultation.journeyTimeline || []}
        originallyRequestedTime={(consultation as any).originallyRequestedTime}
      />
    </Card>
  );

  return (
    <>
      <ConsultationDetailLayout
        role="pastor"
        pageHeader={pageHeader}
        heroCard={heroCard}
        sessionControls={sessionControls}
        reasonCard={reasonCard}
        journeyTimeline={journeyTimeline}
      />

      <CancelConsultationModal
        isOpen={isCancelModalOpen}
        onClose={() => setIsCancelModalOpen(false)}
        onConfirm={handleConfirmCancel}
        role="leader"
        consultationCategory={consultation.category}
      />
    </>
  );
}
