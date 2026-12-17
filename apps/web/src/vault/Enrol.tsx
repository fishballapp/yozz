import { useNavigate, useSearch } from '@tanstack/react-router';
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { cn } from 'cn';
import { type FormEvent, useEffect, useState } from 'react';
import { Button } from '../ui/Button';
import { FieldHint } from '../ui/Field';
import * as A from './AuthColumn';
import { vaultApi } from './api';
import { isApiConfigured } from './api-base-url';
import { getSession } from './auth-client';
import { PasswordFields } from './PasswordFields';
import { checkPasskeyPrfCapability, type PrfCapability } from './passkey-prf';
import { SetupSteps } from './SetupSteps';
import { PASSKEY_OFFER, vaultFailureOf } from './screen-policy';
import { useVault } from './session';
import * as unlock from './unlock';

type Panel = 'passkey' | 'password' | 'reset';
type Extra = 'login' | 'welcome' | undefined;
type Acc = unlock.VaultAccount;
type Step =
  | { step: 'checking' }
  | { step: 'reset'; account: Acc }
  | { step: 'choose'; account: Acc; prf: PrfCapability };

const EXTRA: Partial<Record<VaultApiError['code'], Exclude<Extra, undefined>>> = {
  CONFLICT: 'login',
  UNAUTHORIZED: 'welcome',
};
const NOTE = 'text-2xs text-paper-faint';
const MIN = unlock.MIN_PASSWORD_LENGTH;
const checkPw = (pw: string, confirm: string) => {
  if (pw.length < MIN) return `Use at least ${MIN} characters.`;
  return pw === confirm ? null : 'The two passwords do not match.';
};
const COMPARE_LINK = (
  <a
    href="https://yozz.app/blog/passkey-or-password"
    target="_blank"
    rel="noreferrer"
    className="text-paper-dim underline underline-offset-2 hover:text-paper"
  >
    How passkeys and passwords compare
  </a>
);

export const Enrol = () => {
  const navigate = useNavigate();
  const { reset } = useSearch({ from: '/enrol' });
  const { setSession, lock } = useVault();
  const [enrolStep, setEnrolStep] = useState<Step>({ step: 'checking' });
  const { busyKind, isBusy, failure, setFailure, run } = A.usePanelAction<Panel, Extra>();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  useEffect(() => {
    if (!isApiConfigured()) return;
    let off = false;
    const go = (to: '/welcome' | '/login') =>
      void navigate({ to, search: A.keepSearch, replace: true });
    const load = async () => {
      try {
        const user = (await getSession())?.data?.user;
        if (off) return;
        if (!user) return go('/welcome');
        const account = { userId: user.id, email: user.email };
        const { mode } = await vaultApi.forAccount(account.userId).getUnlockStatus();
        if (off) return;
        if (mode !== null) {
          return reset === true ? setEnrolStep({ step: 'reset', account }) : go('/login');
        }
        const prf = await checkPasskeyPrfCapability();
        if (!off) setEnrolStep({ step: 'choose', account, prf });
      } catch (err) {
        if (!off) setFailure({ panel: 'reset', error: vaultFailureOf(err) });
      }
    };
    void load();
    return () => {
      off = true;
    };
  }, [navigate, reset, setFailure]);

  const onEnrolErr = (err: unknown): Extra | false => {
    if (err instanceof unlock.AlreadyEnrolledError) {
      void navigate({ to: '/login', search: A.keepSearch });
      return false;
    }
    return err instanceof VaultApiError ? EXTRA[err.code] : undefined;
  };
  const enrolWith = (
    panel: 'passkey' | 'password',
    create: () => ReturnType<typeof unlock.createPasskeyVault>,
  ) =>
    run(
      panel,
      async () => {
        setSession(await create());
        void navigate({
          to: '/settings/new',
          search: ({ reset: _reset, ...previous }) => previous,
          replace: true,
        });
      },
      onEnrolErr,
    );

  const act = { className: A.authActionClass, disabled: isBusy };
  const renderError = (panel: Panel) =>
    failure?.panel !== panel ? null : (
      <div className="mt-3 space-y-2">
        <A.AuthError failure={failure.error} />
        {failure.extra === 'login' && <A.AuthLink to="/login">Log in instead</A.AuthLink>}
        {failure.extra === 'welcome' && <A.AuthLink to="/welcome">Request a new link</A.AuthLink>}
      </div>
    );

  if (enrolStep.step === 'checking') {
    return (
      <A.AuthColumn title="Setting up your login" description="Checking your link…">
        <A.AuthError failure={failure?.error ?? null} />
      </A.AuthColumn>
    );
  }

  if (enrolStep.step === 'reset') {
    const onReset = () =>
      run('reset', async () => {
        await unlock.resetVaultAccount(enrolStep.account.userId);
        await lock();
        const prf = await checkPasskeyPrfCapability();
        setEnrolStep({ step: 'choose', account: enrolStep.account, prf });
      });
    return (
      <A.AuthColumn
        title="Start again"
        description="The recovery link got you into your account, but it can't unlock your saved addresses. Starting again deletes everything YOZZ stores for you, so you add each address back. Revoke each old password at its provider and make a new one."
        footer={<A.AuthLink to="/login">Cancel and log in</A.AuthLink>}
      >
        <Button {...act} variant="danger" onClick={onReset}>
          {busyKind === 'reset' ? 'Starting again…' : 'Start again'}
        </Button>
        {renderError('reset')}
      </A.AuthColumn>
    );
  }

  const { account, prf } = enrolStep;
  const { canOffer, note } = PASSKEY_OFFER[prf];
  const onPasskey = () => enrolWith('passkey', () => unlock.createPasskeyVault({ account }));
  const onPwSubmit = (e: FormEvent) => {
    e.preventDefault();
    const msg = checkPw(password, confirmPassword);
    if (msg !== null) {
      return setFailure({ panel: 'password', error: { message: msg, isReportable: false } });
    }
    void enrolWith('password', () => unlock.createPasswordVault({ account, password }));
  };
  const pwVariant = canOffer ? 'secondary' : 'primary';
  const desc = (
    <>
      {canOffer
        ? 'Pick a passkey or a password to unlock your saved addresses. You can switch later in Settings. '
        : 'You can switch to a passkey later in Settings on a supported browser. '}
      {COMPARE_LINK}.
    </>
  );

  return (
    <A.AuthColumn
      title={canOffer ? 'Choose how you log in' : 'Set a password'}
      description={desc}
      progress={<SetupSteps current={2} />}
      footer={<A.AuthLink to="/login">Log in instead</A.AuthLink>}
    >
      {canOffer ? (
        <div className="space-y-4">
          <h2 className={A.authHeadingClass}>Passkey (more secure)</h2>
          <p className={A.authProseClass}>
            Your browser asks twice: once to create it, once to unlock YOZZ. Needs a browser and
            authenticator with passkey encryption.
          </p>
          {note !== null && <p className={NOTE}>{note}</p>}
          <Button {...act} variant="secondary" onClick={onPasskey}>
            {busyKind === 'passkey' ? 'Waiting for your authenticator…' : 'Create passkey'}
          </Button>
          {renderError('passkey')}
        </div>
      ) : (
        <p className={cn('mb-5', NOTE)}>{note}</p>
      )}
      <form
        className={cn('space-y-4', canOffer && 'mt-6 border-t border-rule-soft pt-6')}
        onSubmit={onPwSubmit}
      >
        {canOffer && <h2 className={A.authHeadingClass}>Password</h2>}
        <p className={A.authProseClass}>Works in any browser.</p>
        <PasswordFields
          idPrefix="enrol"
          password={password}
          confirmPassword={confirmPassword}
          onPassword={setPassword}
          onConfirmPassword={setConfirmPassword}
          isDisabled={isBusy}
          autoFocus={false}
        />
        <FieldHint tone="caution">
          We can't reset it. If you forget it, you start again and add your addresses back.
        </FieldHint>
        <Button {...act} type="submit" variant={pwVariant}>
          {busyKind === 'password' ? 'Creating…' : 'Create password'}
        </Button>
        {busyKind === 'password' && <p className={NOTE}>This takes a few seconds.</p>}
        {renderError('password')}
      </form>
    </A.AuthColumn>
  );
};
