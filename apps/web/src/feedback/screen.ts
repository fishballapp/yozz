import { SCREEN_PATTERN } from '@internal/feedback';

/** A route file's segment as a reader names it: a pathless layout is no segment at all. */
const toScreenSegment = (segment: string): string | undefined => {
  if (segment.startsWith('_')) return undefined;
  if (segment === '$') return '[splat]';
  if (segment.startsWith('$')) return `[${segment.slice(1)}]`;
  // `account_` un-nests a route from its parent's layout; the URL has no underscore.
  return segment.endsWith('_') ? segment.slice(0, -1) : segment;
};

/**
 * The route pattern a person was on (`/m/[view]/t/[splat]`), never the URL itself: a pathname
 * carries email addresses and thread ids, which must not leave the device with a note.
 */
export const toFeedbackScreen = (routeId: string | undefined): string | undefined => {
  if (routeId === undefined || !routeId.startsWith('/')) return undefined;
  const segments = routeId
    .split('/')
    .filter(segment => segment !== '')
    .map(toScreenSegment)
    .filter(segment => segment !== undefined);
  const screen = `/${segments.join('/')}`;
  return SCREEN_PATTERN.test(screen) ? screen : undefined;
};
