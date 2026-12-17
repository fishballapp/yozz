import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Layer from 'effect/Layer';
import * as Logger from 'effect/Logger';
import type { CreateAuthOverrides } from './auth.ts';
import type { RuntimeEnv } from './env.ts';
import { type WaitUntilContext, WorkerContext } from './http.ts';
import { ApiMiddleware } from './http-middleware.ts';
import { AccountRoutes } from './routes/account.ts';
import { createAuthRoutes } from './routes/auth.ts';
import { AutoconfigRoutes } from './routes/autoconfig.ts';
import { CliKeyRoutes } from './routes/cli-keys.ts';
import { ApproverPairingRoutes, NewDevicePairingRoutes } from './routes/device-pairing.ts';
import { FileRoutes } from './routes/files.ts';
import { RecordRoutes } from './routes/records.ts';
import { RelayRoutes } from './routes/relay.ts';
import { UnlockRoutes } from './routes/unlock.ts';

const HealthRoutes = HttpRouter.add(
  'GET',
  '/health',
  Effect.succeed(HttpServerResponse.jsonUnsafe({ status: 'ok' })),
);

/** For a request made without one: a route that reaches for `waitUntil` fails loudly. */
const NO_EXECUTION_CONTEXT: WaitUntilContext = {
  waitUntil: () => {
    throw new Error('No ExecutionContext provided');
  },
};

export const createApp = (authOverrides?: CreateAuthOverrides) => {
  const { handler } = HttpRouter.toWebHandler(
    Layer.mergeAll(
      HealthRoutes,
      createAuthRoutes(authOverrides),
      AccountRoutes,
      UnlockRoutes,
      RecordRoutes,
      FileRoutes,
      CliKeyRoutes,
      ApproverPairingRoutes,
      NewDevicePairingRoutes,
      AutoconfigRoutes,
      RelayRoutes,
    ).pipe(Layer.provide(ApiMiddleware), Layer.provideMerge(Logger.layer([Logger.consoleJson]))),
    {
      disableLogger: true,
      routerConfig: {
        // A WebAuthn credential id is longer than the router's default 100-character parameter.
        maxParamLength: 2048,
        caseSensitive: true,
        ignoreTrailingSlash: false,
        ignoreDuplicateSlashes: false,
      },
    },
  );
  const fetch = (request: Request, env: RuntimeEnv, executionContext: WaitUntilContext) =>
    handler(request, Context.make(WorkerContext, { env, executionContext }));

  return {
    fetch,
    /** A request made in-process, as the tests make one. */
    request: (
      input: string | URL,
      init: RequestInit,
      env: RuntimeEnv,
      executionContext: WaitUntilContext = NO_EXECUTION_CONTEXT,
    ) => fetch(new Request(new URL(input, 'http://localhost'), init), env, executionContext),
  };
};
