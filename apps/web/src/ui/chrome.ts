import { useMemo, useState, useSyncExternalStore } from 'react';

const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string | null) => {
  try {
    if (v === null) {
      localStorage.removeItem(k);
    } else {
      localStorage.setItem(k, v);
    }
  } catch {}
};

export const isDemo = () => import.meta.env.DEV && read('yozz:demo') === '1';

export const useChromePref = <T>(key: string, fallback: T, parse: (raw: string) => T) => {
  const [chosen, setChosen] = useState<T | null>(() => {
    const r = read(key);
    return r === null ? null : parse(r);
  });
  const set = (next: T | null) => {
    setChosen(next);
    write(key, next === null ? null : String(next));
  };
  return [chosen ?? fallback, (next: T) => set(next), () => set(null)] as const;
};

export const usePaneWidth = (key: string, fallback: number, min: number, max: number) =>
  useChromePref(key, fallback, raw => {
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  });

export const useMediaQuery = (query: string) => {
  const list = useMemo(() => matchMedia(query), [query]);
  return useSyncExternalStore(
    cb => {
      list.addEventListener('change', cb);
      return () => list.removeEventListener('change', cb);
    },
    () => list.matches,
  );
};

export const useWide = () => useMediaQuery('(min-width: 64rem)');
