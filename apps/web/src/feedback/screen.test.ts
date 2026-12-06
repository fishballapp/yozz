// @vitest-environment jsdom
import { SCREEN_PATTERN } from '@internal/feedback';
import { createRouter } from '@tanstack/react-router';
import { describe, expect, it } from 'vitest';
import { routeTree } from '../routeTree.gen';
import { toFeedbackScreen } from './screen';

describe('toFeedbackScreen', () => {
  // A new route whose id the transform cannot express would send no screen at all, silently.
  it('turns every route in the app into a pattern the service accepts, with no raw param left', () => {
    // A router assigns each route its id.
    const ids = Object.keys(createRouter({ routeTree }).routesById).filter(id => id !== '__root__');
    expect(ids.length).toBeGreaterThan(10);
    for (const id of ids) {
      const screen = toFeedbackScreen(id);
      if (screen === undefined) throw new Error(`${id} has no screen`);
      expect(SCREEN_PATTERN.test(screen)).toBe(true);
      expect(screen).not.toContain('$');
      expect(screen).not.toContain('_app');
    }
  });

  it.each([
    ['/_app', '/'],
    ['/_app/settings/', '/settings'],
    ['/_app/settings/account_/passkey', '/settings/account/passkey'],
    ['/_app/settings/a/$address', '/settings/a/[address]'],
    ['/_app/m/$view/t/$', '/m/[view]/t/[splat]'],
    ['/cli/approve', '/cli/approve'],
  ])('names %s as %s', (routeId, screen) => {
    expect(toFeedbackScreen(routeId)).toBe(screen);
  });

  // The URL itself carries addresses and thread ids; only the route pattern may leave.
  it('sends nothing rather than a pathname', () => {
    expect(toFeedbackScreen(undefined)).toBeUndefined();
    expect(toFeedbackScreen('__root__')).toBeUndefined();
    expect(toFeedbackScreen('/m/me@example.com/t/abc')).toBeUndefined();
  });
});
