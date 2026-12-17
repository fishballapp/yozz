import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import {
  MAIL_FRAME_MEASURE_SCRIPT,
  SERVED_MAIL_DATA_ID,
  type ServedMail,
} from '@yozz.app/mail/threads/frame-scripts';
import SERVED_MAIL_SCRIPT from '@yozz.app/mail/threads/served-mail?iife';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import * as Effect from 'effect/Effect';
import * as Base64Url from 'effect/encoding/Base64Url';
import * as Option from 'effect/Option';
import * as Predicate from 'effect/Predicate';
import * as Queue from 'effect/Queue';
import { HtmlServerError } from '../errors.ts';

export const IDLE_LIMIT = '10 minutes';
const cspHashOf = (script: string) =>
  `'sha256-${createHash('sha256').update(script).digest('base64')}'`;
const SCRIPT_HASHES = `${cspHashOf(SERVED_MAIL_SCRIPT)} ${cspHashOf(MAIL_FRAME_MEASURE_SCRIPT)}`;
/** What could end the `<script>` the mail's JSON sits in, or a JavaScript line, as JSON escapes. */
const SCRIPT_ESCAPES: Record<string, string> = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};
const NOT_FOUND = 'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';

export const pageHeaders = ({ allowRemoteImages }: { readonly allowRemoteImages: boolean }) => ({
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': `default-src 'none'; script-src ${SCRIPT_HASHES}; style-src 'unsafe-inline'; img-src data:${allowRemoteImages ? ' https:' : ''}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-DNS-Prefetch-Control': 'off',
  'Permissions-Policy':
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()',
});

export const dataBlockTextOf = (mail: ServedMail) =>
  JSON.stringify(mail).replace(/[<>&\u2028\u2029]/g, character => SCRIPT_ESCAPES[character] ?? '');

export const pageOf = (mail: ServedMail) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="dark"><title>YOZZ mail</title><link rel="icon" href="data:,"><style>:root{color-scheme:dark;background:oklch(0.128 0.006 75);color:oklch(0.945 0.008 85)}body{margin:0;font:14px/1.5 system-ui,sans-serif}iframe{display:block;width:100%;border:0}</style></head><body><script type="application/json" id="${SERVED_MAIL_DATA_ID}">${dataBlockTextOf(mail)}</script><script>${SERVED_MAIL_SCRIPT}</script></body></html>`;

export const openHtmlServer = Effect.fnUntraced(function* ({
  allowRemoteImages,
}: {
  readonly allowRemoteImages: boolean;
}) {
  const secureRandom = yield* SecureRandom.SecureRandom;
  const visits = yield* Queue.unbounded<void>();
  const headers = pageHeaders({ allowRemoteImages });
  const pages = new Map<string, Buffer>();
  const server = yield* Effect.acquireRelease(
    Effect.callback<Server, HtmlServerError>(resume => {
      const listener = createServer({ requireHostHeader: false }, (request, response) => {
        const page = pages.get(request.url ?? '');
        // The exact Host, so a page elsewhere whose name resolves here can't read the mail.
        const isServed =
          page !== undefined &&
          request.method === 'GET' &&
          request.headers.host === `127.0.0.1:${request.socket.localPort}`;
        if (!isServed) {
          response.writeHead(404, { 'Content-Length': '0', Connection: 'close' });
          response.end();
          return;
        }
        Queue.offerUnsafe(visits, undefined);
        response.writeHead(200, {
          ...headers,
          'Content-Length': String(page.length),
          Connection: 'close',
        });
        response.end(page);
      });
      listener.on('clientError', (_error, socket) => socket.end(NOT_FOUND));
      listener.once('error', ({ message }) =>
        resume(
          Effect.fail(new HtmlServerError({ message: `Can't serve the mail's HTML: ${message}` })),
        ),
      );
      listener.listen(0, '127.0.0.1', () => resume(Effect.succeed(listener)));
    }),
    listener =>
      Effect.sync(() => {
        listener.close();
        listener.closeAllConnections();
      }),
  );
  const address = server.address();
  if (!Predicate.isObject(address)) return yield* Effect.die('The HTML server has no TCP port.');
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    add: Effect.fnUntraced(function* (html: string) {
      const secret = Base64Url.encode(yield* secureRandom.randomBytes(32));
      pages.set(`/${secret}`, Buffer.from(pageOf({ html, allowRemoteImages })));
      return `${origin}/${secret}`;
    }),
    serve: (urls: readonly string[]) => {
      const kept = new Set(urls);
      for (const path of pages.keys()) {
        if (!kept.has(`${origin}${path}`)) pages.delete(path);
      }
      return Queue.take(visits).pipe(
        Effect.timeoutOption(IDLE_LIMIT),
        Effect.repeat({ while: Option.isSome }),
        Effect.asVoid,
      );
    },
  };
});
