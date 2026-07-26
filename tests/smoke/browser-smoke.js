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
  if (await page.locator('#assistant-bubble').count()) throw new Error('The retired floating QA chat bubble is still present');
  const workspaceWidth = (await page.locator('#main-workspace').boundingBox())?.width;
  await page.locator('#ask-context-btn').click();
  await page.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('open'));
  const openWorkspaceBox = await page.locator('#main-workspace').boundingBox();
  const assistantBox = await page.locator('#assistant-panel').boundingBox();
  if (!openWorkspaceBox || !assistantBox || openWorkspaceBox.width >= workspaceWidth) throw new Error('Docked assistant did not resize the testing workspace');
  if (openWorkspaceBox.x + openWorkspaceBox.width > assistantBox.x + 1) throw new Error('Docked assistant overlaps the testing workspace');
  await page.locator('#ask-context-btn').click();
  await page.waitForFunction(() => document.querySelector('#workspace-title')?.textContent === 'Quality Overview');
  if (!await page.locator('#overview-panel').isVisible()) throw new Error('Overview is not the default workspace');
  await page.locator('#ask-context-btn').click();
  if (await page.locator('#assistant-title').innerText() !== 'AEGIS QA Assistant') throw new Error('General assistant identity changes with the current workspace');
  if (!/application/i.test(await page.locator('#chat-input').getAttribute('placeholder') || '')) throw new Error('General assistant placeholder is unavailable');
  await page.locator('#ask-context-btn').click();
  await page.locator('.workspace-tab[data-workspace-tab="test_assets"]').click();
  await page.waitForFunction(() => document.querySelector('#workspace-title')?.textContent === 'Test Assets');
  await page.waitForSelector('.library-feature', { timeout: 10_000 });
  const testCaseCount = await page.locator('.test-case-row:not(.table-head)').count();
  if (!testCaseCount) throw new Error('UI Test Library rendered no test cases');
  if (!await page.locator('.suite-actions summary').isVisible()) throw new Error('Suite actions are not available in Test Assets');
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
  await page.locator('[data-ui-action="create-library-plan"]').click();
  await page.waitForFunction(() => document.querySelector('#planning-workspace')?.classList.contains('active'));
  if (await page.locator('.journey-step[data-journey-stage="plan"]').isDisabled()) throw new Error('Review Plan step stayed disabled after plan creation');
  if (!await page.locator('#ui-plan-modify').isVisible()) throw new Error('Plan modification is not available before execution');
  if (!await page.locator('[data-ui-action="remove-plan-item"]').count()) throw new Error('Plan rows do not expose removal controls');
  if (await page.locator('[data-ui-action="move-plan-item"]').count()) throw new Error('Plan rows still expose arrow ordering controls');
  if (await page.locator('[data-plan-drag-id]').count() !== 2) throw new Error('Plan rows do not expose drag handles');
  if (await page.locator('#assistant-ready-callout').count()) throw new Error('The retired assistant readiness callout is still present');
  if (!await page.locator('#assistant-panel').isHidden()) throw new Error('Plan creation opened the contextual assistant');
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
  await page.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('open'));
  if (!await page.locator('#assistant-context-bar').isVisible()) throw new Error('Plan explanation did not attach visible context');
  await page.waitForSelector('.explanation-card');
  await page.locator('.assistant-followups button').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.explanation-card').length >= 2);
  const explanationCount = await page.locator('.explanation-card').count();
  await page.locator('#chat-input').fill('What does the Projects module do?');
  await page.locator('#send-btn').click();
  await page.waitForFunction(() => [...document.querySelectorAll('.bubble.agent')].some(element => /lists all projects/i.test(element.textContent || '')));
  if (await page.locator('.explanation-card').count() !== explanationCount) throw new Error('A general application question was incorrectly routed back to the attached plan explanation');
  if (!await page.locator('#assistant-context-bar').isVisible()) throw new Error('A general question unexpectedly discarded the visible plan context');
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
  if (!await page.locator('#assistant-header-ready').isHidden()) throw new Error('Viewed plan explanation regained its readiness indicator');
  await page.locator('#ask-context-btn').click();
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

  await page.locator('.workspace-tab[data-workspace-tab="test_design"]').click();
  await page.waitForFunction(() => document.querySelector('#sessions-panel')?.classList.contains('active'));
  await page.locator('[data-ui-action="open-new-session"]').first().click();
  await page.waitForSelector('#session-context-form');
  await page.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('open'));
  if (!await page.locator('#assistant-context-chip').getByText(/new test design/i).count()) throw new Error('New Test Design did not attach its context to chat');
  await page.waitForSelector('#session-chat-actions', { state: 'visible' });
  if (!await page.locator('#session-chat-actions').isVisible()) {
    const actionState = await page.locator('#session-chat-actions').evaluate(element => ({ display: getComputedStyle(element).display, height: element.getBoundingClientRect().height, panel: element.closest('#assistant-panel')?.className }));
    throw new Error(`Feature Session chat does not expose attachment and analysis actions: ${JSON.stringify(actionState)}`);
  }
  if (await page.locator('#new-session-dialog').count()) throw new Error('Feature Session still uses a creation dialog');
  if (!await page.locator('#session-chat-actions [data-action="analyzeActiveFeatureSession"]').isDisabled()) throw new Error('Test Design analysis is enabled without a meaningful title and goal');
  await page.locator('#session-chat-files').setInputFiles({ name: 'smoke-requirements.txt', mimeType: 'text/plain', buffer: Buffer.from('The new feature must show an observable success confirmation after submission.') });
  await page.waitForSelector('.pending-chat-file', { state: 'visible' });
  if (await page.locator('.artifact-row', { hasText: 'smoke-requirements.txt' }).count()) throw new Error('Chat attachment was uploaded before the user sent its context');
  await page.locator('#chat-input').fill('Browser smoke feature: verify that submission shows an observable success confirmation.');
  await page.locator('#send-btn').click();
  await page.waitForFunction(() => [...document.querySelectorAll('.artifact-row strong')].some(element => element.textContent === 'smoke-requirements.txt'));
  await page.locator('#ask-context-btn').click();
  page.once('dialog', dialog => dialog.accept());
  await page.locator('.artifact-row', { hasText: 'smoke-requirements.txt' }).locator('[data-ui-action="delete-session-artifact"]').click();
  await page.waitForFunction(() => ![...document.querySelectorAll('.artifact-row strong')].some(element => element.textContent === 'smoke-requirements.txt'));
  await page.locator('#session-add-files').setInputFiles({ name: 'replacement-requirements.md', mimeType: 'text/markdown', buffer: Buffer.from('# Requirement\nThe new feature displays an observable success confirmation after submission.') });
  await page.waitForFunction(() => [...document.querySelectorAll('.artifact-row strong')].some(element => element.textContent === 'replacement-requirements.md'));
  await page.locator('#session-context-form [name="title"]').fill('Browser smoke feature');
  await page.locator('#session-context-form [name="goal"]').fill('Verify the new browser smoke feature has an observable successful outcome.');
  await page.locator('#session-context-form [name="featureName"]').fill('Browser smoke');
  if (await page.locator('#session-context-form [name="targetUrl"]').count()) throw new Error('Feature Session still exposes a target URL override');
  await page.locator('#session-context-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('.session-detail-head h2')?.textContent === 'Browser smoke feature');
  smokeSessionId = await page.evaluate(() => localStorage.getItem('aegis.ui-session.testapp'));
  await page.evaluate(async id => {
    await fetch(`/api/apps/testapp/ui-testing/sessions/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        analysisStatus: 'ready',
        draftCases: [],
        planId: null,
        analysis: {
          id: 'browser-smoke-analysis',
          status: 'ready',
          inputHash: 'browser-smoke',
          analyzedAt: new Date().toISOString(),
          sourceSummaries: [{ artifactId: null, name: 'Session description', kind: 'text', extractionStatus: 'ready', excerpt: 'Verify successful submission and required input validation.' }],
          gaps: [],
          riskCounts: { critical: 1, high: 1, medium: 0, low: 0 },
          proposedCases: [
            { id: 'successful_submit', title: 'Successful submit', objective: 'Verify a successful submission', expectedResults: ['Success confirmation is visible'], priority: 'critical', selected: true },
            { id: 'required_input', title: 'Required input', objective: 'Verify required input validation', expectedResults: ['Validation feedback is visible'], priority: 'high', selected: true },
          ],
          proposalStatus: 'pending',
          approvedAt: null,
          error: null,
        },
      }),
    });
  }, smokeSessionId);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-ui-action="approve-proposed-cases"]');
  if (!await page.locator('.session-stage-strip [data-stage="cases"]').isDisabled()) throw new Error('Test Design cases became editable before QA approval');
  if (await page.locator('.session-detail').evaluate(element => getComputedStyle(element).overflowY !== 'visible' || element.scrollHeight !== element.clientHeight)) throw new Error('Test Design still uses a nested detail scrollbar');
  await page.locator('[data-ui-action="approve-proposed-cases"]').click();
  await page.waitForFunction(() => document.querySelector('.session-stage-strip [data-stage="cases"]')?.classList.contains('active'));
  if (!await page.locator('[data-session-content="cases"]').isVisible()) throw new Error('Feature Session Cases step has no dedicated content');
  if (await page.locator('.draft-case').count() !== 2) throw new Error('Approved proposals were not materialized as editable cases');
  if (await page.locator('#session-context-form').count()) throw new Error('Feature Session repeats Context UI inside the Cases step');
  await page.locator('[data-ui-action="create-session-plan"]').click();
  await page.waitForFunction(() => document.querySelector('.session-stage-strip [data-stage="plan"]')?.classList.contains('active'));
  if (!await page.locator('#sessions-panel').isVisible() || await page.locator('#planning-workspace').isVisible()) throw new Error('Feature Session plan escaped into the reusable UI Testing journey');
  if (await page.locator('.session-plan-row').count() !== 2) throw new Error('Feature Session Plan step did not render its selected cases');
  await page.evaluate(async id => { await fetch(`/api/apps/testapp/ui-testing/sessions/${id}`, { method: 'DELETE' }); localStorage.removeItem('aegis.ui-session.testapp'); }, smokeSessionId);
  smokeSessionId = null;

  await page.locator('.workspace-tab[data-workspace-tab="executions"]').click();
  await page.locator('[data-execution-tab="history"]').click();
  await page.waitForFunction(() => document.querySelector('#run-history-panel')?.classList.contains('active'));
  await page.waitForFunction(() => document.querySelector('#workspace-title')?.textContent === 'Executions');
  if (!await page.locator('#run-history-search').isVisible()) throw new Error('Execution history search is unavailable');

  await page.locator('.workspace-tab[data-workspace-tab="test_assets"]').click();
  await page.waitForFunction(() => document.querySelector('#dashboard-panel')?.classList.contains('active'));

  const teamPage = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  teamPage.on('console', message => {
    if (message.type() === 'error') errors.push(`Team page: ${message.text()}`);
  });
  teamPage.on('pageerror', error => errors.push(`Team page: ${error.message}`));
  await teamPage.goto(`${baseUrl}/team`, { waitUntil: 'domcontentloaded' });
  if (await teamPage.locator('#team-heading').innerText() !== 'Team access') throw new Error('Team access page did not load');
  if (await teamPage.locator('#member-list tr').count() !== 2) throw new Error('Team access initial members are incorrect');
  await teamPage.locator('#send-invite-btn').click();
  if (await teamPage.locator('#invite-error').innerText() !== 'Email address is required') throw new Error('Team access did not require an email');
  await teamPage.locator('#invite-email').fill('new.member@');
  await teamPage.locator('#send-invite-btn').click();
  if (await teamPage.locator('#invite-error').innerText() !== 'Enter a valid email address') throw new Error('Team access accepted an invalid email');
  await teamPage.locator('#invite-email').fill('ADMIN@TestApp.com');
  await teamPage.locator('#send-invite-btn').click();
  if (await teamPage.locator('#invite-error').innerText() !== 'This person already has access') throw new Error('Team access duplicate comparison is not case-insensitive');
  await teamPage.locator('#invite-email').fill('qa.editor@testapp.com');
  await teamPage.locator('#invite-role').selectOption('editor');
  await teamPage.locator('#send-invite-btn').click();
  if (await teamPage.locator('#invite-success').innerText() !== 'Invitation sent to qa.editor@testapp.com as Editor') throw new Error('Team access success feedback is incorrect');
  const pendingRow = teamPage.locator('[data-member-email="qa.editor@testapp.com"]');
  if (await pendingRow.locator('.role').innerText() !== 'Editor' || await pendingRow.locator('.status').innerText() !== 'Pending') throw new Error('Team access pending row is incorrect');
  if (await teamPage.locator('#invitation-note').innerText() !== '1 pending invitation.') throw new Error('Team access pending summary was not updated');
  await teamPage.locator('#invite-email').fill('qa.editor@testapp.com');
  await teamPage.locator('#send-invite-btn').click();
  if (await teamPage.locator('#member-list tr').count() !== 3) throw new Error('Team access added a duplicate pending invitation');
  await teamPage.close();

  await page.click('#app-switcher');
  await page.locator('.app-item').nth(1).click();
  await page.waitForFunction(() => document.querySelector('#app-switcher-name')?.textContent === 'DataApp');
  await page.locator('.workspace-tab[data-workspace-tab="test_assets"]').click();
  await page.waitForSelector('.library-feature');

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mobile.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await mobile.waitForSelector('#overview-panel');
  await mobile.locator('.workspace-tab[data-workspace-tab="test_assets"]').click();
  await mobile.waitForSelector('.library-feature');
  if (await mobile.locator('#journey-nav').isVisible()) throw new Error('The test journey should remain hidden until selection begins');
  await mobile.locator('[data-ui-select-case]').first().check();
  if (!await mobile.locator('#journey-nav').isVisible()) throw new Error('The test journey did not appear after selection');
  if (await mobile.locator('#assistant-panel').isVisible()) throw new Error('Assistant obscures the mobile workspace');
  await mobile.locator('#ask-context-btn').click();
  await mobile.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('open'));
  const mobilePanel = await mobile.locator('#assistant-panel').boundingBox();
  const mobileHeader = await mobile.locator('#workspace-header').boundingBox();
  if (!mobilePanel || !mobileHeader || mobilePanel.x < 63 || mobilePanel.y < mobileHeader.y + mobileHeader.height - 1) throw new Error('Assistant did not replace the mobile content beneath the workspace header');
  if (await mobile.locator('#workspace-scroll').isVisible()) throw new Error('Mobile workspace content remains visible beneath the assistant');
  await mobile.locator('#ask-context-btn').click();
  await mobile.locator('.workspace-tab[data-workspace-tab="test_design"]').click();
  await mobile.waitForFunction(() => document.querySelector('#sessions-panel')?.classList.contains('active'));
  await mobile.locator('[data-ui-action="open-new-session"]:visible').first().click();
  await mobile.waitForSelector('#session-context-form', { state: 'attached' });
  await mobile.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('open'));
  if (!await mobile.locator('#assistant-panel').isVisible()) throw new Error('Creating a mobile Test Design did not open chat-first intake');
  await mobile.waitForSelector('#session-chat-actions', { state: 'visible' });
  mobileSmokeSessionId = await mobile.evaluate(() => localStorage.getItem('aegis.ui-session.testapp'));
  const mobileSessionPanel = await mobile.locator('#assistant-panel').boundingBox();
  if (!mobileSessionPanel || mobileSessionPanel.x < 63) throw new Error('Feature Session chat does not use the mobile shell content area');
  await mobile.locator('#ask-context-btn').click();
  await mobile.locator('[data-ui-action="discuss-session"]').click();
  if (!await mobile.locator('#assistant-panel').isVisible()) throw new Error('Mobile Discuss did not open the shared assistant with context');
  await mobile.locator('#ask-context-btn').click();
  if (await mobile.locator('#session-context-form').evaluate(element => element.scrollWidth > element.clientWidth)) throw new Error('Feature Session context overflows on mobile');
  await mobile.evaluate(async id => { await fetch(`/api/apps/testapp/ui-testing/sessions/${id}`, { method: 'DELETE' }); localStorage.removeItem('aegis.ui-session.testapp'); }, mobileSmokeSessionId);
  mobileSmokeSessionId = null;
  await mobile.close();

  if (errors.length) throw new Error(`Browser errors:\n${errors.join('\n')}`);
  console.log(`Browser smoke passed with ${testCaseCount} cases, docked chat, journey navigation, inline preview, plan editing, history, app isolation, and mobile navigation.`);
} finally {
  if (smokeSessionId) await page.request.delete(`${baseUrl}/api/apps/testapp/ui-testing/sessions/${smokeSessionId}`).catch(() => {});
  if (mobileSmokeSessionId) await page.request.delete(`${baseUrl}/api/apps/testapp/ui-testing/sessions/${mobileSmokeSessionId}`).catch(() => {});
  await browser.close();
}
