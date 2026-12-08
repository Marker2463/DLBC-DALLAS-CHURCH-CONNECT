import { useState, useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, ArrowLeft, Lock, AlertTriangle, Clock, Check, Calendar as CalendarIcon } from 'lucide-react';
import { useAuth } from '../../lib/AuthContext';
import { db } from '../../lib/firebase';
import { PageTitle } from '../../components/PageTitle';
import { buttonSizes, buttonTokens } from '../../lib/canonical';
import { useToast } from '../../components/ui/ToastProvider';
import { formatDateKey, isDayInPast, isSlotBookable, normalizeSlotLabel, parseSlotToDate } from '../../lib/slotUtils';

import { StepSchedule } from '../../components/member/StepSchedule';

const categories = [
  "Spiritual Guidance",
  "Family & Marriage",
  "Youth Mentorship",
  "Bereavement Support",
  "Life Transitions"
];

const urgencies = [
  {
    id: "standard",
    title: "Standard Care",
    description: "Guidance within 3-5 days. For non-urgent spiritual discussions.",
    icon: Clock
  },
  {
    id: "priority",
    title: "Priority Care",
    description: "Response within 24-48 hours. When you need timely support.",
    icon: Clock
  },
  {
    id: "crisis",
    title: "Crisis Intervention",
    description: "Immediate pastoral attention needed. Confidential crisis care.",
    icon: AlertTriangle
  }
];

export function Request() {
  const navigate = useNavigate();
  const { isAuthenticated, user, getIdToken } = useAuth();
  const { showToast } = useToast();
  const [step, setStep] = useState(1);
  const [category, setCategory] = useState(categories[0]);
  const [urgency, setUrgency] = useState(urgencies[0].id);
  const [reason, setReason] = useState("");
  const [maskIdentity, setMaskIdentity] = useState(!isAuthenticated);
  
  const [meetingMethod, setMeetingMethod] = useState<'zoom'|'google_meet'|'in_person' | null>(null);
  const [meetingLocation, setMeetingLocation] = useState("");
  
  const [selectedLeaderId, setSelectedLeaderId] = useState<string | null>(null);
  const [selectedLeaderName, setSelectedLeaderName] = useState<string | null>(null);
  const [selectedLeaderEmail, setSelectedLeaderEmail] = useState<string | null>(null);
  const [selectedDate, setSelectedDate] = useState<Date | null>(null);
  const [selectedTimeSlot, setSelectedTimeSlot] = useState<string | null>(null);
  
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!isAuthenticated) {
      setMaskIdentity(true);
    }
  }, [isAuthenticated]);

  const handleNext = () => {
    if (step === 4) {
      if (!meetingMethod) return;
      if (meetingMethod === 'in_person' && !meetingLocation) return;
    }
    if (step < 5) setStep(step + 1);
    else handleSubmit();
  };

  const handleBack = () => {
    if (step > 1) setStep(step - 1);
  };

  const handleSubmit = async () => {
    if (!user) {
       navigate('/auth/login');
       return;
    }
    
    if (!selectedDate || !selectedTimeSlot || !selectedLeaderId) {
      showToast({
        variant: 'warning',
        title: 'Schedule Selection Required',
        message: 'Please select a spiritual leader, date, and time slot before continuing.',
      });
      return;
    }

    if (isDayInPast(selectedDate) || !isSlotBookable(selectedTimeSlot, selectedDate)) {
      showToast({
        variant: 'warning',
        title: 'Upcoming Time Required',
        message: 'That time slot has already passed. Please choose an upcoming time within the consultant\'s availability.',
      });
      setSelectedTimeSlot(null);
      return;
    }

    setIsSubmitting(true);

    try {
      const finalDate = parseSlotToDate(selectedTimeSlot, selectedDate);
      if (Number.isNaN(finalDate.getTime()) || finalDate.getTime() <= Date.now()) {
        showToast({
          variant: 'warning',
          title: 'Invalid Time Selected',
          message: 'Please choose a valid future consultation time.',
        });
        setSelectedTimeSlot(null);
        return;
      }

      const scheduledStart = finalDate.toISOString();
      const scheduledEnd = new Date(finalDate.getTime() + 45 * 60000).toISOString();
      const chosenMethod = meetingMethod || 'google_meet';
      const dateKey = formatDateKey(selectedDate);
      const timeSlot = normalizeSlotLabel(selectedTimeSlot);

      const idToken = await getIdToken();
      if (!idToken) {
        throw new Error('Please sign in again before submitting your request.');
      }

      // Canonical Backend Consultation Creation Flow with atomic slot locking
      const res = await fetch('/api/consultations/create', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          memberId: user.uid,
          memberEmail: user.email || null,
          memberName: maskIdentity ? 'Anonymous' : (user.displayName || 'Member'),
          leaderId: selectedLeaderId,
          leaderName: selectedLeaderName,
          leaderEmail: selectedLeaderEmail,
          category,
          urgency,
          reason,
          selectedTime: scheduledStart,
          scheduledStart,
          scheduledEnd,
          dateKey,
          timeSlot,
          meetingMethod: chosenMethod,
          meetingLocation: chosenMethod === 'in_person' ? meetingLocation : null,
          maskIdentity,
        }),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        if (res.status === 409) {
          setSelectedTimeSlot(null);
          showToast({
            variant: 'warning',
            title: 'Time Slot Just Taken',
            message: data?.error || 'This slot was just booked by another member. Please choose another available time.',
          });
          return;
        }
        if (res.status === 400) {
          showToast({
            variant: 'warning',
            title: 'Slot Unavailable',
            message: data?.error || 'Please choose a valid future time slot.',
          });
          return;
        }
        throw new Error(data?.error || 'Unable to submit your consultation request.');
      }

      const consultationId = data.consultationId;
      navigate(`/member/request/${consultationId}`);
    } catch (error: any) {
      console.error("Error creating consultation: ", error);
      showToast({
        variant: 'error',
        title: 'Submission Failed',
        message: error?.message || 'Unable to submit your consultation request. Please try again.',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="flex flex-col items-center min-h-[70vh] pb-32">
      <div className="w-full px-4 sm:px-6 flex flex-col items-center flex-grow">
        <div className={`w-full flex flex-col flex-grow transition-all duration-500 ${step === 5 ? 'max-w-4xl' : 'max-w-[600px]'}`}>
          
          <div className="text-center mb-10 sm:mb-16 pt-8 sm:pt-12">
            <PageTitle className="mb-4">Request Consultation</PageTitle>
            <p className="font-sans text-base sm:text-lg text-primary-muted">Step forward in faith. We are here to listen.</p>
          </div>

        {/* Stepper */}
        <div className="flex flex-col mb-12 sm:mb-16">
          <div className="flex justify-between items-center relative">
            <div className="absolute top-1/2 left-0 w-full h-[1px] bg-primary/10 -z-10"></div>
            
            {[
              { stepNum: 1, label: "Category" },
              { stepNum: 2, label: "Urgency" },
              { stepNum: 3, label: "Reason" },
              { stepNum: 4, label: "Method" },
              { stepNum: 5, label: "Schedule" }
            ].map((s) => (
              <div key={s.stepNum} className="flex flex-col items-center gap-2">
                <div className={`w-8 h-8 rounded-full flex items-center justify-center font-sans text-sm ${step >= s.stepNum ? 'bg-primary text-primary-fg' : 'bg-surface text-primary-muted halo-border'}`}>
                  {step > s.stepNum ? <Check size={16} /> : s.stepNum}
                </div>
                <span className={`hidden sm:inline font-sans text-xs uppercase tracking-wider ${step >= s.stepNum ? 'text-primary font-semibold' : 'text-primary-muted font-medium'}`}>{s.label}</span>
              </div>
            ))}
          </div>
          <div className="sm:hidden text-center mt-3">
            <span className="font-sans text-xs font-semibold uppercase tracking-widest text-primary">
              Step {step} of 5: {step === 1 ? 'Category' : step === 2 ? 'Urgency' : step === 3 ? 'Reason' : step === 4 ? 'Method' : 'Schedule'}
            </span>
          </div>
        </div>

        {/* Step 1 Content: Category */}
        {step === 1 && (
          <div className="flex-grow flex flex-col gap-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
            <div className="flex flex-col gap-4">
              <h2 className="font-serif text-2xl text-primary mb-2">Area of Need</h2>
              
              {categories.map((cat, i) => (
                <label key={i} className="relative block cursor-pointer group">
                  <input 
                    type="radio" 
                    name="category" 
                    aria-label={cat}
                    className="peer sr-only" 
                    checked={category === cat}
                    onChange={() => setCategory(cat)} 
                  />
                  <div className="w-full p-6 bg-surface rounded-lg halo-border peer-checked:border-primary peer-checked:bg-surface-dim/30 transition-all duration-300 flex items-center justify-between active-sink">
                    <span className="font-sans text-lg text-primary group-hover:text-secondary transition-colors">{cat}</span>
                    <ArrowRight size={20} className="text-primary-muted peer-checked:text-primary transition-colors" />
                  </div>
                </label>
              ))}
            </div>
          </div>
        )}

        {/* Step 2 Content: Urgency */}
        {step === 2 && (
          <div className="flex-grow flex flex-col gap-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
            <div className="flex flex-col gap-4">
              <h2 className="font-serif text-2xl text-primary mb-2">Pace of Care</h2>
              
              {urgencies.map((urg) => {
                const Icon = urg.icon;
                return (
                  <label key={urg.id} className="relative block cursor-pointer group">
                    <input 
                      type="radio" 
                      name="urgency" 
                      aria-label={urg.title}
                      className="peer sr-only" 
                      checked={urgency === urg.id}
                      onChange={() => setUrgency(urg.id)} 
                    />
                    <div className="w-full p-6 bg-surface rounded-lg halo-border peer-checked:border-primary peer-checked:bg-surface-dim/30 transition-all duration-300 flex items-start gap-4 active-sink">
                      <div className={`p-2 rounded-full mt-1 transition-colors ${urgency === urg.id ? 'bg-primary text-primary-fg' : 'bg-background text-primary-muted group-hover:text-secondary'}`}>
                        <Icon size={20} />
                      </div>
                      <div className="flex-1">
                        <span className="block font-sans text-lg font-semibold text-primary mb-1">{urg.title}</span>
                        <span className="block font-sans text-sm text-primary-muted">{urg.description}</span>
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {/* Step 3 Content: Reason */}
        {step === 3 && (
          <div className="flex-grow flex flex-col gap-8 animate-in fade-in slide-in-from-bottom-4 duration-500">
            <div className="flex flex-col gap-4">
              <h2 className="font-serif text-2xl text-primary mb-2">Heart of the Matter</h2>
              <p className="font-sans text-sm text-primary-muted mb-2">
                Share what's on your mind. This helps us assign the right pastoral care. 
              </p>
              
              <label htmlFor="consultation-reason" className="sr-only">Description of your consultation request</label>
              <textarea
                id="consultation-reason"
                className="w-full h-48 bg-surface halo-border rounded-lg p-6 text-primary placeholder:text-primary-muted font-sans text-base resize-none focus:outline-none focus:ring-1 focus:ring-secondary/40 focus:border-secondary transition-colors"
                placeholder="I am seeking guidance regarding..."
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>

            <div className="bg-[#1c202e] text-white rounded-2xl p-6 relative overflow-hidden shadow-md border border-white/10">
              <div className="relative z-10">
                <div className="flex items-center gap-2 text-white/90 font-sans text-xs uppercase tracking-widest mb-3 font-semibold">
                  <Lock size={14} className="text-[#ffb3ae]" />
                  Confidentiality Guarantee
                </div>
                <div className="flex items-start gap-4">
                  <div className="pt-1">
                    <input 
                      type="checkbox" 
                      id="maskIdentity"
                      checked={maskIdentity}
                      disabled={!isAuthenticated}
                      onChange={(e) => setMaskIdentity(e.target.checked)}
                      className="w-5 h-5 rounded border-white/20 text-[#b93c3c] focus:ring-[#b93c3c] bg-white/10 accent-[#b93c3c] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed" 
                    />
                  </div>
                  <div>
                    <label htmlFor="maskIdentity" className={`font-sans text-sm font-semibold text-white ${!isAuthenticated ? 'opacity-80' : 'cursor-pointer'} block mb-1`}>
                      Mask my identity during initial review
                    </label>
                    <p className="font-sans text-xs text-white/80">
                      {isAuthenticated 
                        ? "When enabled, your name and contact history are hidden until you grant the responding pastor specific access."
                        : "You are currently signed out. Your request will be submitted completely anonymously."}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        
        {/* Step 4 Content: Method */}
        {step === 4 && (
          <div className="flex-grow flex flex-col gap-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
            <div className="flex flex-col gap-4">
              <h2 className="font-serif text-2xl text-primary mb-2">How would you like to meet?</h2>
              <p className="font-sans text-sm text-primary-muted mb-2">Choose the format that feels right for this conversation.</p>
              
              {[
                { id: 'zoom', title: 'Video Call — Zoom Breakout Room', subtext: 'Join the church Zoom session and enter your assigned private Breakout Room with your leader.' },
                { id: 'google_meet', title: 'Video Call — Google Meet', subtext: 'Join directly from your browser, no download required.' },
                { id: 'in_person', title: 'In-Person', subtext: 'Meet with your pastor or leader on campus.' }
              ].map((m) => (
                <label key={m.id} className="relative block cursor-pointer group">
                  <input 
                    type="radio" 
                    name="meetingMethod" 
                    aria-label={m.title}
                    className="peer sr-only" 
                    checked={meetingMethod === m.id}
                    onChange={() => setMeetingMethod(m.id as any)} 
                  />
                  <div className="w-full p-6 bg-surface rounded-lg halo-border peer-checked:border-primary peer-checked:bg-surface-dim/30 transition-all duration-300 flex items-center justify-between active-sink">
                    <div>
                      <span className="block font-sans text-lg text-primary group-hover:text-secondary transition-colors mb-1">{m.title}</span>
                      <span className="block font-sans text-sm text-primary-muted">{m.subtext}</span>
                    </div>
                    <ArrowRight size={20} className="text-primary-muted peer-checked:text-primary transition-colors" />
                  </div>
                </label>
              ))}

              {meetingMethod === 'in_person' && (
                <div className="mt-4 animate-in fade-in slide-in-from-top-2 duration-300">
                  <label htmlFor="campus-location" className="block font-sans text-sm font-semibold text-primary mb-2">Campus Location *</label>
                  <select 
                    id="campus-location"
                    value={meetingLocation}
                    onChange={(e) => setMeetingLocation(e.target.value)}
                    className="w-full bg-surface border border-control/60 rounded-lg p-4 font-sans text-base text-primary focus:outline-none focus:border-secondary focus:ring-1 focus:ring-secondary/20 transition-all cursor-pointer appearance-none"
                    required
                  >
                    <option value="" disabled>[ Select a location ▾ ]</option>
                    <option value="Main Campus — Room 204">Main Campus — Room 204</option>
                    <option value="Youth Building — Fellowship Hall">Youth Building — Fellowship Hall</option>
                    <option value="Pastor's Office">Pastor's Office</option>
                  </select>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Step 5 Content: Schedule Time */}
        {step === 5 && (
          <div className="flex-grow flex flex-col gap-6 animate-in fade-in slide-in-from-bottom-4 duration-500 w-full max-w-4xl mx-auto">
            <StepSchedule 
              category={category}
              onSlotSelected={(lId, lName, d, t, lEmail) => {
                if (!lId || !t) {
                  setSelectedLeaderId(null);
                  setSelectedLeaderName(null);
                  setSelectedLeaderEmail(null);
                  setSelectedDate(null);
                  setSelectedTimeSlot(null);
                  return;
                }
                setSelectedLeaderId(lId);
                setSelectedLeaderName(lName);
                setSelectedLeaderEmail(lEmail || null);
                setSelectedDate(d);
                setSelectedTimeSlot(t);
              }}
              selectedLeaderId={selectedLeaderId}
              selectedTimeSlot={selectedTimeSlot}
              selectedDate={selectedDate}
            />
          </div>
        )}
        </div>
      </div>

      {/* Sanctuary Bar (Bottom Action Bar) */}
      <div className="fixed bottom-0 left-0 w-full bg-background/90 backdrop-blur-md border-t border-outline py-3 sm:py-4 px-4 sm:px-6 z-40 flex justify-center pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div className={`w-full flex justify-between items-center gap-3 transition-all duration-500 ${step === 5 ? 'max-w-4xl' : 'max-w-[600px]'}`}>
          {step > 1 ? (
            <button
              onClick={handleBack}
              disabled={isSubmitting}
              className={`${buttonSizes.md} ${buttonTokens.ghost} shrink-0`}
            >
              <ArrowLeft size={16} />
              Back
            </button>
          ) : (
            <Link
              to="/member/dashboard"
              className={`${buttonSizes.md} ${buttonTokens.ghost} shrink-0`}
            >
              Cancel
            </Link>
          )}
          
          <button 
            onClick={handleNext} 
            disabled={isSubmitting}
            className={`${buttonSizes.md} ${buttonTokens.primary} shrink-0`}
          >
            {isSubmitting ? "Submitting..." : (
              <>
                <span className="hidden sm:inline">
                  {step === 5 ? "Continue to Summary" : `Continue to ${step === 1 ? 'Urgency' : step === 2 ? 'Reason' : step === 3 ? 'Method' : 'Schedule'}`}
                </span>
                <span className="sm:hidden">
                  {step === 5 ? "Review" : "Next"}
                </span>
              </>
            )}
            {!isSubmitting && step < 5 && <ArrowRight size={16} />}
          </button>
        </div>
      </div>
    </div>
  );
}
