export type ByteDuplex = {
  readonly read: () => Promise<Uint8Array | null>;
  readonly write: (bytes: Uint8Array) => Promise<void>;
};

export type MemoryDuplexPair = {
  readonly client: ByteDuplex;
  readonly server: ByteDuplex;
  readonly close: () => void;
};

class PipeEndpoint implements ByteDuplex {
  private readonly queue: (Uint8Array | null)[] = [];
  private head = 0;
  private pendingRead: ((chunk: Uint8Array | null) => void) | null = null;
  other: PipeEndpoint | null = null;

  read = async (): Promise<Uint8Array | null> => {
    if (this.head < this.queue.length) {
      const entry = this.queue[this.head++] ?? null;
      if (this.head === this.queue.length) {
        this.queue.length = 0;
        this.head = 0;
      }
      return entry;
    }
    return new Promise<Uint8Array | null>(resolve => {
      this.pendingRead = resolve;
    });
  };

  write = async (bytes: Uint8Array): Promise<void> => {
    if (this.other === null) throw new Error('Pipe not connected');
    this.other.receive(new Uint8Array(bytes));
  };

  receive(chunk: Uint8Array | null): void {
    const resolve = this.pendingRead;
    if (resolve !== null) {
      this.pendingRead = null;
      resolve(chunk);
    } else {
      this.queue.push(chunk);
    }
  }

  close(): void {
    this.other?.receive(null);
  }
}

export const createMemoryDuplex = (): MemoryDuplexPair => {
  const client = new PipeEndpoint();
  const server = new PipeEndpoint();
  client.other = server;
  server.other = client;
  return {
    client,
    server,
    close: () => {
      client.close();
      server.close();
    },
  };
};
