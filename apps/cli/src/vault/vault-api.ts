import { type VaultApi, VaultApiError } from '@yozz.app/mail/vault/api';
import { ApiErrorResponseSchema } from '@yozz.app/vault-contract';
import { ACCOUNT_HEADER } from '@yozz.app/vault-contract/constants';
import {
  ListFilesResponseSchema,
  ListRecordsResponseSchema,
  type VaultRecordEnvelope,
  VaultRecordEnvelopeSchema,
} from '@yozz.app/vault-contract/records';
import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import type * as HttpClientResponse from 'effect/http/HttpClientResponse';
import * as Option from 'effect/Option';
import type * as Redacted from 'effect/Redacted';

type Request = HttpClientRequest.HttpClientRequest;
type Response = HttpClientResponse.HttpClientResponse;

const networkErrorOf = ({ message }: { readonly message: string }) =>
  new VaultApiError('NETWORK_ERROR', `Network error: ${message}`, 0);

/** The refusal a response carries, or a plain one when its body is not the API's. */
const refusalOf = Effect.fnUntraced(function* (response: Response) {
  const body = Option.getOrUndefined(yield* response.json.pipe(Effect.option));
  const parsed = ApiErrorResponseSchema.safeParse(body);
  if (!parsed.success) {
    const message = `HTTP request failed with status ${response.status}`;
    return new VaultApiError('INTERNAL_ERROR', message, response.status);
  }
  const { code, message } = parsed.data.error;
  return new VaultApiError(code, message, response.status);
});

const okOrRefusal = (response: Response): Effect.Effect<Response, VaultApiError> =>
  response.status >= 200 && response.status < 300
    ? Effect.succeed(response)
    : Effect.flatMap(refusalOf(response), Effect.fail);

const jsonOf = (response: Response) => response.json.pipe(Effect.orDie);

const recordsPath = (type: string) => `/api/v1/vault/records/${encodeURIComponent(type)}`;
const recordPath = (type: string, id: string) => `${recordsPath(type)}/${encodeURIComponent(id)}`;
const FILES_PATH = '/api/v1/vault/files';
const filePath = (id: string) => `${FILES_PATH}/${encodeURIComponent(id)}`;
const pageAfter = (cursor: string | undefined) => ({
  urlParams: cursor ? { after: cursor } : {},
});

/** `@yozz.app/mail`'s port to the vault's HTTP, whose promises reject with a `VaultApiError`. */
export const bearerVaultApi = (client: HttpClient.HttpClient): VaultApi => {
  const execute = <Answer>(
    request: Request,
    read: (response: Response) => Effect.Effect<Answer, VaultApiError>,
  ) =>
    Effect.runPromise(
      client.execute(request).pipe(Effect.mapError(networkErrorOf), Effect.flatMap(read)),
    );
  const requestJson = (request: Request) =>
    execute(request, response => Effect.flatMap(okOrRefusal(response), jsonOf));
  const requestVoid = (request: Request) =>
    execute(request, response => Effect.asVoid(okOrRefusal(response)));
  /** Null for a 404. */
  const requestOptional = <Answer>(
    request: Request,
    read: (response: Response) => Effect.Effect<Answer, VaultApiError>,
  ) =>
    execute(request, response =>
      response.status === 404 ? Effect.succeed(null) : Effect.flatMap(okOrRefusal(response), read),
    );

  const list = async function* (type: string, after?: string): AsyncGenerator<VaultRecordEnvelope> {
    const page = await requestJson(HttpClientRequest.get(recordsPath(type), pageAfter(after)));
    const { records, nextCursor } = ListRecordsResponseSchema.parse(page);
    yield* records;
    if (nextCursor !== null) yield* list(type, nextCursor);
  };

  return {
    list,
    get: (type, id) =>
      requestOptional(HttpClientRequest.get(recordPath(type, id)), response =>
        Effect.map(jsonOf(response), envelope => VaultRecordEnvelopeSchema.parse(envelope)),
      ),
    put: ({ type, id, ciphertext }, revision, precondition) =>
      requestVoid(
        HttpClientRequest.put(recordPath(type, id)).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            ciphertext,
            revision,
            ...(precondition && { precondition }),
          }),
        ),
      ),
    remove: (type, id, ifRevision) =>
      requestVoid(
        HttpClientRequest.make('DELETE')(recordPath(type, id), {
          urlParams: ifRevision === undefined ? {} : { ifRevision: String(ifRevision) },
        }),
      ),
    putFile: (id, ciphertext) =>
      requestVoid(
        HttpClientRequest.put(filePath(id)).pipe(
          HttpClientRequest.bodyUint8Array(ciphertext, 'application/octet-stream'),
        ),
      ),
    getFile: id =>
      requestOptional(HttpClientRequest.get(filePath(id)), response =>
        response.arrayBuffer.pipe(
          Effect.mapError(networkErrorOf),
          Effect.map(buffer => new Uint8Array(buffer)),
        ),
      ),
    listFiles: async after =>
      ListFilesResponseSchema.parse(
        await requestJson(HttpClientRequest.get(FILES_PATH, pageAfter(after))),
      ),
    removeFile: id => requestVoid(HttpClientRequest.make('DELETE')(filePath(id))),
  };
};

type CliKey = Readonly<{ apiUrl: string; token: Redacted.Redacted<string>; userId: string }>;

/** Every request sent to `apiUrl` as the account, with the CLI key's bearer token. */
export const withCliKey =
  ({ apiUrl, token, userId }: CliKey) =>
  (client: HttpClient.HttpClient) =>
    HttpClient.mapRequest(client, request =>
      request.pipe(
        HttpClientRequest.prependUrl(apiUrl),
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeader(ACCOUNT_HEADER, userId),
      ),
    );
