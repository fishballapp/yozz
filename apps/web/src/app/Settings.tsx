import { CaretRightIcon, PlusIcon } from '@phosphor-icons/react';
import { Link, Outlet, useLocation, useParams } from '@tanstack/react-router';
import { type AddressRecord, isInbound } from '@yozz.app/mail/addresses/record';
import { cn } from 'cn';
import type { ReactNode } from 'react';
import { keepCompose } from '../compose/intent';
import { useFeedback } from '../feedback/FeedbackProvider';
import { useMail } from '../store/MailProvider';
import { SendOnlyTag } from '../ui/SendOnlyTag';

const parentOf = (host: string) => {
  const rest = host.slice(host.indexOf('.') + 1);
  return rest.includes('.') ? rest : host;
};

export const hostsOf = (record: AddressRecord): readonly string[] => {
  if (!isInbound(record)) return [record.smtp.host];
  const [imap, smtp] = [record.imap.host.toLowerCase(), record.smtp.host.toLowerCase()];
  if (imap === smtp) return [imap];
  return parentOf(imap) === parentOf(smtp) ? [parentOf(imap)] : [imap, smtp];
};

export const byRole = (a: AddressRecord, b: AddressRecord): number =>
  Number(isInbound(b)) - Number(isInbound(a));

const ROW_BASE =
  'relative grid min-h-11 grid-cols-[minmax(0,1fr)_auto_1rem] items-center gap-x-3 py-2.5 pr-3 pl-5 transition-colors lg:grid-cols-[minmax(0,1fr)_auto] lg:py-2';
const NAV_BASE =
  'min-w-0 flex-col overflow-y-auto border-rule-soft bg-ink lg:flex lg:w-72 lg:flex-none lg:border-r';
const H1_CLS =
  'px-5 pt-8 pb-6 text-[19px] leading-tight font-medium tracking-[-0.015em] text-paper max-lg:sr-only';
const FEEDBACK_CLS =
  'min-h-11 w-full py-2.5 pr-3 pl-5 text-left text-base text-paper-dim transition-colors hover:bg-ink-hover/60 hover:text-paper lg:py-2';

type NavProps = { isActive: boolean; children: ReactNode; trailing?: ReactNode } & (
  | { to: '/settings/a/$address'; params: { address: string } }
  | { to: '/settings/new' | '/settings/account' | '/settings/images'; params?: never }
);

const NavRow = ({ isActive, children, trailing = <span />, ...link }: NavProps) => (
  <li>
    <Link
      {...link}
      search={keepCompose}
      aria-current={isActive ? 'page' : undefined}
      className={cn(
        ROW_BASE,
        isActive ? 'bg-ink-hover text-paper' : 'text-paper-dim hover:bg-ink-hover/60',
      )}
    >
      {isActive && <span className="absolute inset-y-0 left-0 w-0.5 bg-signal" />}
      {children}
      {trailing}
      <CaretRightIcon size={12} className="text-paper-faint lg:hidden" />
    </Link>
  </li>
);

export const Settings = () => {
  const { identities } = useMail();
  const { pathname } = useLocation();
  const { address: selected } = useParams({ strict: false });
  const { isEnabled: isFeedbackEnabled, openFeedback } = useFeedback();
  const isPaneOpen = pathname !== '/settings';

  return (
    <main className="flex min-w-0 flex-1">
      <nav aria-label="Settings" className={cn(NAV_BASE, isPaneOpen ? 'hidden' : 'flex flex-1')}>
        <h1 className={H1_CLS}>Settings</h1>
        <h2 className="label-rule px-5 pt-6 pb-2 lg:pt-0">Addresses</h2>
        <ul className="border-t border-rule-soft">
          {identities.toSorted(byRole).map(record => (
            <NavRow
              key={record.address}
              to="/settings/a/$address"
              params={{ address: record.address }}
              isActive={record.address === selected}
              trailing={isInbound(record) ? undefined : <SendOnlyTag />}
            >
              <span className="min-w-0">
                <span className="block truncate text-base">{record.address}</span>
                {hostsOf(record).map(host => (
                  <span
                    key={host}
                    className="mt-0.5 block truncate font-mono text-2xs text-paper-faint"
                  >
                    {host}
                  </span>
                ))}
              </span>
            </NavRow>
          ))}
          <NavRow to="/settings/new" isActive={pathname === '/settings/new'}>
            <span className="flex items-center gap-2 text-base">
              <PlusIcon size={13} className="text-paper-faint" />
              Add an address
            </span>
          </NavRow>
        </ul>
        <h2 className="label-rule px-5 pt-8 pb-2">Reading</h2>
        <ul className="border-t border-rule-soft">
          <NavRow to="/settings/images" isActive={pathname === '/settings/images'}>
            <span className="block min-w-0 truncate text-base">Remote images</span>
          </NavRow>
        </ul>
        <h2 className="label-rule px-5 pt-8 pb-2">Account</h2>
        <ul className={cn('border-t border-rule-soft', !isFeedbackEnabled && 'pb-8')}>
          <NavRow to="/settings/account" isActive={pathname.startsWith('/settings/account')}>
            <span className="block min-w-0 truncate text-base">Account</span>
          </NavRow>
        </ul>
        {isFeedbackEnabled && (
          <div className="border-t border-rule-soft pb-8">
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={() => openFeedback()}
              className={FEEDBACK_CLS}
            >
              Send feedback
            </button>
          </div>
        )}
      </nav>
      <section
        className={cn(
          'min-w-0 flex-1 overflow-y-auto bg-ink-sunken',
          isPaneOpen ? 'block' : 'hidden lg:block',
        )}
      >
        <div className="max-w-2xl px-5 py-8 sm:px-8 lg:px-10">
          <Outlet />
        </div>
      </section>
    </main>
  );
};
