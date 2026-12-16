import { expect, test } from '@/playwright/suite';
import { T } from '@/timeouts';

test('[P0] a signed-out Nimi deep link cannot open the provider wizard or start a run', async ({ page }) => {
  test.setTimeout(T.xlong);
  const attempts: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && /^\/api\/(?:test\/connection|provider\/models|runs|chat)$/.test(path)) {
      attempts.push(path);
    }
  });
  // An existing upstream preference must not grant access to the workspace.
  await page.addInitScript(() => localStorage.setItem('open-design:config', JSON.stringify({
    mode: 'api', apiProtocol: 'openai', baseUrl: 'https://provider.invalid', apiKey: 'test-only',
  })));
  await page.goto('/onboarding', { waitUntil: 'domcontentloaded', timeout: T.long });
  const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'OpenDesign' }) });
  await expect(dialog.getByRole('button', { name: 'Sign in with Nimi' })).toBeVisible({ timeout: T.long });
  await expect(page.getByRole('button', { name: /^(Local AI|API Key)$/i })).toHaveCount(0);
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.getByTestId('chat-composer')).toHaveCount(0);
  expect(attempts).toEqual([]);
});
