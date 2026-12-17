import * as Effect from 'effect/Effect';
import { reportFailure } from '../errors.ts';
import { printJson } from '../output.ts';
import { listAddresses, Vault } from '../vault/vault.ts';

export const runWhoami = Effect.fn('account.whoami')(
  function* () {
    const { account } = yield* Vault;
    const addresses = (yield* listAddresses).map(({ address, senderName, imap }) => ({
      address,
      ...(senderName !== undefined && { name: senderName }),
      receives: imap !== undefined,
    }));
    yield* printJson({ ...account, addresses });
  },
  Effect.provide(Vault.layer),
  reportFailure,
);
