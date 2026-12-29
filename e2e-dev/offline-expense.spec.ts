import { test, expect } from './fixtures';
import type { BrowserContext, CDPSession, Page } from '@playwright/test';
import { quickStart, addExpense } from './helpers';

// Playwright's context.setOffline blocks the network but (in this version)
// doesn't flip navigator.onLine. Chromium's CDP network emulation does, so
// apply both to mirror a real device going offline. CDP emulation is scoped to
// the session that set it, so one session per page is reused for on/off.
const cdpSessions = new WeakMap<Page, CDPSession>();
async function setNetwork(page: Page, context: BrowserContext, offline: boolean) {
  await context.setOffline(offline);
  let cdp = cdpSessions.get(page);
  if (!cdp) {
    cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    cdpSessions.set(page, cdp);
  }
  await cdp.send('Network.emulateNetworkConditions', {
    offline,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
}

// Offline add/edit: writes are applied to the local Firestore cache (persistent
// IndexedDB) immediately, flagged "Waiting to sync", and replayed to the server
// on reconnect.

test('adds and edits an expense offline, then syncs on reconnect', async ({ page, context }) => {
  const groupId = await quickStart(page);
  await expect(page).toHaveURL(new RegExp(`/group/${groupId}`));

  await setNetwork(page, context, true);
  await expect(page.getByTestId('offline-banner')).toBeVisible();

  // Add offline — modal closes without waiting for a server ack.
  await addExpense(page, { description: 'Offline Taxi', amount: '80' });
  await expect(page.getByText('Saved offline · will sync automatically')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/group/${groupId}/expenses$`));
  await expect(page.getByRole('heading', { name: 'Offline Taxi' })).toBeVisible();
  await expect(page.getByTestId('pending-sync-badge').first()).toBeVisible();

  // Edit offline.
  await page.getByRole('heading', { name: 'Offline Taxi' }).click();
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByPlaceholder('0.00').fill('95');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('$95')).toBeVisible();

  // Reconnect — the queued writes reach the server and the badge clears.
  await setNetwork(page, context, false);
  await expect(page.getByTestId('offline-banner')).toHaveCount(0);
  await expect(page.getByTestId('pending-sync-badge')).toHaveCount(0, { timeout: 30_000 });

  // Proves it was persisted server-side, not just held locally.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Offline Taxi' })).toBeVisible();
  await expect(page.getByText('$95')).toBeVisible();

  // Offline group list: navigating to '/' while offline still shows cached groups
  // and lets the user open the group and see cached expenses.
  await setNetwork(page, context, true);
  await expect(page.getByTestId('offline-banner')).toBeVisible();
  await page.getByRole('button', { name: /SLICE/ }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('button', { name: /Untitled Trip/ })).toBeVisible();
  await page.getByRole('button', { name: /Untitled Trip/ }).click();
  await expect(page).toHaveURL(new RegExp(`/group/${groupId}$`));
  await expect(page.getByText('1 Expenses')).toBeVisible();
});
