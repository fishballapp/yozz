/** Outlook.com's own domains, whose mailboxes are Microsoft accounts rather than Microsoft 365. */
const MICROSOFT_CONSUMER_DOMAINS: ReadonlySet<string> = new Set([
  'outlook.com',
  'outlook.co.uk',
  'outlook.fr',
  'outlook.de',
  'outlook.es',
  'outlook.it',
  'outlook.jp',
  'outlook.in',
  'outlook.com.au',
  'outlook.com.br',
  'hotmail.com',
  'hotmail.co.uk',
  'hotmail.fr',
  'hotmail.de',
  'hotmail.es',
  'hotmail.it',
  'hotmail.ca',
  'hotmail.com.au',
  'hotmail.com.br',
  'live.com',
  'live.co.uk',
  'live.fr',
  'live.de',
  'live.it',
  'live.ca',
  'live.com.au',
  'msn.com',
  'windowslive.com',
]);

export const isMicrosoftConsumerDomain = (domain: string): boolean =>
  MICROSOFT_CONSUMER_DOMAINS.has(domain);

/**
 * Microsoft's IMAP and SMTP hosts, consumer and Microsoft 365 alike. ponytail: a custom domain whose
 * MX is `*.mx.microsoft` is not in ISPDB, so it looks up as nothing found and its typed hosts are
 * what catch it; un-park when ISPDB maps those MX hosts.
 */
export const isMicrosoftHost = (host: string): boolean =>
  /\.(?:office365|outlook)\.com$/.test(host.trim().toLowerCase());
