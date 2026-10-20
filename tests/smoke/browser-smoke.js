import { chromium } from 'playwright';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { STEP_GROUNDING_VERSION } from '../../scripts/ui-testing/step-grounding.js';
import { deriveTestDesignProcessState } from '../../public/assets/js/features/test-design-workspace.js';

const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:4000';
const browser = await chromium.launch({ headless: true });
const smokeRepository = createUiTestRepository({ root: process.cwd() });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.addInitScript(() => {
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    constructor(...args) {
      super(...args);
      window.__aegisSmokeSocket = this;
    }
  };
});
const errors = [];
const intakeFrames = [];
let smokeSessionId = null;
let mobileSmokeSessionId = null;
let smokeIntakeId = null;
let mobileSmokeIntakeId = null;

page.on('console', message => {
  if (message.type() === 'error') errors.push(message.text());
});
page.on('pageerror', error => errors.push(error.message));
page.on('websocket', socket => socket.on('framereceived', frame => {
  try {
    const message = JSON.parse(frame.payload);
    if (['design_intake_state', 'test_design_activity', 'design_intake_activity', 'agent_state', 'ui_testing_error'].includes(message.type)) {
      intakeFrames.push(`${message.type}:${message.data?.status || message.data?.phase || message.data?.currentActivityId || message.data?.area || message.data || ''}`);
      if (intakeFrames.length > 30) intakeFrames.shift();
    }
  } catch {}
}));
page.on('websocket', socket => socket.on('framesent', frame => {
  try {
    const message = JSON.parse(frame.payload);
    if (['assistant_message', 'analyze_design_intake'].includes(message.type)) intakeFrames.push(`sent:${message.type}`);
  } catch {}
}));

async function waitForIntakeState(intakeId, predicate, { timeout = 30_000, stableMs = 0 } = {}) {
  const deadline = Date.now() + timeout;
  let matchedAt = null;
  let lastIntake = null;
  while (Date.now() < deadline) {
    const response = await page.request.get(`${baseUrl}/api/apps/testapp/ui-testing/intakes/${intakeId}`);
    if (response.ok()) {
      lastIntake = await response.json();
      if (predicate(lastIntake)) {
        matchedAt ??= Date.now();
        if (Date.now() - matchedAt >= stableMs) return lastIntake;
      } else {
        matchedAt = null;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Intake did not reach the expected state: ${lastIntake?.status || 'unavailable'}/${lastIntake?.analysis?.status || 'unavailable'}`);
}

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#sidebar', { timeout: 10_000 });
  await page.waitForSelector('#assistant-panel', { state: 'attached', timeout: 10_000 });
  if (await page.locator('#assistant-panel').isVisible()) throw new Error('Contextual assistant opened automatically');
  if (await page.locator('#assistant-bubble').count()) throw new Error('The retired floating QA chat bubble is still present');
  const expandedWorkspaceWidth = (await page.locator('#main-workspace').boundingBox())?.width;
  await page.locator('#sidebar-collapse').click();
  await page.waitForFunction(() => document.querySelector('#root')?.classList.contains('sidebar-collapsed'));
  await page.waitForFunction(width => document.querySelector('#main-workspace')?.getBoundingClientRect().width > width + 100, expandedWorkspaceWidth);
  const collapsedWorkspaceWidth = (await page.locator('#main-workspace').boundingBox())?.width;
  if (!expandedWorkspaceWidth || !collapsedWorkspaceWidth || collapsedWorkspaceWidth <= expandedWorkspaceWidth) throw new Error('Collapsing navigation did not recover workspace width');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('#root')?.classList.contains('sidebar-collapsed'));
  if (await page.locator('#sidebar-collapse').getAttribute('aria-label') !== 'Expand navigation') throw new Error('Collapsed navigation state was not restored after refresh');
  await page.locator('#sidebar-collapse').click();
  await page.waitForFunction(() => !document.querySelector('#root')?.classList.contains('sidebar-collapsed'));
  const workspaceWidth = (await page.locator('#main-workspace').boundingBox())?.width;
  await page.locator('#ask-context-btn').click();
  await page.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('open'));
  await page.waitForFunction(() => document.querySelector('#root')?.classList.contains('assistant-sidebar-compact'));
  const openWorkspaceBox = await page.locator('#main-workspace').boundingBox();
  const assistantBox = await page.locator('#assistant-panel').boundingBox();
  if (!openWorkspaceBox || !assistantBox || openWorkspaceBox.width >= workspaceWidth) throw new Error('Docked assistant did not resize the testing workspace');
  if (openWorkspaceBox.x + openWorkspaceBox.width > assistantBox.x + 1) throw new Error('Docked assistant overlaps the testing workspace');
  await page.locator('#ask-context-btn').click();
  await page.waitForFunction(() => !document.querySelector('#root')?.classList.contains('assistant-sidebar-compact'));
  await page.waitForFunction(() => document.querySelector('#workspace-title')?.textContent === 'Quality Overview');
  if (!await page.locator('#overview-panel').isVisible()) throw new Error('Overview is not the default workspace');
  await page.locator('#ask-context-btn').click();
  if (await page.locator('#assistant-title').innerText() !== 'AEGIS QA Assistant') throw new Error('General assistant identity changes with the current workspace');
  const generalAssistantPlaceholder = await page.locator('#chat-input').getAttribute('placeholder') || '';
  if (!generalAssistantPlaceholder.trim() || /choose testing layers/i.test(generalAssistantPlaceholder)) throw new Error('General assistant placeholder is unavailable');
  await page.locator('#ask-context-btn').click();
  await page.locator('.workspace-tab[data-workspace-tab="test_assets"]').click();
  await page.waitForFunction(() => document.querySelector('#workspace-title')?.textContent === 'Test Library');
  await page.waitForSelector('.library-feature', { timeout: 10_000 });
  const testCaseCount = await page.locator('.test-case-row:not(.table-head)').count();
  if (!testCaseCount) throw new Error('UI Test Library rendered no test cases');
  if (!await page.locator('.suite-actions summary').isVisible()) throw new Error('Regression suite is not available in Test Library');
  if (await page.locator('.suite-actions summary').innerText() !== 'Regression suite') throw new Error('The saved suite is not identified as the regression suite');
  if (await page.locator('[data-ui-action="run-case"]').count() !== testCaseCount) throw new Error('Every library case must expose a Run action');
  if (await page.locator('[data-ui-action="add-case-to-plan"]').count()) throw new Error('Test Library still exposes the redundant Add to plan action');
  if (await page.locator('[data-ui-action="run-case"] svg').count() !== testCaseCount) throw new Error('Test Asset run actions are not icon controls');

  const preview = page.locator('[data-ui-action="preview-case"]:not([disabled])').first();
  if (!await preview.count()) throw new Error('No cached case is available for preview coverage');
  if (!await preview.locator('svg').count() || await preview.innerText()) throw new Error('Preview steps is not an icon-only action');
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
  const sessionCountBeforeIntake = await page.locator('.session-list-item').count();
  await page.locator('[data-ui-action="open-new-session"]').first().click();
  await page.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('open'));
  await page.waitForSelector('.design-intake-placeholder');
  if (await page.locator('#session-context-form').count()) throw new Error('A Test Design form was created before conversational approval');
  if (await page.locator('.session-list-item').count() !== sessionCountBeforeIntake) throw new Error('Provisional intake appeared in the Test Design list');
  smokeIntakeId = await page.evaluate(() => sessionStorage.getItem('aegis.design-intake.testapp'));
  if (!smokeIntakeId) throw new Error('Chat-first Test Design did not create a private intake context');
  if (!await page.locator('#assistant-context-chip').getByText(/new test design/i).count()) throw new Error('New Test Design did not attach its context to chat');
  const composerContextPosition = await page.evaluate(() => {
    const context = document.querySelector('#assistant-context-bar')?.getBoundingClientRect();
    const composer = document.querySelector('#chat-bar')?.getBoundingClientRect();
    return context && composer ? { contextBottom: context.bottom, composerTop: composer.top } : null;
  });
  if (!composerContextPosition || Math.abs(composerContextPosition.contextBottom - composerContextPosition.composerTop) > 2) throw new Error('Attached context is not positioned directly above the assistant composer');
  await page.waitForFunction(() => {
    const messages = document.querySelector('#chat-msgs');
    const items = messages?.querySelectorAll('[data-assistant-context-key^="intake:"]');
    const item = items?.[items.length - 1]?.getBoundingClientRect();
    const viewport = messages?.getBoundingClientRect();
    return item && viewport && item.bottom > viewport.top && item.top < viewport.bottom;
  });
  if (!await page.locator('#session-chat-actions').isHidden()) throw new Error('Provisional intake still exposes the legacy action strip');
  if (await page.locator('#chat-attach-btn').isDisabled()) throw new Error('Integrated intake attachment action is disabled');
  if (await page.locator('#new-session-dialog').count()) throw new Error('Feature Session still uses a creation dialog');
  await page.locator('#session-chat-files').setInputFiles({
    name: 'smoke-requirements.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Test environment page: /dashboard. The page heading #page-title must display Dashboard.'),
  });
  await page.waitForSelector('.pending-chat-file', { state: 'visible' });
  await page.locator('#chat-input').fill('Browser smoke feature: verify that submission shows an observable success confirmation.');
  await page.locator('#send-btn').click();
  await waitForIntakeState(smokeIntakeId, intake => intake.artifacts?.some(artifact => artifact.name === 'smoke-requirements.txt'));
  const settledIntake = await waitForIntakeState(smokeIntakeId, intake => {
    const userMessage = intake.conversation?.find(message => message.role === 'user'
      && message.text?.startsWith('Browser smoke feature:'));
    const agentResponded = !!userMessage && intake.conversation?.some(message => message.role === 'agent'
      && Date.parse(message.at || 0) >= Date.parse(userMessage.at || 0));
    return agentResponded
      && !!intake.analysis?.id
      && !['analyzing', 'generating_cases'].includes(intake.status)
      && !['analyzing', 'generating_cases'].includes(intake.analysis.status)
      && !intake.transientActivity;
  }, { timeout: 120_000, stableMs: 1500 });
  const processState = deriveTestDesignProcessState({ intake: settledIntake, timeline: settledIntake.activityTimeline });
  const expectedLabel = processState === 'failed' ? 'needs attention' : processState;
  try {
    await page.waitForFunction(expected => document.querySelector('#status-label')?.textContent === expected,
      expectedLabel, { timeout: 10_000 });
  } catch {
    const displayed = await page.locator('#status-label').innerText();
    const activity = await page.locator('[data-test-design-current-activity]').first().innerText().catch(() => 'none');
    const conversation = (settledIntake.conversation || []).slice(-4).map(message => `${message.role}:${message.kind || ''}:${message.text?.slice(0, 40)}`);
    throw new Error(`Intake status ${settledIntake.status}/${settledIntake.analysis?.status}/${settledIntake.analysis?.id}; expected ${expectedLabel}, displayed ${displayed}; activity ${activity}; conversation ${conversation.join(' | ')}; frames ${intakeFrames.join(' | ')}`);
  }
  smokeRepository.updateIntake('testapp', smokeIntakeId, {
    status: 'awaiting_answers',
    title: 'Browser smoke feature',
    goal: 'Verify the new browser smoke feature has an observable successful outcome.',
    featureName: 'Browser smoke',
    activeQuestionGapId: 'confirmation_location',
    analysis: {
      schemaVersion: 3,
      id: 'browser-intake-analysis',
      status: 'awaiting_gap_resolution',
      inputHash: 'browser-intake',
      analyzedAt: new Date().toISOString(),
      sourceSummaries: [{
        artifactId: null,
        name: 'smoke-requirements.txt',
        kind: 'txt',
        extractionStatus: 'ready',
        requirementStatements: ['The feature must show an observable success confirmation.'],
        warnings: [],
      }],
      facts: [{
        id: 'description:requirement:1',
        kind: 'requirement',
        text: 'The feature must show an observable success confirmation.',
      }],
      conflicts: [],
      gaps: [{
        id: 'confirmation_location',
        question: 'Where should the successful confirmation appear?',
        statement: 'Where should the successful confirmation appear?',
        impact: 'The browser assertion needs a deterministic visible target.',
        details: 'The requirement defines a visible confirmation but not its placement.',
        classification: 'expected_outcome',
        blocking: true,
        evidenceIds: ['description:requirement:1'],
        options: [
          { id: 'banner', label: 'Page banner', resolution: 'Display a success banner above the form.' },
          { id: 'inline', label: 'Inline status', resolution: 'Display an inline status below the form.' },
        ],
        selectedOptionId: null,
      }],
      riskCounts: { critical: 0, high: 0, medium: 0, low: 0 },
      proposedCases: [],
      proposalStatus: null,
      approvedAt: null,
      error: null,
    },
  });
  smokeRepository.addIntakeConversation('testapp', smokeIntakeId, 'agent', {
    kind: 'source_summary',
    text: 'Browser smoke feature lets users submit the documented form and see an observable confirmation.\n\nI read 1 acceptance criterion from your requirements.\n\nBefore I generate the cases, I need one thing:\n→ Where should the successful confirmation appear?',
    structured: {
      analysisId: 'browser-intake-analysis',
      understood: 'Browser smoke feature lets users submit the documented form and see an observable confirmation.',
      found: [{
        name: 'smoke-requirements.txt',
        extracted: '1 requirement and supporting structure',
        requirementCount: 1,
        rowCount: 0,
        columns: [],
      }],
      coverageIntent: [
        { text: 'Verify the documented route loads.', evidenceIds: ['description:requirement:1'] },
        { text: 'Verify the page heading is visible.', evidenceIds: ['description:requirement:1'] },
        { text: 'Verify the confirmation is observable.', evidenceIds: ['description:requirement:1'] },
        { text: 'Verify the confirmation uses the selected location.', evidenceIds: ['description:requirement:1'] },
        { text: 'Verify the final page state matches the requirement.', evidenceIds: ['description:requirement:1'] },
      ],
      summaryBullets: [
        { text: 'Feature: Browser smoke feature.', sources: ['QA description'] },
        { text: 'The feature must show an observable success confirmation.', sources: ['smoke-requirements.txt'] },
        { text: 'Application area: /dashboard.', sources: ['smoke-requirements.txt'] },
      ],
      sourceSummaries: [{
        artifactId: null,
        name: 'smoke-requirements.txt',
        kind: 'txt',
        extractionStatus: 'ready',
        requirementStatements: ['The feature must show an observable success confirmation.'],
        warnings: [],
      }],
      gaps: [{
        id: 'confirmation_location',
        question: 'Where should the successful confirmation appear?',
        statement: 'Where should the successful confirmation appear?',
        impact: 'The browser assertion needs a deterministic visible target.',
        details: 'The requirement defines a visible confirmation but not its placement.',
        classification: 'expected_outcome',
        blocking: true,
        evidenceIds: ['description:requirement:1'],
        options: [
          { id: 'banner', label: 'Page banner', resolution: 'Display a success banner above the form.' },
          { id: 'inline', label: 'Inline status', resolution: 'Display an inline status below the form.' },
        ],
        selectedOptionId: null,
      }],
      riskCounts: { critical: 0, high: 0, medium: 0, low: 0 },
    },
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.intake-question-sequence');
  const intakeAnalysisOrder = await page.evaluate(intakeId => {
    const contextKey = `intake:${intakeId}`;
    const source = document.querySelector(`.intake-analysis-message[data-assistant-context-key="${contextKey}"]`);
    const transcript = document.getElementById('chat-msgs');
    const question = document.querySelector(`[data-design-intake-questions="${intakeId}"]`);
    return !!(source && question
      && transcript.contains(source)
      && transcript.contains(question)
      && (source.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING));
  }, smokeIntakeId);
  if (!intakeAnalysisOrder) throw new Error('The conversational source summary is not shown before the active requirement question');
  if (await page.locator('.intake-summary-section h3').count()) {
    throw new Error('Clinical summary section labels are still visible');
  }
  if (!await page.locator('.intake-summary-understanding').count()
    || !await page.locator('.intake-summary-findings').count()
    || !await page.locator('.intake-summary-gaps').count()) {
    throw new Error('The intake summary is not rendered as conversational prose');
  }
  if (await page.locator('.intake-summary-coverage li').count()) {
    throw new Error('The summary still narrates test scenarios that belong in the proposal');
  }
  const questionAppearance = await page.locator('.intake-question-sequence').evaluate(element => ({
    background: getComputedStyle(element.querySelector('.intake-question')).backgroundColor,
    pager: element.querySelector('.intake-question-count')?.textContent,
  }));
  if (questionAppearance.background !== 'rgba(0, 0, 0, 0)'
    || !questionAppearance.pager?.startsWith('Question 1 of 1')) {
    throw new Error('Requirement question is not using the plain paged conversation treatment');
  }
  if (!await page.locator('#chat-input').isDisabled() || !await page.locator('#send-btn').isDisabled() || !await page.locator('#chat-attach-btn').isDisabled()) {
    throw new Error('Normal composer controls remain active during structured intake Q&A');
  }
  if (await page.locator('.intake-question-options > button').count() < 2 || !await page.locator('[data-intake-custom-resolution]').count()) {
    throw new Error('The active requirement question does not provide concrete options and an Other answer');
  }
  const activeQuestionCopies = await page.locator('#chat-msgs').evaluate((element, question) =>
    element.innerText.split(question).length - 1,
  'Where should the successful confirmation appear?');
  if (activeQuestionCopies !== 1) {
    throw new Error(`The active requirement question is rendered ${activeQuestionCopies} times instead of once`);
  }
  await page.evaluate(intakeId => {
    window.__aegisSmokeSocket.onmessage({
      data: JSON.stringify({
        type: 'design_intake_activity',
        data: {
          intakeId,
          phase: 'checking_requirements',
          label: 'Checking requirement answers',
          message: 'Validating the requirement decisions before generating test cases.',
          persistent: false,
        },
      }),
    });
  }, smokeIntakeId);
  await page.waitForFunction(() => document.querySelector('.assistant-activity-label')?.textContent === 'Checking requirement answers');
  const answerActivityAnimation = await page.locator('.assistant-activity-label').evaluate(element => getComputedStyle(element).animationName);
  if (!answerActivityAnimation || answerActivityAnimation === 'none') {
    throw new Error('Submitting requirement answers does not show animated processing feedback');
  }
  const liveIntake = await page.evaluate(async intakeId => {
    const response = await fetch(`/api/apps/testapp/ui-testing/intakes/${encodeURIComponent(intakeId)}`);
    return response.json();
  }, smokeIntakeId);
  const sourceSummary = liveIntake.conversation.filter(message => message.kind === 'source_summary').at(-1);
  await page.evaluate(({ intake, summary }) => {
    document.querySelectorAll('.intake-question-sequence').forEach(node => node.remove());
    const existing = document.querySelector(`[data-assistant-message-id="${CSS.escape(summary.id)}"]`);
    existing.className = 'msg-wrap agent';
    existing.removeAttribute('data-design-intake-analysis');
    existing.removeAttribute('data-stream-complete');
    existing.innerHTML = `<div class="bubble agent">${summary.text}</div>`;
    window.__aegisSmokeSocket.onmessage({
      data: JSON.stringify({ type: 'design_intake_state', data: intake }),
    });
  }, { intake: liveIntake, summary: sourceSummary });
  await page.waitForFunction(intakeId => {
    const summary = document.querySelector('.intake-analysis-message[data-design-intake-analysis]');
    const question = document.querySelector(`[data-design-intake-questions="${CSS.escape(intakeId)}"]`);
    return !!summary && !!question && question.querySelectorAll('.intake-question-options > button').length >= 2;
  }, smokeIntakeId);
  const smokeCase = {
    id: 'browser_smoke_success',
    title: 'Verify the browser smoke page heading',
    objective: 'Verify the documented dashboard heading is visible.',
    route: '/dashboard',
    requirementEvidenceIds: ['description:requirement:1'],
    browserEvidenceIds: ['browser:dashboard:page-title'],
    preconditions: [],
    expectedResults: ['The browser URL is `/dashboard`.', 'The page heading is `Dashboard` (#page-title).'],
    expectedOutcomes: ['The browser URL is `/dashboard`.', 'The page heading is `Dashboard` (#page-title).'],
    testDataRows: [],
    stateEffects: [],
    feasibility: 'ready',
    dependencies: [],
    priority: 'critical',
    selected: true,
  };
  const smokePreparedPlan = {
    id: smokeCase.id,
    draftCaseId: smokeCase.id,
    module: 'browser_smoke',
    scenario: smokeCase.id,
    groundingVersion: STEP_GROUNDING_VERSION,
    preparationContextHash: 'browser-smoke-context',
    planHash: 'browser-smoke-plan',
    steps: [
      { action: 'navigate', value: '/dashboard' },
      { action: 'expectUrl', value: '/dashboard' },
      { action: 'assertText', selector: '#page-title', value: 'Dashboard' },
    ],
  };
  smokeRepository.updateIntake('testapp', smokeIntakeId, {
    status: 'waiting_for_confirmation',
    activeQuestionGapId: null,
    proposalRevision: 1,
    proposedCases: [smokeCase],
    contracts: [smokeCase],
    selectedCaseIds: [smokeCase.id],
    reconnaissance: {
      version: 1,
      status: 'ready',
      inputHash: 'browser-intake',
      adapterId: 'isolated-browser',
      adapterVersion: 1,
      routes: [{
        route: '/dashboard',
        url: 'http://localhost:4000/dashboard',
        title: 'TestApp - Dashboard',
        heading: 'Dashboard',
        elements: [{ selector: '#page-title', visible: true, enabled: true }],
      }],
      browserEvidence: [{
        id: 'browser:dashboard:page-title',
        route: '/dashboard',
        selector: '#page-title',
        visible: true,
      }],
      mismatches: [],
      environmentStatus: 'ready',
      snapshotHash: 'browser-smoke-snapshot',
      inspectedAt: new Date().toISOString(),
    },
    preflight: null,
    analysis: {
      schemaVersion: 3,
      id: 'browser-intake-analysis',
      status: 'ready',
      inputHash: 'browser-intake',
      analyzedAt: new Date().toISOString(),
      sourceSummaries: [{
        artifactId: null,
        name: 'smoke-requirements.txt',
        kind: 'txt',
        extractionStatus: 'ready',
        requirementStatements: ['The page heading #page-title must display Dashboard.'],
        warnings: [],
      }],
      facts: [{
        id: 'description:requirement:1',
        kind: 'requirement',
        text: 'The page heading #page-title must display Dashboard.',
      }],
      conflicts: [],
      gaps: [{
        id: 'confirmation_location',
        question: 'Where should the successful confirmation appear?',
        statement: 'Where should the successful confirmation appear?',
        impact: 'The browser assertion needs a deterministic visible target.',
        details: 'The requirement defines a visible confirmation but not its placement.',
        classification: 'expected_outcome',
        blocking: true,
        evidenceIds: ['description:requirement:1'],
        options: [
          { id: 'banner', label: 'Page banner', resolution: 'Display a success banner above the form.' },
          { id: 'inline', label: 'Inline status', resolution: 'Display an inline status below the form.' },
        ],
        selectedOptionId: 'banner',
      }],
      riskCounts: { critical: 1, high: 0, medium: 0, low: 0 },
      proposedCases: [smokeCase],
      proposalStatus: 'pending',
      approvedAt: null,
      error: null,
    },
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-ui-action="confirm-design-intake-cases"][data-decision="approve"]');
  if (await page.locator('.assistant-activity').count()) throw new Error('Sandbox validation started before proposal confirmation');
  if (await page.locator('[data-intake-proposal-selected]').count() !== 1
    || !await page.locator('[data-intake-proposal-selected]').isChecked()
    || !await page.locator('[data-intake-case-review]').isVisible()) {
    throw new Error('Risk-grouped proposal cases are not visible and selectable before approval');
  }
  if (!await page.locator('[data-ui-action="confirm-design-intake-cases"][data-decision="approve"]').count()) {
    throw new Error('Generated proposal does not expose explicit approval');
  }
  if (await page.locator('[data-ui-action="review-design-intake-cases"], [data-ui-action="confirm-reviewed-design-intake-cases"]').count()) {
    throw new Error('The redundant review and confirm-reviewed actions are still rendered');
  }
  if (await page.locator('[data-intake-proposal-field="title"]').count() !== 1
    || await page.locator('[data-intake-proposal-field="priority"]').count() !== 1
    || await page.locator('[data-intake-proposal-field="objective"]').count() !== 1
    || await page.locator('[data-intake-proposal-field="expectedResults"]').count() !== 1) {
    throw new Error('Proposal cases do not open with every editable field visible');
  }
  const proposalCheckbox = page.locator('[data-intake-proposal-selected]');
  const proposalApproval = page.locator('[data-ui-action="confirm-design-intake-cases"][data-decision="approve"]');
  await proposalCheckbox.uncheck();
  if (await proposalApproval.textContent() !== 'Approve selected (0)' || !await proposalApproval.isDisabled()) {
    throw new Error('Proposal selection count does not update when a case is excluded');
  }
  await proposalCheckbox.check();
  if (await proposalApproval.textContent() !== 'Approve selected (1)' || await proposalApproval.isDisabled()) {
    throw new Error('Proposal approval does not recover when a case is selected');
  }
  const editedObjective = 'Confirm the documented dashboard heading remains visible after navigation.';
  await page.locator('[data-intake-proposal-field="objective"]').fill(editedObjective);
  await page.locator('[data-ui-action="confirm-design-intake-cases"][data-decision="modify"]').click();
  await page.waitForFunction(() => /describe the change in chat/i.test(document.querySelector('.design-intake-workflow>header p')?.textContent || ''));
  await waitForIntakeState(smokeIntakeId, intake => intake.status === 'reviewing_cases' && !intake.transientActivity);
  const editedIntake = smokeRepository.getIntake('testapp', smokeIntakeId);
  if (editedIntake.status !== 'reviewing_cases'
    || editedIntake.proposedCases[0].objective !== editedObjective
    || editedIntake.proposedCases[0].id !== smokeCase.id
    || editedIntake.preflight) {
    throw new Error('Inline proposal edits were not persisted before entering conversational modification mode');
  }
  const smokeProposalRevision = editedIntake.proposalRevision;

  smokeRepository.updateIntake('testapp', smokeIntakeId, {
    status: 'validation_complete',
    preflight: {
      id: 'browser-smoke-preflight',
      status: 'passed',
      analysisId: 'browser-intake-analysis',
      proposalRevision: smokeProposalRevision,
      completedCases: 1,
      totalCases: 1,
      currentCaseId: null,
      caseResults: [{
        caseId: smokeCase.id,
        title: smokeCase.title,
        status: 'passed',
        planHash: smokePreparedPlan.planHash,
      }],
      preparedPlans: [smokePreparedPlan],
      selectorCorrections: [],
      excludedDefects: [],
      blockedIssue: null,
      completedAt: new Date().toISOString(),
    },
  });
  smokeRepository.addIntakeConversation('testapp', smokeIntakeId, 'user', {
    kind: 'gap_answer',
    text: 'Display a success banner above the form.',
    structured: {
      analysisId: 'browser-intake-analysis',
      gapId: 'confirmation_location',
      optionId: 'banner',
      label: 'Page banner',
    },
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-ui-action="approve-design-intake"]');
  if (!await page.locator('.intake-question-history').count()
    || await page.locator('.intake-question-history').first().getAttribute('open') !== null
    || await page.locator('.intake-question-sequence').count()) {
    throw new Error('Answered intake question is not retained as collapsed read-only conversation history');
  }
  if (await page.locator('#session-context-form').count()) throw new Error('Ready intake rendered the Test Design form before approval');
  if (await page.locator('.session-list-item').count() !== sessionCountBeforeIntake) throw new Error('Ready intake appeared in the Test Design list before approval');
  await page.locator('[data-ui-action="approve-design-intake"]').click();
  await page.waitForFunction(() => document.querySelector('.session-stage-strip [data-stage="run"]')?.classList.contains('active'));
  await page.waitForFunction(count => document.querySelectorAll('.session-list-item').length === count + 1, sessionCountBeforeIntake);
  if (!await page.locator('.session-stage-strip [data-stage="run"]').getAttribute('class').then(value => /active/.test(value || ''))) {
    throw new Error('Approved intake did not open the canonical Test Design automatic run');
  }
  if (!await page.locator('.session-process-summary-message').count()) throw new Error('The completed Test Design summary is not available in chat');
  const canonicalDesignHierarchy = await page.evaluate(() => {
    const detail = document.querySelector('.session-detail');
    const activity = detail?.querySelector('.test-design-activity-host');
    const summary = detail?.querySelector('.test-design-state-host');
    const stages = detail?.querySelector('.session-stage-strip.compact');
    if (!detail || !activity || !summary || !stages) return false;
    const children = [...detail.children];
    return children.indexOf(summary) < children.indexOf(activity)
      && children.indexOf(summary) < children.indexOf(stages);
  });
  if (!canonicalDesignHierarchy) throw new Error('Test Design does not prioritize current state, collapsible activity, then compact stage navigation');
  if (await page.locator('.test-design-state-actions .btn.primary').count() > 1) throw new Error('Test Design exposes competing primary actions');
  if (!await page.locator('.session-stage-strip.compact [aria-current="step"]').count()) throw new Error('Test Design compact stages do not expose the current stage');
  await page.locator('.session-stage-strip [data-stage="context"]').click();
  await page.waitForSelector('#session-context-form');
  await page.waitForFunction(() => [...document.querySelectorAll('.artifact-row strong')].some(element => element.textContent === 'smoke-requirements.txt'));
  const contextActionAlignment = await page.evaluate(() => {
    const row = document.querySelector('.session-stage-actions')?.getBoundingClientRect();
    const action = document.querySelector('.session-stage-actions [data-ui-action="analyze-session"]')?.getBoundingClientRect();
    return row && action ? row.right - action.right : null;
  });
  if (contextActionAlignment === null || Math.abs(contextActionAlignment) > 2) throw new Error('Analyze context still reserves space for the retired floating assistant');
  if (await page.locator('.session-detail').evaluate(element => element.scrollWidth > element.clientWidth)) throw new Error('Constrained Test Design content overflows horizontally with assistant open');
  await page.locator('#ask-context-btn').click();
  await page.locator('[data-ui-action="discuss-session"]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('.assistant-context-summary strong')]
    .some(element => element.textContent === 'Browser smoke feature'));
  if (!await page.locator('#chat-msgs').evaluate(element => (
    element.lastElementChild?.classList.contains('assistant-context-summary')
    && !element.querySelector('.assistant-context-reset-space')
  ))) {
    throw new Error('Discuss reused an old Test Design attachment instead of starting a fresh context boundary');
  }
  await page.waitForFunction(() => {
    const messages = document.querySelector('#chat-msgs');
    const summary = messages?.lastElementChild;
    if (!messages || !summary) return false;
    const item = summary.getBoundingClientRect();
    const viewport = messages.getBoundingClientRect();
    return item.bottom > viewport.top && item.top < viewport.bottom;
  });
  await page.locator('#assistant-context-chip').click();
  if (await page.locator('.assistant-context-reset-space').count()) throw new Error('Discuss focus space remained after detaching Test Design context');
  await page.locator('#ask-context-btn').click();
  page.once('dialog', dialog => dialog.accept());
  await page.locator('.artifact-row', { hasText: 'smoke-requirements.txt' }).locator('[data-ui-action="delete-session-artifact"]').click();
  await page.waitForFunction(() => ![...document.querySelectorAll('.artifact-row strong')].some(element => element.textContent === 'smoke-requirements.txt'));
  await page.locator('#session-add-files').setInputFiles({ name: 'replacement-requirements.md', mimeType: 'text/markdown', buffer: Buffer.from('# Requirement\nThe new feature displays an observable success confirmation after submission.') });
  await page.waitForFunction(() => [...document.querySelectorAll('.artifact-row strong')].some(element => element.textContent === 'replacement-requirements.md'));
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
  if (await page.locator('.draft-case details[open]').count()) throw new Error('Test Design cases do not open in compact review-first mode');
  if (!await page.locator('.case-priority-summary').count()) throw new Error('Test Design Cases does not summarize priority distribution');
  if (await page.locator('.test-design-state-actions .btn.primary').count() !== 1) throw new Error('Cases does not expose one clear primary action');
  if (await page.locator('#session-context-form').count()) throw new Error('Feature Session repeats Context UI inside the Cases step');
  if (!await page.locator('[data-ui-action="create-session-plan"]').count()) {
    const primaryAction = await page.locator('.test-design-state-actions .btn.primary').getAttribute('data-ui-action');
    const currentActivity = await page.locator('[data-test-design-current-activity]').first().innerText().catch(() => 'none');
    const savedSession = smokeRepository.getSession('testapp', smokeSessionId);
    throw new Error(`Cases primary action is ${primaryAction}; activity ${currentActivity}; session ${savedSession?.status}/${savedSession?.analysis?.proposalStatus}`);
  }
  await page.locator('[data-ui-action="create-session-plan"]').click();
  await page.waitForFunction(() => document.querySelector('.session-stage-strip [data-stage="plan"]')?.classList.contains('active'));
  if (!await page.locator('#sessions-panel').isVisible() || await page.locator('#planning-workspace').isVisible()) throw new Error('Feature Session plan escaped into the reusable UI Testing journey');
  if (await page.locator('.session-plan-row').count() !== 2) throw new Error('Feature Session Plan step did not render its selected cases');
  if (!await page.locator('[data-session-content="plan"] h3', { hasText: 'What will run' }).count()) throw new Error('Test Design Plan does not explain the exact runnable scope');
  await page.evaluate(async id => { await fetch(`/api/apps/testapp/ui-testing/sessions/${id}`, { method: 'DELETE' }); localStorage.removeItem('aegis.ui-session.testapp'); }, smokeSessionId);
  smokeSessionId = null;

  await page.locator('.workspace-tab[data-workspace-tab="executions"]').click();
  await page.locator('[data-execution-tab="history"]').click();
  await page.waitForFunction(() => document.querySelector('#run-history-panel')?.classList.contains('active'));
  await page.waitForFunction(() => document.querySelector('#workspace-title')?.textContent === 'Executions');
  if (!await page.locator('#run-history-search').isVisible()) throw new Error('Execution history search is unavailable');

  await page.locator('.workspace-tab[data-workspace-tab="test_assets"]').click();
  await page.waitForFunction(() => document.querySelector('#dashboard-panel')?.classList.contains('active'));
  if (!await page.locator('.library-feature').count()) throw new Error('Returning from Executions did not restore the saved Test Library catalog');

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
  if (await mobile.locator('#sidebar-collapse').isVisible()) throw new Error('Desktop navigation collapse control is visible in the mobile rail');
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
  const mobileSessionCountBeforeIntake = await mobile.locator('.session-list-item').count();
  await mobile.locator('[data-ui-action="open-new-session"]:visible').first().click();
  await mobile.waitForSelector('.design-intake-placeholder', { state: 'attached' });
  await mobile.waitForFunction(() => document.querySelector('#assistant-panel')?.classList.contains('open'));
  if (!await mobile.locator('#assistant-panel').isVisible()) throw new Error('Creating a mobile Test Design did not open chat-first intake');
  mobileSmokeIntakeId = await mobile.evaluate(() => sessionStorage.getItem('aegis.design-intake.testapp'));
  if (!mobileSmokeIntakeId) throw new Error('Mobile chat-first Test Design did not create a provisional intake');
  if (await mobile.locator('#session-context-form').count()) throw new Error('Mobile Test Design rendered a form before conversational approval');
  if (await mobile.locator('.session-list-item').count() !== mobileSessionCountBeforeIntake) throw new Error('Mobile provisional intake appeared in the Test Design list');
  if (!await mobile.locator('#session-chat-actions').isHidden()) throw new Error('Mobile intake exposes the legacy action strip');
  if (await mobile.locator('#chat-attach-btn').isDisabled()) throw new Error('Mobile intake attachment action is disabled');
  const mobileSessionPanel = await mobile.locator('#assistant-panel').boundingBox();
  if (!mobileSessionPanel || mobileSessionPanel.x < 63) throw new Error('Feature Session chat does not use the mobile shell content area');
  await mobile.locator('#ask-context-btn').click();
  await mobile.waitForSelector('.design-intake-placeholder', { state: 'visible' });
  if (!await mobile.locator('.design-intake-placeholder').isVisible()) throw new Error('Mobile provisional Test Design state is unavailable after minimizing chat');
  await mobile.locator('#ask-context-btn').click();
  if (!await mobile.locator('#assistant-panel').isVisible()) throw new Error('Mobile Ask AEGIS did not restore the provisional intake conversation');
  if (!await mobile.locator('#assistant-context-chip').getByText(/new test design/i).count()) throw new Error('Mobile assistant lost the provisional intake context');
  await mobile.locator('#ask-context-btn').click();
  if (await mobile.locator('.design-intake-placeholder').evaluate(element => element.scrollWidth > element.clientWidth)) throw new Error('Provisional Test Design state overflows on mobile');
  await mobile.evaluate(async id => {
    await fetch(`/api/apps/testapp/ui-testing/intakes/${id}`, { method: 'DELETE' });
    sessionStorage.removeItem('aegis.design-intake.testapp');
  }, mobileSmokeIntakeId);
  mobileSmokeIntakeId = null;
  await mobile.close();

  if (errors.length) throw new Error(`Browser errors:\n${errors.join('\n')}`);
  console.log(`Browser smoke passed with ${testCaseCount} cases, provisional Test Design intake, docked chat, journey navigation, inline preview, plan editing, history, app isolation, and mobile navigation.`);
} finally {
  if (smokeSessionId) await page.request.delete(`${baseUrl}/api/apps/testapp/ui-testing/sessions/${smokeSessionId}`).catch(() => {});
  if (mobileSmokeSessionId) await page.request.delete(`${baseUrl}/api/apps/testapp/ui-testing/sessions/${mobileSmokeSessionId}`).catch(() => {});
  if (smokeIntakeId) await page.request.delete(`${baseUrl}/api/apps/testapp/ui-testing/intakes/${smokeIntakeId}`).catch(() => {});
  if (mobileSmokeIntakeId) await page.request.delete(`${baseUrl}/api/apps/testapp/ui-testing/intakes/${mobileSmokeIntakeId}`).catch(() => {});
  await browser.close();
}
