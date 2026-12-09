import { expect, test } from '@playwright/test';
import { fillSetup, mockNetwork } from './mocks';

test('save a plan, see it on the board, copy it and delete the copy', async ({ page }) => {
  page.on('dialog', (d) => d.accept());
  const net = await mockNetwork(page);
  await fillSetup(page);
  await page.getByLabel('Plan name').fill('Plot 12 walls');
  await page.getByRole('button', { name: 'Save as a plan' }).click();
  await expect(page.getByText('Saved as "Plot 12 walls".')).toBeVisible();
  await expect(page.getByText('Working on the saved plan "Plot 12 walls".')).toBeVisible();

  await page.getByRole('button', { name: 'All plans (1) →' }).click();
  const item = page.locator('ul.records li').first();
  await expect(item).toContainText('Plot 12 walls');
  await expect(item.locator('.pill')).toContainText('Below permitted speed');
  await expect(item).toContainText('% of the permitted speed');
  await expect(page.getByText('Planning guidance only')).toBeVisible();

  await item.getByRole('button', { name: 'Copy to next day' }).click();
  await expect(page.locator('ul.records li strong')).toHaveText(['Plot 12 walls', 'Plot 12 walls (copy)']);
  // Both plans are at the same site: one forecast fetch serves the board.
  expect(net.forecastCalls()).toBe(1);

  await page.locator('ul.records li', { hasText: '(copy)' }).getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('ul.records li strong')).toHaveText(['Plot 12 walls']);

  // Plans survive a reload; opening one returns to the set-up.
  await page.reload();
  await page.getByRole('button', { name: 'All plans (1) →' }).click();
  await page.locator('ul.records li').first().getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Lift set-up' })).toBeVisible();
  await expect(page.getByLabel('Load reference')).toHaveValue('W01');
});

test('a new blank set-up keeps saved plans', async ({ page }) => {
  page.on('dialog', (d) => d.accept());
  await mockNetwork(page);
  await fillSetup(page);
  await page.getByRole('button', { name: 'Save as a plan' }).click();
  await page.getByRole('button', { name: 'New blank set-up' }).click();
  await expect(page.getByLabel('Load reference')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'All plans (1) →' })).toBeVisible();
});
