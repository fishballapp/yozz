import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COOKIE_CONSENT_CHANGE_EVENT,
  COOKIE_CONSENT_KEY,
  getConsent,
  onConsentChange,
  setConsent,
} from './consent';

class MemoryStorage implements Storage {
  private store = new Map<string, string>();
  get length() {
    return this.store.size;
  }
  clear() {
    this.store.clear();
  }
  getItem(key: string) {
    return this.store.get(key) ?? null;
  }
  key(index: number) {
    return Array.from(this.store.keys())[index] ?? null;
  }
  removeItem(key: string) {
    this.store.delete(key);
  }
  setItem(key: string, value: string) {
    this.store.set(key, String(value));
  }
}

describe('consent store', () => {
  let memoryStorage: MemoryStorage;
  let stubWindow: EventTarget & { localStorage: Storage };

  beforeEach(() => {
    memoryStorage = new MemoryStorage();
    stubWindow = Object.assign(new EventTarget(), {
      get localStorage() {
        return memoryStorage;
      },
    });
    vi.stubGlobal('window', stubWindow);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('performs get/set round-trip for granted and denied', () => {
    expect(getConsent()).toBeNull();

    setConsent('granted');
    expect(getConsent()).toBe('granted');
    expect(memoryStorage.getItem(COOKIE_CONSENT_KEY)).toBe('granted');

    setConsent('denied');
    expect(getConsent()).toBe('denied');
    expect(memoryStorage.getItem(COOKIE_CONSENT_KEY)).toBe('denied');
  });

  it('stores nothing until the visitor chooses', () => {
    expect(getConsent()).toBeNull();
    onConsentChange(() => {});

    expect(memoryStorage.length).toBe(0);
  });

  it('returns null for invalid stored values', () => {
    for (const invalid of ['unknown_value', '', 'TRUE']) {
      memoryStorage.setItem(COOKIE_CONSENT_KEY, invalid);
      expect(getConsent()).toBeNull();
    }
  });

  it('fires change event and unsubscribes properly', () => {
    const callback = vi.fn();
    const unsubscribe = onConsentChange(callback);

    setConsent('granted');
    expect(callback).toHaveBeenCalledWith('granted');
    expect(callback).toHaveBeenCalledTimes(1);

    setConsent('denied');
    expect(callback).toHaveBeenCalledWith('denied');
    expect(callback).toHaveBeenCalledTimes(2);

    unsubscribe();
    setConsent('granted');
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it('ignores change events with invalid detail payloads', () => {
    const callback = vi.fn();
    onConsentChange(callback);

    stubWindow.dispatchEvent(new CustomEvent(COOKIE_CONSENT_CHANGE_EVENT, { detail: 'maybe' }));
    stubWindow.dispatchEvent(new CustomEvent(COOKIE_CONSENT_CHANGE_EVENT, { detail: null }));

    expect(callback).not.toHaveBeenCalled();
  });

  it('still notifies listeners and does not throw when storage read/write throws', () => {
    const callback = vi.fn();
    onConsentChange(callback);

    vi.spyOn(memoryStorage, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError: The operation is insecure.');
    });
    expect(getConsent()).toBeNull();

    vi.spyOn(memoryStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(() => setConsent('granted')).not.toThrow();
    expect(callback).toHaveBeenCalledExactlyOnceWith('granted');
  });

  it('still notifies listeners and does not throw when window.localStorage getter throws', () => {
    const callback = vi.fn();
    onConsentChange(callback);

    Object.defineProperty(stubWindow, 'localStorage', {
      get() {
        throw new Error('SecurityError: Storage access is denied');
      },
    });

    expect(getConsent()).toBeNull();
    expect(() => setConsent('denied')).not.toThrow();
    expect(callback).toHaveBeenCalledExactlyOnceWith('denied');
  });

  it('degrades to null and no-ops when window is undefined (SSR)', () => {
    vi.stubGlobal('window', undefined);

    const callback = vi.fn();
    const unsubscribe = onConsentChange(callback);

    expect(getConsent()).toBeNull();
    expect(() => setConsent('granted')).not.toThrow();
    expect(() => unsubscribe()).not.toThrow();
    expect(callback).not.toHaveBeenCalled();
  });
});
