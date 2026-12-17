import { Toast } from '@base-ui/react/toast';
import { XIcon } from '@phosphor-icons/react';
import { cn } from 'cn';
import { Button } from './Button';

type ToastData = { readonly detail?: string };
const C = {
  vp: 'fixed inset-x-3 bottom-3 z-[60] flex flex-col items-end gap-1.5 lg:left-auto lg:w-84',
  root: 'w-full max-w-full border border-rule bg-ink-raised transition-[opacity,translate] duration-200 ease-out data-ending-style:translate-y-1 data-ending-style:opacity-0 data-starting-style:translate-y-2 data-starting-style:opacity-0 lg:w-fit',
  inlineBtn: <Button variant="ghost" size="sm" className="h-11 text-paper lg:h-7" />,
  closeBtn: (
    <Button variant="ghost" size="icon" className="size-11 lg:size-7" aria-label="Dismiss" />
  ),
};

export const toast = Toast.createToastManager<ToastData>();
export const reportProblem = (title: string, description: string) => {
  toast.add({ title, description, timeout: 0, priority: 'high' });
};
export const reportDone = (
  title: string,
  action: { label: string; onAction: () => void },
  detail?: string,
) => {
  const id = toast.add({
    title,
    ...(detail !== undefined && { data: { detail } }),
    timeout: 10_000,
    actionProps: {
      children: action.label,
      onClick: () => {
        toast.close(id);
        action.onAction();
      },
    },
  });
};

export const Toasts = () => (
  <Toast.Provider toastManager={toast}>
    <Toast.Portal>
      <Toast.Viewport className={C.vp}>
        <ToastList />
      </Toast.Viewport>
    </Toast.Portal>
  </Toast.Provider>
);

const ToastList = () =>
  Toast.useToastManager<ToastData>().toasts.map(item => {
    const hasAction = item.actionProps !== undefined;
    const hasBody = item.description !== undefined;
    const isInline = hasAction && !hasBody;
    const isSticky = item.timeout === 0;
    const head = cn(
      'flex h-11 shrink-0 items-center gap-4 lg:h-7',
      isSticky || isInline ? 'pr-1 pl-3' : 'px-3',
      hasBody && 'border-b border-rule-soft',
    );
    return (
      <Toast.Root key={item.id} toast={item} className={C.root}>
        <Toast.Content className="flex flex-col">
          <div className={head}>
            <Toast.Title className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className="label-rule truncate text-paper">{item.title}</span>
              {item.data?.detail !== undefined && (
                <span dir="auto" className="min-w-0 flex-1 truncate text-base text-paper-dim">
                  {item.data.detail}
                </span>
              )}
            </Toast.Title>
            {isInline && <Toast.Action render={C.inlineBtn} />}
            {isSticky && (
              <Toast.Close render={C.closeBtn}>
                <XIcon size={13} />
              </Toast.Close>
            )}
          </div>
          <Toast.Description className="px-3 py-2 text-base text-paper-dim empty:hidden" />
          {hasAction && !isInline && (
            <div className="flex justify-end px-3 pb-2.5">
              <Toast.Action render={<Button variant="secondary" size="sm" />} />
            </div>
          )}
        </Toast.Content>
      </Toast.Root>
    );
  });
