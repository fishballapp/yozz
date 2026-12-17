import { useNavigate } from '@tanstack/react-router';
import {
  type AddressRecord,
  addressRecordSchema,
  isInbound,
} from '@yozz.app/mail/addresses/record';
import type { MailAutoconfig } from '@yozz.app/vault-contract/autoconfig';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { ZodError } from 'zod';
import {
  type AutoconfigLookup,
  domainOf,
  lookupMailServers,
  usernameFor,
} from '../../addresses/autoconfig';
import { useMail } from '../../store/MailProvider';
import { vaultFailureOf } from '../../vault/screen-policy';
import { parsePort, probeAddressServers, type ReportableError, type Servers } from './address-form';
import { isMicrosoftConsumerDomain, isMicrosoftHost } from './microsoft-domains';

export type StepId = 'address' | 'servers' | 'signin';

/** A failure, and the step or field it is said under. */
type Problem = ReportableError & {
  readonly at: 'address' | 'servers' | 'server' | 'password' | 'submit';
};

type Lookup =
  | { readonly state: 'idle' }
  | { readonly state: 'looking'; readonly domain: string }
  | { readonly state: 'done'; readonly domain: string; readonly result: AutoconfigLookup };

type Draft = {
  readonly address: string;
  readonly senderName: string;
  readonly isSendOnly: boolean;
  readonly servers: Servers;
  readonly isEditingServers: boolean;
  readonly username: string;
  readonly password: string;
};

const BLANK_SERVERS: Servers = { imapHost: '', imapPort: '993', smtpHost: '', smtpPort: '465' };

const BLANK_DRAFT: Draft = {
  address: '',
  senderName: '',
  isSendOnly: false,
  servers: BLANK_SERVERS,
  isEditingServers: false,
  username: '',
  password: '',
};

const MICROSOFT_SEND_ONLY_ERROR =
  "Microsoft's SMTP servers use port 587 (STARTTLS), which YOZZ's relay doesn't carry. Enter a separate SMTP server on port 465.";
const MICROSOFT_MANUAL_ERROR =
  "Microsoft 365 mailboxes require Microsoft's OAuth sign-in, which YOZZ doesn't support yet. To send from this address through a separate SMTP server, tick Send-only above.";

/** The servers a lookup found. A protocol the provider did not name keeps its blank port. */
const serversFrom = ({ imap, smtp }: MailAutoconfig): Servers => ({
  imapHost: imap?.host ?? '',
  imapPort: imap === null ? BLANK_SERVERS.imapPort : String(imap.port),
  smtpHost: smtp?.host ?? '',
  smtpPort: smtp === null ? BLANK_SERVERS.smtpPort : String(smtp.port),
});

const areServersValid = (servers: Servers, needsImap: boolean): boolean => {
  const isSmtpValid = servers.smtpHost.trim() !== '' && parsePort(servers.smtpPort) !== null;
  const isImapValid = servers.imapHost.trim() !== '' && parsePort(servers.imapPort) !== null;
  return isSmtpValid && (!needsImap || isImapValid);
};

const isGoogleName = (name: string): boolean =>
  /(?:^|\.)(?:gmail|googlemail)\.com$/.test(name.trim().toLowerCase());

/**
 * Google shows an app password as four spaced groups of four letters, and a pasted one keeps the
 * spaces. Only a password bound for Google's servers is touched: anywhere else a space may be part
 * of it.
 */
const credentialFor = (password: string, isGoogle: boolean): string => {
  if (!isGoogle) return password;
  const trimmed = password.trim();
  if (/^[a-z]{4}(?: [a-z]{4}){3}$/i.test(trimmed)) return trimmed.replaceAll(' ', '');
  return /^[a-z]{16}$/i.test(trimmed) ? trimmed : password;
};

/** Demo mode answers from the fixtures in development only; a production demo has nothing to ask. */
const demoLookup = async (domain: string): Promise<AutoconfigLookup> => {
  if (!import.meta.env.DEV) return { status: 'unavailable' };
  const { demoAutoconfig } = await import('../../dev/fixtures');
  return demoAutoconfig(domain);
};

/** Everything the steps of Add an address share: what is typed, where the list is, what went wrong. */
export const useAddAddressForm = () => {
  const navigate = useNavigate();
  const { identities, putAddress, watchSession, isDemo } = useMail();

  const [openStep, setOpenStep] = useState<StepId>('address');
  const [doneSteps, setDoneSteps] = useState<ReadonlySet<StepId>>(() => new Set());
  const [draft, setDraft] = useState(BLANK_DRAFT);
  // The address the servers were looked up for; null until a lookup has landed.
  const [lookedUpFor, setLookedUpFor] = useState<string | null>(null);
  const [lookup, setLookup] = useState<Lookup>({ state: 'idle' });
  const [problem, setProblem] = useState<Problem | null>(null);
  // What the submit is doing now, on its button; null when nothing is running.
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  // Only the latest lookup may land: one superseded by a later address is dropped.
  const lookupSeqRef = useRef(0);
  // Each submit takes a number. Cancel and leaving the page move it on, so an add in flight stops
  // before its next step (the next test, the store, the navigation).
  const attemptRef = useRef(0);

  const cancelAttempt = () => {
    attemptRef.current += 1;
  };
  useEffect(
    () => () => {
      attemptRef.current += 1;
    },
    [],
  );

  const { servers, isSendOnly } = draft;
  const needsImap = !isSendOnly;
  const activeHosts = isSendOnly ? [servers.smtpHost] : [servers.imapHost, servers.smtpHost];
  const lookedUpDomain = domainOf(lookedUpFor ?? '') ?? '';
  const foundConfig =
    lookup.state === 'done' && lookup.result.status === 'found' ? lookup.result.config : null;
  const isMicrosoftConsumer = isMicrosoftConsumerDomain(lookedUpDomain);
  const isMicrosoftFound =
    foundConfig !== null &&
    [foundConfig.imap, foundConfig.smtp].some(
      endpoint => endpoint !== null && isMicrosoftHost(endpoint.host),
    );
  // A complete found set is shown as facts; anything missing, Microsoft's or never found is typed in.
  const isFoundComplete =
    foundConfig !== null &&
    !isMicrosoftFound &&
    foundConfig.smtp !== null &&
    (!needsImap || foundConfig.imap !== null);
  // A Gmail address, or a Workspace domain on Google's servers; a host still blank counts by the domain.
  const isGoogle = activeHosts.every(host => isGoogleName(host.trim() || lookedUpDomain));

  const updateDraft = (changes: Partial<Draft>) =>
    setDraft(current => ({ ...current, ...changes }));

  const fail = (at: Problem['at'], error: ReportableError) => setProblem({ ...error, at });

  const clearProblem = (at: Problem['at']) =>
    setProblem(current => (current?.at === at ? null : current));

  const markDone = (step: StepId) => setDoneSteps(current => new Set([...current, step]));

  const markUnfinished = (step: StepId) =>
    setDoneSteps(current => new Set([...current].filter(doneStep => doneStep !== step)));

  /** Reopens a step. An address typed but not yet looked up is dropped, so no step can use it. */
  const reopenStep = (step: StepId) => {
    if (lookedUpFor !== null) updateDraft({ address: lookedUpFor });
    setOpenStep(step);
  };

  const changeAddress = (address: string) => {
    updateDraft({ address });
    clearProblem('address');
  };

  const changePassword = (password: string) => {
    updateDraft({ password });
    clearProblem('password');
  };

  const changeSendOnly = (checked: boolean) => {
    clearProblem('servers');
    // Send-only is how a Microsoft 365 address sends through another server, so Microsoft's own SMTP
    // host makes way for it.
    const mustReplaceSmtp = checked && isMicrosoftHost(servers.smtpHost);
    setDraft(current => ({
      ...current,
      isSendOnly: checked,
      // A password typed for one set of servers must not be tried against another.
      password: '',
      ...(mustReplaceSmtp && {
        servers: { ...current.servers, smtpHost: '', smtpPort: BLANK_SERVERS.smtpPort },
        isEditingServers: true,
      }),
    }));
  };

  const changeServer = (key: keyof Servers, value: string) => {
    const isHost = key === 'imapHost' || key === 'smtpHost';
    setDraft(current => ({
      ...current,
      servers: { ...current.servers, [key]: value },
      // As with Send-only: the password was typed for the host before.
      ...(isHost && { password: '' }),
    }));
    clearProblem('servers');
  };

  /** Asks for the domain's servers only; the address itself stays here. */
  const lookUpServers = async (address: string, domain: string) => {
    // A session that ends during the lookup must not carry the flow into the next one.
    const isCurrent = watchSession();
    lookupSeqRef.current += 1;
    const lookupSeq = lookupSeqRef.current;
    setLookup({ state: 'looking', domain });
    // The servers, the Send-only choice and the credentials belong to the address before.
    updateDraft({
      isSendOnly: false,
      servers: BLANK_SERVERS,
      isEditingServers: false,
      username: address,
      password: '',
    });
    markUnfinished('servers');
    const result = isDemo ? await demoLookup(domain) : await lookupMailServers(domain);
    if (lookupSeq !== lookupSeqRef.current) return;
    setLookup({ state: 'done', domain, result });
    setLookedUpFor(address);
    if (result.status === 'found') {
      updateDraft({
        servers: serversFrom(result.config),
        username: usernameFor(address, result.config.username),
      });
    }
    if (!isCurrent()) return;
    markDone('address');
    setOpenStep('servers');
  };

  const submitAddress = (event: FormEvent) => {
    event.preventDefault();
    const address = draft.address.trim();
    // The address is the natural key, so a second record would replace the first.
    if (identities.some(identity => identity.address === address)) {
      fail('address', { message: 'That address is already stored. Open it from Settings.' });
      return;
    }
    const domain = domainOf(address);
    if (domain === null) {
      fail('address', { message: 'Enter a full email address.' });
      return;
    }
    setProblem(null);
    if (address === lookedUpFor) {
      markDone('address');
      setOpenStep('servers');
      return;
    }
    void lookUpServers(address, domain);
  };

  const submitServers = (event: FormEvent) => {
    event.preventDefault();
    if (!areServersValid(servers, needsImap)) {
      fail('servers', { message: 'Enter a host and a port for each server.' });
      return;
    }
    if (activeHosts.some(isMicrosoftHost)) {
      fail('servers', { message: isSendOnly ? MICROSOFT_SEND_ONLY_ERROR : MICROSOFT_MANUAL_ERROR });
      return;
    }
    setProblem(null);
    updateDraft({ isEditingServers: false });
    markDone('servers');
    setOpenStep('signin');
  };

  const recordFromDraft = (): AddressRecord => {
    // The address that was validated and looked up, never whatever the field says now.
    const address = lookedUpFor ?? '';
    const senderName = draft.senderName.trim();
    const login = {
      username: draft.username.trim() || address,
      password: credentialFor(draft.password, isGoogle),
    };
    return addressRecordSchema.parse({
      address,
      ...(senderName !== '' && { senderName }),
      smtp: { host: servers.smtpHost.trim(), port: Number(servers.smtpPort), ...login },
      ...(needsImap && {
        imap: { host: servers.imapHost.trim(), port: Number(servers.imapPort), ...login },
      }),
    });
  };

  const submitSignIn = async (event: FormEvent) => {
    event.preventDefault();
    // A lock or a sign-in during the checks ends the session this address was typed into, and its
    // credentials must not be stored, shown or synced in the next one.
    const isCurrent = watchSession();
    attemptRef.current += 1;
    const attempt = attemptRef.current;
    const isLive = () => isCurrent() && attemptRef.current === attempt;
    setBusyLabel('Checking…');
    setProblem(null);
    try {
      const record = recordFromDraft();
      const probe = await probeAddressServers(record, isDemo, isLive, setBusyLabel);
      if (probe.status === 'aborted') return;
      if (probe.status === 'failed') {
        // A refused login is said under the password; anything else is about a server.
        fail(probe.failure.kind === 'auth' ? 'password' : 'server', probe.error);
        return;
      }
      setBusyLabel('Adding…');
      if (!isLive()) return;
      await putAddress(record);
      if (!isLive()) return;
      if (isInbound(record)) {
        void navigate({
          to: '/m/$view',
          params: { view: record.address },
          search: previous => previous,
        });
      } else {
        void navigate({ to: '/settings', search: previous => previous });
      }
    } catch (error) {
      if (!isLive()) return;
      fail(
        'submit',
        error instanceof ZodError
          ? { message: error.issues[0]?.message ?? 'That form is not valid.' }
          : vaultFailureOf(error),
      );
    } finally {
      if (attemptRef.current === attempt) setBusyLabel(null);
    }
  };

  return {
    openStep,
    doneSteps,
    reopenStep,
    draft,
    problem,
    busyLabel,
    lookup,
    lookedUpFor,
    needsImap,
    isGoogle,
    isMicrosoftConsumer,
    isMicrosoftFound,
    isFoundComplete,
    /** The provider named some of the servers, if not all of them. */
    hasFoundServers: foundConfig !== null,
    changeAddress,
    changeSenderName: (senderName: string) => updateDraft({ senderName }),
    changeUsername: (username: string) => updateDraft({ username }),
    changePassword,
    changeSendOnly,
    changeServer,
    editServers: () => updateDraft({ isEditingServers: true }),
    submitAddress,
    submitServers,
    submitSignIn,
    cancelAttempt,
  };
};

export type AddAddressForm = ReturnType<typeof useAddAddressForm>;
