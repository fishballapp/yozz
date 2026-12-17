import type { ApiErrorCode } from '@yozz.app/vault-contract';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Schema from 'effect/Schema';
import type { z } from 'zod';
import { createQueryDb, type QueryDb } from './db/sql.ts';
import type { RuntimeEnv } from './env.ts';

/** Every JSON body the API takes is far below this; a file is the one larger body. */
export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
export const PAYLOAD_TOO_LARGE_MESSAGE = 'Request payload exceeds maximum allowed size';

export type WaitUntilContext = Pick<ExecutionContext, 'waitUntil'>;

/** The Workers `env` and `ctx` of the request being served: `fetch` hands them over per request. */
export class WorkerContext extends Context.Service<
  WorkerContext,
  { readonly env: RuntimeEnv; readonly executionContext: WaitUntilContext }
>()('@yozz.app/worker-api/WorkerContext') {}

/** A request refused with the API's `{ error: { code, message } }` answer. */
export class ApiHttpError extends Schema.TaggedError<
  ApiHttpError,
  { readonly brand: unique symbol }
>()('ApiHttpError', { status: Schema.Finite, code: Schema.String, message: Schema.String }) {}

const DEFAULT_ERROR_CODES: Readonly<Record<number, ApiErrorCode>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  500: 'INTERNAL_ERROR',
};

export function rejectRequest(
  status: number,
  message: string,
  code: ApiErrorCode = DEFAULT_ERROR_CODES[status] ?? 'INTERNAL_ERROR',
): never {
  throw new ApiHttpError({ status, code, message });
}

export const errorResponse = (status: number, code: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message } }, { status });
export const okResponse = HttpServerResponse.jsonUnsafe({ ok: true });

export const logError = (message: string, error: unknown) =>
  Effect.runPromise(Effect.logError(message, error));

/** The request's headers as the Web `Headers` the Better Auth API and our policies read. */
export const webHeaders = (request: HttpServerRequest.HttpServerRequest): Headers =>
  request.source instanceof Request ? request.source.headers : new Headers(request.headers);

/** The body's bytes, or `undefined` as soon as more than `limit` arrive: the rest is never read. */
export const readAtMost = async (body: ReadableStream<Uint8Array<ArrayBuffer>>, limit: number) => {
  const reader = body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(read.value);
  }
  if (chunks.length <= 1) return chunks[0] ?? new Uint8Array(0);
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
};

const textDecoder = new TextDecoder();

export const readUnknownJson = async ({
  source,
}: HttpServerRequest.HttpServerRequest): Promise<unknown> => {
  if (!(source instanceof Request) || source.body === null) {
    rejectRequest(400, 'Invalid JSON body');
  }
  const bytes = await readAtMost(source.body, MAX_JSON_BODY_BYTES);
  if (bytes === undefined) rejectRequest(413, PAYLOAD_TOO_LARGE_MESSAGE);
  try {
    return JSON.parse(textDecoder.decode(bytes));
  } catch {
    rejectRequest(400, 'Invalid JSON body');
  }
};

/** `value` as `schema` reads it, or the request refused with `message`. */
export const parseOrReject = <S extends z.ZodType>(
  schema: S,
  value: unknown,
  message: string,
  status = 400,
): z.output<S> => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) rejectRequest(status, message);
  return parsed.data;
};

export const readJsonBody = async <S extends z.ZodType>(
  request: HttpServerRequest.HttpServerRequest,
  schema: S,
  description: string,
) => parseOrReject(schema, await readUnknownJson(request), `Invalid ${description}`);

/** Unknown keys stay in, so a strict schema refuses them. */
export const parseQuery = <S extends z.ZodType>(
  request: HttpServerRequest.HttpServerRequest,
  schema: S,
) =>
  parseOrReject(
    schema,
    Object.fromEntries(new URL(request.originalUrl).searchParams),
    'Invalid query parameters',
  );

/** What a route handler is given: the request, the Worker's bindings, and when it arrived. */
export type RouteContext = {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly params: Readonly<Record<string, string | undefined>>;
  readonly env: RuntimeEnv;
  readonly database: QueryDb;
  readonly executionContext: WaitUntilContext;
  readonly now: number;
};

/** A response as it is, an object as its JSON, and nothing as `{ ok: true }`. */
export type HandlerResult =
  | HttpServerResponse.HttpServerResponse
  | Record<string, unknown>
  | undefined;

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

const toResponse = (result: HandlerResult) => {
  if (result === undefined) return okResponse;
  return HttpServerResponse.isHttpServerResponse(result)
    ? result
    : HttpServerResponse.jsonUnsafe(result);
};

/**
 * A route anyone can call: its handler makes whatever check it needs. Most routes are declared with
 * one of the adapters in `http-auth.ts`, which authorise the request first.
 */
export const endpoint = (
  method: HttpMethod,
  path: HttpRouter.PathInput,
  handler: (context: RouteContext) => Promise<HandlerResult>,
) =>
  HttpRouter.route(
    method,
    path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const { env, executionContext } = yield* WorkerContext;
      const now = yield* Clock.currentTimeMillis;
      const database = createQueryDb(env.DB);
      return yield* Effect.tryPromise(async () =>
        toResponse(await handler({ request, params, env, database, executionContext, now })),
      ).pipe(
        // A refusal is the typed error; anything else a handler throws is a fault.
        Effect.catchTag('UnknownError', ({ cause }) =>
          cause instanceof ApiHttpError ? Effect.fail(cause) : Effect.die(cause),
        ),
      );
    }),
  );

/** Best-effort work after the response: it is logged if it fails, and the response stands. */
export const afterResponse = (
  { executionContext }: RouteContext,
  work: Promise<unknown>,
  failureMessage: string,
) => {
  executionContext.waitUntil(work.catch(error => logError(failureMessage, error)));
};
