import {
  FileIdSchema,
  ListFilesQuerySchema,
  MAX_FILE_CIPHERTEXT_BYTES,
  MAX_STORED_BYTES_PER_USER,
} from '@yozz.app/vault-contract';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { fileObjectKey, listFiles, removeFile, reserveFile, storeFileObject } from '../db/files.ts';
import {
  ApiHttpError,
  dieOnReject,
  queryRecord,
  requireCaller,
  runKeptAlive,
  WorkerEnv,
} from '../http.ts';

const readFileId = Effect.gen(function* () {
  const parsed = FileIdSchema.safeParse((yield* HttpRouter.params).fileId);
  if (!parsed.success) {
    return yield* new ApiHttpError({
      status: 400,
      code: 'BAD_REQUEST',
      message: 'Invalid file id',
    });
  }
  return parsed.data;
});

const DECIMAL = /^[1-9][0-9]*$/;

/** A browser session or a CLI key, like the records: both clients send and read files. */
export const FilesRoutes = HttpRouter.addAll([
  HttpRouter.route(
    'GET',
    '/api/v1/vault/files',
    Effect.gen(function* () {
      const { userId } = yield* requireCaller;
      const query = ListFilesQuerySchema.safeParse(yield* queryRecord);
      if (!query.success) {
        return yield* new ApiHttpError({
          status: 400,
          code: 'BAD_REQUEST',
          message: 'Invalid query parameters',
        });
      }

      const env = yield* WorkerEnv;
      const page = yield* dieOnReject(() => listFiles(env.DB, userId, query.data.after));
      return HttpServerResponse.jsonUnsafe({ ...page, capBytes: MAX_STORED_BYTES_PER_USER });
    }),
  ),
  HttpRouter.route(
    'GET',
    '/api/v1/vault/files/:fileId',
    Effect.gen(function* () {
      const { userId } = yield* requireCaller;
      const fileId = yield* readFileId;

      const env = yield* WorkerEnv;
      const object = yield* dieOnReject(() => env.FILES.get(fileObjectKey(userId, fileId)));
      if (object === null) {
        return yield* new ApiHttpError({
          status: 404,
          code: 'NOT_FOUND',
          message: 'File not found',
        });
      }

      return HttpServerResponse.raw(object.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(object.size),
          'Cache-Control': 'no-store',
        },
      });
    }),
  ),
  HttpRouter.route(
    'PUT',
    '/api/v1/vault/files/:fileId',
    Effect.gen(function* () {
      const { userId } = yield* requireCaller;
      const fileId = yield* readFileId;

      const { headers, source } = yield* HttpServerRequest.HttpServerRequest;
      const contentLength = headers['content-length'] ?? '';
      const body = source instanceof Request ? source.body : null;
      if (!DECIMAL.test(contentLength) || body === null) {
        return yield* new ApiHttpError({
          status: 411,
          code: 'BAD_REQUEST',
          message: 'A file is uploaded with its Content-Length',
        });
      }
      const size = Number(contentLength);
      if (size > MAX_FILE_CIPHERTEXT_BYTES) {
        return yield* new ApiHttpError({
          status: 413,
          code: 'FILE_TOO_LARGE',
          message: 'This file is larger than one file may be',
        });
      }

      const env = yield* WorkerEnv;
      const now = yield* Clock.currentTimeMillis;
      const reservation = yield* dieOnReject(() =>
        reserveFile(env.DB, { userId, fileId, size, now }),
      );
      if (reservation === 'exists') {
        return yield* new ApiHttpError({
          status: 409,
          code: 'CONFLICT',
          message: 'A file is never replaced; upload it under a new id',
        });
      }
      if (reservation === 'full') {
        return yield* new ApiHttpError({
          status: 413,
          code: 'STORAGE_FULL',
          message: 'File storage is full',
        });
      }

      // A dropped connection cancels the request's work, and the reservation must still be released.
      const isStored = yield* runKeptAlive(
        Effect.tryPromise(() =>
          storeFileObject(env.FILES, env.DB, { userId, fileId, body, size }),
        ).pipe(
          Effect.as(true),
          Effect.catchTag('UnknownError', () =>
            dieOnReject(() => removeFile(env.FILES, env.DB, userId, fileId)).pipe(
              Effect.tapCause(cause =>
                Effect.logError('releasing a failed file reservation failed', cause),
              ),
              Effect.as(false),
            ),
          ),
        ),
      );
      if (!isStored) {
        return yield* new ApiHttpError({
          status: 500,
          code: 'INTERNAL_ERROR',
          message: 'The file was not stored',
        });
      }
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }),
  ),
  HttpRouter.route(
    'DELETE',
    '/api/v1/vault/files/:fileId',
    Effect.gen(function* () {
      const { userId } = yield* requireCaller;
      const fileId = yield* readFileId;

      const env = yield* WorkerEnv;
      yield* dieOnReject(() => removeFile(env.FILES, env.DB, userId, fileId));
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }),
  ),
]);
