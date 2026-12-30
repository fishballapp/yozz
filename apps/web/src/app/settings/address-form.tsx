import { type AddressRecord, isInbound } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure } from '@yozz.app/mail/connection';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import { isReportableMailFailure, type MailDiagnostic } from '@yozz.app/mail/diagnostics';
import type { ComponentProps, ReactNode } from 'react';
import { ReportProblemLink } from '../../feedback/ReportProblemLink';
import { webMailDiagnostic } from '../../relay/mail-problem';
import { FieldRow, Input, PasswordInput } from '../../ui/Field';
import { Alert, Definition } from '../../ui/PageSection';

export type ReportableError = {
  message: string;
  /** Ours or a server's, not something typed: Report a problem is offered beside it. */
  isReportable?: boolean;
  /** A mail server's failure, which Report a problem offers to attach. */
  diagnostic?: MailDiagnostic;
};

export type Servers = { imapHost: string; imapPort: string; smtpHost: string; smtpPort: string };

export type ProbeOutcome =
  | { status: 'ok' | 'aborted' }
  | {
      status: 'failed';
      server: 'imap' | 'smtp';
      failure: MailConnectionFailure;
      error: ReportableError;
    };

/** The surface a field sits on: the setup frame is on the page's ink, a settings pane is sunken. */
export type Ground = 'page' | 'sunken';

export const ReportableErrorText = ({ error }: { error: ReportableError }) => (
  <>
    {error.message}
    {error.isReportable === true && <ReportProblemLink isPrefixed diagnostic={error.diagnostic} />}
  </>
);

export const parsePort = (value: string): number | null => {
  const port = Number(value);
  return /^\d+$/.test(value.trim()) && port >= 1 && port <= 65535 ? port : null;
};

/**
 * Logs in to each server the record names, so nothing is stored that cannot connect. `isLive` is
 * asked around every wait: a session that ended must not have its credentials tried again.
 */
export const probeAddressServers = async (
  record: AddressRecord,
  isDemo: boolean,
  isLive: () => boolean,
  onStatus: (label: string) => void,
): Promise<ProbeOutcome> => {
  if (isDemo) return { status: 'ok' };
  const checks = isInbound(record)
    ? ([
        ['imap', record.imap],
        ['smtp', record.smtp],
      ] as const)
    : ([['smtp', record.smtp]] as const);
  for (const [server, endpoint] of checks) {
    onStatus(`Testing ${endpoint.host}…`);
    // The TLS stack loads on demand.
    const { testImap, testSmtp } = await import('../../relay/probe');
    if (!isLive()) return { status: 'aborted' };
    const result = server === 'imap' ? await testImap(endpoint) : await testSmtp(endpoint);
    if (!isLive()) return { status: 'aborted' };
    if (!result.ok) {
      const failure = result.error;
      const diagnostic = webMailDiagnostic({
        failure,
        record,
        server,
        operation: server === 'imap' ? 'imap.connect' : 'smtp.connect',
      });
      return {
        status: 'failed',
        server,
        failure,
        error: {
          message: describeMailFailure(failure, endpoint.host),
          isReportable: isReportableMailFailure(failure),
          ...(diagnostic !== undefined && { diagnostic }),
        },
      };
    }
  }
  return { status: 'ok' };
};

type TextFieldProps = Omit<ComponentProps<'input'>, 'id' | 'value' | 'onChange'> & {
  id: string;
  ground: Ground;
  label: ReactNode;
  value: string;
  onValueChange: (value: string) => void;
  hint?: ReactNode;
  error?: ReactNode;
  isPassword?: boolean;
};

/** A labelled input with its hint, and its error under it. */
export const TextField = ({
  label,
  onValueChange,
  hint,
  error,
  isPassword = false,
  ...inputProps
}: TextFieldProps) => {
  const FieldInput = isPassword ? PasswordInput : Input;
  return (
    <FieldRow label={label} htmlFor={inputProps.id} hint={hint}>
      <FieldInput {...inputProps} onChange={event => onValueChange(event.target.value)} />
      <Alert>{error}</Alert>
    </FieldRow>
  );
};

const SERVER_FIELDS = {
  IMAP: { idPart: 'imap', hostKey: 'imapHost', portKey: 'imapPort' },
  SMTP: { idPart: 'smtp', hostKey: 'smtpHost', portKey: 'smtpPort' },
} as const;

type ServerPairFieldsProps = {
  ground: Ground;
  idPrefix: string;
  needsImap: boolean;
  servers: Servers;
  onServerChange: (key: keyof Servers, value: string) => void;
  hasPlaceholders?: boolean;
  errors?: { imap?: ReactNode; smtp?: ReactNode };
};

/** Each server's host and port on one line; the first host takes the focus. */
export const ServerPairFields = ({
  ground,
  idPrefix,
  needsImap,
  servers,
  onServerChange,
  hasPlaceholders = false,
  errors,
}: ServerPairFieldsProps) => {
  const protocols = needsImap ? (['IMAP', 'SMTP'] as const) : (['SMTP'] as const);
  return (
    <>
      {protocols.map((protocol, index) => {
        const { idPart, hostKey, portKey } = SERVER_FIELDS[protocol];
        return (
          <div key={protocol}>
            <div className="grid grid-cols-[minmax(0,1fr)_5rem] gap-3">
              <TextField
                ground={ground}
                id={`${idPrefix}-${idPart}-host`}
                label={`${protocol} host`}
                value={servers[hostKey]}
                onValueChange={value => onServerChange(hostKey, value)}
                required
                className="font-mono"
                autoFocus={index === 0}
                placeholder={hasPlaceholders ? `${idPart}.example.com` : undefined}
              />
              <TextField
                ground={ground}
                id={`${idPrefix}-${idPart}-port`}
                label="Port"
                value={servers[portKey]}
                onValueChange={value => onServerChange(portKey, value)}
                required
                className="font-mono"
                inputMode="numeric"
              />
            </div>
            <Alert className="mt-1.5">{errors?.[idPart]}</Alert>
          </div>
        );
      })}
    </>
  );
};

type ServerFact = { host: string; port: number | string; username?: string };

/** The servers as facts, with the username once when both servers take the same one. */
export const ServerFacts = ({
  imap,
  smtp,
  className,
}: {
  imap?: ServerFact;
  smtp: ServerFact;
  className?: string;
}) => {
  const { username } = smtp;
  const isSharedUsername = imap === undefined || imap.username === username;
  return (
    <dl className={className}>
      {imap && <Definition term="IMAP">{`${imap.host}:${imap.port}`}</Definition>}
      <Definition term="SMTP">{`${smtp.host}:${smtp.port}`}</Definition>
      {username !== undefined && isSharedUsername && (
        <Definition term="Username">{username}</Definition>
      )}
      {username !== undefined && !isSharedUsername && (
        <>
          <Definition term="IMAP user">{imap?.username}</Definition>
          <Definition term="SMTP user">{username}</Definition>
        </>
      )}
    </dl>
  );
};
