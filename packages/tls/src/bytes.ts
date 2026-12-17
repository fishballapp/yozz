export const EMPTY_BYTES: Uint8Array<ArrayBuffer> = new Uint8Array(0);
export const utf8Encoder = new TextEncoder();
export const utf8Decoder = new TextDecoder();

export type NodeCrypto = {
  createCipheriv: (
    alg: string,
    key: Uint8Array,
    iv: Uint8Array,
  ) => {
    setAAD: (a: Uint8Array) => void;
    update: (d: Uint8Array) => Uint8Array;
    final: () => Uint8Array;
    getAuthTag: () => Uint8Array;
  };
  createDecipheriv: (
    alg: string,
    key: Uint8Array,
    iv: Uint8Array,
  ) => {
    setAAD: (a: Uint8Array) => void;
    setAuthTag: (t: Uint8Array) => void;
    update: (d: Uint8Array) => Uint8Array;
    final: () => Uint8Array;
  };
  createHmac: (
    alg: string,
    key: Uint8Array,
  ) => { update: (d: Uint8Array) => unknown; digest: () => Uint8Array };
  createHash: (alg: string) => { update: (d: Uint8Array) => unknown; digest: () => Uint8Array };
  timingSafeEqual: (a: Uint8Array, b: Uint8Array) => boolean;
};

export const nodeCrypto: NodeCrypto | null = (() => {
  const proc = (
    globalThis as { readonly process?: { readonly getBuiltinModule?: (id: string) => unknown } }
  ).process;
  const mod = proc?.getBuiltinModule?.('node:crypto') as Partial<NodeCrypto> | undefined;
  return typeof mod?.createCipheriv === 'function' && typeof mod.createHmac === 'function'
    ? (mod as NodeCrypto)
    : null;
})();

export type HashName = 'SHA-256' | 'SHA-384';
export const NODE_HASH_NAMES: Readonly<Record<HashName, string>> = {
  'SHA-256': 'sha256',
  'SHA-384': 'sha384',
};

export const asU8 = (b: Uint8Array): Uint8Array<ArrayBuffer> =>
  new Uint8Array(b.buffer as ArrayBuffer, b.byteOffset, b.byteLength);

export const toBufferSource = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);

export const concat = (...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    if (p.length > 0) {
      out.set(p, off);
      off += p.length;
    }
  }
  return out;
};

export const chunksOf = (bytes: Uint8Array, size: number): readonly Uint8Array[] =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) =>
    bytes.subarray(i * size, (i + 1) * size),
  );

export const isSameBytes = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
};

const requireByte = (bytes: Uint8Array, offset: number): number => {
  const value = bytes[offset];
  if (!Number.isInteger(offset) || value === undefined) {
    throw new Error(`read out of bounds: ${offset}`);
  }
  return value;
};
export const readUint16 = (bytes: Uint8Array, offset: number) =>
  (requireByte(bytes, offset) << 8) | requireByte(bytes, offset + 1);
export const readUint24 = (bytes: Uint8Array, offset: number) =>
  (requireByte(bytes, offset) << 16) |
  (requireByte(bytes, offset + 1) << 8) |
  requireByte(bytes, offset + 2);

// The `uint*At` readers are for the decoders, which have checked the bound already: a byte past
// the end reads as zero.
export const uint16At = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
export const uint24At = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 16) | ((bytes[offset + 1] ?? 0) << 8) | (bytes[offset + 2] ?? 0);
export const uint32At = (bytes: Uint8Array, offset: number): number =>
  (((bytes[offset] ?? 0) << 24) |
    ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) |
    (bytes[offset + 3] ?? 0)) >>>
  0;

const writeUint = (value: number, octets: 1 | 2 | 3): Uint8Array<ArrayBuffer> => {
  if (!Number.isInteger(value) || value < 0 || value >= 2 ** (octets * 8)) {
    throw new Error(`uint invalid: ${value}`);
  }
  return Uint8Array.from({ length: octets }, (_, i) => value >>> ((octets - 1 - i) * 8));
};
export const writeUint8 = (value: number) => writeUint(value, 1);
export const writeUint16 = (value: number) => writeUint(value, 2);
export const writeUint24 = (value: number) => writeUint(value, 3);

/**
 * Builds one message in one growing buffer, without an allocation per field. A length
 * prefix is reserved by `begin*` and filled in by the `end*` given what `begin*` returned; its
 * `absentOctets` counts bytes the prefix declares and the message leaves out.
 */
export class ByteWriter {
  /** Holds a padded ClientHello without growing. */
  private buffer = new Uint8Array(1024);
  private length = 0;

  private reserve(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.buffer.length) return;
    let capacity = this.buffer.length;
    while (capacity < needed) capacity *= 2;
    const grown = new Uint8Array(capacity);
    grown.set(this.buffer.subarray(0, this.length), 0);
    this.buffer = grown;
  }

  u8(value: number): void {
    this.reserve(1);
    this.buffer[this.length++] = value & 0xff;
  }

  u16(value: number): void {
    this.reserve(2);
    this.buffer[this.length] = (value >>> 8) & 0xff;
    this.buffer[this.length + 1] = value & 0xff;
    this.length += 2;
  }

  u24(value: number): void {
    this.reserve(3);
    this.buffer[this.length] = (value >>> 16) & 0xff;
    this.buffer[this.length + 1] = (value >>> 8) & 0xff;
    this.buffer[this.length + 2] = value & 0xff;
    this.length += 3;
  }

  u32(value: number): void {
    this.reserve(4);
    this.buffer[this.length] = (value >>> 24) & 0xff;
    this.buffer[this.length + 1] = (value >>> 16) & 0xff;
    this.buffer[this.length + 2] = (value >>> 8) & 0xff;
    this.buffer[this.length + 3] = value & 0xff;
    this.length += 4;
  }

  bytes(source: Uint8Array): void {
    if (source.length === 0) return;
    this.reserve(source.length);
    this.buffer.set(source, this.length);
    this.length += source.length;
  }

  /** `opaque<..>`: the length in `lengthOctets` octets, then the bytes. */
  vector(lengthOctets: 1 | 2 | 3, source: Uint8Array): void {
    if (lengthOctets === 1) {
      this.u8(source.length);
    } else if (lengthOctets === 2) {
      this.u16(source.length);
    } else {
      this.u24(source.length);
    }
    this.bytes(source);
  }

  zeros(count: number): void {
    if (count <= 0) return;
    this.reserve(count);
    this.buffer.fill(0, this.length, this.length + count);
    this.length += count;
  }

  u8Vector(values: readonly number[]): void {
    this.u8(values.length);
    for (const value of values) this.u8(value);
  }

  /** `uint16<..>`, its length counted in octets. */
  u16Vector(lengthOctets: 1 | 2, values: readonly number[]): void {
    if (lengthOctets === 1) {
      this.u8(values.length * 2);
    } else {
      this.u16(values.length * 2);
    }
    for (const value of values) this.u16(value);
  }

  begin16(): number {
    const prefixStart = this.length;
    this.u16(0);
    return prefixStart;
  }

  end16(prefixStart: number, absentOctets = 0): void {
    const declared = this.length - prefixStart - 2 + absentOctets;
    this.buffer[prefixStart] = (declared >>> 8) & 0xff;
    this.buffer[prefixStart + 1] = declared & 0xff;
  }

  begin24(): number {
    const prefixStart = this.length;
    this.u24(0);
    return prefixStart;
  }

  end24(prefixStart: number, absentOctets = 0): void {
    const declared = this.length - prefixStart - 3 + absentOctets;
    this.buffer[prefixStart] = (declared >>> 16) & 0xff;
    this.buffer[prefixStart + 1] = (declared >>> 8) & 0xff;
    this.buffer[prefixStart + 2] = declared & 0xff;
  }

  /** A view of the buffer, so a writer makes one message and is done. */
  finish(): Uint8Array<ArrayBuffer> {
    return this.buffer.subarray(0, this.length);
  }
}
