import { SCREEN_PATTERN } from '@internal/feedback';

const toSeg = (seg: string) => {
  if (seg.startsWith('_')) return undefined;
  if (seg === '$') return '[splat]';
  if (seg.startsWith('$')) return `[${seg.slice(1)}]`;
  return seg.endsWith('_') ? seg.slice(0, -1) : seg;
};

/** Route pattern (`/m/[view]/t/[splat]`), never raw pathnames carrying addresses or thread ids. */
export const toFeedbackScreen = (routeId: string | undefined): string | undefined => {
  if (!routeId?.startsWith('/')) return undefined;
  const screen = `/${routeId
    .split('/')
    .flatMap(s => (s ? [toSeg(s)] : []))
    .filter(Boolean)
    .join('/')}`;
  return SCREEN_PATTERN.test(screen) ? screen : undefined;
};
