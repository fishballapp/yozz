import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import type { ReactNode } from 'react';
import { keepCompose } from '../../compose/intent';
import { useFeedback } from '../../feedback/FeedbackProvider';
import { ReportProblemLink } from '../../feedback/ReportProblemLink';
import { Button, buttonClass, LinkButton, linkClass } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { Alert, Callout, proseClass } from '../../ui/PageSection';
import { AuthColumn } from '../../vault/AuthColumn';
import { SetupSteps } from '../../vault/SetupSteps';
import {
  type Ground,
  ReportableErrorText,
  ServerFacts,
  ServerPairFields,
  TextField,
} from './address-form';
import { SettingsPane } from './SettingsPane';
import { type AddAddressForm, type StepId, useAddAddressForm } from './use-add-address-form';

const STEPS: Record<StepId, { readonly number: number; readonly title: string }> = {
  address: { number: 1, title: 'Address' },
  servers: { number: 2, title: 'Servers' },
  // The provider's password, not a YOZZ login.
  signin: { number: 3, title: 'Password' },
};

const SUBLINE =
  "Any address you already own, such as Gmail or a custom domain. Its password is checked with your provider before it's saved.";

/**
 * Microsoft takes only its own OAuth sign-in, which YOZZ does not do yet, so an address that would
 * reach its servers is told so instead of failing at the password. Send-only over another SMTP server
 * is still open to a Microsoft 365 address.
 */
const MICROSOFT_NOTICES = {
  consumer: {
    lead: "Microsoft accounts can't connect to YOZZ yet.",
    body: "Outlook, Hotmail, Live and MSN mailboxes require Microsoft's OAuth sign-in.",
  },
  business: {
    lead: "Microsoft 365 mailboxes can't connect to YOZZ yet.",
    body: "They require Microsoft's OAuth sign-in. To send from this address through a separate SMTP server, tick Send-only above.",
  },
} as const;

/** `isFirst` is the account's first address: the last step of setting the account up. */
type StepProps = { readonly form: AddAddressForm; readonly isFirst: boolean };

/** The setup frame is on the page's ink; the settings pane is sunken. */
const groundFor = (isFirst: boolean): Ground => (isFirst ? 'page' : 'sunken');

/**
 * The steps are one list in order, all visible. A finished step is one line with its answer and a
 * Change that reopens it; the open step is its form; the rest wait under their titles.
 *
 * With `isFirst` it renders in the bare frame welcome and enrol use, under their step line: its own
 * steps go unnumbered there (a "3" over "1 2 3" reads as two counters), and the way out is Skip for
 * now, not a Cancel back to this same screen.
 */
export const AddAddress = ({ isFirst = false }: { isFirst?: boolean }) => {
  const form = useAddAddressForm();
  const steps = (
    <div className="max-w-xl">
      <fieldset disabled={form.busyLabel !== null} className="m-0 min-w-0 border-0 p-0">
        <AddressStep form={form} isFirst={isFirst} />
        <ServersStep form={form} isFirst={isFirst} />
        <SignInStep form={form} isFirst={isFirst} />
      </fieldset>
    </div>
  );

  if (isFirst) {
    return (
      <AuthColumn
        title="Connect an address"
        description={SUBLINE}
        progress={<SetupSteps current={3} />}
        footer={
          <Link
            to="/m/$view"
            params={{ view: 'unified' }}
            search={keepCompose}
            className={linkClass}
          >
            Skip for now
          </Link>
        }
      >
        {steps}
      </AuthColumn>
    );
  }
  return (
    <SettingsPane title="Add an address" subline={SUBLINE}>
      {steps}
    </SettingsPane>
  );
};

const AddressStep = ({ form, isFirst }: StepProps) => {
  const { draft, lookup, lookedUpFor, problem } = form;
  const ground = groundFor(isFirst);
  const isLooking = lookup.state === 'looking';
  const senderName = draft.senderName.trim();
  return (
    <Step
      step="address"
      form={form}
      isFirst={isFirst}
      answer={
        <>
          <span className="block">{lookedUpFor}</span>
          {senderName !== '' && <span className="block">{senderName}</span>}
        </>
      }
    >
      <form onSubmit={form.submitAddress}>
        <div className="space-y-6">
          <TextField
            ground={ground}
            id="connect-address"
            label="Address to connect"
            value={draft.address}
            onValueChange={form.changeAddress}
            type="email"
            required
            autoComplete="email"
            autoFocus
            readOnly={isLooking}
            placeholder="you@example.com"
            error={problem?.at === 'address' ? problem.message : undefined}
          />
          <TextField
            ground={ground}
            id="connect-name"
            label="Name"
            value={draft.senderName}
            onValueChange={form.changeSenderName}
            autoComplete="name"
            placeholder="Optional"
            hint="Shown next to this address on mail you send."
          />
        </div>
        {isLooking && (
          <p className="mt-2 text-2xs text-paper-faint" aria-live="polite">
            Looking up mail servers for {lookup.domain}…
          </p>
        )}
        <StepActions isFirst={isFirst}>
          <Button type="submit" variant="primary" disabled={isLooking}>
            {isLooking ? 'Looking up…' : 'Continue'}
          </Button>
        </StepActions>
      </form>
    </Step>
  );
};

const ServersStep = ({ form, isFirst }: StepProps) => {
  const { draft, isMicrosoftConsumer, isMicrosoftFound, needsImap, openStep, problem } = form;
  const { servers } = draft;
  const microsoftNotice =
    (isMicrosoftConsumer && MICROSOFT_NOTICES.consumer) ||
    (!draft.isSendOnly && isMicrosoftFound && MICROSOFT_NOTICES.business) ||
    null;
  // A server that failed its test is named here even while the password step is the open one.
  const isServersProblem =
    problem?.at === 'server' || (problem?.at === 'servers' && openStep === 'servers');
  return (
    <Step
      step="servers"
      form={form}
      isFirst={isFirst}
      answer={
        <>
          {needsImap && (
            <span className="block">
              {servers.imapHost}:{servers.imapPort}
            </span>
          )}
          <span className="block">
            {servers.smtpHost}:{servers.smtpPort}
          </span>
        </>
      }
      error={isServersProblem && <ReportableErrorText error={problem} />}
    >
      <form onSubmit={form.submitServers}>
        {!isMicrosoftConsumer && (
          // biome-ignore lint/a11y/noLabelWithoutControl: Checkbox renders the input inside the label.
          <label className="mb-4 flex min-h-11 items-start gap-2.5 text-base text-paper lg:min-h-0">
            <Checkbox
              label="Send-only"
              checked={draft.isSendOnly}
              className="h-5 w-3.25 shrink-0"
              onCheckedChange={form.changeSendOnly}
            />
            <span>
              Send-only
              <span className="block text-2xs text-paper-faint">
                Only send from this address; its inbox isn't read here.
              </span>
            </span>
          </label>
        )}
        {microsoftNotice !== null ? (
          <MicrosoftNotice
            notice={microsoftNotice}
            isFirst={isFirst}
            onUseAnotherAddress={() => form.reopenStep('address')}
          />
        ) : (
          <ServersForm form={form} isFirst={isFirst} />
        )}
      </form>
    </Step>
  );
};

const MicrosoftNotice = ({
  notice,
  isFirst,
  onUseAnotherAddress,
}: {
  notice: (typeof MICROSOFT_NOTICES)[keyof typeof MICROSOFT_NOTICES];
  isFirst: boolean;
  onUseAnotherAddress: () => void;
}) => {
  const { isEnabled: isFeedbackEnabled, openFeedback } = useFeedback();
  return (
    <>
      <Callout label="Not supported yet">
        <p className={cn('mt-2 text-paper-dim', proseClass)}>
          <span className="text-paper">{notice.lead}</span> {notice.body}
        </p>
      </Callout>
      <StepActions isFirst={isFirst}>
        <Button variant="secondary" autoFocus onClick={onUseAnotherAddress}>
          Use a different address
        </Button>
        {isFeedbackEnabled && (
          <LinkButton onClick={() => openFeedback({ kind: 'idea' })}>
            Tell us you need this
          </LinkButton>
        )}
      </StepActions>
    </>
  );
};

/** What the lookup said about the servers, in one line. */
const serversNoteOf = ({
  draft,
  lookup,
  isFoundComplete,
  isMicrosoftFound,
  hasFoundServers,
}: AddAddressForm): string => {
  const domain = lookup.state === 'done' ? lookup.domain : '';
  if (isFoundComplete) return `Found ${domain}'s settings.`;
  if (draft.isSendOnly) {
    return isMicrosoftFound
      ? 'Enter a separate SMTP server for this address. Only port 465 works through the relay.'
      : `Nothing was found for ${domain}. Enter an SMTP server from your provider. Only port 465 works through the relay.`;
  }
  return hasFoundServers
    ? `Found part of ${domain}'s settings. Enter the rest. Only ports 993 and 465 work through the relay.`
    : `Nothing was found for ${domain}. Your provider's help pages list these settings. Only ports 993 and 465 work through the relay.`;
};

/** The servers as facts when the lookup found them all, and as fields otherwise. */
const ServersForm = ({ form, isFirst }: StepProps) => {
  const { draft, lookup, needsImap } = form;
  const { servers } = draft;
  const isShownAsFacts = form.isFoundComplete && !draft.isEditingServers;
  // The lookup itself broke, not the domain's settings: finding nothing is normal.
  const isLookupBroken = lookup.state === 'done' && lookup.result.status === 'unavailable';
  return (
    <>
      <div className="flex items-center justify-between gap-4">
        <p className="text-base text-paper-dim">
          {serversNoteOf(form)}
          {isLookupBroken && <ReportProblemLink isPrefixed />}
        </p>
        {isShownAsFacts && (
          <Button
            variant="ghost"
            size="sm"
            className="-mr-2.5 shrink-0"
            autoFocus
            onClick={form.editServers}
          >
            Edit
          </Button>
        )}
      </div>
      {isShownAsFacts ? (
        <ServerFacts
          className="mt-3"
          imap={needsImap ? { host: servers.imapHost, port: servers.imapPort } : undefined}
          smtp={{ host: servers.smtpHost, port: servers.smtpPort }}
        />
      ) : (
        <div className="mt-4 space-y-4">
          <ServerPairFields
            ground={groundFor(isFirst)}
            idPrefix="connect"
            needsImap={needsImap}
            servers={servers}
            hasPlaceholders
            onServerChange={form.changeServer}
          />
        </div>
      )}
      <StepActions isFirst={isFirst}>
        <Button type="submit" variant="primary">
          Continue
        </Button>
      </StepActions>
    </>
  );
};

const SignInStep = ({ form, isFirst }: StepProps) => {
  const { draft, busyLabel, isGoogle, problem } = form;
  const ground = groundFor(isFirst);
  return (
    <Step step="signin" form={form} isFirst={isFirst}>
      <form onSubmit={form.submitSignIn}>
        <div className="space-y-6">
          <TextField
            ground={ground}
            id="connect-username"
            label="Username"
            value={draft.username}
            onValueChange={form.changeUsername}
            required
            autoFocus
            autoComplete="username"
            className="font-mono"
          />
          <TextField
            ground={ground}
            id="connect-password"
            label={isGoogle ? 'App password' : 'Password'}
            value={draft.password}
            onValueChange={form.changePassword}
            isPassword
            aria-describedby="connect-password-hint"
            required
            autoComplete="off"
            error={problem?.at === 'password' ? problem.message : undefined}
            hint={
              <>
                {isGoogle ? (
                  <GoogleAppPasswordHint />
                ) : (
                  'Use an app password if your provider issues them.'
                )}{' '}
                Encrypted on this device before YOZZ stores it. Only you hold the key.
              </>
            }
          />
        </div>
        <Alert className="mt-6">
          {problem?.at === 'submit' && <ReportableErrorText error={problem} />}
        </Alert>
        <StepActions isFirst={isFirst} onCancel={form.cancelAttempt}>
          <Button type="submit" variant="primary" disabled={busyLabel !== null}>
            {busyLabel ?? 'Test and add'}
          </Button>
        </StepActions>
      </form>
    </Step>
  );
};

/** Google takes only an app password over IMAP and SMTP, and makes it on the page this links. */
const GoogleAppPasswordHint = () => (
  <>
    Use a Google app password, not your Google password. 2-Step Verification must be on first, or
    Google's page says it isn't available (Workspace admins may disable it).{' '}
    <a
      href="https://myaccount.google.com/apppasswords"
      target="_blank"
      rel="noreferrer"
      className="text-paper-dim underline underline-offset-2 hover:text-paper"
    >
      Make one at Google
    </a>
    .
  </>
);

/** A step of the list: its form while it is open, one line with its answer once it is done. */
const Step = ({
  step,
  form,
  isFirst,
  answer,
  error,
  children,
}: StepProps & {
  step: StepId;
  answer?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
}) => {
  const isOpen = form.openStep === step;
  const isDone = form.doneSteps.has(step);
  const hasAnswer = isDone && answer !== undefined;

  if (isOpen) {
    return (
      <section className="mt-10 mb-8 first:mt-0 last:mb-0">
        <div className="border-b border-rule pb-2">
          <StepHeading step={step} tone="text-paper" isOpen isNumbered={!isFirst} />
        </div>
        <div className="mt-4">{children}</div>
        <Alert className="mt-3 max-w-xl">{error}</Alert>
      </section>
    );
  }
  return (
    // The setup frame's own footer rule closes the list, and two would frame an empty band.
    <div className={cn('border-b border-rule-soft', isFirst && 'last:border-b-0')}>
      <div className="flex min-h-11 items-center gap-4 py-2.5">
        <div className="w-28 shrink-0">
          <StepHeading
            step={step}
            tone={hasAnswer ? 'text-paper-dim' : 'text-paper-faint'}
            isNumbered={!isFirst}
          />
        </div>
        {hasAnswer && (
          <span className="min-w-0 flex-1 font-mono text-2xs text-paper">{answer}</span>
        )}
        {isDone && (
          <Button
            variant="ghost"
            size="sm"
            className="-mr-2.5 ml-auto shrink-0"
            onClick={() => form.reopenStep(step)}
          >
            Change
          </Button>
        )}
      </div>
      <Alert className="pb-2.5">{error}</Alert>
    </div>
  );
};

const StepHeading = ({
  step,
  tone,
  isOpen = false,
  isNumbered,
}: {
  step: StepId;
  tone: string;
  isOpen?: boolean;
  isNumbered: boolean;
}) => (
  <h3
    aria-current={isOpen ? 'step' : undefined}
    className={cn('flex items-baseline gap-2.5 text-[15px] leading-snug font-medium', tone)}
  >
    {isNumbered && <span className="w-2 font-mono text-2xs">{STEPS[step].number}</span>}
    {STEPS[step].title}
  </h3>
);

/** The step's own action first, Cancel after it; the first address leaves by Skip for now instead. */
const StepActions = ({
  isFirst,
  onCancel,
  children,
}: {
  isFirst: boolean;
  onCancel?: () => void;
  children: ReactNode;
}) => (
  <div className="mt-8 flex flex-wrap items-center gap-2">
    {children}
    {!isFirst && (
      <Link
        to="/settings"
        search={keepCompose}
        onClick={onCancel}
        className={buttonClass({ variant: 'ghost' })}
      >
        Cancel
      </Link>
    )}
  </div>
);
