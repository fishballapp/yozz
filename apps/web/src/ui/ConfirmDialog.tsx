import { AlertDialog } from '@base-ui/react/alert-dialog';
import { type FormEvent, type ReactElement, type ReactNode, useState } from 'react';
import { Button } from './Button';

type Mode =
  | { trigger: ReactElement; triggerLabel?: string; open?: never; onOpenChange?: never }
  | { open: boolean; onOpenChange: (open: boolean) => void; trigger?: never; triggerLabel?: never };
type Props = Mode & {
  title: string;
  description: string;
  children?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmVariant?: 'danger' | 'primary' | 'ghost';
  isConfirmEnabled?: boolean;
  busyLabel?: string;
  onConfirm?: () => Promise<void>;
};

const C = {
  bg: 'fixed inset-0 z-[70] bg-ink/70 transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0',
  vp: 'fixed inset-0 z-[80] flex items-center justify-center p-4',
  pop: 'w-[min(100%,24rem)] border border-rule bg-ink-raised p-5 outline-none transition-[opacity,translate] duration-150 data-[ending-style]:translate-y-1 data-[ending-style]:opacity-0 data-[starting-style]:translate-y-1 data-[starting-style]:opacity-0',
  title: 'text-[19px] leading-tight font-medium tracking-[-0.015em] text-paper',
  desc: 'mt-3 text-base leading-relaxed text-paper-dim',
};

export const ConfirmDialog = (p: Props) => {
  const [openHere, setOpenHere] = useState(false);
  const [busy, setBusy] = useState(false);
  const setOpen = (next: boolean) => {
    setOpenHere(next);
    p.onOpenChange?.(next);
  };
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || p.isConfirmEnabled === false || !p.onConfirm) return;
    setBusy(true);
    try {
      await p.onConfirm();
      setOpen(false);
    } catch {
    } finally {
      setBusy(false);
    }
  };
  const v = (p.confirmVariant ?? 'danger') === 'danger' ? 'dangerFilled' : p.confirmVariant;
  const trig = p.trigger && (
    <AlertDialog.Trigger
      render={p.trigger}
      {...(p.triggerLabel !== undefined && { children: p.triggerLabel })}
    />
  );
  return (
    <AlertDialog.Root open={p.open ?? openHere} onOpenChange={setOpen}>
      {trig}
      <AlertDialog.Portal>
        <AlertDialog.Backdrop forceRender className={C.bg} />
        <AlertDialog.Viewport className={C.vp}>
          <AlertDialog.Popup className={C.pop}>
            <form onSubmit={onSubmit}>
              <AlertDialog.Title className={C.title}>{p.title}</AlertDialog.Title>
              <AlertDialog.Description className={C.desc}>{p.description}</AlertDialog.Description>
              {p.children}
              <div className="mt-5 flex flex-wrap items-center gap-2">
                <AlertDialog.Close render={<Button variant="secondary" disabled={busy} />}>
                  {p.cancelLabel ?? 'Cancel'}
                </AlertDialog.Close>
                {p.confirmLabel && p.onConfirm && (
                  <Button type="submit" variant={v} disabled={busy || p.isConfirmEnabled === false}>
                    {busy ? (p.busyLabel ?? p.confirmLabel) : p.confirmLabel}
                  </Button>
                )}
              </div>
            </form>
          </AlertDialog.Popup>
        </AlertDialog.Viewport>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
};
