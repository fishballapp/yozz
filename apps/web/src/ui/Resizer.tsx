// biome-ignore-all lint/a11y/useSemanticElements: ARIA window-splitter widget; `<hr>` cannot hold a grab zone or range value.

import { cn } from 'cn';
import { useRef, useState } from 'react';
import { useMediaQuery, usePaneWidth } from './chrome';

export const RAIL_WIDTH = { min: 176, max: 320, base: 224 };
export const LIST_WIDTH = { min: 320, max: 2048, wide: 608, base: 432 };

export const useRailWidth = () =>
  usePaneWidth('yozz:rail-width', RAIL_WIDTH.base, RAIL_WIDTH.min, RAIL_WIDTH.max);
export const useListWidth = () =>
  usePaneWidth(
    'yozz:list-width',
    useMediaQuery('(min-width: 80rem)') ? LIST_WIDTH.wide : LIST_WIDTH.base,
    LIST_WIDTH.min,
    LIST_WIDTH.max,
  );

const BASE =
  'relative z-20 hidden w-px shrink-0 cursor-col-resize touch-none outline-none transition-colors lg:block';

export const Resizer = (p: {
  label: string;
  width: number;
  min: number;
  max: number;
  onResize: (w: number) => void;
  onReset: () => void;
}) => {
  const [isDragging, setIsDragging] = useState(false);
  const start = useRef({ x: 0, width: 0 });
  const clamp = (v: number) => Math.min(p.max, Math.max(p.min, Math.round(v)));
  const measure = (el: HTMLElement) =>
    el.previousElementSibling instanceof HTMLElement
      ? el.previousElementSibling.getBoundingClientRect().width
      : p.width;

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={p.label}
      aria-valuenow={Math.round(p.width)}
      aria-valuemin={p.min}
      aria-valuemax={p.max}
      tabIndex={0}
      onPointerDown={e => {
        if (e.button !== 0 || !e.isPrimary) return;
        e.preventDefault();
        e.currentTarget.focus();
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, width: measure(e.currentTarget) };
        setIsDragging(true);
      }}
      onPointerMove={e => {
        if (isDragging) p.onResize(clamp(start.current.width + e.clientX - start.current.x));
      }}
      onLostPointerCapture={() => setIsDragging(false)}
      onDoubleClick={p.onReset}
      onKeyDown={e => {
        const step = e.shiftKey ? 64 : 16;
        const from = measure(e.currentTarget);
        const map: Record<string, number> = {
          ArrowLeft: clamp(from - step),
          ArrowRight: clamp(from + step),
          Home: p.min,
          End: p.max,
        };
        const next = map[e.key];
        if (next === undefined) return;
        p.onResize(next);
        e.preventDefault();
      }}
      className={cn(
        BASE,
        isDragging ? 'bg-paper' : 'bg-rule-soft hover:bg-paper-faint focus-visible:bg-signal',
      )}
    >
      <span aria-hidden className="absolute inset-y-0 left-0 w-2.25" />
    </div>
  );
};
