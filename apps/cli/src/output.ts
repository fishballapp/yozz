import * as Cause from 'effect/Cause';
import * as Console from 'effect/Console';
import * as Context from 'effect/Context';
import * as CliError from 'effect/cli/CliError';
import * as Command from 'effect/cli/Command';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Option from 'effect/Option';
import * as Runtime from 'effect/Runtime';

/** What a failed command's one line on stderr says, under `error`. */
export type Failure = Readonly<{ code: string; message: string; [detail: string]: unknown }>;

const errorLineOf = (failure: Failure) => JSON.stringify({ error: failure });
const prettyJsonOf = (value: unknown) => JSON.stringify(value, null, 2);

/** The document a failed command still prints on stdout: a `UserError` has no field for it. */
const outputsOfErrors = new WeakMap<CliError.UserError, { readonly output: unknown }>();

export const fail = (failure: Failure, { output }: { readonly output?: unknown } = {}) => {
  const error = new CliError.UserError({ cause: failure, userMessage: errorLineOf(failure) });
  if (output !== undefined) outputsOfErrors.set(error, { output });
  return Effect.fail(error);
};

export const printJson = (value: unknown) => Console.log(prettyJsonOf(value));

/** Prints what the command has logged so far, for one that answers and then keeps running. */
export class FlushOutput extends Context.Reference<Effect.Effect<void>>(
  '@yozz.app/cli/FlushOutput',
  {
    defaultValue: () => Effect.void,
  },
) {}

/** The arguments of one `console.log`. */
type LogCall = readonly unknown[];
type CommandOutput = Readonly<{
  stdout: readonly LogCall[];
  failure?: Readonly<{ line: string; error: CliError.CliError }>;
}>;

/** What a finished command prints. What it logged is dropped when it failed, defects included. */
const outputOf = (
  exit: Exit.Exit<unknown, unknown>,
  logCalls: readonly LogCall[],
): CommandOutput => {
  if (Exit.isSuccess(exit)) return { stdout: logCalls };
  const cliError = Option.filter(Cause.findErrorOption(exit.cause), CliError.isCliError);
  if (Option.isNone(cliError)) return { stdout: [] };
  const error = cliError.value;
  if (error._tag === 'UserError') {
    const held = outputsOfErrors.get(error);
    return {
      stdout: held === undefined ? [] : [[prettyJsonOf(held.output)]],
      failure: { line: error.message, error },
    };
  }
  // `--help` ends as a `ShowHelp` with nothing wrong in it.
  if (error._tag === 'ShowHelp' && error.errors.length === 0) return { stdout: logCalls };
  const usageErrors = error._tag === 'ShowHelp' ? error.errors : [error];
  const message = usageErrors.map(usageError => usageError.message).join('; ');
  return { stdout: [], failure: { line: errorLineOf({ code: 'UsageError', message }), error } };
};

/**
 * Runs a command so that success is its one document on stdout and a failure is one line on stderr:
 * what it logs is held until it is known which of the two it was.
 */
export const runCommand =
  <Name extends string, Input, ContextInput, Failure, Requirements>(
    command: Command.Command<Name, Input, ContextInput, Failure, Requirements>,
    { version }: { readonly version: string },
  ) =>
  (args: readonly string[]) =>
    Effect.gen(function* () {
      const console = yield* Console.Console;
      const heldLogCalls: LogCall[] = [];
      const flush = Effect.sync(() => {
        for (const logCall of heldLogCalls.splice(0)) console.log(...logCall);
      });
      const exit = yield* Command.runWith(command, { version, renderErrors: false })(args).pipe(
        Effect.provideService(Console.Console, {
          ...console,
          log: (...logCall) => void heldLogCalls.push(logCall),
        }),
        Effect.provideService(FlushOutput, flush),
        Effect.exit,
      );
      const { stdout, failure } = outputOf(exit, heldLogCalls);
      for (const logCall of stdout) console.log(...logCall);
      if (failure !== undefined) {
        console.error(failure.line);
        // Already printed, so `runMain` sets the exit code and prints nothing.
        Object.assign(failure.error, { [Runtime.errorReported]: false });
      }
      return yield* exit;
    });
