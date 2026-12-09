import { describe, expect, it } from 'vitest';
import { isLocalHostname, LOCAL_HOSTNAME_PATTERN } from './posthog.ts';

const LOCAL_HOSTNAMES = [
  'localhost',
  'localhost.',
  'LOCALHOST',
  'dynm.localhost',
  'dynm.localhost.',
  'localtest.me',
  'localtest.me.',
  'codetinder.localtest.me',
  'codetinder.localtest.me.',
  'a.b.LocalTest.Me',
  '127.0.0.1',
  '0.0.0.0',
  '[::1]',
  '::1',
];

const PUBLIC_HOSTNAMES = [
  '.localhost',
  '.localtest.me',
  'mylocalhost.com',
  'localhost.example.com',
  'notlocaltest.me',
  'notlocaltest.me.',
  'localtest.me.evil.com',
  'localtest.me.example.com',
  'localtestxme',
  '127.0.0.10',
  '10.0.0.0',
  'codetinder.dev',
  'codetinder.dev.',
  'www.dynm.link',
  'yozz.app',
];

describe('isLocalHostname', () => {
  it('matches local and loopback hosts, including trailing dots and mixed case', () => {
    expect(LOCAL_HOSTNAMES.filter(hostname => !isLocalHostname(hostname))).toEqual([]);
  });

  it('does not match public hosts, leading dots or lookalikes', () => {
    expect(PUBLIC_HOSTNAMES.filter(isLocalHostname)).toEqual([]);
  });

  it('compiles LOCAL_HOSTNAME_PATTERN with the exact same behavior for PostHog.astro', () => {
    const inlineGuard = new RegExp(LOCAL_HOSTNAME_PATTERN, 'i');
    const disagreements = [...LOCAL_HOSTNAMES, ...PUBLIC_HOSTNAMES].filter(
      hostname => inlineGuard.test(hostname) !== isLocalHostname(hostname),
    );
    expect(disagreements).toEqual([]);
  });
});
