import { useSyncExternalStore } from 'react';

// Browser connectivity as reported by navigator.onLine + online/offline events.
// Exported pieces are pure so they can be unit-tested without a DOM renderer.

export function subscribeOnlineStatus(callback: () => void): () => void {
  window.addEventListener('online', callback);
  window.addEventListener('offline', callback);
  return () => {
    window.removeEventListener('online', callback);
    window.removeEventListener('offline', callback);
  };
}

export function getOnlineStatus(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine;
}

function getServerSnapshot(): boolean {
  return true;
}

export function useOnlineStatus(): boolean {
  return useSyncExternalStore(subscribeOnlineStatus, getOnlineStatus, getServerSnapshot);
}
