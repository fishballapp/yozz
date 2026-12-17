import {
  MAX_FILE_CIPHERTEXT_BYTES,
  MAX_STORED_BYTES_PER_USER,
} from '@yozz.app/vault-contract/constants';
import {
  FileIdSchema,
  ListFilesQuerySchema,
  type VaultFileSummary,
} from '@yozz.app/vault-contract/records';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { fileObjectKey, removeFile, reserveFile, storeFileObject } from '../db/files.ts';
import { sql } from '../db/sql.ts';
import { logError, parseOrReject, parseQuery, type RouteContext, rejectRequest } from '../http.ts';
import { callerEndpoint } from '../http-auth.ts';
import { toPage } from '../pagination.ts';

const PAGE_SIZE = 100;
const POSITIVE_DECIMAL = /^[1-9][0-9]*$/;

const parseFileId = ({ fileId }: RouteContext['params']) =>
  parseOrReject(FileIdSchema, fileId, 'Invalid file id');

/** Streams the body to R2 under a reservation already made, releasing it if the upload fails. */
const storeOrRelease = async (
  { env, database }: RouteContext,
  file: { userId: string; fileId: string; size: number; body: ReadableStream },
): Promise<'stored' | 'released'> => {
  try {
    await storeFileObject(env.FILES, database, file);
    return 'stored';
  } catch {
    await removeFile(env.FILES, database, file).catch(error =>
      logError('releasing a failed file reservation failed', error),
    );
    return 'released';
  }
};

/** A browser session or a CLI key, like the records: both clients send and read files. */
export const FileRoutes = HttpRouter.addAll([
  callerEndpoint('GET', '/api/v1/vault/files', async ({ request, database }, { userId }) => {
    const { after } = parseQuery(request, ListFilesQuerySchema);
    const [fileRows, usage] = await database.batch<VaultFileSummary & { usedBytes: number }>([
      sql`
        SELECT file_id AS id, size, created_at AS createdAt FROM vault_file
        WHERE user_id = ${userId} AND file_id > ${after ?? ''}
        ORDER BY file_id ASC LIMIT ${PAGE_SIZE + 1}`,
      sql`SELECT COALESCE(SUM(size), 0) AS usedBytes FROM vault_file WHERE user_id = ${userId}`,
    ]);
    const { items: files, nextCursor } = toPage(fileRows?.results ?? [], PAGE_SIZE);
    return {
      files,
      nextCursor,
      usedBytes: usage?.results[0]?.usedBytes ?? 0,
      capBytes: MAX_STORED_BYTES_PER_USER,
    };
  }),

  callerEndpoint('GET', '/api/v1/vault/files/:fileId', async ({ params, env }, { userId }) => {
    const object = await env.FILES.get(fileObjectKey(userId, parseFileId(params)));
    if (!object) rejectRequest(404, 'File not found');
    return HttpServerResponse.raw(object.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(object.size),
        'Cache-Control': 'no-store',
      },
    });
  }),

  callerEndpoint('PUT', '/api/v1/vault/files/:fileId', async (context, { userId }) => {
    const { request, params, database, executionContext, now } = context;
    const fileId = parseFileId(params);
    const contentLength = request.headers['content-length'] ?? '';
    const body = request.source instanceof Request ? request.source.body : null;
    if (!POSITIVE_DECIMAL.test(contentLength) || !body) {
      rejectRequest(411, 'A file is uploaded with its Content-Length', 'BAD_REQUEST');
    }
    const size = Number(contentLength);
    if (size > MAX_FILE_CIPHERTEXT_BYTES) {
      rejectRequest(413, 'This file is larger than one file may be', 'FILE_TOO_LARGE');
    }

    const reservation = await reserveFile(database, { userId, fileId, size, now });
    if (reservation === 'exists') {
      rejectRequest(409, 'A file is never replaced; upload it under a new id');
    }
    if (reservation === 'full') rejectRequest(413, 'File storage is full', 'STORAGE_FULL');

    const upload = storeOrRelease(context, { userId, fileId, size, body });
    // A dropped connection cancels the request's work, and the reservation must still be released.
    executionContext.waitUntil(upload);
    if ((await upload) === 'released') rejectRequest(500, 'The file was not stored');
  }),

  callerEndpoint(
    'DELETE',
    '/api/v1/vault/files/:fileId',
    async ({ params, env, database }, { userId }) => {
      await removeFile(env.FILES, database, { userId, fileId: parseFileId(params) });
    },
  ),
]);
