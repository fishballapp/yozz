import { Navigate } from '@tanstack/react-router';
import { keepCompose } from '../../compose/intent';
import { useMail } from '../../store/MailProvider';
import { useMediaQuery } from '../../ui/chrome';
import { byRole } from '../Settings';
import { AddAddress } from './AddAddress';

export const SettingsHome = () => {
  const { identities, areAddressesLoaded } = useMail();
  const isWide = useMediaQuery('(min-width: 64rem)');
  const first = identities.toSorted(byRole)[0];
  if (!first) return areAddressesLoaded ? <AddAddress /> : null;
  if (!isWide) return null;
  return (
    <Navigate
      to="/settings/a/$address"
      params={{ address: first.address }}
      search={keepCompose}
      replace
    />
  );
};
