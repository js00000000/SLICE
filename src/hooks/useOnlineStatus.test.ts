import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { subscribeOnlineStatus, getOnlineStatus } from './useOnlineStatus';

describe('useOnlineStatus store', () => {
  let listeners: Record<string, Set<() => void>>;

  beforeEach(() => {
    listeners = { online: new Set(), offline: new Set() };
    vi.stubGlobal('window', {
      addEventListener: (type: string, cb: () => void) => listeners[type].add(cb),
      removeEventListener: (type: string, cb: () => void) => listeners[type].delete(cb),
    });
    vi.stubGlobal('navigator', { onLine: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads navigator.onLine', () => {
    expect(getOnlineStatus()).toBe(true);
    (navigator as { onLine: boolean }).onLine = false;
    expect(getOnlineStatus()).toBe(false);
  });

  it('notifies on online/offline events and unsubscribes cleanly', () => {
    const cb = vi.fn();
    const unsubscribe = subscribeOnlineStatus(cb);

    listeners.offline.forEach(fn => fn());
    listeners.online.forEach(fn => fn());
    expect(cb).toHaveBeenCalledTimes(2);

    unsubscribe();
    expect(listeners.online.size).toBe(0);
    expect(listeners.offline.size).toBe(0);
  });
});
