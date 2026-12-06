import { describe, expect, it } from 'vitest';
import { RFC_8448_TRACES, type Rfc8448Step } from '../vectors/rfc8448.ts';
import { decodeAlert, encodeAlert } from './alert.ts';
import { ALERT_DESCRIPTIONS } from './wire.ts';

const bytesOf = (step: Rfc8448Step, label: string): Uint8Array | undefined =>
  step.fields.find(field => field.label === label)?.bytes;

describe('Stage 1 — Alert encode/decode', () => {
  it('encodeAlert(close_notify warning) equals every published alert payload', () => {
    const encoded = encodeAlert({ level: 'warning', description: 'close_notify' });
    expect(encoded).toEqual(Uint8Array.of(0x01, 0x00));

    const payloads: Uint8Array[] = [];
    for (const trace of RFC_8448_TRACES) {
      for (const step of trace.steps) {
        if (step.title.includes('send alert record')) {
          const payload = bytesOf(step, 'payload');
          if (payload !== undefined) payloads.push(payload);
        }
      }
    }

    expect(payloads.length).toBe(10);
    for (const payload of payloads) {
      expect(payload).toEqual(encoded);
    }
  });

  it('decodeAlert round-trips the published close_notify payloads', () => {
    const encoded = encodeAlert({ level: 'warning', description: 'close_notify' });
    expect(decodeAlert(encoded)).toEqual({
      ok: true,
      alert: { level: 'warning', description: 'close_notify' },
    });
  });

  it('rejects 1-byte and 3-byte alert payloads with decode_error', () => {
    expect(decodeAlert(Uint8Array.of(0x01))).toEqual({
      ok: false,
      description: 'decode_error',
    });
    expect(decodeAlert(Uint8Array.of(0x01, 0x00, 0x00))).toEqual({
      ok: false,
      description: 'decode_error',
    });
  });

  it('maps every required AlertDescription to its unique IANA wire code', () => {
    const codes = Object.values(ALERT_DESCRIPTIONS);
    expect(new Set(codes).size).toBe(codes.length);

    expect(ALERT_DESCRIPTIONS).toMatchObject({
      close_notify: 0,
      unexpected_message: 10,
      bad_record_mac: 20,
      record_overflow: 22,
      handshake_failure: 40,
      bad_certificate: 42,
      unsupported_certificate: 43,
      certificate_expired: 45,
      certificate_unknown: 46,
      unknown_ca: 48,
      illegal_parameter: 47,
      decode_error: 50,
      decrypt_error: 51,
      protocol_version: 70,
      insufficient_security: 71,
      internal_error: 80,
      missing_extension: 109,
      unsupported_extension: 110,
      unrecognized_name: 112,
      // RFC 9846's own addition to the list (§6.2).
      general_error: 117,
    });
  });

  it('rejects unknown alert levels and reports unknown description codes', () => {
    expect(decodeAlert(Uint8Array.of(0x00, 0x00))).toEqual({
      ok: false,
      description: 'illegal_parameter',
    });
    expect(decodeAlert(Uint8Array.of(0x03, 0x00))).toEqual({
      ok: false,
      description: 'illegal_parameter',
    });
    expect(decodeAlert(Uint8Array.of(0x02, 0xfe))).toEqual({
      ok: false,
      description: 'illegal_parameter',
      unknownDescriptionCode: 0xfe,
    });
  });

  it('decodes general_error as itself, not as an unknown code', () => {
    expect(decodeAlert(Uint8Array.of(2, 117))).toEqual({
      ok: true,
      alert: { level: 'fatal', description: 'general_error' },
    });
  });
});
