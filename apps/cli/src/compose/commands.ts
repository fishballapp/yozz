import * as Argument from 'effect/cli/Argument';
import * as Command from 'effect/cli/Command';
import * as Flag from 'effect/cli/Flag';
import { lazily, optionalString } from '../command.ts';

export const draftCommand = Command.make(
  'draft',
  {
    reply: optionalString('reply', 'Reply to this message id: recipients, quote and headers set'),
    replyAll: optionalString('reply-all', 'Reply to everyone on this message id'),
    forward: optionalString('forward', 'Forward this message id, with its attachments'),
    inReplyTo: optionalString(
      'in-reply-to',
      'Set In-Reply-To and References on a new draft (raw <id@domain>, no mid/ prefix; mutually exclusive with --reply, --reply-all, --forward, --edit)',
    ),
    edit: optionalString('edit', 'Change this draftId; only the fields given change'),
    from: optionalString('from', 'One of your addresses (see `yozz whoami`)'),
    to: optionalString('to', 'Recipients, comma-separated'),
    cc: optionalString('cc', 'Cc recipients, comma-separated'),
    bcc: optionalString('bcc', 'Bcc recipients, comma-separated'),
    subject: optionalString('subject', 'The subject'),
    text: optionalString(
      'text',
      'Body as markdown, @file to read a file, or - for stdin; above any quote',
    ),
    attach: Flag.String('attach').pipe(
      Flag.withDescription('Attach a file; repeat for more (25 MiB in all)'),
      Flag.atLeast(0),
    ),
  },
  lazily(
    () => import('./draft.ts'),
    ({ runDraft }, args) => runDraft(args),
  ),
).pipe(
  Command.withShortDescription('Write or change a draft; prints exactly what send will send'),
  Command.withDescription(
    'Create, reply/forward, or --edit a vault draft and print the exact payload `yozz send <draftId>` will send.\n\nUse --in-reply-to <messageId> on a fresh draft (requires --from; mutually exclusive with --reply, --reply-all, --forward, and --edit) to set In-Reply-To and References to a raw <id@domain> with no mid/ prefix and no quote or IMAP lookup.\n\nOutput: { "notice", "draft": { "id", "draftId", "url", "from", "to", "cc", "bcc", "text", "attachments", "threadId"?, "inReplyTo"?, "untrusted": { "subject", "quote"? } }, "syncedAt"? }',
  ),
  Command.withExamples([
    {
      command: "yozz draft --reply 'mid/<01J9XYZ@stripe.com>' --text @reply.md",
      description: 'Reply from file',
    },
    {
      command:
        "yozz draft --from jason@fishball.ltd --to kate@example.com --subject 'Notes' --text - < notes.md",
      description: 'New message from stdin',
    },
    {
      command:
        "yozz draft --from jason@fishball.ltd --to kate@example.com --subject 'Re: Receipt' --in-reply-to '<receipt-123@feedback.fishball.app>' --text 'Got it, thanks.'",
      description: 'New draft replying to an external Message-ID',
    },
  ]),
);

const draftIdArgument = Argument.String('draftId').pipe(
  Argument.withDescription('The versioned draftId the last `yozz draft` printed'),
);

export const sendCommand = Command.make(
  'send',
  { draftId: draftIdArgument },
  lazily(
    () => import('./send.ts'),
    ({ runSend }, args) => runSend(args),
  ),
).pipe(
  Command.withShortDescription('Send exactly the draft version named'),
  Command.withDescription(
    `Send exactly the draft version named, from its From address's own mail server (SMTP), then keep a copy in its Sent folder. A draft changed since that draftId is a Conflict naming its newest version (currentDraftId): read it, then send that.

Repeating it never sends twice. A send that went through answers "replayed": true, and one that went out but did not finish (its Sent copy, say) is finished, never sent again. When nobody saw the mail server's answer, it fails with SendUnconfirmed: the person checks Sent and settles it in mail.yozz.app. SendRefused means the server said no, or an attached file could not be read: nothing went out, and the draft can be sent again.

"sentCopy": "pending" means it went out but the copy in Sent is not stored yet, and "sentCopyError" says why; sending the same draftId again stores it. "none" means it went out and no copy was kept: the address's mailbox has no Sent folder, or the person finished it without one in mail.yozz.app, and sending again changes nothing.

Output: { "sent": true, "replayed", "messageId", "threadId", "sentCopy", "url" }`,
  ),
  Command.withExamples([
    { command: "yozz send '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d@1'", description: 'Send it' },
  ]),
);

export const discardCommand = Command.make(
  'discard',
  { draftId: draftIdArgument },
  lazily(
    () => import('./discard.ts'),
    ({ runDiscard }, args) => runDiscard(args),
  ),
).pipe(
  Command.withShortDescription('Throw a draft away'),
  Command.withDescription(
    'Soft-delete a draft (restorable for 30 days).\n\nOutput: { "discarded": true, "draftId", "restorableUntil" }',
  ),
  Command.withExamples([
    {
      command: "yozz discard '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d@2'",
      description: 'Discard it',
    },
  ]),
);
