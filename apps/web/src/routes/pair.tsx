import { createFileRoute } from '@tanstack/react-router';
import { Pair } from '../app/Pair';

/** Bare, like Log in: handles Direction A (`#<pairingId>`) and Direction B (no fragment). */
export const Route = createFileRoute('/pair')({
  component: PairRoute,
});

function PairRoute() {
  return <Pair />;
}
