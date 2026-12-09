import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { fillSetup, mockNetwork, navTab } from './mocks';

test.beforeEach(async ({ page }) => {
  page.on('pageerror', (e) => {
    throw e;
  });
});

test('set-up → assessment → checks → decision → record → PDF', async ({ page }) => {
  await mockNetwork(page);
  await fillSetup(page);
  await expect(page.locator('.working')).toContainText('6.6 m/s');

  await page.getByRole('button', { name: 'Check against the forecast →' }).click();
  const banner = page.locator('.banner');
  await expect(banner).toContainText(/Below permitted speed \(\d+ % of limit\)/);
  await expect(banner).toContainText('forecast assessment against the limits you entered');
  await expect(page.locator('.chart')).toBeVisible();
  await expect(page.getByText('Terrain: Open country: for information, not yet applied (pending AP review).')).toBeVisible();

  await navTab(page, 'Checks').click();
  await expect(page.getByText('Not available: awaiting review by a qualified Appointed Person')).toHaveCount(3);

  await navTab(page, 'Decision').click();
  await page.getByText('Your decision: proceed with conditions').click();
  await page.getByLabel('Your name').fill('E2E Tester');
  await page.getByLabel('Notes and conditions').fill('Tag lines on every panel');
  await page.getByLabel(/I have checked on-site wind/).check();
  await page.getByLabel(/crane operator retains/).check();
  await page.getByRole('button', { name: 'Save record' }).click();
  // The role starts empty and is required.
  await expect(page.getByText(/Enter your role \(e\.g\. Appointed Person/)).toBeVisible();
  await expect(page.getByText('Decision record')).toHaveCount(0);
  await page.getByLabel('Role', { exact: true }).fill('Lift Supervisor');
  await page.getByRole('button', { name: 'Save record' }).click();

  await expect(page.getByRole('heading', { name: 'Decision record' })).toBeVisible();
  await expect(page.getByText('Your decision: proceed with conditions')).toBeVisible();
  await expect(page.locator('.lede')).toContainText('timestamped record with an integrity check that detects accidental changes');

  const [pdf] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'PDF', exact: true }).click()]);
  expect(pdf.suggestedFilename()).toMatch(/^LiftWatch-\d{4}-\d{2}-\d{2}-M11AE-[0-9a-f]{8}\.pdf$/);
  const bytes = readFileSync((await pdf.path())!);
  expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe('%PDF-');
  expect(bytes.length).toBeGreaterThan(20_000);

  const [brief] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Briefing sheet' }).click()]);
  expect(brief.suggestedFilename()).toMatch(/-briefing\.pdf$/);

  await navTab(page, 'Records').click();
  await page.getByRole('button', { name: '← All records' }).click().catch(() => undefined);
  await expect(page.getByText('Your decision: proceed with conditions').first()).toBeVisible();
});

test('a windy day is shown above the permitted speed, in red with a cross', async ({ page }) => {
  await mockNetwork(page, { windy: true });
  await fillSetup(page);
  await page.getByRole('button', { name: 'Check against the forecast →' }).click();
  await expect(page.locator('.banner.st-over')).toContainText(/Above permitted speed \(\d+ %\)/);
  await expect(page.locator('.banner .icon')).toHaveText('✕');
});

test('the test-version banner is on every screen', async ({ page }) => {
  await mockNetwork(page);
  await page.goto('/');
  for (const tab of ['Set-up', 'Assessment', 'Checks', 'Decision', 'Records']) {
    await navTab(page, tab).click();
    await expect(page.locator('.test-banner')).toHaveText('Test version – not for operational use. Feedback only.');
  }
});

test('no screen scrolls sideways on a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await mockNetwork(page);
  await fillSetup(page);
  for (const tab of ['Set-up', 'Assessment', 'Checks', 'Decision', 'Records']) {
    await navTab(page, tab).click();
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, tab).toBeLessThanOrEqual(0);
  }
});
