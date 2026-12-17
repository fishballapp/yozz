import { cn } from 'cn';
import { type ChangeEvent, type FormEvent, type ReactNode, useEffect, useState } from 'react';
import { Button, LinkButton } from '../ui/Button';
import { FieldRow, Input } from '../ui/Field';
import { AuthColumn, AuthError, authActionClass, authProseClass } from './AuthColumn';
import { requestRecoveryLink, requestSignupLink } from './auth-client';
import { type ScreenFailure, vaultFailureOf } from './screen-policy';

export const RESEND_COOLDOWN_SECONDS = 30;
const SENT_MSG = (
  <p role="status" className="mt-3 text-base text-paper-dim">
    Sent again.
  </p>
);
const DEV_NOTE = import.meta.env.DEV && (
  <div className="mt-6 border-y border-rule bg-ink-raised px-4 py-3.5">
    <p className="label-rule">Dev</p>
    <p className={cn('mt-2', authProseClass)}>
      There is no mailbox on localhost. The link is printed in the wrangler dev terminal running the
      API worker.
    </p>
  </div>
);

const sendLink = async (isLogin: boolean, email: string): Promise<ScreenFailure | null> => {
  try {
    const { error } = await (isLogin ? requestSignupLink : requestRecoveryLink)(email);
    if (!error) return null;
    const message = error.message || 'The login link could not be sent.';
    return { message, isReportable: error.status >= 500 };
  } catch (err) {
    return vaultFailureOf(err);
  }
};

type OptSlot = 'progress' | 'before' | 'after' | 'sentAction';
type FlowProps = Partial<Record<OptSlot, ReactNode>> & {
  kind: 'login' | 'recovery';
  footer: ReactNode;
};

export const MagicLinkFlow = ({ kind, footer, progress, before, after, sentAction }: FlowProps) => {
  const isLogin = kind === 'login';
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [sec, setSec] = useState(RESEND_COOLDOWN_SECONDS);
  const [status, setStatus] = useState<'sent' | ScreenFailure | null>(null);

  useEffect(() => {
    if (sentTo === null || sec === 0) return;
    const t = setTimeout(() => setSec(n => n - 1), 1000);
    return () => clearTimeout(t);
  }, [sentTo, sec]);

  const submit = async (target: string, isResend: boolean) => {
    setIsBusy(true);
    setStatus(null);
    const fail = await sendLink(isLogin, target);
    setIsBusy(false);
    if (fail !== null) return setStatus(fail);
    setSec(RESEND_COOLDOWN_SECONDS);
    setStatus(isResend ? 'sent' : null);
    if (!isResend) setSentTo(target);
  };

  const id = isLogin ? 'welcome-email' : 'recover-email';
  const label = isLogin ? 'Your email' : 'Email address';
  const hint = isLogin ? "This is your YOZZ login. It can't be changed later." : undefined;
  const idleTitle = isLogin ? 'Create your YOZZ account' : 'Log in';
  const idleDesc = isLogin ? "We'll email you a link to confirm it's you." : undefined;
  const idleResend = sec > 0 ? `Resend link in ${sec}s` : 'Resend link';
  const submitLabel = isLogin ? 'Continue with email' : 'Send recovery link';
  const failure = status !== null && status !== 'sent' ? status : null;
  const variant = isLogin ? 'primary' : 'secondary';
  const desc =
    sentTo !== null
      ? `We sent a ${kind} link to ${sentTo} from no-reply@yozz.app. It works for 10 minutes.`
      : idleDesc;
  const onFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submit(email, false);
  };
  const onEmail = (e: ChangeEvent<HTMLInputElement>) => setEmail(e.target.value);
  const reset = () => {
    setSentTo(null);
    setStatus(null);
  };
  const onResend = () => (sentTo !== null ? submit(sentTo, true) : undefined);
  const errLine = failure && (
    <p role="alert" className="mt-3 text-base text-danger">
      {failure.message}
    </p>
  );
  const inputCfg = {
    id,
    type: 'email',
    required: true,
    autoComplete: 'email',
    value: email,
    disabled: isBusy,
  };

  const body =
    sentTo !== null ? (
      <>
        <div className="flex flex-wrap items-baseline gap-x-6 gap-y-3">
          <LinkButton disabled={isBusy || sec > 0} className="tabular-nums" onClick={onResend}>
            {isBusy ? 'Sending…' : idleResend}
          </LinkButton>
          {sentAction ?? <LinkButton onClick={reset}>Use a different address</LinkButton>}
        </div>
        {status === 'sent' && SENT_MSG}
        {errLine}
        {DEV_NOTE}
      </>
    ) : (
      <>
        {before}
        <form className={cn('space-y-4', !isLogin && 'mt-6')} onSubmit={onFormSubmit}>
          <FieldRow label={label} htmlFor={id} hint={hint} hintTone={hint && 'caution'}>
            <Input
              {...inputCfg}
              autoFocus={isLogin || undefined}
              aria-describedby={hint && `${id}-hint`}
              onChange={onEmail}
            />
          </FieldRow>
          <AuthError failure={failure} />
          <Button type="submit" variant={variant} className={authActionClass} disabled={isBusy}>
            {isBusy ? 'Sending…' : submitLabel}
          </Button>
        </form>
        {after}
      </>
    );

  const title = sentTo !== null ? 'Check your inbox' : idleTitle;
  return (
    <AuthColumn title={title} description={desc} progress={progress} footer={footer}>
      {body}
    </AuthColumn>
  );
};
