import { cn } from 'cn';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { isUnsavedWork, type TrackedActivity } from '../relay/activity';
import { useMail } from '../store/MailProvider';

const delayOf = ({ priority }: TrackedActivity) => (priority === 'user' ? 200 : 3000);
const TRACK =
  'pointer-events-none fixed inset-x-0 top-0 z-70 h-0.5 overflow-hidden transition-opacity duration-300';
const SLIDE =
  'h-full w-[30%] animate-activity-slide motion-reduce:w-full motion-reduce:animate-none';

export const barAt = (
  activities: readonly TrackedActivity[],
  now: number,
): 'off' | 'read' | 'write' => {
  const shown = activities.filter(a => now - a.startedAt >= delayOf(a));
  if (shown.length === 0) return 'off';
  return shown.some(isUnsavedWork) ? 'write' : 'read';
};

export const nextShowIn = (activities: readonly TrackedActivity[], now: number): number | null => {
  const waits = activities.map(a => a.startedAt + delayOf(a) - now).filter(w => w > 0);
  return waits.length === 0 ? null : Math.min(...waits);
};

export const ActivityBar = () => {
  const { activity } = useMail();
  const activities = useSyncExternalStore(activity.subscribe, activity.snapshot);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const wait = nextShowIn(activities, now);
    if (wait === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, now + wait - Date.now()));
    return () => clearTimeout(timer);
  }, [activities, now]);

  const bar = barAt(activities, now);
  const [tone, setTone] = useState<'read' | 'write'>('read');
  if (bar !== 'off' && bar !== tone) setTone(bar);

  return (
    <div aria-hidden className={cn(TRACK, bar === 'off' ? 'opacity-0' : 'opacity-100')}>
      <div className={cn(SLIDE, tone === 'write' ? 'bg-signal' : 'bg-paper-dim')} />
    </div>
  );
};
