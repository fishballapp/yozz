import type { RevisionMarks } from '@yozz.app/vault';
import type * as SecureRandom from 'effect/crypto/SecureRandom';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { usage, vaultUnreadable } from '../errors.ts';
import { writePrivateFile } from '../files.ts';

/** The highest revision seen of each record, by the record's blind id. */
const MarksJson = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
);

export const fileRevisionMarks = Effect.fn('vault.fileRevisionMarks')(function* (
  stateDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const marksFile = path.join(stateDirectory, 'revision-marks.json');
  const readMarks = fs.readFileString(marksFile).pipe(
    Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed('{}')),
    Effect.flatMap(Schema.decodeUnknownEffect(MarksJson)),
    Effect.mapError(() =>
      vaultUnreadable(
        `The revision marks are unreadable (delete them to trust the server's records again): ${marksFile}`,
      ),
    ),
  );
  // Read once now, so unreadable marks fail the command before any record is opened.
  yield* readMarks;

  const raise = Effect.fnUntraced(function* (recordId: string, revision: number) {
    const marks = yield* readMarks;
    const raised = { ...marks, [recordId]: Math.max(marks[recordId] ?? revision, revision) };
    const marksJson = yield* Schema.encodeEffect(MarksJson)(raised).pipe(Effect.orDie);
    yield* writePrivateFile(marksFile, marksJson);
  });
  const writeLock = yield* Semaphore.make(1);
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  >();
  const runPromise = Effect.runPromiseWith(services);
  return {
    highWaterMark: recordId => runPromise(Effect.map(readMarks, marks => marks[recordId])),
    raiseTo: (recordId, revision) =>
      runPromise(
        raise(recordId, revision).pipe(
          Effect.mapError(({ message }) =>
            usage(`The revision marks can't be stored at ${stateDirectory}: ${message}`),
          ),
          Semaphore.withPermit(writeLock),
        ),
      ),
  } satisfies RevisionMarks;
});
