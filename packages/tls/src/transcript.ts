import { type CipherSuite, transcriptHash } from './key-schedule.ts';
import { HANDSHAKE_TYPES } from './wire.ts';

export class Transcript {
  private readonly suite: CipherSuite;
  private readonly messages: Uint8Array[] = [];
  private hasReplacedClientHello1 = false;

  constructor(suite: CipherSuite = 'TLS_AES_128_GCM_SHA256') {
    this.suite = suite;
  }

  /** The messages so far, to be hashed under the suite the server has now chosen. */
  withSuite(suite: CipherSuite): Transcript {
    const transcript = new Transcript(suite);
    transcript.messages.push(...this.messages);
    transcript.hasReplacedClientHello1 = this.hasReplacedClientHello1;
    return transcript;
  }

  add(message: Uint8Array): void {
    this.messages.push(message);
  }

  /** RFC 9846 §4.1: once a HelloRetryRequest arrives, ClientHello1 counts only as its own hash. */
  async replaceClientHello1WithMessageHash(): Promise<void> {
    if (this.hasReplacedClientHello1) {
      throw new Error('replaceClientHello1WithMessageHash may be called only once');
    }
    const clientHello1 = this.messages[0];
    if (clientHello1 === undefined) throw new Error('No ClientHello1 in transcript to replace');
    const hash = await transcriptHash(this.suite, clientHello1);
    const messageHash = new Uint8Array(4 + hash.length);
    messageHash[0] = HANDSHAKE_TYPES.message_hash;
    messageHash[1] = (hash.length >>> 16) & 0xff;
    messageHash[2] = (hash.length >>> 8) & 0xff;
    messageHash[3] = hash.length & 0xff;
    messageHash.set(hash, 4);
    this.messages[0] = messageHash;
    this.hasReplacedClientHello1 = true;
  }

  hash(): Promise<Uint8Array> {
    return transcriptHash(this.suite, ...this.messages);
  }

  getMessages(): readonly Uint8Array[] {
    return this.messages.slice();
  }
}
