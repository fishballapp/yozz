import { describe, expect, it } from '@effect/vitest';
import { decodeFile, encodeFile, encodeFrame, makeRecordSealer } from './frame-codec.ts';

const sealedA = Uint8Array.of(0xaa, 0xbb, 0xcc);
const sealedB = Uint8Array.of(0xdd);

const makeKey = (extractable: boolean, rawKey: Uint8Array<ArrayBuffer>) =>
  crypto.subtle.importKey('raw', rawKey, 'AES-GCM', extractable, ['encrypt', 'decrypt']);

describe('the framed file', () => {
  // These bytes are on people's disks: a change here is a cache that no longer reads.
  it('is the magic, then each frame as its tag, its length and its sealed bytes', () => {
    expect(encodeFile(7, sealedA).toHex()).toBe('59435031' + '00000007' + '00000003' + 'aabbcc');
    expect(encodeFrame(65, sealedB).toHex()).toBe('00000041' + '00000001' + 'dd');
  });

  it('reads back the frames appended to it, in order', () => {
    const decoded = decodeFile(Buffer.concat([encodeFile(7, sealedA), encodeFrame(65, sealedB)]));
    expect(decoded).toEqual({
      kind: 'framed',
      frames: [
        { tag: 7, sealed: Buffer.from(sealedA) },
        { tag: 65, sealed: Buffer.from(sealedB) },
      ],
    });
  });

  it('is damaged when its last frame is cut short, wherever the cut falls', () => {
    const whole = encodeFile(7, sealedA);
    const file = Buffer.concat([whole, encodeFrame(65, sealedB)]);
    for (let length = whole.length + 1; length < file.length; length += 1) {
      expect(decodeFile(file.subarray(0, length)), `${length} bytes`).toEqual({ kind: 'damaged' });
    }
  });

  it('is one legacy record when it has no header', () => {
    const sealed = Buffer.from(sealedA);
    expect(decodeFile(sealed)).toEqual({ kind: 'legacy', sealed });
  });
});

describe('a sealed record', () => {
  it('is the same bytes whether Node or WebCrypto sealed it', async () => {
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    const mailbox = 'jason@fishball.ltd';
    const onNode = makeRecordSealer({ key: await makeKey(true, rawKey), mailbox });
    const onWebCrypto = makeRecordSealer({ key: await makeKey(false, rawKey), mailbox });

    const text = 'naïve 麻雀';
    expect(await onWebCrypto.unseal('inbox.bin', await onNode.seal('inbox.bin', text))).toBe(text);
    expect(await onNode.unseal('inbox.bin', await onWebCrypto.seal('inbox.bin', text))).toBe(text);
  });

  it.each([true, false])(
    'opens only whole, under its own name and mailbox (extractable key: %s)',
    async extractable => {
      const key = await makeKey(extractable, crypto.getRandomValues(new Uint8Array(32)));
      const sealer = makeRecordSealer({ key, mailbox: 'a@example.com' });
      const sealed = await sealer.seal('inbox.bin', 'text');

      expect(await sealer.unseal('inbox.bin', sealed)).toBe('text');
      expect(await sealer.unseal('sent.bin', sealed)).toBeNull();
      const elsewhere = makeRecordSealer({ key, mailbox: 'b@example.com' });
      expect(await elsewhere.unseal('inbox.bin', sealed)).toBeNull();
      expect(await sealer.unseal('inbox.bin', sealed.subarray(0, -1))).toBeNull();
      expect(await sealer.unseal('inbox.bin', sealed.subarray(0, 4))).toBeNull();
    },
  );
});
