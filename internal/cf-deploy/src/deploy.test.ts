import { describe, expect, it } from 'vitest';
import { readRuntimeSecrets, stripJsonc } from './deploy.ts';

const varlockEnv = (config: Record<string, { value?: unknown }>): NodeJS.ProcessEnv => ({
  __VARLOCK_ENV: JSON.stringify({ config }),
});

describe('stripJsonc', () => {
  it('removes comments and trailing commas without touching string contents', () => {
    const raw = `{
      // line comment with "quotes"
      /* block comment */
      "url": "https://api.example.com/*not-a-comment*/",
      "pattern": "a,}",
      "list": ["x,]", "escaped \\"quote\\",}",],
    }`;
    expect(JSON.parse(stripJsonc(raw))).toEqual({
      url: 'https://api.example.com/*not-a-comment*/',
      pattern: 'a,}',
      list: ['x,]', 'escaped "quote",}'],
    });
  });
});

describe('readRuntimeSecrets', () => {
  it('reads every non-internal entry from __VARLOCK_ENV', () => {
    const env = varlockEnv({
      BETTER_AUTH_SECRET: { value: 'auth-secret' },
      CLOUDFLARE_API_TOKEN: { value: 'runtime-zone-ssl-token' },
    });
    expect(readRuntimeSecrets(env, 'different-deploy-token')).toEqual({
      BETTER_AUTH_SECRET: 'auth-secret',
      CLOUDFLARE_API_TOKEN: 'runtime-zone-ssl-token',
    });
  });

  it('refuses to upload deploy or vault credentials that were not marked @internal', () => {
    expect(() =>
      readRuntimeSecrets(
        varlockEnv({
          CLOUDFLARE_DEPLOY_TOKEN: { value: 'deploy-tok' },
          BAYMUTT_KEY: { value: 'bm-key' },
          OP_TOKEN: { value: 'op-tok' },
        }),
      ),
    ).toThrow('CLOUDFLARE_DEPLOY_TOKEN, BAYMUTT_KEY, OP_TOKEN');
  });

  it('refuses any runtime secret whose value equals the deploy token', () => {
    expect(() =>
      readRuntimeSecrets(
        varlockEnv({ CLOUDFLARE_API_TOKEN: { value: 'shared-deploy-tok' } }),
        'shared-deploy-tok',
      ),
    ).toThrow('CLOUDFLARE_API_TOKEN');
  });

  it('refuses to deploy when _VARLOCK_FILTER is set', () => {
    expect(() =>
      readRuntimeSecrets({
        ...varlockEnv({ BETTER_AUTH_SECRET: { value: 'auth-secret' } }),
        _VARLOCK_FILTER: 'CLOUDFLARE_DEPLOY_TOKEN',
      }),
    ).toThrow('_VARLOCK_FILTER');
  });
});
