'use client';

import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { auth } from '../lib/firebase';
import { useAuth } from '../lib/AuthContext';
import { useToast } from './ui/ToastProvider';
import { Video, X, Save, Calendar, Loader2 } from 'lucide-react';
import {
  connectPastorGoogleCalendar,
  createConsultationMeeting,
  joinConsultationMeeting,
} from '../lib/googleMeetClient';
import {
  connectPastorZoomPopup,
  createConsultationZoomMeeting,
} from '../lib/zoomMeetClient';
import { isZoomMeetingUrl } from '../lib/meetingValidation';

export interface JoinSessionButtonProps {
  consultationId: string;
  initialMeetingLink?: string | null;
  meetingProvider?: 'google_meet' | 'zoom' | null;
  className?: string;
  buttonText?: string;
  loadingText?: string;
  icon?: React.ReactNode;
  showTestButton?: boolean;
  onJoinSuccess?: (url: string) => void;
  role?: 'pastor' | 'leader' | 'member';
}

export default function JoinSessionButton({
  consultationId,
  initialMeetingLink,
  meetingProvider,
  className,
  buttonText = 'Join Meeting',
  loadingText = 'Opening Meeting...',
  icon,
  onJoinSuccess,
}: JoinSessionButtonProps) {
  const navigate = useNavigate();
  const { firebaseUser, user, role } = useAuth();
  const { showToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [showHostSetupModal, setShowHostSetupModal] = useState<'google_meet' | 'zoom' | null>(null);
  const [connectingProvider, setConnectingProvider] = useState(false);
  const [manualMeetUrl, setManualMeetUrl] = useState('');
  const [savingManualUrl, setSavingManualUrl] = useState(false);

  const effectiveRole = user?.role || role;
  const canConfigureMeetRoom =
    effectiveRole === 'pastor' ||
    effectiveRole === 'leader' ||
    effectiveRole === 'admin';

  const inferredProvider: 'google_meet' | 'zoom' =
    meetingProvider === 'zoom' || isZoomMeetingUrl(initialMeetingLink)
      ? 'zoom'
      : 'google_meet';

  const openMeetingUrl = (meetUrl: string) => {
    const isZoomSession = isZoomMeetingUrl(meetUrl);
    setShowHostSetupModal(null);

    if (onJoinSuccess) {
      onJoinSuccess(meetUrl);
    }

    showToast({
      variant: 'success',
      title: isZoomSession ? 'Zoom Meeting Ready' : 'Meeting Room Ready',
      message: isZoomSession
        ? 'Your Zoom consultation session is open in a new tab.'
        : 'Your Google Meet consultation room is open in a new tab.',
      action: {
        label: isZoomSession ? 'Open Zoom' : 'Open Meeting',
        onClick: () => window.open(meetUrl, '_blank', 'noopener,noreferrer'),
      },
    });

    window.open(meetUrl, '_blank', 'noopener,noreferrer');
  };

  const executeJoin = async () => {
    setLoading(true);

    try {
      const currentUser = firebaseUser || auth.currentUser;
      if (!currentUser) {
        throw new Error('Please sign in before joining this consultation.');
      }

      const joined = await joinConsultationMeeting(consultationId);
      openMeetingUrl(joined.meetUrl);
    } catch (err: any) {
      const isForbidden = err?.status === 403;
      const isMeetingNotCreated =
        err?.status === 422 &&
        (err?.code === 'MEETING_NOT_CREATED' || err?.canCreateMeeting !== undefined);
      const isZoomAuthRequired =
        err?.status === 422 &&
        (err?.code === 'LEADER_ZOOM_AUTH_REQUIRED' || err?.code === 'ZOOM_CONFIGURATION_ERROR');

      const errProvider: 'google_meet' | 'zoom' =
        err?.meetingProvider === 'zoom' || inferredProvider === 'zoom' ? 'zoom' : 'google_meet';

      // If an assigned pastor clicks Join on an existing Zoom consultation whose host OAuth needs connecting
      if (isZoomAuthRequired && canConfigureMeetRoom) {
        setShowHostSetupModal('zoom');
        return;
      }

      // If the meeting hasn't been created yet and the signed-in caller is an assigned pastor/leader,
      // attempt pastor-only meeting creation via their individual OAuth credentials for the selected provider.
      if (isMeetingNotCreated && (canConfigureMeetRoom || err?.canCreateMeeting)) {
        if (errProvider === 'zoom') {
          try {
            await createConsultationZoomMeeting(consultationId);
            const joined = await joinConsultationMeeting(consultationId);
            openMeetingUrl(joined.meetUrl);
            return;
          } catch (createErr: any) {
            if (
              createErr?.status === 422 &&
              (createErr?.code === 'LEADER_ZOOM_AUTH_REQUIRED' ||
                createErr?.code === 'ZOOM_CONFIGURATION_ERROR')
            ) {
              setShowHostSetupModal('zoom');
              return;
            }

            showToast({
              variant: createErr?.status === 403 ? 'warning' : 'error',
              title: createErr?.status === 403 ? 'Access Restricted' : 'Unable to Create Zoom Meeting',
              message:
                createErr?.message ||
                'Unable to create the Zoom meeting. Please connect your Zoom account in Settings.',
            });
            return;
          }
        }

        try {
          const created = await createConsultationMeeting(consultationId, {
            allowInteractiveAuth: true,
            loginHint: user?.email || undefined,
          });
          openMeetingUrl(created.meetUrl);
          return;
        } catch (createErr: any) {
          if (
            createErr?.status === 422 &&
            (createErr?.code === 'LEADER_GOOGLE_AUTH_REQUIRED' ||
              createErr?.code === 'MEET_CONFIGURATION_ERROR')
          ) {
            setShowHostSetupModal('google_meet');
            return;
          }

          showToast({
            variant: createErr?.status === 403 ? 'warning' : 'error',
            title: createErr?.status === 403 ? 'Access Restricted' : 'Unable to Create Meeting',
            message:
              createErr?.message ||
              'Unable to create the Google Meet room. Please connect your Google account in Settings.',
          });
          return;
        }
      }

      // Members must NEVER be prompted to connect Google Calendar or Zoom OAuth
      showToast({
        variant: isForbidden || isMeetingNotCreated ? 'warning' : 'error',
        title: isForbidden
          ? 'Access Restricted'
          : isMeetingNotCreated
            ? 'Meeting Room Not Ready'
            : 'Unable to Join Meeting',
        message: isMeetingNotCreated
          ? err?.message ||
            `Your assigned pastor or leader has not created the ${
              errProvider === 'zoom' ? 'Zoom' : 'Google Meet'
            } link yet.`
          : err?.message ||
            'Unable to join the consultation meeting. Please try again.',
        duration: isMeetingNotCreated ? 10000 : undefined,
      });
    } finally {
      setLoading(false);
    }
  };

  const handleConnectGoogle = async () => {
    setConnectingProvider(true);
    try {
      const mode = await connectPastorGoogleCalendar(user?.email || undefined);
      if (mode === 'popup') {
        setShowHostSetupModal(null);
        await executeJoin();
      }
    } catch (oauthErr: any) {
      showToast({
        variant: 'error',
        title: 'Google Authorization Failed',
        message:
          oauthErr?.message ||
          'Unable to start Google Calendar authorization. Please open Settings to connect your account.',
      });
    } finally {
      setConnectingProvider(false);
    }
  };

  const handleConnectZoom = async () => {
    setConnectingProvider(true);
    try {
      const mode = await connectPastorZoomPopup();
      if (mode === 'popup') {
        setShowHostSetupModal(null);
        await executeJoin();
      }
    } catch (oauthErr: any) {
      showToast({
        variant: 'error',
        title: 'Zoom Authorization Failed',
        message:
          oauthErr?.message ||
          'Unable to authorize your Zoom account. Please open Settings to connect Zoom.',
      });
    } finally {
      setConnectingProvider(false);
    }
  };

  const handleSaveManualMeetAndJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualMeetUrl.trim()) return;
    setSavingManualUrl(true);
    try {
      const currentUser = firebaseUser || auth.currentUser;
      if (!currentUser) {
        throw new Error('Please sign in again before saving.');
      }
      const idToken = await currentUser.getIdToken();
      const saveRes = await fetch('/api/consultations/meeting-link', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          consultationId,
          meetUrl: manualMeetUrl.trim(),
        }),
      });
      const saveData = await saveRes.json().catch(() => ({}));
      if (!saveRes.ok || !saveData?.success) {
        throw new Error(
          saveData?.error ||
            'Please enter a valid Google Meet URL (e.g. https://meet.google.com/abc-defg-hij).'
        );
      }
      setManualMeetUrl('');
      await executeJoin();
    } catch (saveErr: any) {
      showToast({
        variant: 'error',
        title: 'Save Failed',
        message: saveErr?.message || 'Unable to save Google Meet link.',
      });
    } finally {
      setSavingManualUrl(false);
    }
  };

  const handleJoin = () => {
    void executeJoin();
  };

  const buttonClasses =
    className ||
    'inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-[#1c202e] text-white text-xs font-semibold hover:bg-[#2c323b] transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap';

  return (
    <>
      <button
        type="button"
        onClick={handleJoin}
        disabled={loading}
        className={buttonClasses}
      >
        <span className="inline-flex items-center justify-center gap-1.5">
          {icon || <Video size={14} className="shrink-0" />}
          <span>{loading ? loadingText : buttonText}</span>
        </span>
      </button>

      {showHostSetupModal === 'google_meet' && canConfigureMeetRoom && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={`meet-setup-title-${consultationId}`}
          className="fixed inset-0 z-[110] flex items-center justify-center bg-black/55 backdrop-blur-xs p-4 text-left"
        >
          <div className="bg-surface text-primary w-full max-w-md rounded-2xl shadow-2xl border border-primary/15 p-5 sm:p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3
                  id={`meet-setup-title-${consultationId}`}
                  className="font-serif text-xl text-primary font-semibold"
                >
                  Connect Google Account to Host
                </h3>
                <p className="font-sans text-xs text-primary-muted mt-1 leading-relaxed">
                  Connect your individual Google account so DLBC Church Connect can create the Google Meet room on your primary calendar and invite your member.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowHostSetupModal(null)}
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-primary-muted hover:bg-primary/5 hover:text-primary cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <button
              type="button"
              onClick={handleConnectGoogle}
              disabled={connectingProvider || savingManualUrl}
              className="w-full min-h-[44px] bg-[#1c202e] hover:bg-[#1c202e]/90 text-white rounded-xl px-4 py-3 font-sans text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50 shadow-sm"
            >
              {connectingProvider ? (
                <>
                  <Loader2 size={15} className="animate-spin" />
                  <span>Redirecting to Google...</span>
                </>
              ) : (
                <>
                  <Calendar size={15} />
                  <span>Connect Google Calendar</span>
                </>
              )}
            </button>

            <div className="relative flex items-center py-1">
              <div className="flex-grow border-t border-primary/10" />
              <span className="shrink mx-3 font-sans text-[11px] uppercase tracking-wider text-primary-muted">
                Or paste a Google Meet link
              </span>
              <div className="flex-grow border-t border-primary/10" />
            </div>

            <form onSubmit={handleSaveManualMeetAndJoin} className="space-y-2.5">
              <label htmlFor={`manual-meet-input-${consultationId}`} className="sr-only">
                Google Meet URL
              </label>
              <input
                id={`manual-meet-input-${consultationId}`}
                type="url"
                value={manualMeetUrl}
                onChange={(e) => setManualMeetUrl(e.target.value)}
                placeholder="https://meet.google.com/abc-defg-hij"
                className="w-full min-h-[42px] rounded-lg border border-primary/20 bg-background px-3.5 py-2 font-mono text-xs sm:text-sm text-primary placeholder:text-primary-muted/60 focus:outline-none focus:border-primary"
              />
              <div className="flex flex-col sm:flex-row gap-2">
                <button
                  type="submit"
                  disabled={savingManualUrl || connectingProvider || !manualMeetUrl.trim()}
                  className="flex-1 min-h-[42px] bg-primary hover:bg-primary/90 text-white rounded-lg px-4 py-2 font-sans text-xs font-semibold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                >
                  {savingManualUrl ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                  <span>{savingManualUrl ? 'Saving...' : 'Save to Firebase & Join'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowHostSetupModal(null);
                    navigate('/settings');
                  }}
                  className="min-h-[42px] px-4 py-2 rounded-lg border border-primary/15 bg-surface hover:bg-primary/5 text-primary font-sans text-xs font-semibold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Calendar size={14} />
                  <span>Settings</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showHostSetupModal === 'zoom' && canConfigureMeetRoom && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={`zoom-setup-title-${consultationId}`}
          className="fixed inset-0 z-[110] flex items-center justify-center bg-black/55 backdrop-blur-xs p-4 text-left"
        >
          <div className="bg-surface text-primary w-full max-w-md rounded-2xl shadow-2xl border border-primary/15 p-5 sm:p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3
                  id={`zoom-setup-title-${consultationId}`}
                  className="font-serif text-xl text-primary font-semibold"
                >
                  Connect Zoom Account to Host
                </h3>
                <p className="font-sans text-xs text-primary-muted mt-1 leading-relaxed">
                  Connect your individual Zoom account so DLBC Church Connect can create and start this Zoom consultation using your host permissions.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowHostSetupModal(null)}
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-primary-muted hover:bg-primary/5 hover:text-primary cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <button
                type="button"
                onClick={handleConnectZoom}
                disabled={connectingProvider}
                className="flex-1 min-h-[44px] bg-[#1c202e] hover:bg-[#1c202e]/90 text-white rounded-xl px-4 py-3 font-sans text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50 shadow-sm"
              >
                {connectingProvider ? (
                  <>
                    <Loader2 size={15} className="animate-spin" />
                    <span>Connecting to Zoom...</span>
                  </>
                ) : (
                  <>
                    <Video size={15} />
                    <span>Connect Zoom</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowHostSetupModal(null);
                  navigate('/settings');
                }}
                className="min-h-[44px] px-4 py-2 rounded-xl border border-primary/15 bg-surface hover:bg-primary/5 text-primary font-sans text-xs font-semibold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <span>Settings</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
