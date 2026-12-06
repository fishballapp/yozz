// @vitest-environment jsdom

import { fakeRecordStore } from '@yozz.app/mail/testing/fake-record-store';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import {
  forgetConsent,
  MAX_REMEMBERED_ID_LENGTH,
  readConsents,
  rememberConsent,
} from './remote-images';
import { RemoteImagesStoreProvider, useRemoteImages } from './remote-images-context';

const flushMicrotasks = async () => {
  for (let turn = 0; turn < 15; turn += 1) await Promise.resolve();
};

it('writes one consent change at a time, forgetting included, so a device never reads past its own write in flight', async () => {
  const { store } = fakeRecordStore();
  let inFlight = 0;
  let mostInFlight = 0;
  const writes: PromiseWithResolvers<void>[] = [];
  const slow: RecordStore = {
    ...store,
    put: async input => {
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      const gate = Promise.withResolvers<void>();
      writes.push(gate);
      await gate.promise;
      await store.put(input);
      inFlight -= 1;
    },
  };
  let remoteImages: ReturnType<typeof useRemoteImages> | undefined;
  const Probe = () => {
    remoteImages = useRemoteImages();
    return null;
  };
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RemoteImagesStoreProvider store={slow}>
        <Probe />
      </RemoteImagesStoreProvider>,
    ),
  );
  let unconsentDone: Promise<void> | undefined;
  await act(async () => {
    remoteImages?.consent({ messageId: 'mid/<1@x>', sender: 'a@x.example' });
    remoteImages?.consent({ messageId: 'mid/<2@x>', sender: 'a@x.example' });
    remoteImages?.consent({ messageId: 'mid/<3@x>', sender: 'a@x.example' });
    // Queued behind the three consents, so once the vault has it, so have they.
    unconsentDone = remoteImages?.unconsent({ messageId: 'mid/<3@x>', sender: 'a@x.example' });
    await flushMicrotasks();
  });
  for (let step = 0; step < 4; step += 1) {
    expect(writes).toHaveLength(step + 1);
    expect(inFlight).toBe(1);
    await act(async () => {
      writes[step]?.resolve();
      await flushMicrotasks();
    });
  }
  await act(async () => unconsentDone);
  expect(mostInFlight).toBe(1);
  expect((await readConsents(store)).consents.map(consent => consent.messageId)).toEqual([
    'mid/<1@x>',
    'mid/<2@x>',
  ]);
  await act(async () => root.unmount());
});

/** The provider over `store`, and a handle on what it offers. */
const mount = async (store: RecordStore) => {
  const handle: { current?: ReturnType<typeof useRemoteImages> } = {};
  const Probe = () => {
    handle.current = useRemoteImages();
    return null;
  };
  const root = createRoot(document.createElement('div'));
  await act(async () =>
    root.render(
      <RemoteImagesStoreProvider store={store}>
        <Probe />
      </RemoteImagesStoreProvider>,
    ),
  );
  const remoteImages = () => {
    if (handle.current === undefined) throw new Error('not mounted');
    return handle.current;
  };
  return { remoteImages, unmount: () => act(async () => root.unmount()) };
};

const settle = () => act(flushMicrotasks);
const consentTo = (n: number) => ({ messageId: `mid/<${n}@x>`, sender: 'a@x.example' });

it("takes another device's removal from the vault's answer, not this tab's memory", async () => {
  const { store } = fakeRecordStore();
  await rememberConsent(store, consentTo(1));
  const tab = await mount(store);
  await settle();
  expect(tab.remoteImages().isConsented(consentTo(1))).toBe(true);

  // The phone forgets message 1; this tab then loads message 2.
  await forgetConsent(store, consentTo(1));
  await act(async () => tab.remoteImages().consent(consentTo(2)));
  await settle();
  expect(tab.remoteImages().isConsented(consentTo(1))).toBe(false);
  expect(tab.remoteImages().isConsented(consentTo(2))).toBe(true);
  await tab.unmount();
});

it('keeps a message stopped while its earlier consent is still on its way, and if the forget fails', async () => {
  const { store } = fakeRecordStore();
  const gate = Promise.withResolvers<void>();
  let puts = 0;
  const gated: RecordStore = {
    ...store,
    put: async input => {
      puts += 1;
      if (puts === 1) await gate.promise;
      // The forget behind it never reaches the vault.
      if (puts === 2) throw new TypeError('Failed to fetch');
      return store.put(input);
    },
  };
  const tab = await mount(gated);
  await settle();
  await act(async () => tab.remoteImages().consent(consentTo(1)));
  // Settled into a value at once, so the rejection is never left unhandled.
  const stopped = tab
    .remoteImages()
    .unconsent(consentTo(1))
    .then(
      () => 'stored',
      (error: unknown) => String(error),
    );
  await act(async () => gate.resolve());
  expect(await stopped).toBe('TypeError: Failed to fetch');
  await settle();
  expect(tab.remoteImages().isConsented(consentTo(1))).toBe(false);
  await tab.unmount();
});

it('stays stopped once the vault confirms the Stop, though the consent before it failed', async () => {
  const { store } = fakeRecordStore();
  let isOffline = true;
  const flaky: RecordStore = {
    ...store,
    put: async input => {
      if (isOffline) throw new TypeError('Failed to fetch');
      return store.put(input);
    },
  };
  const tab = await mount(flaky);
  await settle();
  await act(async () => tab.remoteImages().consent(consentTo(1)));
  await settle();
  expect(tab.remoteImages().isConsented(consentTo(1))).toBe(true);

  isOffline = false;
  await act(() => tab.remoteImages().unconsent(consentTo(1)));
  await settle();
  expect(tab.remoteImages().isConsented(consentTo(1))).toBe(false);
  await tab.unmount();
});

it('keeps a consent made after a Stop that is still on its way', async () => {
  const { store } = fakeRecordStore();
  await rememberConsent(store, consentTo(1));
  const tab = await mount(store);
  await settle();
  await act(async () => {
    const stopped = tab.remoteImages().unconsent(consentTo(1));
    tab.remoteImages().consent(consentTo(1));
    await stopped;
  });
  await settle();
  expect(tab.remoteImages().isConsented(consentTo(1))).toBe(true);
  expect((await readConsents(store)).consents).toEqual([consentTo(1)]);
  await tab.unmount();
});

it('stops a message whose id is too long to remember', async () => {
  const { store } = fakeRecordStore();
  const tab = await mount(store);
  await settle();
  const long = {
    messageId: `mid/<${'x'.repeat(MAX_REMEMBERED_ID_LENGTH)}@x>`,
    sender: 'a@x.example',
  };
  await act(async () => tab.remoteImages().consent(long));
  expect(tab.remoteImages().isConsented(long)).toBe(true);

  await act(() => tab.remoteImages().unconsent(long));
  await settle();
  expect(tab.remoteImages().isConsented(long)).toBe(false);
  await tab.unmount();
});

it('trusts an address once whatever its case, and another session reads it back', async () => {
  const { store } = fakeRecordStore();
  const tab = await mount(store);
  await settle();
  await act(() => tab.remoteImages().trust('News@x.example'));
  await act(() => tab.remoteImages().trust('news@x.example'));
  expect(tab.remoteImages().trustedSenders).toHaveLength(1);
  expect(tab.remoteImages().trustOf('NEWS@x.example')?.address).toBe('news@x.example');
  await tab.unmount();

  const next = await mount(store);
  await settle();
  expect(next.remoteImages().trustOf('news@x.example')).toBeDefined();
  await next.unmount();
});
