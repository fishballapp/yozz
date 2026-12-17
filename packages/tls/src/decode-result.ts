import type { AlertDescription } from './wire.ts';

export type DecodeFailure = { readonly ok: false; readonly description: AlertDescription };
export type DecodeResult<T> = { readonly ok: true; readonly value: T } | DecodeFailure;

export const DECODE_ERROR: DecodeFailure = { ok: false, description: 'decode_error' };
export const ILLEGAL_PARAMETER: DecodeFailure = { ok: false, description: 'illegal_parameter' };
export const UNEXPECTED_MESSAGE: DecodeFailure = { ok: false, description: 'unexpected_message' };
export const decoded = <T>(value: T): DecodeResult<T> => ({ ok: true, value });
