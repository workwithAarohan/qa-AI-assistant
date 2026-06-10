import { chromium } from 'playwright';

const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:4000';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];

page.on('console', message => {
  if (message.type() === 'error') errors.push(message.text());
});
page.on('pageerror', error => errors.push(error.message));

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#modules-grid .mod-card', { timeout: 10_000 });
  const moduleCount = await page.locator('#modules-grid .mod-card').count();
  if (!moduleCount) throw new Error('Dashboard rendered no modules');

  await page.locator('.runner-tab[data-runner="api"]').click();
  await page.waitForFunction(() => document.querySelector('.runner-tab[data-runner="api"]')?.classList.contains('active'));

  await page.click('#app-switcher');
  await page.locator('.app-item').nth(1).click();
  await page.waitForFunction(() => document.querySelector('#app-switcher-name')?.textContent === 'DataApp');

  if (errors.length) throw new Error(`Browser errors:\n${errors.join('\n')}`);
  console.log(`Browser smoke passed with ${moduleCount} initial modules and workspace switching.`);
} finally {
  await browser.close();
}
