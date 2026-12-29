import toast from 'react-hot-toast';
import type { TFunction } from 'i18next';

/**
 * Success toast after saving an expense. While offline the write is queued
 * locally by Firestore, so tell the user it will sync later instead.
 */
export function toastExpenseSaved(t: TFunction, isEdit: boolean) {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    toast.success(t('offline.saved_offline'));
    return;
  }
  toast.success(t(isEdit ? 'expenses.updated' : 'expenses.added'));
}
