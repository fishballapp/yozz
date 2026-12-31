// A Resend-shaped client over the forwardemail.net REST API. Web-standard `fetch` only.

export type SendEmailInput = {
  // Defaults to the client's alias. May carry a display name: 'Acme <no-reply@acme.example>'.
  from?: string;
  to: string | readonly string[];
  // Optional Reply-To address (must not contain CR or LF characters).
  replyTo?: string;
  // Optional single RFC 5322 dot-atom <local@domain> msg-id (up to 986 ASCII chars) for Message-ID.
  messageId?: string;
  // Optional extra MIME headers (RFC 5322 token names, non-empty single-line values).
  headers?: Readonly<Record<string, string>>;
  subject: string;
  // Required so every outbound email carries a plain-text MIME part alongside any HTML.
  text: string;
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
// RFC 5322 §2.1.1 998-octet unfolded line limit minus "Message-ID: " (12 octets).
const MAX_MESSAGE_ID_LENGTH = 986;
const MESSAGE_ID_PATTERN =
  /^<[!#$%&'*+\-/=?^_`{|}~0-9A-Za-z]+(?:\.[!#$%&'*+\-/=?^_`{|}~0-9A-Za-z]+)*@[!#$%&'*+\-/=?^_`{|}~0-9A-Za-z]+(?:\.[!#$%&'*+\-/=?^_`{|}~0-9A-Za-z]+)*>$/;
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
  'message-id',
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

const RESERVED_DOMAINS = [
  'example.com',
  'example.org',
  'example.net',
  'example',
  'test',
  'invalid',
  'localhost',
] as const;

// Known bounce-only store-crawler mailboxes (Google Play's Robo crawler inbox is permanently full).
const SUPPRESSED_ADDRESSES = new Set(['crawlerrobo@gmail.com']);
const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
const ANGLE_ADDRESS_PATTERN = /<([^<>]+)>$/;

// ponytail: RFC 5322 group syntax (`Team: a@b, c@d;`) is unhandled; un-park if any caller emits it.
const splitMailboxes = (rawRecipients: string): string[] => {
  const mailboxes: string[] = [];
  let currentMailbox = '';
  let isInsideQuotes = false;
  let isEscaped = false;
  let commentDepth = 0;
  for (const character of rawRecipients) {
    if (isEscaped) {
      currentMailbox += character;
      isEscaped = false;
      continue;
    }
    if (character === '\\' && (isInsideQuotes || commentDepth > 0)) {
      currentMailbox += character;
      isEscaped = true;
      continue;
    }
    if (character === '"' && commentDepth === 0) {
      isInsideQuotes = !isInsideQuotes;
      currentMailbox += character;
      continue;
    }
    if (!isInsideQuotes && character === '(') {
      commentDepth += 1;
      currentMailbox += character;
      continue;
    }
    if (!isInsideQuotes && character === ')' && commentDepth > 0) {
      commentDepth -= 1;
      currentMailbox += character;
      continue;
    }
    if (character === ',' && !isInsideQuotes && commentDepth === 0) {
      const trimmedMailbox = currentMailbox.trim();
      if (trimmedMailbox.length > 0) mailboxes.push(trimmedMailbox);
      currentMailbox = '';
      continue;
    }
    currentMailbox += character;
  }
  const trailingMailbox = currentMailbox.trim();
  if (trailingMailbox.length > 0) mailboxes.push(trailingMailbox);
  return mailboxes;
};

const stripComments = (mailbox: string): string => {
  let uncommented = '';
  let isInsideQuotes = false;
  let isEscaped = false;
  let commentDepth = 0;
  for (const character of mailbox) {
    if (isEscaped) {
      if (commentDepth === 0) uncommented += character;
      isEscaped = false;
      continue;
    }
    if (character === '\\' && (isInsideQuotes || commentDepth > 0)) {
      if (commentDepth === 0) uncommented += character;
      isEscaped = true;
      continue;
    }
    if (character === '"' && commentDepth === 0) {
      isInsideQuotes = !isInsideQuotes;
      uncommented += character;
      continue;
    }
    if (!isInsideQuotes && character === '(') {
      commentDepth += 1;
      continue;
    }
    if (!isInsideQuotes && character === ')' && commentDepth > 0) {
      commentDepth -= 1;
      continue;
    }
    if (commentDepth === 0) uncommented += character;
  }
  return uncommented;
};

const extractBareAddress = (mailbox: string): string => {
  const cleanedMailbox = stripComments(mailbox).trim();
  const angleMatch = ANGLE_ADDRESS_PATTERN.exec(cleanedMailbox);
  return angleMatch?.[1]?.trim() ?? cleanedMailbox;
};

const canonicalizeAddress = (localPart: string, domain: string): string => {
  if (!GMAIL_DOMAINS.has(domain)) return `${localPart}@${domain}`;
  const plusIndex = localPart.indexOf('+');
  const localWithoutTag = plusIndex === -1 ? localPart : localPart.slice(0, plusIndex);
  return `${localWithoutTag.replaceAll('.', '')}@gmail.com`;
};

/**
 * True when a single mailbox targets an RFC 2606/6761 reserved placeholder domain or a known
 * bounce-only automated crawler mailbox (so sending would only create avoidable bounces).
 * Expects one mailbox string, not a comma-separated recipient list.
 */
export const isSuppressedRecipient = (mailbox: string): boolean => {
  const bareAddress = extractBareAddress(mailbox);
  const atIndex = bareAddress.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === bareAddress.length - 1) return false;
  const normalizedLocalPart = bareAddress.slice(0, atIndex).toLowerCase();
  const normalizedDomain = bareAddress
    .slice(atIndex + 1)
    .toLowerCase()
    .replace(/\.$/, '');
  if (normalizedDomain.length === 0) return false;
  const isReservedDomain = RESERVED_DOMAINS.some(
    reservedDomain =>
      normalizedDomain === reservedDomain || normalizedDomain.endsWith(`.${reservedDomain}`),
  );
  if (isReservedDomain) return true;
  return SUPPRESSED_ADDRESSES.has(canonicalizeAddress(normalizedLocalPart, normalizedDomain));
};

export const createForwardEmailClient = ({
  alias,
  password,
}: ForwardEmailClientOptions): EmailClient => ({
  send: async ({ from = alias, to, replyTo, messageId, headers, subject, text, html, signal }) => {
    if (text.trim().length === 0) {
      throw new TypeError('send requires a non-empty plain-text body');
    }
    if (
      replyTo !== undefined &&
      (replyTo.length === 0 || HEADER_LINE_BREAK_PATTERN.test(replyTo))
    ) {
      throw new TypeError('replyTo must be a non-empty single-line address');
    }
    if (
      messageId !== undefined &&
      (messageId.length > MAX_MESSAGE_ID_LENGTH || !MESSAGE_ID_PATTERN.test(messageId))
    ) {
      throw new TypeError(
        `messageId must be a single RFC 5322 dot-atom <local@domain> of at most ${MAX_MESSAGE_ID_LENGTH} characters`,
      );
    }
    if (headers !== undefined) {
      assertValidHeaders(headers);
    }
    const rawRecipientEntries = Array.isArray(to) ? to : [to];
    const parsedRecipients = rawRecipientEntries.flatMap(splitMailboxes);
    const deliverableRecipients = parsedRecipients.filter(
      recipient => !isSuppressedRecipient(recipient),
    );
    if (parsedRecipients.length > 0 && deliverableRecipients.length === 0) return;

    const outboundTo = (() => {
      if (deliverableRecipients.length < parsedRecipients.length) {
        return deliverableRecipients.join(', ');
      }
      return Array.isArray(to) ? to.join(', ') : to;
    })();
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
        to: outboundTo,
        ...(replyTo !== undefined && { replyTo }),
        ...(messageId !== undefined && { messageId }),
        ...(hasCustomHeaders && { headers }),
        subject,
        text,
        ...(html !== undefined && { html }),
      }),
    });
    if (!response.ok) {
      throw new Error(`forwardemail send failed: ${response.status} ${await response.text()}`);
    }
  },
});
