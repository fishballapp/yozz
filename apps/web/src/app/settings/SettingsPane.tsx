import { CaretLeftIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import type { ReactNode } from 'react';
import { keepCompose } from '../../compose/intent';
import { Tooltip } from '../../ui/Tooltip';

export type PaneBack = { readonly label: string; readonly to: '/settings' | '/settings/account' };
const SETTINGS_LIST: PaneBack = { label: 'Settings', to: '/settings' };
export const ACCOUNT_BACK: PaneBack = { label: 'Account', to: '/settings/account' };
const BACK_CLS =
  '-my-2.5 -mr-1 -ml-3.5 hidden size-11 shrink-0 items-center justify-center text-paper-dim transition-colors hover:text-paper lg:flex';
const TITLE_CLS =
  'text-[19px] leading-tight font-medium tracking-[-0.015em] text-paper max-lg:sr-only';

export const SettingsPane = ({
  title,
  subline,
  back = SETTINGS_LIST,
  children,
}: {
  title: ReactNode;
  subline?: ReactNode;
  back?: PaneBack;
  children: ReactNode;
}) => (
  <>
    <header className={cn('flex items-start lg:mb-8', subline === undefined ? 'mb-0' : 'mb-6')}>
      {back.to !== SETTINGS_LIST.to && (
        <Tooltip label={`Back to ${back.label}`}>
          <Link
            to={back.to}
            search={keepCompose}
            aria-label={`Back to ${back.label}`}
            className={BACK_CLS}
          >
            <CaretLeftIcon size={16} />
          </Link>
        </Tooltip>
      )}
      <div className="min-w-0">
        <h2 className={TITLE_CLS}>{title}</h2>
        {subline !== undefined && <p className="text-base text-paper-dim lg:mt-1.5">{subline}</p>}
      </div>
    </header>
    {children}
  </>
);

export const SettingsListRow = ({
  title,
  meta,
  actions,
}: {
  title: ReactNode;
  meta: ReactNode;
  actions: ReactNode;
}) => (
  <li className="flex items-center gap-3 border-b border-rule-soft py-2.5">
    <span className="min-w-0 flex-1">
      <span className="block truncate text-base text-paper">{title}</span>
      <span className="mt-0.5 block font-mono text-2xs text-paper-faint">{meta}</span>
    </span>
    {actions}
  </li>
);
