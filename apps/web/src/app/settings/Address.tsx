import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { type AddressRecord, isInbound } from '@yozz.app/mail/addresses/record';
import { cn } from 'cn';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { keepCompose } from '../../compose/intent';
import { useMail } from '../../store/MailProvider';
import { Button, buttonClass } from '../../ui/Button';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { Input } from '../../ui/Field';
import { PageSection } from '../../ui/PageSection';
import { SendOnlyTag } from '../../ui/SendOnlyTag';
import { vaultErrorMessage, vaultFailureOf } from '../../vault/screen-policy';
import {
  parsePort,
  probeAddressServers,
  type ReportableError,
  ReportableErrorText,
  ServerFacts,
  ServerPairFields,
  type Servers,
  TextField,
} from './address-form';
import { SettingsPane } from './SettingsPane';

type ServersDraft = Servers & { imapUsername: string; smtpUsername: string; password: string };
/** A problem, and the server it is said under; `form` is under the whole section. */
type Problem = ReportableError & { server: 'imap' | 'smtp' | 'form' };

const draftOf = ({ imap, smtp }: AddressRecord): ServersDraft => ({
  imapHost: imap?.host ?? '',
  imapPort: String(imap?.port ?? ''),
  imapUsername: imap?.username ?? '',
  smtpHost: smtp.host,
  smtpPort: String(smtp.port),
  smtpUsername: smtp.username,
  password: '',
});

/** The record with the draft's servers; a blank password keeps the stored one. */
const recordFrom = (
  record: AddressRecord,
  draft: ServersDraft,
): { next: AddressRecord } | { problem: Problem } => {
  const imapHost = draft.imapHost.trim();
  const imapPort = parsePort(draft.imapPort);
  const imapUsername = draft.imapUsername.trim();
  const smtpHost = draft.smtpHost.trim();
  const smtpPort = parsePort(draft.smtpPort);
  const smtpUsername = draft.smtpUsername.trim();
  if (record.imap && (imapHost === '' || imapPort === null)) {
    return {
      problem: { server: 'imap', message: 'Enter the IMAP host and a port from 1 to 65535.' },
    };
  }
  if (smtpHost === '' || smtpPort === null) {
    return {
      problem: { server: 'smtp', message: 'Enter the SMTP host and a port from 1 to 65535.' },
    };
  }
  if (smtpUsername === '' || (record.imap && imapUsername === '')) {
    return { problem: { server: 'form', message: 'Enter the username.' } };
  }
  return {
    next: {
      ...record,
      ...(record.imap &&
        imapPort !== null && {
          imap: {
            host: imapHost,
            port: imapPort,
            username: imapUsername,
            password: draft.password || record.imap.password,
          },
        }),
      smtp: {
        host: smtpHost,
        port: smtpPort,
        username: smtpUsername,
        password: draft.password || record.smtp.password,
      },
    },
  };
};

export const Address = () => {
  const { address } = useParams({ from: '/_app/settings/a/$address' });
  const { identities } = useMail();
  // The store drops an address the moment the vault deletes it; the page holds it until it has left.
  const [removing, setRemoving] = useState<AddressRecord>();
  const record = identities.find(identity => identity.address === address) ?? removing;
  if (!record) {
    return (
      <div className="py-10 text-center">
        <p className="text-base text-paper">Not one of your addresses</p>
        <p className="mt-1 text-base text-paper-dim">Nothing is stored at {address}.</p>
        <Link
          to="/settings"
          search={keepCompose}
          className={cn(buttonClass({ variant: 'secondary' }), 'mt-5')}
        >
          Back to addresses
        </Link>
      </div>
    );
  }
  const title = (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="min-w-0 truncate">{record.address}</span>
      {!isInbound(record) && <SendOnlyTag />}
    </span>
  );
  return (
    // Keyed, so a form half-filled for one address is not carried to the next one picked.
    <SettingsPane key={record.address} title={title}>
      <DisplayNameSection record={record} />
      <ServersSection record={record} />
      <RemoveSection record={record} onRemoving={setRemoving} />
    </SettingsPane>
  );
};

/** A single text setting saves itself on blur and on Enter, and says so beside the field. */
const DisplayNameSection = ({ record }: { record: AddressRecord }) => {
  const { setSenderName, watchSession } = useMail();
  const stored = record.senderName ?? '';
  const [draft, setDraft] = useState(stored);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<'idle' | 'shown' | 'fading'>('idle');

  useEffect(() => setDraft(stored), [stored]);
  useEffect(() => {
    if (saved === 'idle') return;
    const timer = setTimeout(
      () => setSaved(saved === 'shown' ? 'fading' : 'idle'),
      saved === 'shown' ? 2000 : 300,
    );
    return () => clearTimeout(timer);
  }, [saved]);

  const save = async () => {
    if (draft.trim() === stored) return;
    const isCurrent = watchSession();
    setError(null);
    try {
      await setSenderName(record.address, draft);
      if (isCurrent()) setSaved('shown');
    } catch (cause) {
      if (isCurrent()) setError(vaultErrorMessage(cause));
    }
  };
  const fromLine = draft.trim() ? `${draft.trim()} <${record.address}>` : record.address;

  return (
    <PageSection id="address-display-name" label="Display name" error={error}>
      <form
        onSubmit={event => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="flex items-center gap-3">
          <Input
            ground="sunken"
            aria-labelledby="address-display-name"
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onBlur={() => void save()}
            autoComplete="name"
            placeholder="Optional"
            className="max-w-xs"
          />
          <span
            aria-live="polite"
            className={cn(
              'text-2xs text-paper-faint transition-opacity duration-300',
              saved === 'shown' ? 'opacity-100' : 'opacity-0',
            )}
          >
            {saved === 'idle' ? '' : 'Saved'}
          </span>
        </div>
        <p className="mt-1.5 text-2xs text-paper-faint">{`Recipients see ${fromLine}.`}</p>
      </form>
    </PageSection>
  );
};

/** Facts, until Edit turns the section into the form that tests them again and stores them. */
const ServersSection = ({ record }: { record: AddressRecord }) => {
  const { replaceAddress, watchSession, isDemo } = useMail();
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(() => draftOf(record));
  const [progress, setProgress] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const editSlotRef = useRef<HTMLSpanElement>(null);
  const wasEditingRef = useRef(false);
  // Leaving the form unmounts what had the focus, so it goes back to the Edit that opened it.
  useEffect(() => {
    if (wasEditingRef.current && !isEditing) editSlotRef.current?.querySelector('button')?.focus();
    wasEditingRef.current = isEditing;
  }, [isEditing]);

  const isBusy = progress !== null;
  const isSharedUsername = !isInbound(record) || record.imap.username === record.smtp.username;
  const updateDraft = (changes: Partial<ServersDraft>) =>
    setDraft(current => ({ ...current, ...changes }));
  const toggleEdit = (next: boolean) => {
    if (next) setDraft(draftOf(record));
    setProblem(null);
    setIsEditing(next);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const isCurrent = watchSession();
    setProblem(null);
    const built = recordFrom(record, draft);
    if ('problem' in built) return setProblem(built.problem);
    if (JSON.stringify(built.next) === JSON.stringify(record)) return setIsEditing(false);
    try {
      // A lock during the tests ends the session this record was typed into; it is stored nowhere.
      const probe = await probeAddressServers(built.next, isDemo, isCurrent, setProgress);
      if (probe.status === 'aborted') return;
      if (probe.status === 'failed') {
        return setProblem({ server: probe.server, ...probe.error });
      }
      setProgress('Saving…');
      await replaceAddress(built.next);
      if (isCurrent()) setIsEditing(false);
    } catch (cause) {
      if (isCurrent()) setProblem({ server: 'form', ...vaultFailureOf(cause) });
    } finally {
      if (isCurrent()) setProgress(null);
    }
  };

  const errorUnder = (server: Problem['server']) =>
    problem?.server === server ? <ReportableErrorText error={problem} /> : null;
  const note = isInbound(record)
    ? 'Mail is read from the IMAP server and sent through the SMTP server.'
    : 'Mail is sent through the SMTP server. Nothing is read from this address.';
  const action = (
    <span ref={editSlotRef} className="flex">
      {isEditing ? (
        // The heading rule keeps its height while the form is open, so nothing below it moves.
        <span aria-hidden className="h-7" />
      ) : (
        <Button
          variant="ghost"
          size="sm"
          aria-label="Edit servers"
          onClick={() => toggleEdit(true)}
        >
          Edit
        </Button>
      )}
    </span>
  );

  return (
    <PageSection
      label="Servers"
      note={note}
      action={action}
      error={isEditing ? errorUnder('form') : null}
    >
      {isEditing ? (
        <form onSubmit={save} className="max-w-xl">
          <fieldset disabled={isBusy} className="min-w-0 space-y-5">
            <ServerPairFields
              ground="sunken"
              idPrefix="address"
              needsImap={isInbound(record)}
              servers={draft}
              onServerChange={(key, value) => updateDraft({ [key]: value })}
              errors={{ imap: errorUnder('imap'), smtp: errorUnder('smtp') }}
            />
            {isSharedUsername ? (
              <TextField
                ground="sunken"
                id="address-username"
                label="Username"
                value={draft.smtpUsername}
                onValueChange={username =>
                  updateDraft({ imapUsername: username, smtpUsername: username })
                }
                required
                autoComplete="username"
                className="font-mono"
              />
            ) : (
              <>
                <TextField
                  ground="sunken"
                  id="address-imap-username"
                  label="IMAP username"
                  value={draft.imapUsername}
                  onValueChange={imapUsername => updateDraft({ imapUsername })}
                  required
                  autoComplete="username"
                  className="font-mono"
                />
                <TextField
                  ground="sunken"
                  id="address-smtp-username"
                  label="SMTP username"
                  value={draft.smtpUsername}
                  onValueChange={smtpUsername => updateDraft({ smtpUsername })}
                  required
                  className="font-mono"
                />
              </>
            )}
            <TextField
              ground="sunken"
              id="address-password"
              label="Password"
              value={draft.password}
              onValueChange={password => updateDraft({ password })}
              isPassword
              autoComplete="new-password"
              placeholder="Leave blank to keep the stored one"
            />
            <div className="flex items-center gap-2">
              <Button type="submit" variant="primary" disabled={isBusy}>
                {progress ?? 'Save'}
              </Button>
              <Button variant="ghost" disabled={isBusy} onClick={() => toggleEdit(false)}>
                Cancel
              </Button>
            </div>
          </fieldset>
        </form>
      ) : (
        <ServerFacts imap={record.imap} smtp={record.smtp} />
      )}
    </PageSection>
  );
};

const RemoveSection = ({
  record,
  onRemoving,
}: {
  record: AddressRecord;
  onRemoving: (record: AddressRecord | undefined) => void;
}) => {
  const navigate = useNavigate();
  const { removeAddress, watchSession } = useMail();
  const [error, setError] = useState<string | null>(null);
  const note = isInbound(record)
    ? 'Nothing is deleted at your provider. The address leaves YOZZ, and its mail cached on this device is cleared.'
    : 'Nothing changes at your provider. The address leaves the From switch.';
  const onConfirm = async () => {
    const isCurrent = watchSession();
    setError(null);
    onRemoving(record);
    try {
      await removeAddress(record.address);
    } catch (cause) {
      onRemoving(undefined);
      if (isCurrent()) setError(vaultErrorMessage(cause));
      return;
    }
    if (isCurrent()) await navigate({ to: '/settings', search: previous => previous });
  };
  return (
    <PageSection label="Remove" note={note} error={error}>
      <ConfirmDialog
        trigger={<Button variant="danger" />}
        triggerLabel="Remove address"
        title={`Remove ${record.address}?`}
        description="Its stored password is deleted from YOZZ. Adding it back takes a minute and a password from the provider; nothing else changes."
        confirmLabel="Remove address"
        busyLabel="Removing…"
        onConfirm={onConfirm}
      />
    </PageSection>
  );
};
