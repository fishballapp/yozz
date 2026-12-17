import * as Flag from 'effect/cli/Flag';
import * as Effect from 'effect/Effect';

// What the command descriptors (`*/commands.ts`) share. They load on every start, `--help`
// included, so they import only flags and text, and reach what a command does through `lazily`.

/** A command's handler, its implementation imported the first time the command runs. */
export const lazily =
  <Implementation, Args, Success, Failure, Requirements>(
    load: () => Promise<Implementation>,
    run: (
      implementation: Implementation,
      args: Args,
    ) => Effect.Effect<Success, Failure, Requirements>,
  ) =>
  (args: Args) =>
    Effect.flatMap(Effect.promise(load), implementation => run(implementation, args));

export const optionalString = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

/** A flag that is off unless given. */
export const switchFlag = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false));
