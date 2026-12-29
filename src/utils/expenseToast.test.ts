import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const success = vi.fn();
vi.mock('react-hot-toast', () => ({ default: { success: (...a: unknown[]) => success(...a) } }));

import { toastExpenseSaved } from './expenseToast';

const t = ((key: string) => key) as unknown as Parameters<typeof toastExpenseSaved>[0];

describe('toastExpenseSaved', () => {
  beforeEach(() => success.mockClear());
  afterEach(() => vi.unstubAllGlobals());

  it('uses added/updated copy while online', () => {
    vi.stubGlobal('navigator', { onLine: true });
    toastExpenseSaved(t, false);
    toastExpenseSaved(t, true);
    expect(success).toHaveBeenNthCalledWith(1, 'expenses.added');
    expect(success).toHaveBeenNthCalledWith(2, 'expenses.updated');
  });

  it('uses saved-offline copy while offline', () => {
    vi.stubGlobal('navigator', { onLine: false });
    toastExpenseSaved(t, true);
    expect(success).toHaveBeenCalledWith('offline.saved_offline');
  });
});
