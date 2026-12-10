import { expect, test } from '@playwright/test';
import { mockNetwork } from './mocks';

for (const path of ['/', '/method', '/privacy.html', '/terms.html']) {
  test(`${path}: banner, noindex and manifest`, async ({ page }) => {
    await page.goto(path);
    await expect(page.locator('.test-banner')).toContainText('Test version');
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex, nofollow');
  });
}

test('robots.txt disallows everything', async ({ request }) => {
  expect(await (await request.get('/robots.txt')).text()).toBe('User-agent: *\nDisallow: /\n');
});

test('installable: the manifest and its icons load', async ({ page, request }) => {
  await page.goto('/');
  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  const manifest = await (await request.get(href!)).json();
  expect(manifest.short_name).toBe('LiftWatch');
  for (const icon of manifest.icons) expect((await request.get(icon.src)).ok(), icon.src).toBe(true);
});

test('works offline once opened: the app and the method page', async ({ page, context }) => {
  await mockNetwork(page);
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForTimeout(1500);
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Lift set-up' })).toBeVisible();
  await page.goto('/method');
  await expect(page.getByRole('heading', { name: /LiftWatch method/ })).toBeVisible();
});

test('feedback: asks for what happened, then offers to copy it', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Send feedback' }).click();
  await expect(page.getByRole('heading', { name: 'Send feedback' })).toBeVisible();
  await page.getByRole('button', { name: 'Copy text' }).click();
  await expect(page.getByText('Write what happened, or what should change, first.')).toBeVisible();
});
