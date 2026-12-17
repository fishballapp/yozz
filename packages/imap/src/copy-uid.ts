import type { ImapTagged, ImapUntagged } from './response.ts';

type UidRange = readonly [first: number, last: number];
/** RFC 4315 §3: where a COPY or a MOVE put each message, as two sets read in step. */
export type CopyUid = {
  readonly uidValidity: number;
  readonly source: readonly UidRange[];
  readonly target: readonly UidRange[];
};

const MAX_UID = 4_294_967_295;

const uidOf = (text: string): number | null => {
  if (!/^[1-9][0-9]*$/.test(text)) return null;
  const uid = Number(text);
  return uid <= MAX_UID ? uid : null;
};

const uidRangesOf = (text: string): readonly UidRange[] | null => {
  const ranges: UidRange[] = [];
  for (const part of text.split(',')) {
    const bounds = part.split(':').map(uidOf);
    const [first, last] = bounds;
    if (first === null || first === undefined || bounds.length > 2 || last === null) return null;
    const end = last ?? first;
    ranges.push([Math.min(first, end), Math.max(first, end)]);
  }
  return ranges;
};

const rangeSize = (ranges: readonly UidRange[]): number =>
  ranges.reduce((size, [first, last]) => size + last - first + 1, 0);

const copyUidOfArgs = ([
  uidValidityText,
  sourceText,
  targetText,
]: readonly string[]): CopyUid | null => {
  const uidValidity = uidValidityText === undefined ? null : uidOf(uidValidityText);
  const source = sourceText === undefined ? null : uidRangesOf(sourceText);
  const target = targetText === undefined ? null : uidRangesOf(targetText);
  if (uidValidity === null || source === null || target === null) return null;
  return rangeSize(source) === rangeSize(target) ? { uidValidity, source, target } : null;
};

/** Every COPYUID a command was answered with, untagged or on its completion, as one. */
export const copyUidOf = (
  untagged: readonly ImapUntagged[],
  tagged: ImapTagged,
): CopyUid | null => {
  const codes = [
    ...untagged.map(response => (response.kind === 'status' ? response.code : null)),
    tagged.code,
  ];
  const answers = codes.flatMap(code => {
    const answer =
      code?.kind === 'other' && code.code === 'COPYUID' ? copyUidOfArgs(code.args) : null;
    return answer === null ? [] : [answer];
  });
  const [first] = answers;
  if (first === undefined || answers.some(answer => answer.uidValidity !== first.uidValidity)) {
    return null;
  }
  return {
    uidValidity: first.uidValidity,
    source: answers.flatMap(answer => answer.source),
    target: answers.flatMap(answer => answer.target),
  };
};

const positionOf = (ranges: readonly UidRange[], uid: number): number | null => {
  let position = 0;
  for (const [first, last] of ranges) {
    if (uid >= first && uid <= last) return position + uid - first;
    position += last - first + 1;
  }
  return null;
};

const uidAt = (ranges: readonly UidRange[], position: number): number | null => {
  let remaining = position;
  for (const [first, last] of ranges) {
    const size = last - first + 1;
    if (remaining < size) return first + remaining;
    remaining -= size;
  }
  return null;
};

export const copiedUid = ({ source, target }: CopyUid, uid: number): number | null => {
  const position = positionOf(source, uid);
  return position === null ? null : uidAt(target, position);
};
