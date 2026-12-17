const BYTE_UNITS = ['KB', 'MB', 'GB'] as const;

export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  const rawExponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), BYTE_UNITS.length);
  const exponent =
    Math.round(bytes / 1024 ** rawExponent) >= 1024 && rawExponent < BYTE_UNITS.length
      ? rawExponent + 1
      : rawExponent;
  const scaled = bytes / 1024 ** exponent;
  return `${scaled < 10 ? scaled.toFixed(1) : Math.round(scaled)} ${BYTE_UNITS[exponent - 1] ?? 'GB'}`;
};
