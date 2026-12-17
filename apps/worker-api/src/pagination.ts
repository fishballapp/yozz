/** One page from rows read in `id` order with a limit of `pageSize + 1`, the extra row saying more follow. */
export const toPage = <Row extends { readonly id: string }>(
  rows: readonly Row[],
  pageSize: number,
) => {
  const items = rows.slice(0, pageSize);
  return { items, nextCursor: rows.length > pageSize ? (items.at(-1)?.id ?? null) : null };
};
