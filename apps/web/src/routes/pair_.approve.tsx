import { createFileRoute } from '@tanstack/react-router';
import { PairApprove } from '../app/PairApprove';

/**
 * `pair_` keeps this page beside `/pair`, not inside it: `/pair` renders no outlet.
 * Direction B approval page reading `#<pairingId>.<devicePublicKey>`.
 */
export const Route = createFileRoute('/pair_/approve')({
  component: PairApproveRoute,
});

function PairApproveRoute() {
  return <PairApprove />;
}
