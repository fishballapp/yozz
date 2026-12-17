import { PASSKEY_NAME_MAX_LENGTH } from '@yozz.app/vault-contract/constants';
import * as Command from 'effect/cli/Command';
import * as Flag from 'effect/cli/Flag';
import { lazily } from '../command.ts';

export const loginCommand = Command.make(
  'login',
  {
    name: Flag.String('name').pipe(
      Flag.withDescription(
        "What mail.yozz.app's Settings calls this key; defaults to this machine's hostname",
      ),
      Flag.filter(
        name => name.trim().length >= 1 && name.trim().length <= PASSKEY_NAME_MAX_LENGTH,
        () => `Expected: a name of 1 to ${PASSKEY_NAME_MAX_LENGTH} characters`,
      ),
      Flag.optional,
    ),
  },
  lazily(
    () => import('./login.ts'),
    ({ runLogin }, args) => runLogin(args),
  ),
).pipe(
  Command.withShortDescription('Approve this CLI from an unlocked mail.yozz.app tab'),
  Command.withDescription(
    'Approve this CLI in an unlocked mail.yozz.app tab and save its key to $XDG_CONFIG_HOME/yozz/credentials.json (0600); for CI use YOZZ_CLI_KEY. Prints pairing code + URL on stderr, revokes any previous file key on overwrite.\n\nOutput: { "email", "keyId", "name" }',
  ),
  Command.withExamples([
    { command: 'yozz login', description: 'Named after this machine' },
    { command: 'yozz login --name "CI runner"', description: 'With the name Settings shows' },
  ]),
);

export const logoutCommand = Command.make(
  'logout',
  {},
  lazily(
    () => import('./logout.ts'),
    ({ runLogout }) => runLogout(),
  ),
).pipe(
  Command.withShortDescription('Revoke this CLI key, delete its cache and credentials'),
  Command.withDescription(
    'Revoke this CLI key on YOZZ and remove local credentials (unless from YOZZ_CLI_KEY), revision marks and mail cache.\n\nOutput: { "loggedOut": true }',
  ),
  Command.withExamples([{ command: 'yozz logout', description: 'Revoke and forget this key' }]),
);

export const whoamiCommand = Command.make(
  'whoami',
  {},
  lazily(
    () => import('./whoami.ts'),
    ({ runWhoami }) => runWhoami(),
  ),
).pipe(
  Command.withShortDescription('The account, this CLI key, and every address'),
  Command.withDescription(
    'Show the account, key source ("file" or "env") and vault addresses.\n\nOutput: { "email", "userId", "keyId", "source", "addresses": [{ "address", "name"?, "receives" }] }',
  ),
  Command.withExamples([{ command: 'yozz whoami', description: 'Which account and addresses' }]),
);
