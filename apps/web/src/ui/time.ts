const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const listTime = (at: number, now = Date.now()) => {
  const elapsed = now - at;
  if (elapsed < MINUTE) return 'now';
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h`;
  return Temporal.Instant.fromEpochMilliseconds(at).toLocaleString(
    'en-GB',
    elapsed < 7 * DAY ? { weekday: 'short' } : { day: 'numeric', month: 'short' },
  );
};

export const fullDate = (at: number) =>
  Temporal.Instant.fromEpochMilliseconds(at).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
