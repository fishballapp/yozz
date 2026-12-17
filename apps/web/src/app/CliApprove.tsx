import { Navigate } from '@tanstack/react-router';
import type { CliApproveQuery } from '@yozz.app/vault-contract/cli-keys';
import { useState } from 'react';
import { AuthColumn } from '../vault/AuthColumn';
import { approveCliLogin, cliCallbackUrl, parseCliApproveQuery } from '../vault/cli-keys';
import { useVault } from '../vault/session';
import * as P from './pairing-ui';
import { freshReason, useSignInChange } from './settings/SignInChange';

const CMD = <span className="font-mono text-paper">yozz login</span>;
const CLI_GRANTS = {
  lead: 'This computer can read, triage, draft and send your mail through YOZZ',
  tail: ' until you revoke its key in Settings → Account.',
  caveat: 'Revoking stops it from then on. It cannot take back what it has already read.',
};

export const CliApprove = ({ search }: { search: string }) => {
  const { session, isResuming } = useVault();
  const query = parseCliApproveQuery(search);
  if (query === null) {
    return (
      <P.AuthScreen
        title="This link isn’t a YOZZ CLI approval"
        body={
          <>
            Part of it is missing or is not what {CMD} writes. Run {CMD} in your terminal again and
            open the link it prints.
          </>
        }
        action={<P.AppReturnLink isSignedIn clearSearch />}
      />
    );
  }
  if (isResuming) return null;
  if (!session) {
    return <Navigate to="/login" search={{ approve: search.replace(/^\?/, '') }} replace />;
  }
  return <Approval query={query} />;
};

const Approval = ({ query }: { query: CliApproveQuery }) => {
  const { session } = useVault();
  const { busy, failures, run, confirmDialog } = useSignInChange<'approve'>({
    approve: freshReason('Approving a CLI', 'Your approval goes through'),
  });
  const [answer, setAnswer] = useState<'approved' | 'denied' | null>(null);
  if (!session) return null;

  return (
    <AuthColumn
      title="Approve a command-line client"
      description={<>{CMD} is asking to open your mail from a terminal.</>}
    >
      <P.PairingCommitView
        publicKey={query.publicKey}
        codeNote="Check that your terminal shows this same code. If it shows another, someone else made this link: deny it."
        email={session.email}
        extraRow={['Computer', query.name]}
        grants={CLI_GRANTS}
        isDisabled={busy !== null || answer !== null}
        isApproving={busy === 'approve'}
        onApprove={() =>
          void run('approve', async isCurrent => {
            const approved = await approveCliLogin({ session, query, isCurrent });
            if (approved.outcome !== 'approved') return;
            setAnswer('approved');
            window.location.replace(approved.callbackUrl);
          })
        }
        onDeny={() => {
          setAnswer('denied');
          window.location.replace(
            cliCallbackUrl(query.port, { state: query.state, error: 'denied' }),
          );
        }}
        answer={
          answer && {
            text:
              answer === 'approved'
                ? 'Approved. Your terminal takes it from here.'
                : 'Denied. Your terminal has been told.',
          }
        }
        error={failures.approve ?? null}
      />
      {confirmDialog}
    </AuthColumn>
  );
};
