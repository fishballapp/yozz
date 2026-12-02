import { describe, expect, it } from 'vitest';
import {
  parseCliArgs,
  readDeployTarget,
  readDeployToken,
  readRuntimeSecrets,
  staleSecrets,
  stripJsonc,
} from './deploy.ts';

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

describe('readDeployTarget', () => {
  it('parses name, account_id, and database_name through JSONC comments and trailing commas', () => {
    const config = `{
      // Example: "name": "wrong-worker", "account_id": "wrong-account"
      /* "database_name": "wrong-db" */
      "bindings": [{ "name": "nested-name", "url": "https://api.example.com" }],
      "name": "example-api",
      "account_id": "acc-123",
      "d1_databases": [{ "binding": "DB", "database_name": "example-db", }],
    }`;
    expect(readDeployTarget(config)).toEqual({
      workerName: 'example-api',
      accountId: 'acc-123',
      databaseName: 'example-db',
    });
  });

  it('omits databaseName when the Worker binds no D1 database', () => {
    expect(readDeployTarget('{ "name": "example-web", "account_id": "acc-123" }')).toEqual({
      workerName: 'example-web',
      accountId: 'acc-123',
    });
  });

  it('refuses a config that lacks name or account_id', () => {
    expect(() => readDeployTarget('{ "name": "x" }')).toThrow('account_id');
    expect(() => readDeployTarget('{ "account_id": "acc-123" }')).toThrow('name');
  });
});

describe('readDeployToken', () => {
  it('returns CLOUDFLARE_DEPLOY_TOKEN when set', () => {
    expect(readDeployToken({ CLOUDFLARE_DEPLOY_TOKEN: 'cf-deploy-tok' })).toBe('cf-deploy-tok');
  });

  it('throws when CLOUDFLARE_DEPLOY_TOKEN is absent or empty', () => {
    expect(() => readDeployToken({})).toThrow('CLOUDFLARE_DEPLOY_TOKEN');
    expect(() => readDeployToken({ CLOUDFLARE_DEPLOY_TOKEN: '' })).toThrow(
      'CLOUDFLARE_DEPLOY_TOKEN',
    );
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

  it('returns an empty object for a zero-secret Worker', () => {
    expect(readRuntimeSecrets(varlockEnv({}), 'deploy-tok')).toEqual({});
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

  it('fails loudly when __VARLOCK_ENV is missing or a value is empty', () => {
    expect(() => readRuntimeSecrets({})).toThrow('__VARLOCK_ENV');
    expect(() => readRuntimeSecrets(varlockEnv({ SECRET_A: { value: '' } }))).toThrow('SECRET_A');
  });
});

describe('staleSecrets', () => {
  it('returns only remote secrets absent from the declared set', () => {
    expect(staleSecrets(['A', 'OLD_KEY', 'B'], ['A', 'B'])).toEqual(['OLD_KEY']);
    expect(staleSecrets(['A', 'B'], ['A', 'B'])).toEqual([]);
    expect(staleSecrets(['LEFTOVER'], [])).toEqual(['LEFTOVER']);
  });
});

describe('parseCliArgs', () => {
  it('parses deploy options and forwards extra wrangler flags after --', () => {
    expect(
      parseCliArgs([
        '--domains',
        'api.example.com',
        '--domain',
        'alt.example.com',
        '--migrate',
        '--',
        '--var',
        'MODE:production',
      ]),
    ).toEqual({
      kind: 'deploy',
      domains: ['api.example.com', 'alt.example.com'],
      shouldMigrate: true,
      extraWranglerArgs: ['--var', 'MODE:production'],
    });
  });

  it('parses migrate and exec subcommands', () => {
    expect(parseCliArgs(['migrate', '--cwd', '../../packages/db'])).toEqual({
      kind: 'migrate',
      cwd: '../../packages/db',
    });
    expect(
      parseCliArgs(['exec', '--', 'pnpm', '-F', '@example/worker-web', 'run', 'deploy']),
    ).toEqual({
      kind: 'exec',
      command: 'pnpm',
      args: ['-F', '@example/worker-web', 'run', 'deploy'],
    });
  });

  it('rejects unknown flags, missing values, and conflicting forwarded wrangler flags', () => {
    expect(() => parseCliArgs(['--bogus'])).toThrow('Unknown flag');
    expect(() => parseCliArgs(['--domains'])).toThrow('--domains');
    expect(() => parseCliArgs(['--domains', '--migrate'])).toThrow('--domains');
    expect(() => parseCliArgs(['exec'])).toThrow('Usage');
    expect(() => parseCliArgs(['--', '--dry-run'])).toThrow('--dry-run');
    expect(() => parseCliArgs(['--', '--name=other'])).toThrow('--name');
    expect(() => parseCliArgs(['--', '--config', 'other.jsonc'])).toThrow('--config');
    expect(() => parseCliArgs(['--', '-e', 'staging'])).toThrow('-e');
  });
});
