export type ImapResponseCode =
  | { readonly kind: 'capability'; readonly capabilities: readonly string[] }
  | { readonly kind: 'permanentFlags'; readonly flags: readonly string[] }
  | { readonly kind: 'uidValidity'; readonly value: number }
  | { readonly kind: 'uidNext'; readonly value: number }
  | { readonly kind: 'readOnly' }
  | { readonly kind: 'readWrite' }
  | { readonly kind: 'alert' }
  | { readonly kind: 'other'; readonly code: string; readonly args: readonly string[] };

export type ImapFailure =
  | { readonly kind: 'no'; readonly text: string; readonly code?: ImapResponseCode | null }
  | { readonly kind: 'bad'; readonly text: string; readonly code?: ImapResponseCode | null }
  | { readonly kind: 'bye'; readonly text: string; readonly code?: ImapResponseCode | null }
  | { readonly kind: 'closed' }
  | { readonly kind: 'protocol'; readonly detail: string }
  | { readonly kind: 'unsupported'; readonly detail: string };

export type ImapResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: ImapFailure };

export const protocolFailure = (
  detail: string,
): { readonly ok: false; readonly reason: ImapFailure } => ({
  ok: false,
  reason: { kind: 'protocol', detail },
});
