import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { loadAndParseConfig, type ParsedCloudflareConfig } from '@cloudflare/config';

export type DeployTarget = {
  readonly workerName: string;
  readonly accountId: string;
  readonly databaseId?: string;
};

export type CliCommand =
  | {
      readonly kind: 'deploy';
      readonly shouldMigrate: boolean;
      readonly configPath?: string;
      readonly extraCfArgs: readonly string[];
    }
  | {
      readonly kind: 'migrate';
      readonly configPath?: string;
      readonly cwd?: string;
    }
  | {
      readonly kind: 'exec';
      readonly cwd?: string;
      readonly command: string;
      readonly args: readonly string[];
    };

/** Keys that authenticate the deploy/vault itself and must never be uploaded as Worker secrets. */
const FORBIDDEN_RUNTIME_SECRETS: ReadonlySet<string> = new Set([
  'CLOUDFLARE_DEPLOY_TOKEN',
  'BAYMUTT_KEY',
  'OP_TOKEN',
]);

/**
 * `cf deploy` flags that would redirect the target, override secrets/provisioning, or turn the
 * upload into a no-op while secret pruning still runs against the parsed config.
 */
const FORBIDDEN_EXTRA_CF_FLAGS: ReadonlySet<string> = new Set([
  '-m',
  '--mode',
  '--worker',
  '--dispatch-namespace',
  '--dry-run',
  '--secrets-file',
  '--prebuilt',
  '--provision',
  '--no-provision',
]);

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Extracts the deploy target structurally from a parsed `cloudflare.config.ts`. */
export const extractDeployTarget = (config: ParsedCloudflareConfig): DeployTarget => {
  const accountId = nonEmptyString(config.accountId);
  const workerName = nonEmptyString(config.worker?.name);

  if (workerName === undefined || accountId === undefined) {
    throw new Error('Need top-level "accountId" and "worker.name" in cloudflare.config.ts.');
  }

  const envBindings = config.worker?.env;
  let databaseId: string | undefined;
  if (envBindings !== undefined) {
    for (const binding of Object.values(envBindings)) {
      if (binding.type === 'd1') {
        const candidate = nonEmptyString(binding.id);
        if (candidate !== undefined) {
          databaseId = candidate;
          break;
        }
      }
    }
  }

  return databaseId === undefined
    ? { workerName, accountId }
    : { workerName, accountId, databaseId };
};

/** Loads `cloudflare.config.ts` in production mode and returns its deploy target. */
export const readDeployTarget = async (configPath: string): Promise<DeployTarget> => {
  const { config } = await loadAndParseConfig(configPath, {
    isPreview: false,
    mode: 'production',
  });
  return extractDeployTarget(config);
};

/** Reads the deploy token injected by `varlock run --include-internal`. */
export const readDeployToken = (env: NodeJS.ProcessEnv): string => {
  const token = nonEmptyString(env.CLOUDFLARE_DEPLOY_TOKEN);
  if (token === undefined) {
    throw new Error(
      'CLOUDFLARE_DEPLOY_TOKEN is not in the env: run under `varlock run --include-internal` and mark it @internal in .env.schema.',
    );
  }
  return token;
};

/**
 * Reads the Worker's runtime secrets from the `__VARLOCK_ENV` graph injected by `varlock run`.
 * `@internal` items (deploy tokens, vault keys) are already excluded by varlock; the denylist and
 * deploy-token value check guard against forgetting `# @internal` on a credential in `.env.schema`.
 */
export const readRuntimeSecrets = (
  env: NodeJS.ProcessEnv,
  deployToken?: string,
): Record<string, string> => {
  if (nonEmptyString(env._VARLOCK_FILTER) !== undefined) {
    throw new Error(
      'Refusing to deploy with _VARLOCK_FILTER set: a filtered varlock graph omits runtime secrets and would prune them from Cloudflare.',
    );
  }

  const raw = nonEmptyString(env.__VARLOCK_ENV);
  if (raw === undefined) {
    throw new Error(
      '__VARLOCK_ENV is not in the env: run cf-deploy through `varlock run --include-internal`.',
    );
  }

  const parsed: unknown = (() => {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error('__VARLOCK_ENV is not valid JSON.');
    }
  })();

  if (!isRecord(parsed) || !isRecord(parsed.config)) {
    throw new Error('__VARLOCK_ENV does not contain a config object.');
  }

  const secrets: Record<string, string> = {};
  const forbidden: string[] = [];
  const matchingDeployToken: string[] = [];
  const missing: string[] = [];

  for (const [key, entry] of Object.entries(parsed.config)) {
    if (FORBIDDEN_RUNTIME_SECRETS.has(key)) {
      forbidden.push(key);
      continue;
    }
    const value = isRecord(entry) ? nonEmptyString(entry.value) : undefined;
    if (value === undefined) {
      missing.push(key);
      continue;
    }
    if (deployToken !== undefined && value === deployToken) {
      matchingDeployToken.push(key);
      continue;
    }
    secrets[key] = value;
  }

  if (forbidden.length > 0) {
    throw new Error(
      `Refusing to upload deploy/vault key(s) as Worker secrets: ${forbidden.join(', ')}. Mark them \`# @internal\` in .env.schema.`,
    );
  }
  if (matchingDeployToken.length > 0) {
    throw new Error(
      `Refusing to upload ${matchingDeployToken.join(', ')}: its value matches CLOUDFLARE_DEPLOY_TOKEN. Mark it \`# @internal\` in .env.schema.`,
    );
  }
  if (missing.length > 0) {
    throw new Error(`Missing or empty runtime secret(s) in varlock config: ${missing.join(', ')}.`);
  }

  return secrets;
};

/** Worker secrets currently on Cloudflare that are no longer declared in `.env.schema`. */
export const staleSecrets = (
  remoteNames: readonly string[],
  declaredNames: readonly string[],
): string[] => {
  const declared = new Set(declaredNames);
  return remoteNames.filter(name => !declared.has(name));
};

const readFlagValue = (args: readonly string[], index: number, flag: string): string => {
  const value = args[index + 1];
  if (value === undefined || value.length === 0 || value.startsWith('-')) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return value;
};

const validateExtraCfArgs = (extraArgs: readonly string[]): void => {
  for (const arg of extraArgs) {
    const flag = arg.split('=', 1)[0] ?? arg;
    if (FORBIDDEN_EXTRA_CF_FLAGS.has(flag)) {
      throw new Error(
        `Refusing to forward ${flag} after --: cf-deploy manages target config, secrets, provisioning, and dry-run directly.`,
      );
    }
  }
};

export const parseCliArgs = (argv: readonly string[]): CliCommand => {
  const subcommand = argv[0];

  if (subcommand === 'migrate') {
    const rest = argv.slice(1);
    let configPath: string | undefined;
    let cwd: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--config') {
        configPath = readFlagValue(rest, i, arg);
        i++;
      } else if (arg === '--cwd') {
        cwd = readFlagValue(rest, i, arg);
        i++;
      } else {
        throw new Error(`Unknown flag for migrate: ${arg}`);
      }
    }
    return {
      kind: 'migrate',
      ...(configPath !== undefined && { configPath }),
      ...(cwd !== undefined && { cwd }),
    };
  }

  if (subcommand === 'exec') {
    const rest = argv.slice(1);
    const sep = rest.indexOf('--');
    const ownArgs = sep === -1 ? rest : rest.slice(0, sep);
    const tail = sep === -1 ? [] : rest.slice(sep + 1);

    let cwd: string | undefined;
    for (let i = 0; i < ownArgs.length; i++) {
      const arg = ownArgs[i];
      if (arg === '--cwd') {
        cwd = readFlagValue(ownArgs, i, arg);
        i++;
      } else {
        throw new Error(`Unknown flag for exec: ${arg}`);
      }
    }

    const command = tail[0];
    if (command === undefined) {
      throw new Error('Usage: cf-deploy exec [--cwd <dir>] -- <command> [args...]');
    }

    return {
      kind: 'exec',
      ...(cwd !== undefined && { cwd }),
      command,
      args: tail.slice(1),
    };
  }

  const sep = argv.indexOf('--');
  const ownArgs = sep === -1 ? argv : argv.slice(0, sep);
  const extraCfArgs = sep === -1 ? [] : argv.slice(sep + 1);

  let shouldMigrate = false;
  let configPath: string | undefined;

  for (let i = 0; i < ownArgs.length; i++) {
    const arg = ownArgs[i];
    if (arg === '--migrate') {
      shouldMigrate = true;
    } else if (arg === '--config') {
      configPath = readFlagValue(ownArgs, i, arg);
      i++;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  validateExtraCfArgs(extraCfArgs);

  return {
    kind: 'deploy',
    shouldMigrate,
    ...(configPath !== undefined && { configPath }),
    extraCfArgs,
  };
};

const spawnCommand = (
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env: NodeJS.ProcessEnv },
): Promise<void> =>
  new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      stdio: 'inherit',
      ...(options.cwd !== undefined && { cwd: options.cwd }),
      env: options.env,
    });

    const onSigInt = () => {
      child.kill('SIGINT');
    };
    const onSigTerm = () => {
      child.kill('SIGTERM');
    };
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);

    const cleanup = () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    };

    child.on('error', err => {
      cleanup();
      rejectPromise(err);
    });
    child.on('close', (code, signal) => {
      cleanup();
      if (signal !== null) {
        rejectPromise(new Error(`${command} exited on signal ${signal}.`));
      } else if (code !== 0) {
        rejectPromise(new Error(`${command} exited with status ${code ?? 'unknown'}.`));
      } else {
        resolvePromise();
      }
    });
  });

const cfAs = (
  token: string,
  accountId: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<void> =>
  spawnCommand('cf', args, {
    ...(cwd !== undefined && { cwd }),
    // Map CLOUDFLARE_DEPLOY_TOKEN onto CLOUDFLARE_API_TOKEN for this child process only, so it can
    // never collide with a Worker's own runtime CLOUDFLARE_API_TOKEN secret.
    env: { ...env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId, CI: 'true' },
  });

const formatCfApiErrors = (errors: unknown): string => {
  if (!Array.isArray(errors) || errors.length === 0) return 'no structured error details';
  const parts = errors.flatMap(entry => {
    if (!isRecord(entry)) return [];
    const code = typeof entry.code === 'number' ? String(entry.code) : undefined;
    const message = nonEmptyString(entry.message)?.slice(0, 120);
    if (code === undefined && message === undefined) return [];
    return [
      code !== undefined && message !== undefined ? `${code}: ${message}` : (code ?? message ?? ''),
    ];
  });
  return parts.length > 0 ? parts.join('; ') : 'no structured error details';
};

const cfSecrets = async (
  target: Pick<DeployTarget, 'accountId' | 'workerName'>,
  token: string,
  method: 'GET' | 'DELETE',
  suffix = '',
): Promise<readonly string[]> => {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/workers/scripts/${target.workerName}/secrets${suffix}`,
    {
      method,
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    },
  );
  const text = await res.text();
  const body: unknown = (() => {
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(
        `Cloudflare API ${method} secrets${suffix} failed (HTTP ${res.status}): non-JSON response.`,
      );
    }
  })();

  if (!isRecord(body) || !res.ok || body.success !== true) {
    const details = isRecord(body) ? formatCfApiErrors(body.errors) : 'invalid response body';
    throw new Error(
      `Cloudflare API ${method} secrets${suffix} failed (HTTP ${res.status}): ${details}.`,
    );
  }

  if (method === 'DELETE') return [];

  if (!Array.isArray(body.result)) {
    throw new Error(
      `Cloudflare API GET secrets returned an unexpected result shape (HTTP ${res.status}).`,
    );
  }

  return body.result.map(entry => {
    const name = isRecord(entry) ? nonEmptyString(entry.name) : undefined;
    if (name === undefined) {
      throw new Error(
        `Cloudflare API GET secrets returned an entry without a secret name (HTTP ${res.status}).`,
      );
    }
    return name;
  });
};

const resolveConfigFile = (configPath: string | undefined, cwd: string): string => {
  const resolved = resolve(cwd, configPath ?? 'cloudflare.config.ts');
  // `cf deploy` discovers `cloudflare.config.ts` from `workerDir` rather than taking `--config`,
  // so reject any other filename that would let secret pruning and upload target different configs.
  if (basename(resolved) !== 'cloudflare.config.ts') {
    throw new Error(
      `--config must point to a cloudflare.config.ts file (got ${basename(resolved)}).`,
    );
  }
  return resolved;
};

export const runDeploy = async (
  options: Extract<CliCommand, { kind: 'deploy' }>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> => {
  const configFile = resolveConfigFile(options.configPath, process.cwd());
  const workerDir = dirname(configFile);
  const target = await readDeployTarget(configFile);
  const token = readDeployToken(env);
  const secrets = readRuntimeSecrets(env, token);
  const declaredKeys = Object.keys(secrets);

  if (options.shouldMigrate && target.databaseId === undefined) {
    throw new Error(`--migrate requires a D1 binding with an "id" in ${configFile}.`);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'cf-deploy-'));
  const secretsFile = join(tmp, 'secrets.json');
  try {
    // Build and dry-run before touching production (and before any D1 migration), so a bundler
    // failure never leaves the database migrated ahead of the live Worker. The built output in
    // `.cloudflare/output/v1` is then reused via `--prebuilt` to avoid a second build.
    await cfAs(
      token,
      target.accountId,
      ['deploy', '--dry-run', '--no-provision', ...options.extraCfArgs],
      env,
      workerDir,
    );

    if (options.shouldMigrate && target.databaseId !== undefined) {
      await cfAs(
        token,
        target.accountId,
        ['d1', 'migrations', 'apply', target.databaseId],
        env,
        workerDir,
      );
    }

    writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
    try {
      await cfAs(
        token,
        target.accountId,
        [
          'deploy',
          '--prebuilt',
          '--no-provision',
          '--secrets-file',
          secretsFile,
          ...options.extraCfArgs,
        ],
        env,
        workerDir,
      );
    } finally {
      rmSync(secretsFile, { force: true });
    }

    // `cf deploy --secrets-file` is additive, so prune Worker secrets no longer declared in
    // `.env.schema` through the Cloudflare API.
    const stale = staleSecrets(await cfSecrets(target, token, 'GET'), declaredKeys);
    for (const name of stale) {
      process.stdout.write(`Pruning stale secret: ${name}\n`);
      await cfSecrets(target, token, 'DELETE', `/${encodeURIComponent(name)}`);
    }
    process.stdout.write(
      stale.length > 0
        ? `Reconciled — pruned ${stale.length} stale secret(s).\n`
        : 'Reconciled — nothing to prune.\n',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

export const runMigrate = async (
  options: Extract<CliCommand, { kind: 'migrate' }>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> => {
  const baseDir = resolve(process.cwd(), options.cwd ?? '.');
  const configFile = resolveConfigFile(options.configPath, baseDir);
  const target = await readDeployTarget(configFile);
  const token = readDeployToken(env);

  if (target.databaseId === undefined) {
    throw new Error(`No D1 binding with an "id" found in ${configFile}.`);
  }

  await cfAs(
    token,
    target.accountId,
    ['d1', 'migrations', 'apply', target.databaseId],
    env,
    dirname(configFile),
  );
};

export const runExec = async (
  options: Extract<CliCommand, { kind: 'exec' }>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> => {
  const token = readDeployToken(env);
  const cwd = options.cwd === undefined ? undefined : resolve(process.cwd(), options.cwd);

  await spawnCommand(options.command, options.args, {
    ...(cwd !== undefined && { cwd }),
    env: { ...env, CLOUDFLARE_API_TOKEN: token, CI: 'true' },
  });
};
