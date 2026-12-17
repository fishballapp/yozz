import { Button } from '../../ui/Button';
import { PageSection } from '../../ui/PageSection';
import { fullDate } from '../../ui/time';
import { type AccountCliKey, listCliKeys, revokeCliKey } from '../../vault/cli-keys';
import { SettingsListRow } from './SettingsPane';
import * as S from './SignInChange';

export const CLI_KEY_FRESH_SIGN_IN = S.freshReason('Revoking a CLI key', 'The key is revoked');

export const CliKeysSection = ({
  session: { store, userId },
  isBusy,
  error,
  run,
}: S.SectionProps<'cliKeys'>) => {
  const { items: keys, listError, reload } = S.useSessionList(store, userId, listCliKeys);
  const [target, setTarget] = S.useStoreState<AccountCliKey | null>(store, null);

  return (
    <PageSection
      label="CLI keys"
      note="Each key lets the yozz command on one computer open your mail. Revoke one you no longer use."
      error={target ? null : (error ?? listError)}
    >
      {keys?.length === 0 && (
        <p className="text-2xs text-paper-faint">
          No CLI keys yet. Run <span className="font-mono text-paper-dim">yozz login</span> in a
          terminal to add one.
        </p>
      )}
      {keys && keys.length > 0 && (
        <ul>
          {keys.map(key => {
            const used =
              key.lastUsedAt === null ? 'Never used' : `Last used ${fullDate(key.lastUsedAt)}`;
            return (
              <SettingsListRow
                key={key.keyId}
                title={key.name}
                meta={`${key.pairingCode} · Added ${fullDate(key.createdAt)} · ${used}`}
                actions={
                  <Button
                    variant="ghost"
                    className="-mr-2.5 shrink-0"
                    disabled={isBusy}
                    aria-label={`Revoke ${key.name} (${key.pairingCode})`}
                    onClick={() => setTarget(key)}
                  >
                    Revoke
                  </Button>
                }
              />
            );
          })}
        </ul>
      )}
      {target && (
        <S.Modal
          onClose={() => setTarget(null)}
          title="Revoke this key?"
          description={`yozz on ${target.name} (${target.pairingCode}) can no longer open your mail. What it has already read stays on that computer.`}
          confirmLabel="Revoke key"
          busyLabel="Revoking…"
          error={error}
          onConfirm={() =>
            S.runInDialog(run, 'cliKeys', async isCurrent => {
              try {
                await revokeCliKey({ userId, keyId: target.keyId });
              } finally {
                if (isCurrent()) await reload();
              }
            })
          }
        />
      )}
    </PageSection>
  );
};
