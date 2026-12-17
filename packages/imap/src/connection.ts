import { stringToBytes } from './bytes.ts';
import type { OutgoingCommand } from './commands.ts';
import { type ImapMessageSummary, summaryOfFetch } from './fetch-projection.ts';
import { ConnectionLifecycle } from './lifecycle.ts';
import { LineReader } from './line-reader.ts';
import type { ImapResponse, ImapTagged, ImapUntagged } from './response.ts';
import { type ImapFailure, type ImapResult, protocolFailure } from './result.ts';
import type { ByteDuplex } from './transport.ts';

/** RFC 7888 §5: the longest literal `LITERAL-` lets a client send without being asked to. */
const MAX_LITERAL_MINUS_BYTES = 4096;

const DONE: ImapResult<void> = { ok: true, value: undefined };

export type ImapGreeting = {
  readonly text: string;
  readonly capabilities: readonly string[] | null;
};
export type CompletedCommand = {
  readonly tagged: ImapTagged;
  readonly untagged: readonly ImapUntagged[];
  readonly hasSeenCapability: boolean;
};
export type CommandOptions = {
  /** Answers a `+` once the whole command is sent. Without it, one there is a protocol failure. */
  readonly onContinuation?: () => Promise<ImapResult<void>>;
  /** For LOGOUT, which the server answers with a BYE before its tagged completion. */
  readonly isByeExpected?: boolean;
  /** Collects each FETCH response as a summary, instead of returning it in `untagged`. */
  readonly summaries?: ImapMessageSummary[];
  /** For IDLE, whose responses go to `onUntagged` for as long as it runs. */
  readonly shouldDiscardUntagged?: boolean;
};
type RunningCommand = {
  readonly tag: string;
  readonly options: CommandOptions;
  readonly untagged: ImapUntagged[];
  hasSeenCapability: boolean;
  expectedBye: ImapFailure | null;
};
type ConnectionOptions = {
  readonly transport: ByteDuplex;
  readonly maxLiteralBytes: number;
  readonly onUntagged: ((response: ImapUntagged) => void) | undefined;
};

/** One server connection: runs a command at a time, and keeps what the server has said it can do. */
export class ImapConnection {
  /** Settles before any command is sent. */
  readonly greeting: Promise<ImapResult<ImapGreeting>>;
  private readonly transport: ByteDuplex;
  private readonly onUntagged: ((response: ImapUntagged) => void) | undefined;
  private readonly lifecycle = new ConnectionLifecycle();
  private readonly reader: LineReader;
  private knownCapabilities: readonly string[] = [];
  private sentCommandCount = 0;
  private lastTask: Promise<void> = Promise.resolve();

  constructor({ transport, maxLiteralBytes, onUntagged }: ConnectionOptions) {
    this.transport = transport;
    this.onUntagged = onUntagged;
    this.reader = new LineReader({
      readChunk: () => transport.read(),
      lifecycle: this.lifecycle,
      maxLiteralBytes,
    });
    this.greeting = this.readGreeting();
  }

  get isOpen(): boolean {
    return this.lifecycle.isOpen;
  }

  get capabilities(): readonly string[] {
    return [...this.knownCapabilities];
  }

  hasCapability(name: string): boolean {
    const upperCaseName = name.toUpperCase();
    return this.knownCapabilities.some(known => known.toUpperCase() === upperCaseName);
  }

  failClosed(reason: ImapFailure): ImapResult<never> {
    return this.lifecycle.failClosed(reason);
  }

  logOut(): void {
    this.lifecycle.logOut();
  }

  async write(bytes: Uint8Array): Promise<ImapResult<void>> {
    try {
      await this.transport.write(bytes);
      return DONE;
    } catch {
      return this.failClosed({ kind: 'closed' });
    }
  }

  /** Runs `task` once every task before it has ended, so that commands never overlap. */
  enqueue<T>(task: () => Promise<ImapResult<T>>): Promise<ImapResult<T>> {
    const result = this.lastTask.then(task);
    this.lastTask = result.then(
      () => undefined,
      () => undefined,
    );
    return result.catch(() => ({ ok: false, reason: { kind: 'closed' } }));
  }

  /** Sends a command and reads up to its tagged completion. Only for use inside an `enqueue`. */
  async execute(
    build: (tag: string) => OutgoingCommand,
    options: CommandOptions = {},
  ): Promise<ImapResult<CompletedCommand>> {
    if (!this.isOpen) return { ok: false, reason: { kind: 'closed' } };
    const greeting = await this.greeting;
    if (!greeting.ok) return greeting;
    this.sentCommandCount++;
    const command: RunningCommand = {
      tag: `A${String(this.sentCommandCount).padStart(4, '0')}`,
      options,
      untagged: [],
      hasSeenCapability: false,
      expectedBye: null,
    };
    const sent = await this.send(command, build(command.tag));
    return sent.ok ? this.readCompletion(command) : sent;
  }

  private async readGreeting(): Promise<ImapResult<ImapGreeting>> {
    const response = await this.reader.readNextResponse();
    if (!response.ok) return response;
    const { value } = response;
    if (value.kind === 'untagged' && value.untagged.kind === 'status') {
      const { status, code, text } = value.untagged;
      if (status === 'OK' || status === 'PREAUTH') {
        const capabilities = code?.kind === 'capability' ? code.capabilities : null;
        if (capabilities !== null) this.knownCapabilities = capabilities;
        return { ok: true, value: { text, capabilities } };
      }
      if (status === 'BYE') {
        return this.failClosed({ kind: 'bye', text, ...(code !== null && { code }) });
      }
    }
    return protocolFailure('Invalid IMAP greeting received from server');
  }

  private async send(
    command: RunningCommand,
    { lines }: OutgoingCommand,
  ): Promise<ImapResult<void>> {
    for (const { text, literal } of lines) {
      const written = await this.write(text);
      if (!written.ok) return written;
      if (literal === undefined) continue;
      const sent = await this.sendLiteral(command, literal);
      if (!sent.ok) return sent;
    }
    return DONE;
  }

  private async sendLiteral(
    command: RunningCommand,
    literal: Uint8Array,
  ): Promise<ImapResult<void>> {
    const isNonSynchronising =
      this.hasCapability('LITERAL+') ||
      (this.hasCapability('LITERAL-') && literal.length <= MAX_LITERAL_MINUS_BYTES);
    const announced = await this.write(
      stringToBytes(`{${literal.length}${isNonSynchronising ? '+' : ''}}\r\n`),
    );
    if (!announced.ok) return announced;
    if (!isNonSynchronising) {
      const invited = await this.waitForContinuation(command);
      if (!invited.ok) return invited;
    }
    return this.write(literal);
  }

  private async waitForContinuation(command: RunningCommand): Promise<ImapResult<void>> {
    for (;;) {
      const response = await this.readResponse(command);
      if (!response.ok) return response;
      if (response.value.kind === 'continuation') return DONE;
      const failure =
        response.value.kind === 'untagged'
          ? this.handleUntagged(command, response.value.untagged)
          : this.failureOf(command, response.value);
      if (failure !== null) return failure;
    }
  }

  private async readCompletion(command: RunningCommand): Promise<ImapResult<CompletedCommand>> {
    const { onContinuation, summaries } = command.options;
    // An `onUntagged` listener is owed every response parsed, which the fast path never does.
    const fastPathSummaries = this.onUntagged === undefined ? summaries : undefined;
    for (;;) {
      const response = await this.readResponse(command, fastPathSummaries);
      if (!response.ok) return response;
      const { value } = response;
      if (value.kind === 'tagged') {
        const failure = this.failureOf(command, value);
        if (failure !== null) return failure;
        if (value.code?.kind === 'capability') {
          this.rememberCapabilities(command, value.code.capabilities);
        }
        const { untagged, hasSeenCapability } = command;
        return { ok: true, value: { tagged: value, untagged, hasSeenCapability } };
      }
      if (value.kind === 'untagged') {
        const failure = this.handleUntagged(command, value.untagged);
        if (failure !== null) return failure;
        continue;
      }
      if (onContinuation === undefined) {
        return this.failClosed({
          kind: 'protocol',
          detail: 'Unexpected continuation response from server',
        });
      }
      const answered = await onContinuation();
      if (!answered.ok) return answered;
    }
  }

  /** A server may hang up once it has said the BYE that was expected: that is then the reason. */
  private async readResponse(
    { expectedBye }: RunningCommand,
    summaries?: ImapMessageSummary[],
  ): Promise<ImapResult<ImapResponse>> {
    const response = await this.reader.readNextResponse(summaries);
    return !response.ok && response.reason.kind === 'closed' && expectedBye !== null
      ? { ok: false, reason: expectedBye }
      : response;
  }

  private rememberCapabilities(command: RunningCommand, capabilities: readonly string[]): void {
    this.knownCapabilities = capabilities;
    command.hasSeenCapability = true;
  }

  private handleUntagged(
    command: RunningCommand,
    response: ImapUntagged,
  ): ImapResult<never> | null {
    const { summaries, shouldDiscardUntagged, isByeExpected } = command.options;
    if (summaries !== undefined && response.kind === 'fetch') {
      summaries.push(summaryOfFetch(response));
    } else if (!shouldDiscardUntagged) {
      command.untagged.push(response);
    }
    this.onUntagged?.(response);
    if (response.kind === 'capability') this.rememberCapabilities(command, response.capabilities);
    if (response.kind !== 'status' || response.status !== 'BYE') return null;
    const { text, code } = response;
    const bye: ImapFailure = { kind: 'bye', text, ...(code !== null && { code }) };
    if (!isByeExpected) return this.failClosed(bye);
    command.expectedBye = bye;
    return null;
  }

  private failureOf(
    command: RunningCommand,
    { tag, status, code, text }: ImapTagged,
  ): ImapResult<never> | null {
    if (tag !== command.tag) {
      return this.failClosed({
        kind: 'protocol',
        detail: `Received unexpected tag ${tag}, expected ${command.tag}`,
      });
    }
    if (status === 'OK') return null;
    return {
      ok: false,
      reason: { kind: status === 'NO' ? 'no' : 'bad', text, ...(code !== null && { code }) },
    };
  }
}
