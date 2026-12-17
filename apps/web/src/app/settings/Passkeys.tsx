import { PASSKEY_NAME_MAX_LENGTH } from '@yozz.app/vault-contract/constants';
import { useState } from 'react';
import { Button } from '../../ui/Button';
import { FieldRow, Input } from '../../ui/Field';
import { PageSection } from '../../ui/PageSection';
import { fullDate } from '../../ui/time';
import { normalizePasskeyName } from '../../vault/passkey-name';
import { useVault } from '../../vault/session';
import {
  type AccountPasskey,
  addPasskeyToSession,
  listPasskeys,
  removePasskey,
  renamePasskey,
} from '../../vault/unlock';
import { SettingsListRow } from './SettingsPane';
import * as S from './SignInChange';

type Naming = { passkeyId: string; stored: string | null; isNew: boolean; typed: string };

export const PasskeysSection = ({ session, isBusy, error, run }: S.SectionProps<'passkeys'>) => {
  const { setSession } = useVault();
  const { store, userId } = session;
  const { items: passkeys, listError, reload } = S.useSessionList(store, userId, listPasskeys);
  const [isAdded, setIsAdded] = useState(false);
  const [naming, setNaming] = S.useStoreState<Naming | null>(store, null);
  const [removal, setRemoval] = S.useStoreState<AccountPasskey | null>(store, null);

  return (
    <PageSection
      label="Passkeys"
      note="Each passkey you add can log you in on its own. Add one from a device before you need it."
      error={removal || naming ? null : (error ?? listError)}
    >
      {passkeys && (
        <ul className="mb-4">
          {passkeys.map(pk => {
            const [label, added] = [pk.name ?? 'Passkey', fullDate(pk.addedAt)];
            return (
              <SettingsListRow
                key={pk.credentialId}
                title={label}
                meta={`Added ${added}`}
                actions={
                  <span className="-mr-2.5 flex shrink-0 items-center">
                    <Button
                      variant="ghost"
                      disabled={isBusy}
                      aria-label={`Rename ${label} added ${added}`}
                      onClick={() =>
                        setNaming({
                          passkeyId: pk.id,
                          stored: pk.name,
                          isNew: false,
                          typed: pk.name ?? '',
                        })
                      }
                    >
                      Rename
                    </Button>
                    {passkeys.length > 1 && (
                      <Button
                        variant="ghost"
                        disabled={isBusy}
                        aria-label={`Remove ${label} added ${added}`}
                        onClick={() => setRemoval(pk)}
                      >
                        Remove
                      </Button>
                    )}
                  </span>
                }
              />
            );
          })}
        </ul>
      )}
      {passkeys?.length === 1 && (
        <p className="-mt-1 mb-4 text-2xs text-paper-faint">
          This is your only passkey. Add another before you can remove it.
        </p>
      )}
      <div className="space-y-3">
        <Button
          variant="secondary"
          disabled={isBusy}
          onClick={() => {
            setIsAdded(false);
            void run('passkeys', async isCurrent => {
              const added = await addPasskeyToSession({ currentSession: session, isCurrent });
              if (added.outcome !== 'added') return;
              setIsAdded(true);
              setNaming({
                passkeyId: added.passkeyId,
                stored: added.name,
                isNew: true,
                typed: added.name,
              });
              await reload();
            });
          }}
        >
          {isBusy ? 'Waiting for your authenticator…' : 'Add passkey'}
        </Button>
        {isAdded && (
          <p role="status" className="text-base text-paper-dim">
            Added. That passkey can now log you in.
          </p>
        )}
      </div>
      {naming && (
        <S.Modal
          onClose={() => setNaming(null)}
          title={naming.isNew ? 'Name this passkey' : 'Rename passkey'}
          description={
            naming.isNew
              ? 'Pick a name you will recognise in this list. Skip keeps the one it has.'
              : 'Pick a name you will recognise in this list.'
          }
          confirmLabel="Save"
          cancelLabel={naming.isNew ? 'Skip' : 'Cancel'}
          confirmVariant="primary"
          busyLabel="Saving…"
          isConfirmEnabled={naming.isNew || normalizePasskeyName(naming.typed) !== ''}
          error={error}
          onConfirm={async () => {
            const name = normalizePasskeyName(naming.typed) || naming.stored;
            if (name === null) return;
            await S.runInDialog(run, 'passkeys', async isCurrent => {
              await renamePasskey({ userId, passkeyId: naming.passkeyId, name });
              if (isCurrent()) await reload();
            });
          }}
        >
          <div className="mt-4">
            <FieldRow label="Name" htmlFor="passkey-name">
              <Input
                id="passkey-name"
                autoComplete="off"
                autoFocus
                maxLength={PASSKEY_NAME_MAX_LENGTH}
                value={naming.typed}
                onFocus={e => e.currentTarget.select()}
                onChange={e => setNaming({ ...naming, typed: e.target.value })}
              />
            </FieldRow>
          </div>
        </S.Modal>
      )}
      {removal && (
        <S.Modal
          onClose={() => setRemoval(null)}
          title="Remove this passkey?"
          description={`The device or password manager holding the passkey added ${fullDate(removal.addedAt)} can no longer log in to ${session.email}, and every other device is signed out. Your other passkeys still work.`}
          confirmLabel="Remove passkey"
          busyLabel="Removing…"
          error={error}
          onConfirm={() =>
            S.runInDialog(run, 'passkeys', async isCurrent => {
              let nextVer: number | undefined;
              try {
                nextVer = await removePasskey({ userId, credentialId: removal.credentialId });
              } finally {
                if (isCurrent()) await reload();
              }
              if (isCurrent() && nextVer !== undefined) {
                setSession({ ...session, unlockVersion: nextVer });
              }
            })
          }
        />
      )}
    </PageSection>
  );
};
