import { useNavigate } from '@tanstack/react-router';
import { Button } from '../../ui/Button';
import { PageSection } from '../../ui/PageSection';
import { PASSKEY_OFFER } from '../../vault/screen-policy';
import { useVault } from '../../vault/session';
import { switchModeToPasskey } from '../../vault/unlock';
import { ACCOUNT_BACK, SettingsPane } from './SettingsPane';
import { AccountLink, usePasskeyOffer, useSignInChange } from './SignInChange';

export const SwitchToPasskey = () => {
  const navigate = useNavigate();
  const { session, setSession } = useVault();
  const offer = usePasskeyOffer();
  const { busy, failures, run, confirmDialog } = useSignInChange<'switch'>();
  if (!session) return null;

  return (
    <SettingsPane title="Switch to a passkey" subline={session.email} back={ACCOUNT_BACK}>
      {session.mode === 'passkey' ? (
        <PageSection label="Passkey" note="You already log in with a passkey.">
          <AccountLink>Back to Account</AccountLink>
        </PageSection>
      ) : (
        <PageSection
          label="Passkey"
          note="Your password stops working for logging in, and a passkey takes its place. Your addresses stay as they are."
          error={failures.switch?.message}
        >
          {offer?.canOffer ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                disabled={busy !== null}
                onClick={() =>
                  void run('switch', async isCurrent => {
                    const res = await switchModeToPasskey({ currentSession: session, isCurrent });
                    if (res.outcome !== 'switched') return;
                    setSession(res.session);
                    void navigate({ to: '/settings/account' });
                  })
                }
              >
                {busy === 'switch' ? 'Waiting for your authenticator…' : 'Switch to a passkey'}
              </Button>
              <AccountLink variant="ghost">Cancel</AccountLink>
            </div>
          ) : (
            <p className="text-base text-paper-dim">
              {offer?.note ?? PASSKEY_OFFER.unsupported.note}
            </p>
          )}
        </PageSection>
      )}
      {confirmDialog}
    </SettingsPane>
  );
};
