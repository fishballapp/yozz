import { describe, expect, it } from 'vitest';
import { extractDeployTarget, parseCliArgs, readRuntimeSecrets } from './deploy.ts';

const varlockEnv = (config: Record<string, { value?: unknown }>): NodeJS.ProcessEnv => ({
  __VARLOCK_ENV: JSON.stringify({ config }),
});

describe('extractDeployTarget', () => {
  it('extracts accountId, workerName, and the first D1 database id', () => {
    expect(
      extractDeployTarget({
        accountId: 'ef1db00eff7bafcb12e7acb5754d1377',
        worker: {
          name: 'example-api',
          compatibilityDate: '2026-09-01',
          env: {
            KV: { type: 'kv', id: 'kv-id' },
            DB: { type: 'd1', name: 'example', id: '0883834c-cd8f-4526-803f-2bfcec7a8671' },
          },
        },
      }),
    ).toEqual({
      accountId: 'ef1db00eff7bafcb12e7acb5754d1377',
      workerName: 'example-api',
      databaseId: '0883834c-cd8f-4526-803f-2bfcec7a8671',
    });
  });

  it('omits databaseId when the Worker has no D1 binding', () => {
    expect(
      extractDeployTarget({
        accountId: 'ef1db00eff7bafcb12e7acb5754d1377',
        worker: { name: 'sh-ballot-web', compatibilityDate: '2026-09-01' },
      }),
    ).toEqual({
      accountId: 'ef1db00eff7bafcb12e7acb5754d1377',
      workerName: 'sh-ballot-web',
    });
  });

  it('throws when accountId or worker.name is missing', () => {
    expect(() =>
      extractDeployTarget({ worker: { name: 'example-api', compatibilityDate: '2026-09-01' } }),
    ).toThrow('accountId');
  });
});

describe('parseCliArgs', () => {
  it('parses deploy flags and forwards safe extra cf args', () => {
    expect(parseCliArgs(['--migrate', '--', '--tag', 'v1'])).toEqual({
      kind: 'deploy',
      shouldMigrate: true,
      extraCfArgs: ['--tag', 'v1'],
    });
  });

  it('refuses forbidden cf flags after --', () => {
    expect(() => parseCliArgs(['--', '--dry-run'])).toThrow('--dry-run');
    expect(() => parseCliArgs(['--', '--secrets-file', 'x'])).toThrow('--secrets-file');
    expect(() => parseCliArgs(['--', '--provision'])).toThrow('--provision');
    expect(() => parseCliArgs(['--', '--dispatch-namespace', 'ns'])).toThrow(
      '--dispatch-namespace',
    );
  });

  it('parses migrate and exec subcommands', () => {
    expect(parseCliArgs(['migrate', '--cwd', '../../packages/db'])).toEqual({
      kind: 'migrate',
      cwd: '../../packages/db',
    });
    expect(parseCliArgs(['exec', '--', 'cf', 'd1', 'migrations', 'list', 'abc'])).toEqual({
      kind: 'exec',
      command: 'cf',
      args: ['d1', 'migrations', 'list', 'abc'],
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
