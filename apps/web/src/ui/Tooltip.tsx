import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip';
import type { ReactElement, ReactNode } from 'react';

const DELAY_MS = 400;
const POPUP_CLS =
  'border border-rule bg-ink-hover px-2 py-1 text-2xs text-paper transition-opacity duration-100 data-ending-style:opacity-0 data-starting-style:opacity-0';

export const TooltipProvider = ({ children }: { children: ReactNode }) => (
  <BaseTooltip.Provider delay={DELAY_MS}>{children}</BaseTooltip.Provider>
);

type TooltipProps = {
  label: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  children: ReactElement<Record<string, unknown>>;
};

export const Tooltip = ({ label, side = 'bottom', children }: TooltipProps) => (
  <BaseTooltip.Root
    onOpenChange={(_, d) => {
      if (d.reason === 'escape-key') d.allowPropagation();
    }}
  >
    <BaseTooltip.Trigger delay={DELAY_MS} render={children} />
    <BaseTooltip.Portal>
      <BaseTooltip.Positioner side={side} sideOffset={6} className="z-[70]">
        <BaseTooltip.Popup className={POPUP_CLS}>{label}</BaseTooltip.Popup>
      </BaseTooltip.Positioner>
    </BaseTooltip.Portal>
  </BaseTooltip.Root>
);
