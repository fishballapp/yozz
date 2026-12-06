// A Resend-shaped client over the forwardemail.net REST API. Web-standard `fetch` only.

export type SendEmailInput = {
  // Defaults to the client's alias. May carry a display name: 'Acme <no-reply@acme.example>'.
  from?: string;
  to: string | readonly string[];
  // Optional Reply-To address (must not contain CR or LF characters).
  replyTo?: string;
  // Optional extra MIME headers (RFC 5322 token names, non-empty single-line values).
  headers?: Readonly<Record<string, string>>;
  subject: string;
  text?: string;
  html?: string;
  // Aborts the request: a caller's timeout then frees the connection, not just the wait.
  signal?: AbortSignal;
};

export type EmailClient = {
  send: (input: SendEmailInput) => Promise<void>;
};

export type ForwardEmailClientOptions = {
  // Bare address; forwardemail authenticates sends with the alias's own credentials (HTTP Basic).
  alias: string;
  password: string;
};

const HEADER_LINE_BREAK_PATTERN = /[\r\n]/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const hasControlCharacter = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};
const RESERVED_HEADER_NAMES = new Set([
  'bcc',
  'cc',
  'content-transfer-encoding',
  'content-type',
  'from',
  'mime-version',
  'reply-to',
  'resent-bcc',
  'resent-cc',
  'resent-from',
  'resent-sender',
  'resent-to',
  'return-path',
  'sender',
  'subject',
  'to',
  '__proto__',
]);

const assertValidHeaders = (headers: Readonly<Record<string, string>>): void => {
  for (const [headerName, headerValue] of Object.entries(headers)) {
    if (!HEADER_NAME_PATTERN.test(headerName)) {
      throw new TypeError(`invalid email header name: ${JSON.stringify(headerName)}`);
    }
    if (RESERVED_HEADER_NAMES.has(headerName.toLowerCase())) {
      throw new TypeError(`reserved email header name is not allowed: ${headerName}`);
    }
    if (headerValue.trim().length === 0 || hasControlCharacter(headerValue)) {
      throw new TypeError(`email header ${headerName} must be a non-empty single-line value`);
    }
  }
};

export const createForwardEmailClient = ({
  alias,
  password,
}: ForwardEmailClientOptions): EmailClient => ({
  send: async ({ from = alias, to, replyTo, headers, subject, text, html, signal }) => {
    if (text === undefined && html === undefined) {
      throw new TypeError('send needs at least one of text/html');
    }
    if (
      replyTo !== undefined &&
      (replyTo.length === 0 || HEADER_LINE_BREAK_PATTERN.test(replyTo))
    ) {
      throw new TypeError('replyTo must be a non-empty single-line address');
    }
    if (headers !== undefined) {
      assertValidHeaders(headers);
    }
    const hasCustomHeaders = headers !== undefined && Object.keys(headers).length > 0;
    const response = await fetch('https://api.forwardemail.net/v1/emails', {
      method: 'POST',
      ...(signal !== undefined && { signal }),
      headers: {
        Authorization: `Basic ${btoa(`${alias}:${password}`)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: Array.isArray(to) ? to.join(', ') : to,
        ...(replyTo !== undefined && { replyTo }),
        ...(hasCustomHeaders && { headers }),
        subject,
        ...(text !== undefined && { text }),
        ...(html !== undefined && { html }),
      }),
    });
    if (!response.ok) {
      throw new Error(`forwardemail send failed: ${response.status} ${await response.text()}`);
    }
  },
});
