import { ImageIcon } from '@phosphor-icons/react';
import { buildMailFrame } from '@yozz.app/mail/threads/html';
import type { SenderCheck } from '@yozz.app/mail/threads/thread';
import * as React from 'react';
import { z } from 'zod';
import { ActionBtn } from '../ui/ActionButtons';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { useChromePref } from '../ui/chrome';
import { reportProblem } from '../ui/Toast';
import { vaultErrorMessage } from '../vault/screen-policy';
import { cachedFrameOf } from './frame-cache';
import { isLoadedByTrust } from './remote-images';
import { useRemoteImages } from './remote-images-context';

const FrameMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('yozz:mail-height'), height: z.number().finite().nonnegative() }),
  z.object({ type: z.literal('yozz:load-remote-images') }),
]);
const FAINT_NOTE = 'text-2xs text-paper-faint';

type VaultBtnProps = {
  label: string;
  busy: string;
  fail: string;
  onClick: () => Promise<void>;
  variant?: 'ghost' | 'secondary';
};
const VaultBtn = ({ label, busy, fail, onClick, variant = 'ghost' }: VaultBtnProps) => {
  const [isBusy, setIsBusy] = React.useState(false);
  return (
    <ActionBtn
      variant={variant}
      disabled={isBusy}
      className="max-w-full"
      onClick={async () => {
        setIsBusy(true);
        try {
          await onClick();
        } catch (error) {
          reportProblem(fail, vaultErrorMessage(error));
        } finally {
          setIsBusy(false);
        }
      }}
    >
      {isBusy ? busy : label}
    </ActionBtn>
  );
};

type HtmlBodyProps = {
  html: string;
  messageId: string;
  fromName: string;
  fromAddress: string;
  senderCheck: SenderCheck | undefined;
  inlineImagesTruncated: boolean;
  fallback: React.ReactNode;
};
export const HtmlBody = ({
  html,
  messageId,
  fromName,
  fromAddress,
  senderCheck,
  inlineImagesTruncated,
  fallback,
}: HtmlBodyProps) => {
  const remoteImages = useRemoteImages();
  const consent = { messageId, sender: fromAddress };
  const isVerified = senderCheck?.status === 'verified';
  const trustedRecord = remoteImages.trustOf(fromAddress);
  const isTrustedSender = isLoadedByTrust(trustedRecord, senderCheck);
  const isRemoteAllowed = remoteImages.isConsented(consent) || isTrustedSender;
  const isAwaitingTrust = senderCheck?.status === 'checking' && trustedRecord !== undefined;
  const allowRemote = () => remoteImages.consent(consent);

  const [asksOnClick, setAsksOnClick] = useChromePref(
    'yozz:ask-before-remote-images',
    true,
    raw => raw !== 'false',
  );
  const [askingFor, setAskingFor] = React.useState<string | null>(null);
  const [skipNext, setSkipNext] = React.useState(false);
  const [measured, setMeasured] = React.useState({ html, height: 160 });
  const frameRef = React.useRef<HTMLIFrameElement>(null);
  const allowRef = React.useRef(allowRemote);
  allowRef.current = allowRemote;

  const frame = React.useMemo(() => {
    try {
      return isRemoteAllowed
        ? buildMailFrame(html, { allowRemoteImages: true, isReadOnly: false })
        : cachedFrameOf(html, () =>
            buildMailFrame(html, { allowRemoteImages: false, isReadOnly: false }),
          );
    } catch {
      return null;
    }
  }, [html, isRemoteAllowed]);

  React.useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const parsed = FrameMessageSchema.safeParse(event.data);
      if (!parsed.success) return;
      if (parsed.data.type === 'yozz:load-remote-images') {
        return asksOnClick ? setAskingFor(messageId) : allowRef.current();
      }
      const next = Math.min(Math.max(Math.ceil(parsed.data.height), 40), 20000);
      setMeasured(cur => (cur.html === html && cur.height === next ? cur : { html, height: next }));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [html, messageId, asksOnClick]);

  if (frame === null) return fallback;
  const { hasRemoteImages, remoteImagesTruncated, srcdoc } = frame;
  const height = measured.html === html ? measured.height : 160;
  const alwaysBtn = (variant?: 'ghost' | 'secondary') => (
    <VaultBtn
      label="Always for this sender"
      busy="Saving…"
      fail="Sender not saved"
      variant={variant}
      onClick={async () => {
        await remoteImages.trust(fromAddress);
        allowRemote();
      }}
    />
  );

  return (
    <div className="space-y-2">
      {remoteImages.isReady && !isAwaitingTrust && hasRemoteImages && !isRemoteAllowed && (
        <div className="flex flex-wrap items-center gap-x-3 border border-rule-soft px-3 py-1">
          <p className="py-2 text-base text-paper-dim">
            The sender may learn you opened this message.
          </p>
          <div className="-ml-2.5 flex min-w-0 flex-wrap items-center">
            <ActionBtn icon={ImageIcon} onClick={allowRemote}>
              Load remote images
            </ActionBtn>
            {isVerified && alwaysBtn()}
          </div>
        </div>
      )}
      {remoteImages.isReady &&
        hasRemoteImages &&
        isRemoteAllowed &&
        !isTrustedSender &&
        isVerified && (
          <div className="flex min-h-11 flex-wrap items-center gap-x-3 lg:min-h-7">
            {alwaysBtn('secondary')}
            <span className={FAINT_NOTE}>Just this message.</span>
          </div>
        )}
      {hasRemoteImages && isTrustedSender && (
        <div className="flex min-h-11 items-center gap-x-3 lg:min-h-7">
          <span className={`flex min-w-0 font-mono whitespace-pre ${FAINT_NOTE}`}>
            <span className="shrink-0">Images from </span>
            <span className="truncate">{fromAddress}</span>
            <span className="shrink-0"> always load.</span>
          </span>
          <VaultBtn
            label="Stop"
            busy="Stopping…"
            variant="secondary"
            fail="Sender not removed"
            onClick={async () => {
              await remoteImages.forget(fromAddress);
              try {
                await remoteImages.unconsent(consent);
              } catch (error) {
                reportProblem(
                  'Sender removed',
                  `This message's images may load again after a reload. ${vaultErrorMessage(error)}`,
                );
              }
            }}
          />
        </div>
      )}
      {remoteImagesTruncated && isRemoteAllowed && (
        <p className={FAINT_NOTE}>Some remote images were blocked.</p>
      )}
      {inlineImagesTruncated && <p className={FAINT_NOTE}>Some inline images were blocked.</p>}
      <ConfirmDialog
        open={askingFor === messageId}
        onOpenChange={open => setAskingFor(open ? messageId : null)}
        title="Show remote images?"
        description="Images load from the sender's servers, so they may see you opened this. Just this message."
        confirmLabel="Show images"
        confirmVariant="primary"
        busyLabel="Showing…"
        onConfirm={async () => {
          if (skipNext) setAsksOnClick(false);
          allowRemote();
        }}
      >
        <label className="mt-4 flex items-center gap-2 text-base text-paper">
          <input
            type="checkbox"
            checked={skipNext}
            onChange={e => setSkipNext(e.target.checked)}
            className="size-4 accent-signal"
          />
          Don't ask again when I click an image
        </label>
      </ConfirmDialog>
      <iframe
        key={isRemoteAllowed ? 'remote' : 'blocked'}
        ref={frameRef}
        title={`Message from ${fromName}`}
        sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        srcDoc={srcdoc}
        className="w-full border-0"
        style={{ height }}
      />
    </div>
  );
};
