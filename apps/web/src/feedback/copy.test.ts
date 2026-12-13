import {
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  type UploadAttachmentFailure,
} from '@internal/feedback';
import { describe, expect, it } from 'vitest';
import * as copy from './copy';
import {
  describeMessageLength,
  discardQuestionOf,
  displayFilename,
  formatRetryAfter,
  isRetryableUpload,
  kindTagOf,
  messageMilestone,
  planSelection,
  rateLimitedAlert,
  uploadStoppedSummary,
} from './copy';

const MB = 1024 * 1024;

const file = (name: string, size: number, type = 'image/png') => ({ name, size, type });

describe('formatRetryAfter', () => {
  it.each([
    [undefined, undefined],
    [59, undefined],
    [60, '1 minute'],
    [61, '2 minutes'],
    [59 * 60, '59 minutes'],
    [59 * 60 + 1, 'about 1 hour'],
    [60 * 60 + 1, 'about 2 hours'],
  ])('reads %s seconds as %s, rounding up', (seconds, expected) => {
    expect(formatRetryAfter(seconds)).toBe(expected);
  });
});

describe('displayFilename', () => {
  // A right-to-left override can make `photo‮gnp.exe` read as `photoexe.png`.
  it('strips bidi controls and control characters, and keeps an emoji sequence whole', () => {
    expect(displayFilename('photo‮gnp.exe')).toBe('photognp.exe');
    expect(displayFilename('a⁦b‏c\u0007d.txt')).toBe('abcd.txt');
    expect(displayFilename('family 👨‍👩‍👧.png')).toBe('family 👨‍👩‍👧.png');
  });
});

describe('kindTagOf', () => {
  it('tags by type, and by extension where the OS names no type', () => {
    expect(kindTagOf({ name: 'a.png', type: 'image/png' })).toBe('IMG');
    expect(kindTagOf({ name: 'a.heic', type: '' })).toBe('IMG');
    expect(kindTagOf({ name: 'clip.mov', type: '' })).toBe('VID');
    expect(kindTagOf({ name: 'r.pdf', type: 'application/pdf' })).toBe('PDF');
    expect(kindTagOf({ name: 'console.log', type: '' })).toBe('TXT');
  });
});

describe('the message counter', () => {
  it('stays silent below 3,600, counts down to the limit, then counts over it', () => {
    expect(
      [3599, 3600, 3999, 4000, 4001, 10_000].map(length => describeMessageLength(length).kind),
    ).toEqual(['quiet', 'remaining', 'remaining', 'remaining', 'over', 'over']);
  });

  it('changes band only at 400, 100, 0 and over, so a screen reader is not told every keystroke', () => {
    expect(
      [3599, 3600, 3899, 3900, 3999, 4000, 4001].map(length => messageMilestone(length)),
    ).toEqual(['none', '400', '400', '100', '100', '0', 'over']);
  });
});

describe('planSelection', () => {
  it('accepts what fits and gives one error per refusal reason', () => {
    const { accepted, errors } = planSelection({
      files: [
        file('ok.png', 10),
        file('evil.exe', 10, 'application/x-msdownload'),
        file('empty.png', 0),
        file('huge.mov', MAX_ATTACHMENT_BYTES + 1, 'video/quicktime'),
      ],
      attachedCount: 0,
      attachedBytes: 0,
    });
    expect(accepted.map(({ name }) => name)).toEqual(['ok.png']);
    expect(errors).toHaveLength(3);
  });

  it('keeps only the files that fit the slots left, and errors once whether any slot is left or not', () => {
    const pick = [file('a.png', 1), file('b.png', 1), file('c.png', 1)];
    const twoSlotsLeft = planSelection({ files: pick, attachedCount: 8, attachedBytes: 8 });
    expect(twoSlotsLeft.accepted.map(({ name }) => name)).toEqual(['a.png', 'b.png']);
    expect(twoSlotsLeft.errors).toHaveLength(1);

    const noSlotLeft = planSelection({ files: pick, attachedCount: 10, attachedBytes: 10 });
    expect(noSlotLeft.accepted).toEqual([]);
    expect(noSlotLeft.errors).toHaveLength(1);
  });

  it('refuses what goes over the 100 MB total, for one file, a batch, and a total already full', () => {
    const nearlyFull = MAX_TOTAL_ATTACHMENT_BYTES - 10 * MB;
    const oneBigFile = planSelection({
      files: [file('big.png', 20 * MB)],
      attachedCount: 5,
      attachedBytes: nearlyFull,
    });
    const bigBatch = planSelection({
      files: [file('a.png', 20 * MB), file('b.png', 20 * MB)],
      attachedCount: 5,
      attachedBytes: nearlyFull,
    });
    const alreadyFull = planSelection({
      files: [file('a.png', MB), file('b.png', MB)],
      attachedCount: 4,
      attachedBytes: MAX_TOTAL_ATTACHMENT_BYTES,
    });
    for (const { accepted, errors } of [oneBigFile, bigBatch, alreadyFull]) {
      expect(accepted).toEqual([]);
      expect(errors).toHaveLength(1);
    }
  });
});

describe('upload failures', () => {
  const failures: Record<UploadAttachmentFailure['kind'], UploadAttachmentFailure> = {
    network: { kind: 'network' },
    server: { kind: 'server' },
    rate_limited: { kind: 'rate_limited', retryAfterSeconds: 120 },
    unsupported: { kind: 'unsupported' },
    too_large: { kind: 'too_large' },
  };

  // The same bytes cannot succeed after a type or size refusal; offering Retry would be a lie.
  it('offers Retry only where retrying can work', () => {
    expect(
      Object.values(failures)
        .filter(isRetryableUpload)
        .map(({ kind }) => kind),
    ).toEqual(['network', 'server', 'rate_limited']);
  });
});

describe('discardQuestionOf', () => {
  const base = { hasMessage: true, fileCount: 0, uploadedCount: 0, isClean: false } as const;

  it('closes without asking when nothing would be lost', () => {
    expect(discardQuestionOf({ ...base, phase: 'editing', isClean: true })).toBeUndefined();
    expect(discardQuestionOf({ ...base, phase: 'sent' })).toBeUndefined();
  });

  it('discloses the 2-hour expiry and unsent note when multiple uploaded files would be abandoned', () => {
    const question = discardQuestionOf({
      ...base,
      phase: 'editing',
      uploadedCount: 2,
      fileCount: 2,
    });
    expect(question?.description).toContain("won't be sent");
    expect(question?.description).toContain('2 hours');
  });
});

describe('the dialog’s voice', () => {
  /** Every sentence the module can say, from its constants and its builders across their branches. */
  const everySentence = (): readonly string[] => {
    const constants = Object.values(copy).flatMap(value =>
      typeof value === 'string' ? [value] : [],
    );
    const statuses = (['editing', 'uploading', 'sending', 'frozen'] as const).flatMap(phase =>
      [0, 1, 2].flatMap(uploadedCount => {
        const question = discardQuestionOf({
          phase,
          hasMessage: uploadedCount !== 1,
          fileCount: uploadedCount,
          uploadedCount,
          isClean: false,
        });
        return question === undefined ? [] : Object.values(question);
      }),
    );
    const failures: UploadAttachmentFailure[] = [
      { kind: 'network' },
      { kind: 'server' },
      { kind: 'unsupported' },
      { kind: 'too_large' },
      { kind: 'rate_limited', retryAfterSeconds: undefined },
      { kind: 'rate_limited', retryAfterSeconds: 7200 },
    ];
    return [
      ...constants,
      ...Object.values(copy.AMBIGUOUS_REASON),
      ...statuses,
      ...failures.flatMap(failure => [
        copy.uploadFailureLine({ name: 'a.png', size: 30 * MB, failure }),
        ...[0, 1, 3].map(uploadedCount =>
          uploadStoppedSummary({ name: 'a.png', failure, uploadedCount }),
        ),
      ]),
      ...[0, 1, 2].flatMap(fileCount =>
        [false, true].flatMap(isDiagnosticOnly => {
          const kept = { fileCount, isDiagnosticOnly };
          return [
            copy.conflictAlert(kept),
            copy.invalidAlert(kept),
            copy.keptClause(kept),
            rateLimitedAlert({ retryAfterSeconds: 90, kept }),
            copy.notFoundAlert(kept),
          ];
        }),
      ),
      ...[false, true].flatMap(hasDiagnostic => [
        copy.whatsSentExclusions(hasDiagnostic),
        copy.whatsSentStorage(hasDiagnostic),
        copy.technicalDetailsToggleLabel(hasDiagnostic),
        copy.messageEmpty(hasDiagnostic),
      ]),
    ];
  };

  it('uses no exclamation marks and no em dashes', () => {
    for (const sentence of everySentence()) {
      expect(sentence).not.toContain('!');
      expect(sentence).not.toContain('—');
    }
  });
});
