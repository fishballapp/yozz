import { useNavigate, useParams } from '@tanstack/react-router';
import { isInbound } from '@yozz.app/mail/addresses/record';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { withCompose } from '../compose/intent';
import { useMail } from '../store/MailProvider';
import { type AgentPort, buildAgentTools } from './tools';

/** Registers WebMCP tools once under one AbortController and reads live state through refs. */
export const AgentTools = () => {
  const mail = useMail();
  const navigate = useNavigate();
  const { view } = useParams({ strict: false });

  const mailRef = useRef(mail);
  mailRef.current = mail;
  const port: AgentPort = {
    ...mail,
    addresses: mail.identities.map(r => ({ address: r.address, isInbound: isInbound(r) })),
    askServers: async query => {
      const { answers, failed } = await mailRef.current.askServersAndWait(query);
      const hosts = new Map(mailRef.current.mailboxes.map(b => [b.address, b.imap.host]));
      return {
        answers,
        failed: failed.map(({ address, failure }) => ({
          address,
          failure,
          reason: describeMailFailure(failure, hosts.get(address) ?? address),
        })),
      };
    },
    setRead: (ids, isRead) => flushSync(() => mail.flagThreads(ids, 'isUnread', !isRead)),
    setStar: (ids, isStarred) => flushSync(() => mail.flagThreads(ids, 'isStarred', isStarred)),
    move: (ids, to) => flushSync(() => mail.moveThreads(ids, to)),
    writeDraft: input => mailRef.current.writeDraft(input),
    removeDraft: draftId => mailRef.current.removeDraft(draftId),
    openThread: ({ id }) =>
      navigate({
        to: '/m/$view/t/$',
        params: { view: view ?? 'unified', _splat: id },
        search: p => p,
      }),
    openDraft: draftKey => navigate({ to: '.', search: withCompose(`draft:${draftKey}`) }),
  };
  // Assigned in render so a tool reading after `flushSync` sees updated state before passive effects.
  const portRef = useRef(port);
  portRef.current = port;

  useEffect(() => {
    const { modelContext } = document;
    if (!modelContext) return;
    const controller = new AbortController();
    void Promise.allSettled(
      buildAgentTools(() => portRef.current).map(tool =>
        modelContext.registerTool(tool, { signal: controller.signal }),
      ),
    ).then(outcomes => {
      for (const outcome of outcomes) {
        if (outcome.status !== 'rejected') continue;
        if (outcome.reason instanceof DOMException && outcome.reason.name === 'AbortError') {
          continue;
        }
        // biome-ignore lint/suspicious/noConsole: a refused tool must be visible in DevTools; the app works without it
        console.warn('WebMCP tool did not register', outcome.reason);
      }
    });
    return () => controller.abort();
  }, []);

  return null;
};
