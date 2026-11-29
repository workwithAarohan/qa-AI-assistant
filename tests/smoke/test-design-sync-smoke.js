import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { projectTestDesignActivity } from '../../scripts/ui-testing/test-design-activity.js';

const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:4000';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
let intakeId = null;
const errors = [];

page.on('pageerror', error => errors.push(error.message));
await page.addInitScript(() => {
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    constructor(...args) {
      super(...args);
      window.__syncSmokeSocket = this;
    }
  };
});

async function publish(intake) {
  const activityTimeline = projectTestDesignActivity({ intake });
  await page.evaluate(data => {
    window.__syncSmokeSocket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ type: 'design_intake_state', data }),
    }));
  }, { ...intake, activityTimeline });
}

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('.workspace-tab[data-workspace-tab="test_design"]').click();
  await page.locator('[data-ui-action="open-new-session"]').first().click();
  await page.waitForSelector('.design-intake-placeholder');
  intakeId = await page.evaluate(() => sessionStorage.getItem('aegis.design-intake.testapp'));
  assert.ok(intakeId, 'The UI must create a private intake');
  const response = await page.request.get(`${baseUrl}/api/apps/testapp/ui-testing/intakes/${intakeId}`);
  assert.equal(response.status(), 200);
  const original = await response.json();
  const startedAt = new Date(Date.now() - 3000).toISOString();
  const analysisId = 'sync-smoke-analysis';
  const analyzing = {
    ...original,
    status: 'analyzing',
    updatedAt: new Date().toISOString(),
    analysis: { ...(original.analysis || {}), id: analysisId, status: 'analyzing', startedAt },
  };
  await publish(analyzing);
  await page.waitForFunction(() => document.querySelector('[data-test-design-current-activity]')?.textContent.includes('Preparation'));
  assert.equal(await page.locator('#status-label').innerText(), 'running');
  const firstElapsed = await page.locator('[data-process-elapsed]').innerText();
  await page.waitForFunction(value => document.querySelector('[data-process-elapsed]')?.textContent !== value, firstElapsed, { timeout: 5000 });

  const cases = Array.from({ length: 3 }, (_, index) => ({
    id: `sync-case-${index + 1}`,
    title: `Check outcome ${index + 1}`,
    priority: 'medium',
    expectedResults: ['The expected result is visible.'],
    selected: true,
  }));
  const preparing = {
    ...analyzing,
    status: 'preflighting',
    updatedAt: new Date().toISOString(),
    proposedCases: cases,
    selectedCaseIds: cases.map(item => item.id),
    analysis: { ...analyzing.analysis, status: 'ready', proposalStatus: 'confirmed', proposedCases: cases },
    reconnaissance: { status: 'ready', routes: [{ ok: true, url: '/testapp' }], inspectedAt: new Date().toISOString() },
    preflight: {
      id: 'sync-preflight-1', status: 'preparing', mode: 'compile_only', startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), totalCases: 3, completedCases: 0, preparedPlans: [], caseIssues: [],
      preparationProgress: { completedPreparations: 0, totalCases: 3 },
      activity: { phase: 'preparing_steps', label: 'Compiling browser steps', at: new Date().toISOString() },
    },
  };
  await page.evaluate(() => { window.__syncSmokeHost = document.querySelector('.design-intake-placeholder'); });
  await publish(preparing);
  await page.waitForFunction(() => document.querySelector('[data-test-design-current-activity]')?.textContent.includes('Preparing Test Cases'));
  await page.waitForFunction(() => {
    const current = document.querySelector('.test-design-activity-list [aria-current="step"]');
    const list = current?.closest('.test-design-activity-list');
    if (!list || list.scrollHeight <= list.clientHeight) return !!list;
    const row = current.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    return Math.abs((row.top + row.bottom - viewport.top - viewport.bottom) / 2) < 80;
  });
  assert.equal(await page.locator('#status-label').innerText(), 'running');
  assert.equal(await page.evaluate(() => window.__syncSmokeHost === document.querySelector('.design-intake-placeholder')), true);
  const listScrollTop = await page.locator('.test-design-activity-list').evaluate(element => element.scrollTop);
  await page.evaluate(() => { window.__syncSmokeList = document.querySelector('.test-design-activity-list'); });
  await page.evaluate(id => {
    window.__syncSmokeWorkflow = document.querySelector(`[data-design-intake-workflow="${id}"]`);
    window.__syncSmokeSocket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ type: 'design_intake_activity', data: {
        intakeId: id,
        preflightId: 'sync-preflight-1',
        phase: 'preparing_steps',
        label: 'Preparing test 2 of 3',
        message: 'Checking the next case.',
        persistent: false,
        totalCases: 3,
      } }),
    }));
  }, intakeId);
  assert.equal(await page.evaluate(() => window.__syncSmokeWorkflow?.isConnected), true,
    'Live chat activity must not replace its workflow card');
  assert.equal(await page.locator(`[data-design-intake-workflow="${intakeId}"] .assistant-activity-label`).innerText(), 'Preparing test 2 of 3');

  const progressed = {
    ...preparing,
    updatedAt: new Date().toISOString(),
    preflight: {
      ...preparing.preflight,
      updatedAt: new Date().toISOString(),
      preparationProgress: { completedPreparations: 1, totalCases: 3 },
      activity: { ...preparing.preflight.activity, label: 'Preparing test 2 of 3', at: new Date().toISOString() },
    },
  };
  await publish(progressed);
  await page.waitForFunction(() => document.querySelector('[data-test-design-activity-id$=":case_preparation"] .test-design-activity-progress small')?.textContent === '1 / 3');
  assert.equal(await page.evaluate(() => window.__syncSmokeList === document.querySelector('.test-design-activity-list')), true,
    'A case progress update must not replace the activity list');
  assert.equal(await page.locator('.test-design-activity-list').evaluate(element => element.scrollTop), listScrollTop);
  assert.equal(await page.locator('#status-label').innerText(), 'running');
  assert.equal(await page.locator(`[data-design-intake-workflow="${intakeId}"] small`).first().innerText(), '1 of 3');

  const blocked = {
    ...progressed,
    status: 'preflight_blocked',
    updatedAt: new Date().toISOString(),
    preflight: {
      ...progressed.preflight,
      status: 'needs_review',
      updatedAt: new Date().toISOString(),
      caseIssues: [{ id: 'sync-issue', caseId: cases[0].id, type: 'preparation_error' }],
      preparationProgress: { completedPreparations: 3, totalCases: 3 },
      activity: { phase: 'preparation_needs_review', label: 'Some cases need attention', at: new Date().toISOString() },
    },
  };
  await publish(blocked);
  await page.waitForFunction(() => document.querySelector('#status-label')?.textContent === 'waiting');
  assert.equal(await page.locator('[data-process-elapsed]').getAttribute('data-stopped-at') !== '', true);

  const restarted = {
    ...preparing,
    updatedAt: new Date().toISOString(),
    preflight: {
      ...preparing.preflight,
      id: 'sync-preflight-2',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      activity: { ...preparing.preflight.activity, at: new Date().toISOString() },
    },
  };
  await publish(restarted);
  await page.waitForFunction(() => document.querySelector('#status-label')?.textContent === 'running');
  assert.equal(await page.locator('[data-test-design-activity-id$=":case_preparation"] .test-design-activity-progress small').innerText(), '0 / 3');
  const settled = { ...original, updatedAt: new Date().toISOString() };
  await publish(settled);
  await page.waitForFunction(() => document.querySelector('#status-label')?.textContent === 'waiting');
  assert.equal(await page.locator('[data-test-design-current-activity]').count(), 0);
  assert.equal(await page.locator('[data-process-elapsed]').count(), 0);
  assert.deepEqual(errors, []);
  console.log('Test Design synchronization smoke passed: live stage, timer, progress, blocked review, and retry.');
} finally {
  if (intakeId) await page.request.delete(`${baseUrl}/api/apps/testapp/ui-testing/intakes/${intakeId}`).catch(() => {});
  await browser.close();
}
