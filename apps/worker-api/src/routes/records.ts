import {
  BlindRecordIdSchema,
  DeleteRecordQuerySchema,
  ListRecordsQuerySchema,
  PutRecordRequestSchema,
  RecordTypeSchema,
} from '@yozz.app/vault-contract';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { z } from 'zod';
import {
  deleteRecord,
  getRecord,
  listRecords,
  type PutPrecondition,
  putRecord,
  RecordConflictError,
  RecordStaleError,
} from '../db/records.ts';
import {
  ApiHttpError,
  dieOnReject,
  queryRecord,
  readJsonBody,
  requireCaller,
  WorkerEnv,
} from '../http.ts';

const RecordKeySchema = z.object({ type: RecordTypeSchema, id: BlindRecordIdSchema });

const readRecordKey = Effect.gen(function* () {
  const parsed = RecordKeySchema.safeParse(yield* HttpRouter.params);
  if (!parsed.success) {
    return yield* new ApiHttpError({
      status: 400,
      code: 'BAD_REQUEST',
      message: 'Invalid type or id format',
    });
  }
  return parsed.data;
});

const invalidQuery = new ApiHttpError({
  status: 400,
  code: 'BAD_REQUEST',
  message: 'Invalid query parameters',
});

/** A revision that moved on since the client read it. */
const staleRevision = new ApiHttpError({
  status: 409,
  code: 'CONFLICT',
  message: 'Record revision is stale',
});

/** A browser session or a CLI key: the records are what a CLI key exists to reach. */
export const RecordsRoutes = HttpRouter.addAll([
  HttpRouter.route(
    'GET',
    '/api/v1/vault/records/:type/:id',
    Effect.gen(function* () {
      const { userId } = yield* requireCaller;
      const { type, id } = yield* readRecordKey;

      const env = yield* WorkerEnv;
      const record = yield* dieOnReject(() => getRecord(env.DB, userId, type, id));
      if (!record) {
        return yield* new ApiHttpError({
          status: 404,
          code: 'NOT_FOUND',
          message: 'Record not found',
        });
      }
      return HttpServerResponse.jsonUnsafe(record);
    }),
  ),
  HttpRouter.route(
    'GET',
    '/api/v1/vault/records/:type',
    Effect.gen(function* () {
      const { userId } = yield* requireCaller;
      const type = RecordTypeSchema.safeParse((yield* HttpRouter.params).type);
      if (!type.success) {
        return yield* new ApiHttpError({
          status: 400,
          code: 'BAD_REQUEST',
          message: 'Invalid record type',
        });
      }
      const query = ListRecordsQuerySchema.safeParse(yield* queryRecord);
      if (!query.success) return yield* invalidQuery;

      const env = yield* WorkerEnv;
      const page = yield* dieOnReject(() =>
        listRecords(env.DB, userId, type.data, query.data.after),
      );
      return HttpServerResponse.jsonUnsafe(page);
    }),
  ),
  HttpRouter.route(
    'PUT',
    '/api/v1/vault/records/:type/:id',
    Effect.gen(function* () {
      const { userId } = yield* requireCaller;
      const { type, id } = yield* readRecordKey;
      const {
        ciphertext,
        revision,
        precondition: stated,
      } = yield* readJsonBody(PutRecordRequestSchema, 'record payload');

      const precondition = ((): PutPrecondition | undefined => {
        if (stated === undefined) return undefined;
        if (stated.expect === 'absent') return 'create';
        return { ifRevision: stated.revision };
      })();
      const env = yield* WorkerEnv;
      const now = yield* Clock.currentTimeMillis;
      yield* Effect.tryPromise(() =>
        putRecord(env.DB, userId, type, id, ciphertext, revision, now, precondition),
      ).pipe(
        Effect.catchTag('UnknownError', ({ cause }) => {
          if (cause instanceof RecordStaleError) return Effect.fail(staleRevision);
          if (cause instanceof RecordConflictError) {
            return Effect.fail(
              new ApiHttpError({ status: 409, code: 'CONFLICT', message: cause.message }),
            );
          }
          return Effect.die(cause);
        }),
      );
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }),
  ),
  HttpRouter.route(
    'DELETE',
    '/api/v1/vault/records/:type/:id',
    Effect.gen(function* () {
      const { userId } = yield* requireCaller;
      const { type, id } = yield* readRecordKey;
      const query = DeleteRecordQuerySchema.safeParse(yield* queryRecord);
      if (!query.success) return yield* invalidQuery;

      const env = yield* WorkerEnv;
      yield* Effect.tryPromise(() =>
        deleteRecord(env.DB, userId, type, id, query.data.ifRevision),
      ).pipe(
        Effect.catchTag('UnknownError', ({ cause }) =>
          cause instanceof RecordStaleError ? Effect.fail(staleRevision) : Effect.die(cause),
        ),
      );
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }),
  ),
]);
