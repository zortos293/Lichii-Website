import { test, expect, type Page } from '@playwright/test';
import { gamesResponseSchema } from '../shared/domain.ts';

const scripts = new Map<string, Buffer>();

async function observeUmami(page: Page) {
  const requests: { url: string; body: string }[] = [];
  await page.route('https://analytics.zortos.me/lib.js', async route => {
    const url = route.request().url();
    requests.push({ url, body: '' });
    let body = scripts.get(url);
    if (!body) {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      body = await response.body();
      scripts.set(url, body);
    }
    await route.fulfill({ body, contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' } });
  });
  await page.route('https://analytics.zortos.me/api/**', async route => {
    requests.push({ url: route.request().url(), body: route.request().postData() ?? '' });
    await route.fulfill({ json: {}, headers: { 'access-control-allow-origin': '*' } });
  });
  return requests;
}

const pageViews = (requests: { url: string; body: string }[]) => requests
  .filter(request => new URL(request.url).pathname === '/api/sync')
  .map(request => JSON.parse(request.body) as { type: string; payload: { website: string; url: string; referrer?: string } });

async function expectNoTracker(page: Page) {
  await expect(page.locator('script[src*="analytics.zortos.me"]')).toHaveCount(0);
  expect(await page.evaluate(() => Boolean(window.umami))).toBe(false);
}

test('public visits load the self-hosted Umami tracker and record a privacy-filtered page view', async ({ page }) => {
  const requests = await observeUmami(page);
  await page.goto('/?utm_source=PRIVATE_QUERY_SENTINEL#frag');
  await expect.poll(() => page.evaluate(() => Boolean(window.umami))).toBe(true);
  await expect(page.getByRole('button', { name: 'Tracking preferences' })).toHaveCount(0);
  await expect.poll(() => pageViews(requests).length).toBeGreaterThan(0);
  const [view] = pageViews(requests);
  expect(view?.payload).toMatchObject({ website: '0896b075-d16f-4de3-915f-fd75506d97ec', url: '/' });
  const script = page.locator('script[data-umami-injected]');
  await expect(script).toHaveAttribute('src', 'https://analytics.zortos.me/lib.js');
  for (const [name, value] of [['data-do-not-track', 'true'], ['data-exclude-search', 'true'], ['data-exclude-hash', 'true'], ['data-before-send', 'lichiiUmamiBeforeSend']] as const) {
    await expect(script).toHaveAttribute(name, value);
  }
  for (const request of requests) expect(request.url + request.body).not.toMatch(/PRIVATE_QUERY_SENTINEL|#frag/);
});

test('public SPA navigation keeps analytics but private boundaries create clean documents', async ({ page }) => {
  const requests = await observeUmami(page);
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => Boolean(window.umami))).toBe(true);
  await page.evaluate(() => { document.documentElement.dataset.documentMarker = 'public'; });
  await page.getByRole('link', { name: 'How to report', exact: true }).first().click();
  await expect(page).toHaveURL('/guide');
  await expect(page.locator('html')).toHaveAttribute('data-document-marker', 'public');
  await expect.poll(() => pageViews(requests).some(view => view.payload.url === '/guide')).toBe(true);
  await page.getByRole('link', { name: 'Submit a report', exact: true }).first().click();
  await expect(page).toHaveURL('/submit');
  await expect(page.locator('html')).not.toHaveAttribute('data-document-marker', 'public');
  await expectNoTracker(page);
  const privateRequests = requests.length;
  await page.getByRole('link', { name: 'Maintainer', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Maintainer access' })).toBeVisible();
  await expectNoTracker(page);
  expect(requests.length).toBe(privateRequests);
  await page.evaluate(() => { document.documentElement.dataset.documentMarker = 'private'; });
  await page.getByRole('link', { name: 'Games', exact: true }).click();
  await expect(page).toHaveURL('/');
  await expect(page.locator('html')).not.toHaveAttribute('data-document-marker', 'private');
  await expect.poll(() => page.evaluate(() => Boolean(window.umami))).toBe(true);
});

test('direct sensitive pages and report drafts never load trackers', async ({ page, request }) => {
  const requests = await observeUmami(page);
  const response = gamesResponseSchema.parse(await (await request.get('http://localhost:3100/api/games?q=Mario%20Kart%20World')).json());
  const game = response.games[0];
  if (!game) throw new Error('Missing test catalog game');
  await page.goto(`/submit?game=${game.slug}`);
  await expect(page.getByRole('heading', { name: 'Submit a report', exact: true })).toBeVisible();
  await page.locator('input[name="name"]').fill('PRIVATE_DRAFT_SENTINEL');
  await page.locator('textarea[name="details"]').fill('PRIVATE_REPORT_DETAILS_SENTINEL');
  await expectNoTracker(page);
  await page.goto('/submitted/12345678-1234-1234-1234-123456789abc');
  await expectNoTracker(page);
  await page.goto('/maintainer?error=not-allowed');
  await expectNoTracker(page);
  expect(requests).toEqual([]);
});

test('DNT and GPC keep automatic analytics off', async ({ page }) => {
  const requests = await observeUmami(page);
  await page.addInitScript(() => Object.defineProperty(navigator, 'doNotTrack', { get: () => '1', configurable: true }));
  await page.goto('/');
  await expectNoTracker(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'doNotTrack', { get: () => '0', configurable: true });
    Object.defineProperty(navigator, 'globalPrivacyControl', { get: () => true });
  });
  await page.reload();
  await expectNoTracker(page);
  expect(requests).toEqual([]);
});

test('programmatic SPA boundary crossing never mounts private content in the tracked document', async ({ page }) => {
  await observeUmami(page);
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => Boolean(window.umami))).toBe(true);
  await page.evaluate(() => {
    document.documentElement.dataset.documentMarker = 'tracked';
    history.pushState(null, '', '/submit');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('heading', { name: 'What did you play?' })).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-document-marker', 'tracked');
  await expectNoTracker(page);
});

test('automatic analytics never sends page text, inputs or arbitrary URL queries', async ({ page }) => {
  const requests = await observeUmami(page);
  await page.goto('/guide?private=PRIVATE_QUERY_SENTINEL');
  await expect.poll(() => page.evaluate(() => Boolean(window.umami))).toBe(true);
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.value = 'PRIVATE_INPUT_SENTINEL';
    const text = document.createElement('p');
    text.textContent = 'PRIVATE_TEXT_SENTINEL';
    document.body.append(input, text);
  });
  await page.mouse.move(150, 150);
  await page.getByRole('link', { name: 'Games', exact: true }).click();
  await expect(page).toHaveURL('/');
  for (const request of requests) expect(request.url + request.body).not.toMatch(/PRIVATE_(QUERY|INPUT|TEXT)_SENTINEL/);
});

test('the hosting notice shows on public and maintainer pages and dismisses without network requests or cookies', async ({ page, context }) => {
  await observeUmami(page);
  const notice = page.getByRole('region', { name: 'Hosting notice' });
  await page.goto('/maintainer');
  await expect(page.getByRole('heading', { name: 'Maintainer access' })).toBeVisible();
  await expect(notice).toContainText('Raspberry Pi 5');
  await page.goto('/guide');
  await expect.poll(() => page.evaluate(() => Boolean(window.umami))).toBe(true);
  await expect(notice).toContainText('Raspberry Pi 5');
  await page.waitForLoadState('networkidle');
  const cookies = await context.cookies();
  const requests: string[] = [];
  page.on('request', request => requests.push(request.url()));
  await notice.getByRole('button', { name: 'Dismiss hosting notice' }).click();
  await expect(notice).toHaveCount(0);
  await page.waitForTimeout(1000);
  expect(requests).toEqual([]);
  expect(await context.cookies()).toEqual(cookies);
  expect(await page.evaluate(() => localStorage.getItem('lichii-hosting-notice-dismissed-v1'))).toBe('1');
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(notice).toHaveCount(0);
  await page.goto('/maintainer');
  await expect(page.getByRole('heading', { name: 'Maintainer access' })).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test('desktop reporting tutorial loads its self-hosted screenshots under the CSP without analytics', async ({ page }) => {
  await observeUmami(page);
  const violations: string[] = [];
  page.on('console', message => { if (/Content Security Policy/i.test(message.text())) violations.push(message.text()); });
  await page.goto('/guide');
  await page.getByRole('link', { name: /Reporting from the Lichii desktop app/ }).click();
  await expect(page).toHaveURL('/guide/desktop');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Report from Lichii');
  await expect(page.getByRole('navigation', { name: 'Steps in this guide' }).getByRole('link')).toHaveCount(6);
  const screenshots = page.locator('.tut-shot img');
  await expect(screenshots).toHaveCount(2);
  for (const screenshot of await screenshots.all()) {
    await screenshot.scrollIntoViewIfNeeded();
    await expect.poll(() => screenshot.evaluate(image => image instanceof HTMLImageElement && image.complete ? image.naturalWidth : 0)).toBe(760);
  }
  expect(violations).toEqual([]);
  await expectNoTracker(page);
});

test('home status summary, platform toggles and build sections render under the CSP and work from the keyboard', async ({ page }) => {
  await observeUmami(page);
  const violations: string[] = [];
  page.on('console', message => { if (/Content Security Policy/i.test(message.text())) violations.push(message.text()); });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Playable by platform' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Latest results' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'By Lichii build' })).toBeVisible();
  const toggles = page.getByRole('group', { name: 'Filter by platform' });
  await expect(toggles.getByRole('button')).toHaveText(['Steam Deck', 'Windows', 'Linux', 'macOS']);
  const deck = toggles.getByRole('button', { name: 'Steam Deck' });
  await deck.focus();
  await page.keyboard.press('Enter');
  await expect(deck).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/[?&]platform=steam-deck(&|$)/);
  await page.keyboard.press('Space');
  await expect(deck).toHaveAttribute('aria-pressed', 'false');
  await expect(page).not.toHaveURL(/platform=/);
  await page.getByLabel('Filter by Lichii build').selectOption('');
  expect(violations).toEqual([]);
});
