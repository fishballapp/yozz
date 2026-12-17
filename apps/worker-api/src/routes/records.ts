import {
  BlindRecordIdSchema,
  DeleteRecordQuerySchema,
  ListRecordsQuerySchema,
  type PutPrecondition as PutPreconditionRequest,
  PutRecordRequestSchema,
  RecordTypeSchema,
  type VaultRecordEnvelope,
} from '@yozz.app/vault-contract/records';
import * as HttpRouter from 'effect/http/HttpRouter';
import { z } from 'zod';
import {
  type PutPrecondition,
  putRecord,
  RecordConflictError,
  RecordStaleError,
} from '../db/records.ts';
import { raw, sql } from '../db/sql.ts';
import {
  parseOrReject,
  parseQuery,
  type RouteContext,
  readJsonBody,
  rejectRequest,
} from '../http.ts';
import { callerEndpoint } from '../http-auth.ts';
import { toPage } from '../pagination.ts';

const PAGE_SIZE = 50;
const STALE_REVISION_MESSAGE = 'Record revision is stale';
const RECORD_COLUMNS = raw('id, type, ciphertext, updated_at AS updatedAt, revision');

const RecordKeySchema = z.object({ type: RecordTypeSchema, id: BlindRecordIdSchema });
const parseRecordKey = (params: RouteContext['params']) =>
  parseOrReject(RecordKeySchema, params, 'Invalid type or id format');

const toPutPrecondition = (
  precondition: PutPreconditionRequest | undefined,
): PutPrecondition | undefined => {
  if (precondition === undefined) return undefined;
  return precondition.expect === 'absent' ? 'create' : { ifRevision: precondition.revision };
};

/** A browser session or a CLI key: the records are what a CLI key exists to reach. */
export const RecordRoutes = HttpRouter.addAll([
  callerEndpoint(
    'GET',
    '/api/v1/vault/records/:type/:id',
    async ({ params, database }, { userId }) => {
      const { type, id } = parseRecordKey(params);
      const record = await database.one<VaultRecordEnvelope>`
        SELECT ${RECORD_COLUMNS} FROM vault_record
        WHERE user_id = ${userId} AND type = ${type} AND id = ${id}`;
      if (!record) rejectRequest(404, 'Record not found');
      return record;
    },
  ),

  callerEndpoint(
    'GET',
    '/api/v1/vault/records/:type',
    async ({ request, params, database }, { userId }) => {
      const type = parseOrReject(RecordTypeSchema, params.type, 'Invalid record type');
      const { after } = parseQuery(request, ListRecordsQuerySchema);
      const rows = await database.all<VaultRecordEnvelope>`
        SELECT ${RECORD_COLUMNS} FROM vault_record
        WHERE user_id = ${userId} AND type = ${type} ${after ? sql`AND id > ${after}` : raw('')}
        ORDER BY id ASC LIMIT ${PAGE_SIZE + 1}`;
      const { items: records, nextCursor } = toPage(rows, PAGE_SIZE);
      return { records, nextCursor };
    },
  ),

  callerEndpoint(
    'PUT',
    '/api/v1/vault/records/:type/:id',
    async ({ request, params, database, now }, { userId }) => {
      const { type, id } = parseRecordKey(params);
      const { ciphertext, revision, precondition } = await readJsonBody(
        request,
        PutRecordRequestSchema,
        'record payload',
      );
      try {
        await putRecord(database, {
          userId,
          type,
          id,
          ciphertext,
          revision,
          now,
          precondition: toPutPrecondition(precondition),
        });
      } catch (error) {
        if (error instanceof RecordStaleError) rejectRequest(409, STALE_REVISION_MESSAGE);
        if (error instanceof RecordConflictError) rejectRequest(409, error.message);
        throw error;
      }
    },
  ),

  callerEndpoint(
    'DELETE',
    '/api/v1/vault/records/:type/:id',
    async ({ request, params, database }, { userId }) => {
      const { type, id } = parseRecordKey(params);
      const { ifRevision } = parseQuery(request, DeleteRecordQuerySchema);
      const revisionGuard = ifRevision === undefined ? raw('') : sql`AND revision IS ${ifRevision}`;
      const deletedCount = await database.run`
        DELETE FROM vault_record
        WHERE user_id = ${userId} AND type = ${type} AND id = ${id} ${revisionGuard}`;
      if (ifRevision !== undefined && deletedCount === 0) {
        rejectRequest(409, STALE_REVISION_MESSAGE);
      }
    },
  ),
]);
