// A Resend-shaped client over the forwardemail.net REST API. Web-standard `fetch` only.

export type SendEmailInput = {
  // Defaults to the client's alias. May carry a display name: 'Acme <no-reply@acme.example>'.
  from?: string;
  to: string | readonly string[];
  // Optional Reply-To address (must not contain CR or LF characters).
  replyTo?: string;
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

export const createForwardEmailClient = ({
  alias,
  password,
}: ForwardEmailClientOptions): EmailClient => ({
  send: async ({ from = alias, to, replyTo, subject, text, html, signal }) => {
    if (text === undefined && html === undefined) {
      throw new TypeError('send needs at least one of text/html');
    }
    if (
      replyTo !== undefined &&
      (replyTo.length === 0 || HEADER_LINE_BREAK_PATTERN.test(replyTo))
    ) {
      throw new TypeError('replyTo must be a non-empty single-line address');
    }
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
