export type Activity = Readonly<{ effect: 'read' | 'write'; priority: 'user' | 'background' }>;
export type TrackedActivity = Activity & { readonly startedAt: number };
export type ActivityTracker = Readonly<{
  begin: (activity: Activity) => () => void;
  snapshot: () => readonly TrackedActivity[];
  subscribe: (listener: () => void) => () => void;
}>;

export const createActivityTracker = (now: () => number = Date.now): ActivityTracker => {
  let current: readonly TrackedActivity[] = [];
  const listeners = new Set<() => void>();
  const publish = (next: readonly TrackedActivity[]) => {
    current = next;
    for (const listener of listeners) listener();
  };
  return {
    begin: activity => {
      const entry: TrackedActivity = { ...activity, startedAt: now() };
      publish([...current, entry]);
      return () => {
        if (current.includes(entry)) publish(current.filter(item => item !== entry));
      };
    },
    snapshot: () => current,
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
};

export const isUnsavedWork = ({ effect, priority }: Activity) =>
  effect === 'write' && priority === 'user';
