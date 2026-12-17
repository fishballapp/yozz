import { DRAFT_TOMBSTONE_MS, parseDraftId } from '@yozz.app/mail/compose/draft-record';
import { deleteDraft } from '@yozz.app/mail/compose/draft-vault';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import { draftSending, networkError, notFound, reportFailure } from '../errors.ts';
import { isoOf } from '../mail/rows.ts';
import { printJson } from '../output.ts';
import { Vault } from '../vault/vault.ts';
import { conflictOf, notADraftId } from './drafts.ts';

export const runDiscard = Effect.fn('compose.discard')(
  function* ({ draftId }: Readonly<{ draftId: string }>) {
    if (parseDraftId(draftId) === null) return yield* notADraftId(draftId);
    const now = yield* Clock.currentTimeMillis;
    const discarded = yield* (yield* Vault).use(records => deleteDraft(records, draftId, now));
    switch (discarded.outcome) {
      case 'absent':
        return yield* notFound(`There is no draft ${draftId} to discard`);
      case 'sending':
        return yield* draftSending(
          `The draft ${draftId} is being sent, or waits for you to settle a send in mail.yozz.app, so it can't be discarded`,
        );
      case 'conflict':
        return yield* conflictOf(draftId, discarded.currentDraftId);
      case 'offline':
        return yield* networkError('The draft could not be discarded: YOZZ could not be reached');
      case 'deleted':
        return yield* printJson({
          discarded: true,
          draftId: discarded.draftId,
          restorableUntil: isoOf(now + DRAFT_TOMBSTONE_MS),
        });
    }
  },
  Effect.provide(Vault.layer),
  reportFailure,
);
