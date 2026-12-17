import { createCipheriv, createDecipheriv, KeyObject, randomBytes } from 'node:crypto';
import { sealRaw, unsealRaw } from '../files.ts';

// The bytes of a cache file, as they stay on people's disks. A file is a header and then frames:
//
//   file    = magic:u32 ‖ frame*                         magic = "YCP1"
//   frame   = tag:u32 ‖ length:u32 ‖ sealed[length]      every u32 is big-endian
//   sealed  = iv[12] ‖ AES-256-GCM ciphertext ‖ authentication tag[16]
//
// A new frame goes on the end, so one more body or a few more summaries cost an append and not a
// rewrite. What a frame's tag and text mean is the file's own business (`disk.ts`).
//
// A legacy file, and the files still written whole (the sync time, the found copies, the snapshot's
// digest), is one `sealed` with no header. Its random iv would have to start with the magic to be
// taken for a framed one: one in four billion, and that file then reads as damaged and is rebuilt.
//
// The additional data is the JSON `["yozz-cli-cache", mailbox, record name]`, so a sealed record
// moved to another mailbox or another name does not open.

const MAGIC = 0x59435031;
const MAGIC_BYTES = 4;
const FRAME_HEADER_BYTES = 8;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export type Frame = Readonly<{ tag: number; sealed: Buffer }>;

/** One frame, to append to a file that has its header. */
export const encodeFrame = (tag: number, sealed: Uint8Array): Buffer => {
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + sealed.byteLength);
  frame.writeUInt32BE(tag, 0);
  frame.writeUInt32BE(sealed.byteLength, 4);
  frame.set(sealed, FRAME_HEADER_BYTES);
  return frame;
};

/** A whole new file: the header and its first frame. */
export const encodeFile = (tag: number, sealed: Uint8Array): Buffer => {
  const header = Buffer.allocUnsafe(MAGIC_BYTES);
  header.writeUInt32BE(MAGIC, 0);
  return Buffer.concat([header, encodeFrame(tag, sealed)]);
};

/** A file's frames in the order written, or its one sealed record when it is a legacy file. */
export type DecodedFile =
  | Readonly<{ kind: 'framed'; frames: readonly Frame[] }>
  | Readonly<{ kind: 'legacy'; sealed: Buffer }>
  /** A frame cut short, by a write that did not finish. */
  | Readonly<{ kind: 'damaged' }>;

export const decodeFile = (bytes: Buffer): DecodedFile => {
  if (bytes.length < MAGIC_BYTES || bytes.readUInt32BE(0) !== MAGIC) {
    return { kind: 'legacy', sealed: bytes };
  }
  const frames: Frame[] = [];
  let offset = MAGIC_BYTES;
  while (offset < bytes.length) {
    const sealedStart = offset + FRAME_HEADER_BYTES;
    if (sealedStart > bytes.length) return { kind: 'damaged' };
    const sealedEnd = sealedStart + bytes.readUInt32BE(offset + 4);
    if (sealedEnd > bytes.length) return { kind: 'damaged' };
    frames.push({
      tag: bytes.readUInt32BE(offset),
      sealed: bytes.subarray(sealedStart, sealedEnd),
    });
    offset = sealedEnd;
  }
  return { kind: 'framed', frames };
};

// ── sealing ───────────────────────────────────────────────────────────────────────────────────

const sealSync = (key: KeyObject, additionalData: Uint8Array, text: string): Buffer => {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(additionalData);
  return Buffer.concat([iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
};

const unsealSync = (
  key: KeyObject,
  additionalData: Uint8Array,
  sealed: Uint8Array,
): string | null => {
  if (sealed.byteLength < IV_BYTES + AUTH_TAG_BYTES) return null;
  const tagStart = sealed.byteLength - AUTH_TAG_BYTES;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_BYTES))
      .setAAD(additionalData)
      .setAuthTag(sealed.subarray(tagStart));
    const ciphertext = sealed.subarray(IV_BYTES, tagStart);
    return decipher.update(ciphertext, undefined, 'utf8') + decipher.final('utf8');
  } catch {
    return null;
  }
};

export type RecordSealer = Readonly<{
  seal: (recordName: string, text: string) => Uint8Array | Promise<Uint8Array>;
  /** The text sealed under that name; null when it does not open. */
  unseal: (recordName: string, sealed: Uint8Array) => string | null | Promise<string | null>;
}>;

/**
 * Seals one mailbox's records under the vault's cache key. A key Node can export runs on its own
 * crypto, in place: a trip through WebCrypto's thread pool costs more than a small record's cipher.
 * A key it cannot export runs on WebCrypto, and the bytes are the same.
 */
export const makeRecordSealer = ({
  key,
  mailbox,
}: Readonly<{ key: CryptoKey; mailbox: string }>): RecordSealer => {
  const additionalDataOf = (recordName: string) =>
    new TextEncoder().encode(JSON.stringify(['yozz-cli-cache', mailbox, recordName]));
  if (!key.extractable) {
    return {
      seal: (recordName, text) =>
        sealRaw(key, additionalDataOf(recordName), new TextEncoder().encode(text)),
      unseal: async (recordName, sealed) => {
        const plaintext = await unsealRaw(key, additionalDataOf(recordName), sealed);
        return plaintext === null ? null : new TextDecoder().decode(plaintext);
      },
    };
  }
  const keyObject = KeyObject.from(key);
  return {
    seal: (recordName, text) => sealSync(keyObject, additionalDataOf(recordName), text),
    unseal: (recordName, sealed) => unsealSync(keyObject, additionalDataOf(recordName), sealed),
  };
};
