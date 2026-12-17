import { useState } from 'react';
import { useRemoteImages } from '../../threads/remote-images-context';
import { Button } from '../../ui/Button';
import { PageSection } from '../../ui/PageSection';
import { fullDate } from '../../ui/time';
import { vaultErrorMessage } from '../../vault/screen-policy';
import { SettingsListRow, SettingsPane } from './SettingsPane';

export const RemoteImages = () => {
  const { isReady, trustedSenders, forget } = useRemoteImages();
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const remove = async (address: string) => {
    setRemoving(address);
    setError(null);
    try {
      await forget(address);
    } catch (f) {
      setError(vaultErrorMessage(f));
    } finally {
      setRemoving(null);
    }
  };

  return (
    <SettingsPane title="Remote images">
      <PageSection
        label="Always load from"
        note="Images from these senders load without asking, when the message passes the sender's signature check. Add a sender from any message of theirs that passes."
        error={error}
      >
        {isReady && trustedSenders.length === 0 && (
          <p className="text-base text-paper-faint">No senders yet.</p>
        )}
        <ul>
          {trustedSenders.map(({ address, addedAt }) => (
            <SettingsListRow
              key={address}
              title={address}
              meta={`Added ${fullDate(addedAt)}`}
              actions={
                <Button
                  variant="ghost"
                  disabled={removing !== null}
                  aria-label={`Stop loading images from ${address}`}
                  className="-mr-2.5"
                  onClick={() => void remove(address)}
                >
                  {removing === address ? 'Removing…' : 'Remove'}
                </Button>
              }
            />
          ))}
        </ul>
      </PageSection>
    </SettingsPane>
  );
};
