import { Navigate, useNavigate } from '@tanstack/react-router';
import { cn } from 'cn';
import { type ChangeEvent, type FormEvent, useEffect, useState } from 'react';
import { Button, buttonClass, LinkButton } from '../ui/Button';
import { FieldRow, Input, PasswordInput } from '../ui/Field';
import * as A from './AuthColumn';
import { MagicLinkFlow } from './LinkSentActions';
import { type PairApproveFragment, parseLoginPairApproveHash, scrubLocationHash } from './pairing';
import { useVault } from './session';
import { loginWithPasskey, loginWithPassword } from './unlock';

const footer = A.authPrompt('No account yet?', '/welcome', 'Create one');
const pairCls = cn(buttonClass({ variant: 'secondary' }), 'mt-4', A.authActionClass);
const RECOVER_INTRO = (
  <>
    <h2 className={A.authHeadingClass}>Recover your account</h2>
    <p className={cn('mt-3', A.authProseClass)}>
      A recovery link gets you back into your account, but it can't unlock your saved addresses. You
      start again and add each address back, with a new password from its provider. It takes about
      ten minutes.
    </p>
  </>
);
type Props = { isAccountDeleted?: boolean; cliApproval?: string };

export const Login = ({ isAccountDeleted = false, cliApproval }: Props) => {
  const navigate = useNavigate();
  const { session, isResuming, setSession } = useVault();
  const [mode, setMode] = useState<'login' | 'recover'>('login');
  const { busyKind, isBusy, failure, setFailure, run } = A.usePanelAction<'passkey' | 'password'>();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pairApproval] = useState<PairApproveFragment | null>(() =>
    typeof window !== 'undefined' ? parseLoginPairApproveHash(window.location.hash) : null,
  );

  useEffect(() => {
    if (pairApproval !== null) scrubLocationHash();
  }, [pairApproval]);

  const pairHash = pairApproval && `${pairApproval.pairingId}.${pairApproval.devicePublicKey}`;
  const approvalHref = cliApproval === undefined ? null : `/cli/approve?${cliApproval}`;

  const navigateOnward = () => {
    if (pairHash) return navigate({ to: '/pair/approve', hash: pairHash, replace: true });
    if (approvalHref) return navigate({ href: approvalHref, replace: true });
    return navigate({ to: '/m/$view', params: { view: 'unified' }, search: A.keepSearch });
  };

  if (isResuming) return null;
  if (session !== null) {
    if (pairHash) return <Navigate to="/pair/approve" hash={pairHash} replace />;
    if (approvalHref) return <Navigate to="/cli/approve" href={approvalHref} replace />;
    return <Navigate to="/m/$view" params={{ view: 'unified' }} search={A.keepSearch} replace />;
  }

  const signIn = (panel: 'passkey' | 'password', fn: () => ReturnType<typeof loginWithPasskey>) =>
    run(panel, async () => {
      setSession(await fn());
      void navigateOnward();
    });
  const errOf = (p: 'passkey' | 'password') => (failure?.panel === p ? failure.error : null);

  if (mode === 'recover') {
    const back = <LinkButton onClick={() => setMode('login')}>Back to logging in</LinkButton>;
    const flow = { kind: 'recovery' as const, footer, sentAction: back, before: RECOVER_INTRO };
    return <MagicLinkFlow {...flow} after={<div className="mt-8">{back}</div>} />;
  }

  const act = { className: A.authActionClass, disabled: isBusy };
  const field = (id: string, value: string, set: (v: string) => void) => ({
    id,
    value,
    onChange: (e: ChangeEvent<HTMLInputElement>) => set(e.target.value),
    disabled: isBusy,
  });
  const onPasskey = () => signIn('passkey', () => loginWithPasskey());
  const onPwSubmit = (e: FormEvent) => {
    e.preventDefault();
    void signIn('password', () => loginWithPassword({ email, password }));
  };
  const openRecover = () => {
    setFailure(null);
    setMode('recover');
  };

  return (
    <A.AuthColumn title="Log in" footer={footer}>
      {isAccountDeleted && (
        <p role="status" aria-live="polite" className="mb-6 text-base text-paper">
          Your account was deleted.
        </p>
      )}
      <div className="space-y-4">
        <Button {...act} variant="primary" onClick={onPasskey}>
          {busyKind === 'passkey' ? 'Waiting for your authenticator…' : 'Log in with a passkey'}
        </Button>
        <A.AuthError failure={errOf('passkey')} />
      </div>
      <form className="mt-8 space-y-4 border-t border-rule-soft pt-8" onSubmit={onPwSubmit}>
        <h2 className={A.authHeadingClass}>Or use your password</h2>
        <FieldRow label="Email address" htmlFor="login-email">
          <Input {...field('login-email', email, setEmail)} type="email" autoComplete="email" />
        </FieldRow>
        <FieldRow label="Password" htmlFor="login-password">
          <PasswordInput
            {...field('login-password', password, setPassword)}
            autoComplete="current-password"
          />
        </FieldRow>
        <Button {...act} type="submit" variant="secondary">
          {busyKind === 'password' ? 'Logging in…' : 'Log in'}
        </Button>
        {busyKind === 'password' && (
          <p className="text-2xs text-paper-faint">
            650,000 PBKDF2 rounds, in this tab. The browser cannot report progress on it.
          </p>
        )}
        <A.AuthError failure={errOf('password')} />
      </form>
      <section className="mt-8 border-t border-rule-soft pt-8">
        <h2 className={A.authHeadingClass}>Already logged in elsewhere?</h2>
        <A.AuthLink to="/pair" className={pairCls}>
          Link with another device
        </A.AuthLink>
      </section>
      <LinkButton className="mt-8" onClick={openRecover}>
        Lost your passkey or password?
      </LinkButton>
    </A.AuthColumn>
  );
};
