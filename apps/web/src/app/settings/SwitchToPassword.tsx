import { useNavigate } from '@tanstack/react-router';
import { useVault } from '../../vault/session';
import { switchModeToPassword } from '../../vault/unlock';
import { PasswordChangePane } from './SignInChange';

export const SwitchToPassword = () => {
  const navigate = useNavigate();
  const { setSession } = useVault();
  return (
    <PasswordChangePane
      title="Switch to a password"
      idPrefix="switch"
      note="If you forget this password, nobody can recover your saved addresses, not even us. You would add them again."
      onSave={async ({ session, isCurrent, password }) => {
        const res = await switchModeToPassword({ currentSession: session, isCurrent, password });
        if (res.outcome === 'ended') return;
        setSession(res.session);
        void navigate({ to: '/settings/account' });
      }}
    />
  );
};
