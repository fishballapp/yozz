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
  notFoundAlert,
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
  it('stays silent below 3,600, counts down to the limit, then says how far over', () => {
    expect(describeMessageLength(3599)).toEqual({ kind: 'quiet' });
    expect(describeMessageLength(3600)).toEqual({ kind: 'remaining', text: '400 characters left' });
    expect(describeMessageLength(3999)).toEqual({ kind: 'remaining', text: '1 character left' });
    expect(describeMessageLength(4000)).toEqual({ kind: 'remaining', text: '0 characters left' });
    expect(describeMessageLength(4001)).toEqual({
      kind: 'over',
      text: 'Shorten by 1 character to stay within 4,000.',
    });
    expect(describeMessageLength(10_000)).toEqual({
      kind: 'over',
      text: 'Shorten by 6,000 characters to stay within 4,000.',
    });
  });

  it('changes band only at 400, 100, 0 and over, so a screen reader is not told every keystroke', () => {
    expect(
      [3599, 3600, 3899, 3900, 3999, 4000, 4001].map(length => messageMilestone(length)),
    ).toEqual(['none', '400', '400', '100', '100', '0', 'over']);
  });
});

describe('planSelection', () => {
  it('accepts what fits and words every refusal in the order a person can act on', () => {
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
    expect(errors).toEqual([
      "evil.exe isn't a supported file type. Use PNG, JPEG, WebP, HEIC, GIF, MP4, MOV, WebM, PDF, .txt, or .log.",
      "empty.png is empty and wasn't added.",
      'huge.mov is over 25 MB (25 MB). Choose a smaller file.',
    ]);
  });

  it('counts the slots left, and says whether any are', () => {
    const pick = [file('a.png', 1), file('b.png', 1), file('c.png', 1)];
    expect(planSelection({ files: pick, attachedCount: 8, attachedBytes: 8 }).errors).toEqual([
      "You can attach up to 10 files. 1 file wasn't added.",
    ]);
    expect(planSelection({ files: pick, attachedCount: 10, attachedBytes: 10 }).errors).toEqual([
      'You can attach up to 10 files. Remove one to add another.',
    ]);
  });

  it('words the 100 MB total for one file, a batch, and a total already full', () => {
    const nearlyFull = MAX_TOTAL_ATTACHMENT_BYTES - 10 * MB;
    expect(
      planSelection({
        files: [file('big.png', 20 * MB)],
        attachedCount: 5,
        attachedBytes: nearlyFull,
      }).errors,
    ).toEqual([
      'big.png goes over the 100 MB total (10 MB left). Remove a file or choose a smaller one.',
    ]);
    expect(
      planSelection({
        files: [file('a.png', 20 * MB), file('b.png', 20 * MB)],
        attachedCount: 5,
        attachedBytes: nearlyFull,
      }).errors,
    ).toEqual([
      "2 files weren't added: they go over the 100 MB total (10 MB left). Remove a file or add fewer at once.",
    ]);
    expect(
      planSelection({
        files: [file('a.png', MB), file('b.png', MB)],
        attachedCount: 4,
        attachedBytes: MAX_TOTAL_ATTACHMENT_BYTES,
      }).errors,
    ).toEqual(["2 files weren't added: the 100 MB total is full. Remove a file first."]);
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

  it('says how many uploaded files survive a stop, and points at email only when the service failed', () => {
    expect(
      uploadStoppedSummary({ name: 'b.png', failure: failures.network, uploadedCount: 2 }),
    ).toBe(
      'Stopped uploading at b.png. 2 uploaded files are still ready. Press Send feedback to resume, or remove the failed file. Or email yo@fishball.app.',
    );
    expect(
      uploadStoppedSummary({ name: 'b.png', failure: failures.rate_limited, uploadedCount: 0 }),
    ).toBe('Stopped uploading at b.png. Press Send feedback to try again, or remove the file.');
    expect(
      uploadStoppedSummary({ name: 'b.png', failure: failures.too_large, uploadedCount: 1 }),
    ).toBe(
      "Couldn't upload b.png. Remove it, then press Send feedback to continue. 1 uploaded file is still ready.",
    );
  });
});

describe('submit refusals', () => {
  // The service's own 404 names the app's slug, which means nothing to the person.
  it('never repeats the service’s not-found message', () => {
    const notFound = notFoundAlert({ fileCount: 0, isDiagnosticOnly: false });
    expect(notFound).not.toContain('registered');
    expect(notFound).toContain('yo@fishball.app');
  });
});

describe('discardQuestionOf', () => {
  const base = { hasMessage: true, fileCount: 0, uploadedCount: 0, isClean: false } as const;

  it('closes without asking when nothing would be lost', () => {
    expect(discardQuestionOf({ ...base, phase: 'editing', isClean: true })).toBeUndefined();
    expect(discardQuestionOf({ ...base, phase: 'sent' })).toBeUndefined();
  });

  // Each state loses something different; the question must not misstate what landed.
  it('asks the question each state honestly needs', () => {
    expect(discardQuestionOf({ ...base, phase: 'editing' })).toMatchObject({
      title: 'Discard feedback?',
      description: "Your message won't be sent or saved.",
      confirmLabel: 'Discard feedback',
    });
    expect(
      discardQuestionOf({ ...base, phase: 'editing', uploadedCount: 2, fileCount: 2 }),
    ).toMatchObject({
      description:
        "Your note won't be sent. Files already uploaded aren't attached to a note and expire after 2 hours.",
    });
    expect(
      discardQuestionOf({ ...base, phase: 'uploading', uploadedCount: 1, fileCount: 2 }),
    ).toMatchObject({
      title: 'Stop uploading?',
      confirmLabel: 'Stop and discard',
    });
    expect(discardQuestionOf({ ...base, phase: 'sending' })).toMatchObject({
      title: 'Close while sending?',
      confirmLabel: 'Close anyway',
    });
    expect(discardQuestionOf({ ...base, phase: 'frozen' })).toMatchObject({
      title: 'Close without confirming?',
      confirmLabel: 'Close and clear',
    });
    expect(discardQuestionOf({ ...base, phase: 'editing', hasMessage: false })).toMatchObject({
      description: "Your changes won't be saved.",
    });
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
