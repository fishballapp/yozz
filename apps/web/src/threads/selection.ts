import { useCallback, useRef, useState } from 'react';

export type Selection = {
  readonly ids: ReadonlySet<string>;
  readonly anchor: string | null;
  readonly isSelecting: boolean;
};
export const NO_SELECTION: Selection = { ids: new Set(), anchor: null, isSelecting: false };

export const check = (
  selection: Selection,
  order: readonly string[],
  id: string,
  isChecked: boolean,
  extend: boolean,
): Selection => {
  const from = extend && selection.anchor !== null ? order.indexOf(selection.anchor) : -1;
  const to = order.indexOf(id);
  const span =
    from === -1 || to === -1 ? [id] : order.slice(Math.min(from, to), Math.max(from, to) + 1);
  const ids = new Set(order.filter(candidate => selection.ids.has(candidate)));
  for (const candidate of span) {
    ids.delete(candidate);
    if (isChecked) ids.add(candidate);
  }
  return { ids, anchor: id, isSelecting: ids.size > 0 && selection.isSelecting };
};

export const toggleAll = (selection: Selection, order: readonly string[]): Selection =>
  order.some(id => selection.ids.has(id))
    ? NO_SELECTION
    : { ids: new Set(order), anchor: null, isSelecting: selection.isSelecting };

export const useSelection = (order: readonly string[], scope: string) => {
  const [state, setState] = useState({ scope, selection: NO_SELECTION });
  if (state.scope !== scope) setState({ scope, selection: NO_SELECTION });
  const latestRef = useRef({ order, scope });
  latestRef.current = { order, scope };
  const update = useCallback(
    (next: (current: Selection, currentOrder: readonly string[]) => Selection) => {
      const { order: currentOrder, scope: currentScope } = latestRef.current;
      setState(prev => ({
        scope: currentScope,
        selection: next(prev.scope === currentScope ? prev.selection : NO_SELECTION, currentOrder),
      }));
    },
    [],
  );
  const selection = state.scope === scope ? state.selection : NO_SELECTION;
  const checkedIds = order.filter(id => selection.ids.has(id));
  return {
    checkedIds,
    isChecked: (id: string) => selection.ids.has(id),
    isAllChecked: checkedIds.length > 0 && checkedIds.length === order.length,
    isSelecting: selection.isSelecting || checkedIds.length > 0,
    check: useCallback(
      (id: string, isChecked: boolean, extend: boolean) =>
        update((current, currentOrder) => check(current, currentOrder, id, isChecked, extend)),
      [update],
    ),
    toggleAll: useCallback(() => update(toggleAll), [update]),
    setSelecting: useCallback(
      (isSelecting: boolean) => update(() => ({ ...NO_SELECTION, isSelecting })),
      [update],
    ),
    clear: useCallback(() => update(() => NO_SELECTION), [update]),
  };
};
