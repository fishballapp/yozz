import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { getPasskeyRpId, getWebOrigin } from '../src/env.ts';
import { applyMigrations } from './apply-migrations.ts';

const APP = 'https://mail.yozz.app';
const SITE = 'https://yozz.app';

describe('the app at mail.yozz.app, the site at yozz.app', () => {
  beforeEach(async () => {
    await applyMigrations(env.DB);
  });

  it('trusts the app origin, and keeps passkeys on the registrable domain they were enrolled under', async () => {
    expect(getWebOrigin(env)).toBe(APP);
    expect(getPasskeyRpId(env)).toBe('yozz.app');

    const res = await createApp().request(
      'http://localhost/api/auth/passkey/generate-authenticate-options',
      { headers: { Origin: APP } },
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ rpId: 'yozz.app' });
  });

  it('uses the app host itself as the relying party anywhere else', () => {
    expect(getPasskeyRpId({ ...env, MODE: undefined })).toBe('localhost');
    expect(getPasskeyRpId({ ...env, WEB_ORIGIN: 'https://yozz.example' })).toBe('yozz.example');
    expect(getPasskeyRpId({ ...env, WEB_ORIGIN: 'https://notyozz.app' })).toBe('notyozz.app');
  });

  it('answers CORS for the app and not for the site', async () => {
    const preflight = (origin: string) =>
      createApp().request(
        'http://localhost/api/v1/vault/records',
        {
          method: 'OPTIONS',
          headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' },
        },
        env,
      );

    expect((await preflight(APP)).headers.get('Access-Control-Allow-Origin')).toBe(APP);
    expect((await preflight(SITE)).headers.get('Access-Control-Allow-Origin')).not.toBe(SITE);
  });

  it('refuses a relay upgrade from the site', async () => {
    const res = await createApp().request(
      'http://localhost/api/v1/relay?host=imap.gmail.com&port=993',
      { headers: { Upgrade: 'websocket', Origin: SITE } },
      env,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });
});
