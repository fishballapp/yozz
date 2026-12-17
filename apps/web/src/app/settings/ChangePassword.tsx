import { useNavigate } from '@tanstack/react-router';
import { useVault } from '../../vault/session';
import { changePasswordOfSession } from '../../vault/unlock';
import { PasswordChangePane } from './SignInChange';

export const ChangePassword = () => {
  const navigate = useNavigate();
  const { setSession } = useVault();
  return (
    <PasswordChangePane
      title="Change password"
      idPrefix="change"
      passwordLabel="New password"
      needsCurrentPassword
      note="Your other devices are signed out, and log in again with the new password. If you forget it, nobody can recover your saved addresses, not even us. You would add them again."
      onSave={async ({ session, isCurrent, currentPassword, password }) => {
        const res = await changePasswordOfSession({
          currentSession: session,
          isCurrent,
          currentPassword,
          newPassword: password,
        });
        if (res.outcome === 'ended') return;
        setSession(res.session);
        void navigate({ to: '/settings/account', search: { notice: 'changed' } });
      }}
    />
  );
};
