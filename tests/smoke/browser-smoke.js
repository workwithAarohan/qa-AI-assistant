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
  await page.waitForSelector('#sidebar', { timeout: 10_000 });
  await page.waitForSelector('#assistant-panel', { timeout: 10_000 });
  await page.waitForFunction(() => document.querySelector('#workspace-title')?.textContent === 'UI Testing');
  await page.waitForSelector('.library-feature', { timeout: 10_000 });
  const testCaseCount = await page.locator('.test-case-row:not(.table-head)').count();
  if (!testCaseCount) throw new Error('UI Test Library rendered no test cases');
  if (!await page.locator('#library-run-all').isVisible()) throw new Error('Run all is not available in the Test Library');
  if (await page.locator('[data-ui-action="run-case"]').count() !== testCaseCount) throw new Error('Every library case must expose a Run action');

  const preview = page.locator('[data-ui-action="preview-case"]:not([disabled])').first();
  if (!await preview.count()) throw new Error('No cached case is available for preview coverage');
  await preview.click();
  await page.waitForFunction(() => document.querySelector('#test-preview-drawer')?.classList.contains('open'));
  if (!await page.locator('#dashboard-panel').isVisible()) throw new Error('Preview left the Select Tests stage');
  if (!await page.locator('#preview-drawer-run').isVisible()) throw new Error('Preview does not expose its Run test action');
  await page.locator('#test-preview-drawer [data-ui-action="close-preview"]').click();

  await page.locator('[data-ui-select-case]').nth(0).check();
  await page.locator('[data-ui-select-case]').nth(1).check();
  await page.waitForFunction(() => document.querySelector('#library-selection-bar')?.classList.contains('visible'));
  if (!await page.locator('[data-ui-action="run-selected-cases"]').isVisible()) throw new Error('Run selected is not available');
  await page.locator('[data-ui-action="create-library-plan"]').click();
  await page.waitForFunction(() => document.querySelector('#planning-workspace')?.classList.contains('active'));
  if (await page.locator('.journey-step[data-journey-stage="plan"]').isDisabled()) throw new Error('Review Plan step stayed disabled after plan creation');
  if (!await page.locator('#ui-plan-modify').isVisible()) throw new Error('Plan modification is not available before execution');
  if (!await page.locator('[data-ui-action="remove-plan-item"]').count()) throw new Error('Plan rows do not expose removal controls');
  await page.locator('[data-ui-action="preview-plan-case"]').first().click();
  await page.waitForFunction(() => document.querySelector('#test-preview-drawer')?.classList.contains('open'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('.journey-step[data-journey-stage="plan"]')?.classList.contains('active'));
  await page.waitForFunction(() => document.querySelector('#test-preview-drawer')?.classList.contains('open'));
  await page.locator('#test-preview-drawer [data-ui-action="close-preview"]').click();
  await page.locator('#ui-plan-modify').click();
  await page.waitForFunction(() => document.querySelector('#dashboard-panel')?.classList.contains('active'));
  if (await page.locator('[data-ui-select-case]:checked').count() !== 2) throw new Error('Modify selection did not restore the current plan selection');
  await page.locator('[data-ui-action="clear-selection"]').click();
  await page.waitForFunction(() => !document.querySelector('#library-selection-bar')?.classList.contains('visible'));

  await page.locator('.workspace-tab[data-workspace-tab="feature_sessions"]').click();
  await page.waitForFunction(() => document.querySelector('#sessions-panel')?.classList.contains('active'));
  await page.locator('[data-ui-action="open-new-session"]').first().click();
  await page.waitForFunction(() => document.querySelector('#new-session-dialog')?.open);
  await page.locator('#new-session-dialog [data-ui-action="close-new-session"]').first().click();

  await page.locator('.workspace-tab[data-workspace-tab="run_history"]').click();
  await page.waitForFunction(() => document.querySelector('#run-history-panel')?.classList.contains('active'));
  await page.waitForFunction(() => document.querySelector('#workspace-title')?.textContent === 'Run History');
  if (!await page.locator('#run-history-search').isVisible()) throw new Error('Run History search is unavailable');

  await page.locator('.workspace-tab[data-workspace-tab="ui_testing"]').click();
  await page.waitForFunction(() => document.querySelector('#dashboard-panel')?.classList.contains('active'));

  await page.click('#app-switcher');
  await page.locator('.app-item').nth(1).click();
  await page.waitForFunction(() => document.querySelector('#app-switcher-name')?.textContent === 'DataApp');
  await page.waitForSelector('.library-feature');

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mobile.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await mobile.waitForSelector('.library-feature');
  if (!await mobile.locator('#journey-nav').isVisible()) throw new Error('UI testing journey is unavailable on mobile');
  if (await mobile.locator('#assistant-panel').isVisible()) throw new Error('Assistant obscures the mobile workspace');
  await mobile.locator('#mobile-assistant-toggle').click();
  await mobile.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('mobile-open'));
  await mobile.locator('.assistant-close').click();
  await mobile.close();

  if (errors.length) throw new Error(`Browser errors:\n${errors.join('\n')}`);
  console.log(`Browser smoke passed with ${testCaseCount} cases, journey navigation, inline preview, plan editing, history, app isolation, and mobile navigation.`);
} finally {
  await browser.close();
}
