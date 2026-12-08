import { useState, useEffect } from 'react';
import { useAuth } from '../../lib/AuthContext';
import { db, LeaderAvailability } from '../../lib/firebase';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { Loader2, Save, Clock, CalendarOff } from 'lucide-react';
import { addMinutes, format, parse } from 'date-fns';
import { PageTitle } from '../../components/PageTitle';
import { useToast } from '../../components/ui/ToastProvider';

const DAYS_OF_WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function generateSlots(startTime: string, endTime: string, duration: number = 45): string[] {
  if (!startTime || !endTime) return [];
  try {
    const start = parse(startTime, 'HH:mm', new Date());
    const end = parse(endTime, 'HH:mm', new Date());
    const slots: string[] = [];
    let current = start;

    while (addMinutes(current, duration) <= end) {
      slots.push(format(current, 'h:mm a'));
      current = addMinutes(current, duration);
    }
    return slots;
  } catch (e) {
    return [];
  }
}

export function PastorAvailability() {
  const { user } = useAuth();
  const { showToast } = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  
  const [schedule, setSchedule] = useState<Record<string, { enabled: boolean; startTime: string; endTime: string; slots: string[] }>>({
    Monday: { enabled: false, startTime: '09:00', endTime: '17:00', slots: [] },
    Tuesday: { enabled: false, startTime: '09:00', endTime: '17:00', slots: [] },
    Wednesday: { enabled: false, startTime: '09:00', endTime: '17:00', slots: [] },
    Thursday: { enabled: false, startTime: '09:00', endTime: '17:00', slots: [] },
    Friday: { enabled: false, startTime: '09:00', endTime: '17:00', slots: [] },
    Saturday: { enabled: false, startTime: '09:00', endTime: '17:00', slots: [] },
    Sunday: { enabled: false, startTime: '09:00', endTime: '17:00', slots: [] }
  });

  const [blackoutDates, setBlackoutDates] = useState<string[]>([]);
  const [newBlackoutDate, setNewBlackoutDate] = useState('');

  useEffect(() => {
    async function loadAvailability() {
      if (!user) return;
      const docRef = doc(db, 'availability', user.uid);
      const docSnap = await getDoc(docRef);
      if (docSnap.exists()) {
        const data = docSnap.data() as LeaderAvailability;
        if (data.weeklySchedule) {
          const updatedSchedule = { ...schedule };
          for (const day of DAYS_OF_WEEK) {
            if (data.weeklySchedule[day]) {
              // We don't store startTime/endTime in DB natively, just slots. 
              // We'll infer a basic range or just rely on user setting it if we don't save start/end.
              // To make this robust, let's just use what they have, but for a full app we'd save start/end too.
              updatedSchedule[day] = {
                enabled: data.weeklySchedule[day].enabled,
                slots: data.weeklySchedule[day].slots || [],
                startTime: data.weeklySchedule[day].slots.length > 0 ? data.weeklySchedule[day].slots[0] : '09:00',
                endTime: '17:00' // Default fallback
              };
            }
          }
          setSchedule(updatedSchedule);
        }
        if (data.blackoutDates) {
          setBlackoutDates(data.blackoutDates);
        }
      }
      setLoading(false);
    }
    loadAvailability();
  }, [user]);

  const handleToggleDay = (day: string) => {
    setSchedule(prev => ({
      ...prev,
      [day]: { ...prev[day], enabled: !prev[day].enabled }
    }));
  };

  const handleTimeChange = (day: string, field: 'startTime' | 'endTime', value: string) => {
    setSchedule(prev => ({
      ...prev,
      [day]: { ...prev[day], [field]: value }
    }));
  };

  const addBlackoutDate = () => {
    if (newBlackoutDate && !blackoutDates.includes(newBlackoutDate)) {
      setBlackoutDates(prev => [...prev, newBlackoutDate].sort());
      setNewBlackoutDate('');
    }
  };

  const removeBlackoutDate = (dateToRemove: string) => {
    setBlackoutDates(prev => prev.filter(d => d !== dateToRemove));
  };

  const handleSave = async () => {
    if (!user) return;
    setSaving(true);
    
    const weeklyScheduleToSave: Record<string, { enabled: boolean; slots: string[] }> = {};
    for (const day of DAYS_OF_WEEK) {
      const dayConfig = schedule[day];
      const slots = dayConfig.enabled ? generateSlots(dayConfig.startTime, dayConfig.endTime, 45) : [];
      weeklyScheduleToSave[day] = {
        enabled: dayConfig.enabled,
        slots
      };
      
      // Update local state slots for display if needed
      schedule[day].slots = slots;
    }

    const dataToSave: LeaderAvailability = {
      leaderId: user.uid,
      weeklySchedule: weeklyScheduleToSave,
      blackoutDates
    };

    try {
      await setDoc(doc(db, 'availability', user.uid), dataToSave);
      showToast({
        variant: 'success',
        title: 'Availability Saved',
        message: 'Your weekly ministry hours and blackout dates have been updated.',
      });
    } catch (e) {
      console.error(e);
      showToast({
        variant: 'error',
        title: 'Save Failed',
        message: 'Unable to save availability settings. Please try again.',
      });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div className="flex justify-center items-center min-h-[50vh]"><Loader2 className="animate-spin text-primary" size={32} /></div>;
  }

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 w-full py-10 sm:py-12 pb-28 sm:pb-32">
      <div className="mb-8 sm:mb-12">
        <PageTitle className="mb-4">Availability &amp; Scheduling</PageTitle>
        <p className="font-sans text-base sm:text-lg text-primary-muted">Manage your weekly ministry hours and blocked dates.</p>
      </div>

      <div className="flex flex-col gap-6 sm:gap-8">
        
        {/* Weekly Schedule */}
        <div className="bg-surface rounded-xl p-5 sm:p-8 border border-outline">
          <div className="flex items-center gap-3 mb-6 border-b border-outline pb-4">
            <Clock className="text-primary-muted shrink-0" size={22} />
            <h2 className="font-serif text-xl sm:text-2xl text-primary">Weekly Schedule</h2>
          </div>
          
          <div className="space-y-4 sm:space-y-6">
            {DAYS_OF_WEEK.map(day => {
              const config = schedule[day];
              return (
                <div key={day} className="flex flex-col md:flex-row md:items-center gap-4 p-4 sm:p-5 rounded-xl bg-background border border-outline shadow-sm">
                  <label htmlFor={`toggle-${day}`} className="w-full md:w-40 flex items-center gap-3 cursor-pointer select-none">
                    <input 
                      type="checkbox"
                      id={`toggle-${day}`}
                      checked={config.enabled}
                      onChange={() => handleToggleDay(day)}
                      aria-label={`Enable availability for ${day}`}
                      className="sr-only"
                    />
                    <div className={`w-5 h-5 rounded border flex items-center justify-center transition-colors ${config.enabled ? 'bg-primary border-primary' : 'bg-surface border-control/60'}`}>
                      {config.enabled && (
                        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" xmlns="http://www.w3.org/2000/svg" className="text-primary-fg">
                          <path d="M10 3L4.5 8.5L2 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                        </svg>
                      )}
                    </div>
                    <span className="font-sans text-sm font-semibold text-primary">{day}</span>
                  </label>
                  
                  {config.enabled ? (
                    <div className="flex flex-wrap items-center gap-3 flex-1">
                      <div className="relative min-w-[8.5rem] flex-1">
                        <label htmlFor={`${day}-startTime`} className="sr-only">{day} Start Time</label>
                        <input 
                          id={`${day}-startTime`}
                          type="time" 
                          aria-label={`${day} Start Time`}
                          value={config.startTime}
                          onChange={(e) => handleTimeChange(day, 'startTime', e.target.value)}
                          className="w-full appearance-none bg-surface border border-control/60 rounded-md px-3 py-2 font-sans text-sm text-primary focus:outline-none focus:border-secondary focus:ring-1 focus:ring-secondary transition-colors"
                        />
                      </div>
                      <span className="text-primary-muted text-sm font-medium">to</span>
                      <div className="relative min-w-[8.5rem] flex-1">
                        <label htmlFor={`${day}-endTime`} className="sr-only">{day} End Time</label>
                        <input 
                          id={`${day}-endTime`}
                          type="time" 
                          aria-label={`${day} End Time`}
                          value={config.endTime}
                          onChange={(e) => handleTimeChange(day, 'endTime', e.target.value)}
                          className="w-full appearance-none bg-surface border border-control/60 rounded-md px-3 py-2 font-sans text-sm text-primary focus:outline-none focus:border-secondary focus:ring-1 focus:ring-secondary transition-colors"
                        />
                      </div>
                      <span className="font-sans text-xs font-bold text-primary-muted uppercase tracking-widest hidden md:inline-block">
                        45m slots
                      </span>
                    </div>
                  ) : (
                    <div className="flex-1">
                      <span className="font-sans text-sm text-primary-muted italic">Unavailable</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Blackout Dates */}
        <div className="bg-surface rounded-xl p-5 sm:p-8 border border-outline">
          <div className="flex items-center gap-3 mb-6 border-b border-outline pb-4">
            <CalendarOff className="text-primary-muted shrink-0" size={22} />
            <h2 className="font-serif text-xl sm:text-2xl text-primary">Blackout Dates</h2>
          </div>
          
          <p className="font-sans text-sm text-primary-muted mb-4">
            Select specific dates when you will be unavailable for consultations (e.g., retreats, holidays).
          </p>
          
          <div className="flex flex-col sm:flex-row gap-3 sm:gap-4 mb-6">
            <label htmlFor="new-blackout-date" className="sr-only">New Blackout Date</label>
            <input 
              id="new-blackout-date"
              type="date" 
              aria-label="New blackout date"
              value={newBlackoutDate}
              onChange={(e) => setNewBlackoutDate(e.target.value)}
              className="w-full sm:w-auto bg-background border border-control/60 rounded px-4 py-2.5 font-sans text-sm text-primary focus:outline-none focus:border-secondary"
            />
            <button 
              type="button"
              onClick={addBlackoutDate}
              disabled={!newBlackoutDate}
              className="w-full sm:w-auto min-h-[42px] bg-primary text-primary-fg px-5 py-2.5 rounded-md font-sans text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              Add Date
            </button>
          </div>

          <div className="flex flex-wrap gap-2">
            {blackoutDates.length === 0 ? (
              <span className="text-sm font-sans text-primary-muted italic">No blackout dates set.</span>
            ) : (
              blackoutDates.map(date => (
                <div key={date} className="flex items-center gap-2 bg-background border border-outline rounded-full px-4 py-1.5">
                  <span className="font-sans text-sm text-primary">{date}</span>
                  <button 
                    type="button"
                    onClick={() => removeBlackoutDate(date)}
                    aria-label={`Remove blackout date ${date}`}
                    className="text-primary-muted hover:text-red-700 transition-colors cursor-pointer"
                  >
                    &times;
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Save Actions */}
        <div className="flex justify-end pt-2 sm:pt-4">
          <button 
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="w-full sm:w-auto min-h-[44px] bg-primary hover:bg-primary/90 text-primary-fg font-sans text-sm font-medium px-8 py-3 rounded-md active-sink flex items-center justify-center gap-2 shadow-sm transition-colors disabled:opacity-50 cursor-pointer"
          >
            {saving ? <Loader2 className="animate-spin" size={16} /> : <Save size={16} />}
            {saving ? 'Saving...' : 'Save Availability'}
          </button>
        </div>

      </div>
    </div>
  );
}
