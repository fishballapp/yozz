export const MAX_UID_SET_LENGTH = 4096;

/** Uids as RFC 9051 sequence sets (`3:5,9`), split so no set exceeds `maxLength`. */
export const uidSets = (
  uids: Iterable<number>,
  maxLength: number = MAX_UID_SET_LENGTH,
): readonly string[] => {
  const ranges: [number, number][] = [];
  for (const uid of [...new Set(uids)].toSorted((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last !== undefined && uid === last[1] + 1) {
      last[1] = uid;
    } else {
      ranges.push([uid, uid]);
    }
  }
  const sets: string[] = [];
  let current = '';
  for (const [first, last] of ranges) {
    const range = first === last ? String(first) : `${first}:${last}`;
    if (current !== '' && current.length + 1 + range.length > maxLength) {
      sets.push(current);
      current = '';
    }
    current = current === '' ? range : `${current},${range}`;
  }
  return current === '' ? sets : [...sets, current];
};
