import { chromium } from 'playwright';

const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:4000';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
let smokeSessionId = null;
let mobileSmokeSessionId = null;

page.on('console', message => {
  if (message.type() === 'error') errors.push(message.text());
});
page.on('pageerror', error => errors.push(error.message));

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#sidebar', { timeout: 10_000 });
  await page.waitForSelector('#assistant-panel', { state: 'attached', timeout: 10_000 });
  if (await page.locator('#assistant-panel').isVisible()) throw new Error('Contextual assistant opened automatically');
  if (!await page.locator('#assistant-bubble').isVisible()) throw new Error('QA chat bubble is unavailable');
  const workspaceWidth = (await page.locator('#main-workspace').boundingBox())?.width;
  await page.locator('#assistant-bubble').click();
  await page.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('open'));
  if ((await page.locator('#main-workspace').boundingBox())?.width !== workspaceWidth) throw new Error('Assistant panel resized the testing workspace');
  await page.locator('#assistant-panel [data-action="closeAssistant"]').click();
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
  if (await page.locator('[data-ui-action="move-plan-item"]').count()) throw new Error('Plan rows still expose arrow ordering controls');
  if (await page.locator('[data-plan-drag-id]').count() !== 2) throw new Error('Plan rows do not expose drag handles');
  if (!await page.locator('#assistant-ready-callout').isVisible()) throw new Error('Prepared plan did not show a readiness notification');
  if (!/Plan ready/i.test(await page.locator('#assistant-ready-callout').innerText())) throw new Error('Plan readiness notification is unclear');
  const originalFirstPlanItem = await page.locator('.ui-plan-row').first().getAttribute('data-plan-item-id');
  await page.locator('[data-plan-drag-id]').first().press('ArrowDown');
  await page.waitForFunction(id => document.querySelector('.ui-plan-row')?.dataset.planItemId !== id, originalFirstPlanItem);
  if (!await page.locator('[data-ui-action="undo-plan-order"]').isVisible()) throw new Error('Plan reorder does not offer Undo');
  await page.locator('[data-ui-action="undo-plan-order"]').click();
  await page.waitForFunction(id => document.querySelector('.ui-plan-row')?.dataset.planItemId === id, originalFirstPlanItem);
  await page.locator('[data-plan-drag-id]').nth(1).dragTo(page.locator('.ui-plan-row').first(), { targetPosition: { x: 20, y: 2 } });
  await page.waitForFunction(id => document.querySelector('.ui-plan-row')?.dataset.planItemId !== id, originalFirstPlanItem);
  await page.locator('[data-ui-action="undo-plan-order"]').click();
  await page.waitForFunction(id => document.querySelector('.ui-plan-row')?.dataset.planItemId === id, originalFirstPlanItem);
  if (!await page.locator('#ui-plan-explain').isVisible()) throw new Error('Plan explanation action is unavailable');
  await page.locator('#ui-plan-explain').click();
  await page.waitForSelector('.explanation-card');
  if (!await page.locator('#assistant-panel').isVisible()) throw new Error('Plan explanation did not open the chat panel');
  await page.locator('.assistant-followups button').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.explanation-card').length >= 2);
  const explanationScroll = await page.locator('#chat-msgs').evaluate(element => ({ clientHeight: element.clientHeight, scrollHeight: element.scrollHeight }));
  if (explanationScroll.scrollHeight <= explanationScroll.clientHeight) throw new Error('Long explanations do not create a scrollable message area');
  await page.locator('#chat-msgs').evaluate(element => { element.scrollTop = 0; });
  await page.locator('#chat-msgs').hover();
  await page.mouse.wheel(0, 360);
  await page.waitForFunction(() => document.querySelector('#chat-msgs')?.scrollTop > 0);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('.journey-step[data-journey-stage="plan"]')?.classList.contains('active'));
  await page.waitForSelector('.explanation-card');
  if (!await page.locator('#assistant-panel').isVisible()) throw new Error('Open explanation was not restored after refresh');
  if (!await page.locator('#assistant-status-badge').isHidden()) throw new Error('Viewed plan explanation regained its status badge');
  await page.locator('#assistant-panel [data-action="closeAssistant"]').click();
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
  await page.waitForSelector('#session-context-form');
  await page.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('open'));
  await page.waitForSelector('#session-chat-actions', { state: 'visible' });
  if (!await page.locator('#session-chat-actions').isVisible()) {
    const actionState = await page.locator('#session-chat-actions').evaluate(element => ({ display: getComputedStyle(element).display, height: element.getBoundingClientRect().height, panel: element.closest('#assistant-panel')?.className }));
    throw new Error(`Feature Session chat does not expose attachment and analysis actions: ${JSON.stringify(actionState)}`);
  }
  if (await page.locator('#new-session-dialog').count()) throw new Error('Feature Session still uses a creation dialog');
  await page.locator('#session-chat-actions [data-action="analyzeActiveFeatureSession"]').click();
  await page.waitForSelector('.clarification-box');
  await page.locator('#session-chat-files').setInputFiles({ name: 'smoke-requirements.txt', mimeType: 'text/plain', buffer: Buffer.from('The new feature must show an observable success confirmation after submission.') });
  await page.waitForFunction(() => [...document.querySelectorAll('.artifact-row strong')].some(element => element.textContent === 'smoke-requirements.txt'));
  await page.locator('#assistant-panel [data-action="closeAssistant"]').click();
  await page.locator('#session-context-form [name="title"]').fill('Browser smoke feature');
  await page.locator('#session-context-form [name="goal"]').fill('Verify the new browser smoke feature has an observable successful outcome.');
  await page.locator('#session-context-form [name="featureName"]').fill('Browser smoke');
  await page.locator('#session-context-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('.session-detail-head h2')?.textContent === 'Browser smoke feature');
  smokeSessionId = await page.evaluate(() => localStorage.getItem('aegis.ui-session.testapp'));
  await page.evaluate(async id => { await fetch(`/api/apps/testapp/ui-testing/sessions/${id}`, { method: 'DELETE' }); localStorage.removeItem('aegis.ui-session.testapp'); }, smokeSessionId);
  smokeSessionId = null;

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
  await mobile.locator('#assistant-bubble').click();
  await mobile.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('open'));
  const mobilePanel = await mobile.locator('#assistant-panel').boundingBox();
  if (!mobilePanel || mobilePanel.width < 385 || mobilePanel.height > 676) throw new Error('Assistant did not render as the expected mobile bottom sheet');
  await mobile.locator('.assistant-close').click();
  await mobile.locator('.workspace-tab[data-workspace-tab="feature_sessions"]').click();
  await mobile.waitForFunction(() => document.querySelector('#sessions-panel')?.classList.contains('active'));
  await mobile.locator('[data-ui-action="open-new-session"]:visible').first().click();
  await mobile.waitForSelector('#session-context-form');
  await mobile.waitForSelector('#session-chat-actions', { state: 'visible' });
  mobileSmokeSessionId = await mobile.evaluate(() => localStorage.getItem('aegis.ui-session.testapp'));
  const mobileSessionPanel = await mobile.locator('#assistant-panel').boundingBox();
  if (!mobileSessionPanel || mobileSessionPanel.width < 385) throw new Error('Feature Session chat is not a mobile bottom sheet');
  await mobile.locator('#assistant-panel [data-action="closeAssistant"]').click();
  if (await mobile.locator('#session-context-form').evaluate(element => element.scrollWidth > element.clientWidth)) throw new Error('Feature Session context overflows on mobile');
  await mobile.evaluate(async id => { await fetch(`/api/apps/testapp/ui-testing/sessions/${id}`, { method: 'DELETE' }); localStorage.removeItem('aegis.ui-session.testapp'); }, mobileSmokeSessionId);
  mobileSmokeSessionId = null;
  await mobile.close();

  if (errors.length) throw new Error(`Browser errors:\n${errors.join('\n')}`);
  console.log(`Browser smoke passed with ${testCaseCount} cases, journey navigation, inline preview, plan editing, history, app isolation, and mobile navigation.`);
} finally {
  if (smokeSessionId) await page.request.delete(`${baseUrl}/api/apps/testapp/ui-testing/sessions/${smokeSessionId}`).catch(() => {});
  if (mobileSmokeSessionId) await page.request.delete(`${baseUrl}/api/apps/testapp/ui-testing/sessions/${mobileSmokeSessionId}`).catch(() => {});
  await browser.close();
}
