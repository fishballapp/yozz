import { Dialog } from '@base-ui/react/dialog';
import { CaretLeftIcon, ListIcon, PlusIcon, XIcon } from '@phosphor-icons/react';
import { Link, Navigate, Outlet, useLocation, useMatches, useParams } from '@tanstack/react-router';
import { cn } from 'cn';
import { useEffect, useRef, useState } from 'react';
import { AddressRail } from '../addresses/AddressRail';
import { AgentTools } from '../agent/AgentTools';
import { keepCompose, withCompose } from '../compose/intent';
import { useMail } from '../store/MailProvider';
import { SearchRow } from '../threads/SearchRow';
import { useListing, useSearchFollowsUrl } from '../threads/use-listing';
import { Button, buttonClass } from '../ui/Button';
import { isDemo, useMediaQuery } from '../ui/chrome';
import { RAIL_WIDTH, Resizer, useListWidth, useRailWidth } from '../ui/Resizer';
import { Tooltip } from '../ui/Tooltip';
import { Wordmark } from '../ui/Wordmark';
import { useVault } from '../vault/session';
import { ActivityBar } from './ActivityBar';
import { AddAddress } from './settings/AddAddress';

const SKIP_CLS =
  'sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[70] focus:bg-ink-raised focus:px-3 focus:py-2 focus:text-base focus:text-paper';
const BACKDROP_CLS =
  'fixed inset-0 z-40 bg-ink/70 transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0 lg:hidden';
const DRAWER_CLS =
  'fixed inset-y-0 left-0 z-50 flex w-[min(20rem,85vw)] flex-col outline-none transition-transform duration-150 data-[ending-style]:-translate-x-full data-[starting-style]:-translate-x-full lg:hidden';
const NAV_ICON_CLS = cn(
  buttonClass({ variant: 'ghost', size: 'icon' }),
  'mr-2 ml-1 size-11 shrink-0',
);
const COMPOSE_CLS = cn(buttonClass({ variant: 'primary', size: 'icon' }), 'm-2 shrink-0');
const SEP = <div className="hidden w-px shrink-0 bg-rule-soft lg:block" />;

export const AppShell = () => {
  const { session, isResuming } = useVault();
  if (isResuming && !isDemo()) return <AppShellSkeleton />;
  if (session === null && !isDemo()) return <Navigate to="/login" replace />;
  return <AppShellBody />;
};

const AppShellSkeleton = () => {
  const [railWidth] = useRailWidth();
  const [listWidth] = useListWidth();
  return (
    <div className="flex h-dvh flex-col bg-ink" aria-busy>
      <div className="h-11 shrink-0 border-b border-rule-soft bg-ink-raised lg:hidden" />
      <div className="flex min-h-0 flex-1">
        <aside className="hidden shrink-0 bg-ink-raised lg:block" style={{ width: railWidth }}>
          <div className="px-3 pt-4 pb-3">
            <span className="inline-flex text-paper">
              <Wordmark className="h-3.5 w-auto" />
            </span>
          </div>
        </aside>
        {SEP}
        <div style={{ width: listWidth }} className="min-w-0 flex-1 lg:min-w-80 lg:flex-initial">
          <div className="h-11 border-b border-rule-soft" />
        </div>
        {SEP}
        <div className="hidden min-w-0 flex-1 bg-ink-sunken lg:block lg:min-w-80" />
      </div>
    </div>
  );
};

const AppShellBody = () => {
  const [isRailOpen, setIsRailOpen] = useState(false);
  const [railWidth, setRailWidth, resetRailWidth] = useRailWidth();
  const isWide = useMediaQuery('(min-width: 64rem)');
  const openRailRef = useRef<HTMLButtonElement>(null);
  const { identities, areAddressesLoaded } = useMail();
  const pathname = useLocation({ select: l => l.pathname.replace(/\/$/u, '') });
  const staticTitle = useMatches({
    select: ms => ms.findLast(m => m.staticData.title !== undefined)?.staticData,
  })?.title;
  const listing = useListing();
  const { _splat: openThread, address } = useParams({ strict: false });

  useEffect(() => {
    if (isWide) setIsRailOpen(false);
  }, [isWide]);
  useSearchFollowsUrl();

  const hasNoAddress = areAddressesLoaded && identities.length === 0;
  if (hasNoAddress && (pathname === '/settings' || pathname === '/settings/new')) {
    return <AddAddress isFirst />;
  }

  const openRail = (
    <Button
      ref={openRailRef}
      variant="ghost"
      size="icon"
      className="mr-2 ml-1 size-11 shrink-0"
      onClick={() => setIsRailOpen(true)}
      aria-label="Open navigation"
    >
      <ListIcon size={16} />
    </Button>
  );
  const composeLink = hasNoAddress
    ? { to: '/settings/new' as const, search: keepCompose }
    : { to: '.' as const, search: withCompose('new') };
  const compose = (
    <Tooltip label="Compose">
      <Link {...composeLink} aria-label="Compose" className={COMPOSE_CLS}>
        <PlusIcon size={12} weight="bold" />
      </Link>
    </Tooltip>
  );
  const closeBtn = (
    <Button
      variant="ghost"
      size="icon"
      className="absolute top-px right-1 z-10 size-11"
      aria-label="Close navigation"
    >
      <XIcon size={15} />
    </Button>
  );

  return (
    <div className="flex h-dvh flex-col bg-ink">
      {listing !== undefined && (
        <button
          type="button"
          onClick={() => document.getElementById('mail')?.focus()}
          className={SKIP_CLS}
        >
          Skip to mail
        </button>
      )}
      <ActivityBar />
      {!isWide &&
        (listing === undefined ? (
          <div className="flex shrink-0 items-start border-b border-rule-soft bg-ink-raised">
            {pathname.startsWith('/settings/') ? (
              <Tooltip label="Settings" side="bottom">
                <Link
                  to="/settings"
                  search={keepCompose}
                  aria-label="Back to Settings"
                  className={NAV_ICON_CLS}
                >
                  <CaretLeftIcon size={16} />
                </Link>
              </Tooltip>
            ) : (
              openRail
            )}
            <span className="min-w-0 flex-1 self-center truncate text-[15px] font-medium text-paper">
              {address ?? staticTitle ?? ''}
            </span>
            {compose}
          </div>
        ) : (
          <div className={cn('shrink-0', openThread !== undefined && 'hidden')}>
            <SearchRow listing={listing} leading={openRail} trailing={compose} />
          </div>
        ))}
      <div className="relative flex min-h-0 flex-1">
        <aside className="hidden shrink-0 lg:block" style={{ width: railWidth }}>
          <AddressRail />
        </aside>
        <Resizer
          label="Navigation width"
          width={railWidth}
          min={RAIL_WIDTH.min}
          max={RAIL_WIDTH.max}
          onResize={setRailWidth}
          onReset={resetRailWidth}
        />
        <Outlet />
      </div>
      <AgentTools />
      <Dialog.Root open={isRailOpen} onOpenChange={setIsRailOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className={BACKDROP_CLS} />
          <Dialog.Popup className={DRAWER_CLS} aria-label="Navigation">
            <Dialog.Close render={closeBtn} />
            <AddressRail
              onNavigate={() => setIsRailOpen(false)}
              feedbackReturnFocus={openRailRef}
            />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
};
