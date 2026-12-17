import { Dialog } from '@base-ui/react/dialog';
import { cn } from 'cn';
import type * as React from 'react';

const BACKDROP =
  'fixed inset-0 z-40 bg-ink/75 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0';
const POPUP =
  'flex w-full flex-col bg-ink-raised outline-none transition-[opacity,translate] duration-150 data-ending-style:translate-y-1 data-ending-style:opacity-0 data-starting-style:translate-y-1 data-starting-style:opacity-0';

type ModalProps = React.ComponentProps<typeof Dialog.Root> & {
  showBackdrop?: boolean;
  viewportClass: string;
  viewportStyle?: React.CSSProperties;
  popupClass: string;
  popupProps?: Omit<React.ComponentProps<typeof Dialog.Popup>, 'className' | 'children'> & {
    'data-docked'?: '';
  };
  children: React.ReactNode;
};

export const Modal = ({
  showBackdrop = true,
  viewportClass,
  viewportStyle,
  popupClass,
  popupProps,
  children,
  ...root
}: ModalProps) => (
  <Dialog.Root {...root}>
    <Dialog.Portal>
      {showBackdrop && <Dialog.Backdrop className={BACKDROP} />}
      <Dialog.Viewport className={viewportClass} style={viewportStyle}>
        <Dialog.Popup {...popupProps} className={cn(POPUP, popupClass)}>
          {children}
        </Dialog.Popup>
      </Dialog.Viewport>
    </Dialog.Portal>
  </Dialog.Root>
);
