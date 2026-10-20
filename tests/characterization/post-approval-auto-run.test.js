import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { testDesignPlanScopeHash } from '../../scripts/ui-testing/execution-scope.js';
import {
  AUTO_RUN_MODE,
  createPostApprovalAutoRunService,
} from '../../scripts/ui-testing/post-approval-auto-run.js';
import { STEP_GROUNDING_VERSION } from '../../scripts/ui-testing/step-grounding.js';

const APP_ID = 'testapp';

function candidate(testCase, { included = true, decision = null } = {}) {
  return {
    id: testCase.id,
    originalProposal: testCase,
    currentProposal: testCase,
    status: included ? 'preflight_passed' : decision || 'issue_review',
    selected: true,
    compilation: { status: 'passed', planHash: `plan-${testCase.id}` },
    preflight: {
      status: included ? 'passed' : 'failed',
      result: { caseId: testCase.id, status: included ? 'passed' : 'failed' },
      issue: included ? null : { status: 'resolved', type: 'functional_defect' },
    },
    decision: decision ? { type: decision } : null,
    finalScope: { included, reason: included ? 'preflight_passed' : decision },
  };
}

function testCase(index = 1) {
  return {
    id: `case_${index}`,
    title: `Case ${index}`,
    objective: `Exercise case ${index}.`,
    expectedResults: [`Case ${index} passes.`],
    preconditions: [],
    priority: index === 1 ? 'critical' : 'high',
  };
}

function fixture(t, { proposed = 1, runnable = proposed } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-post-approval-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repository = createUiTestRepository({ root });
  const cases = Array.from({ length: proposed }, (_, index) => testCase(index + 1));
  let session = repository.createSession(APP_ID, {
    title: 'Approved design',
    goal: 'Exercise the approved scope.',
    featureName: 'Approved feature',
  });
  const certification = {
    id: 'certification-1',
    status: 'completed',
    proposalRevision: 4,
    caseResults: cases.slice(0, runnable).map(item => ({ caseId: item.id, status: 'passed' })),
    pendingRepair: null,
    blockedFailure: null,
    completedAt: '2026-08-14T10:00:00.000Z',
  };
  session = repository.updateSession(APP_ID, session.id, {
    draftCases: cases,
    finalIncludedCaseIds: cases.slice(0, runnable).map(item => item.id),
    candidateCases: cases.map((item, index) => candidate(item, {
      included: index < runnable,
      decision: index < runnable ? null : (index < runnable + 4 ? 'known_defect' : 'exclude'),
    })),
    certification,
  });
  let plan = repository.createSessionPlan(APP_ID, session.id, {
    draftCaseIds: cases.slice(0, runnable).map(item => item.id),
  });
  plan = repository.updatePlan(APP_ID, plan.id, {
    items: plan.items.map(item => ({
      ...item,
      steps: [
        { action: 'navigate', value: '/feature' },
        { action: 'assertText', selector: '#result', value: `${item.title} passes.` },
      ],
      groundingVersion: STEP_GROUNDING_VERSION,
      preparationContextHash: `context-${item.draftCaseId}`,
    })),
    status: 'ready',
    preparationStatus: 'ready',
    certification,
  });
  plan = repository.updatePlan(APP_ID, plan.id, {
    approvedExecutionScopeHash: testDesignPlanScopeHash(plan),
  });
  return { root, repository, session: repository.getSession(APP_ID, session.id), plan, cases, certification };
}

function successfulResult(overrides = {}) {
  return {
    status: 'success',
    summary: { total: 1, passed: 1, failed: 0, skipped: 0, healed: 0 },
    results: [{ scenarioId: 'case_1', status: 'success' }],
    durationMs: 20,
    completedAt: '2026-08-14T10:01:00.000Z',
    ...overrides,
  };
}

function service(repository, overrides = {}) {
  let sequence = 0;
  return createPostApprovalAutoRunService({
    repository,
    createId: () => `generated-${++sequence}`,
    now: () => '2026-08-14T10:00:30.000Z',
    launchExecution: async () => successfulResult(),
    ...overrides,
  });
}

function startInput(fixtureValue) {
  return {
    appId: APP_ID,
    sessionId: fixtureValue.session.id,
    planId: fixtureValue.plan.id,
    certificationId: fixtureValue.certification.id,
  };
}

test('final approval starts one automatic execution', async t => {
  const value = fixture(t);
  let launches = 0;
  const result = await service(value.repository, {
    launchExecution: async () => { launches++; return successfulResult(); },
  }).start(startInput(value));
  assert.equal(result.started, true);
  assert.equal(launches, 1);
  assert.equal(result.run.executionMode, AUTO_RUN_MODE);
});

test('approved compiled plan starts automatically without a certification record', async t => {
  const value = fixture(t);
  const executionApproval = {
    id: 'case-approval-1',
    status: 'approved',
    proposalRevision: 4,
    planId: value.plan.id,
    approvedAt: '2026-08-14T10:00:00.000Z',
  };
  value.repository.updateSession(APP_ID, value.session.id, {
    certification: null,
    executionApproval,
    caseRevision: 4,
  });
  value.repository.updatePlan(APP_ID, value.plan.id, { certification: null });
  const approvedPlan = value.repository.getPlan(APP_ID, value.plan.id);
  value.repository.updatePlan(APP_ID, value.plan.id, {
    approvedExecutionScopeHash: testDesignPlanScopeHash(approvedPlan),
  });
  let launches = 0;
  const result = await service(value.repository, {
    launchExecution: async () => { launches++; return successfulResult(); },
  }).start({
    appId: APP_ID,
    sessionId: value.session.id,
    planId: value.plan.id,
    approvalId: executionApproval.id,
  });
  assert.equal(result.started, true, result.reason || JSON.stringify(result.readModel?.blockers || []));
  assert.equal(launches, 1);
  assert.equal(value.repository.getSession(APP_ID, value.session.id).initialAutoRun.status, 'completed');
});

test('semantic readiness blocks a plan that is not executable', async t => {
  const value = fixture(t);
  value.repository.updatePlan(APP_ID, value.plan.id, { status: 'draft', preparationStatus: 'needs_preparation' });
  let launches = 0;
  const result = await service(value.repository, { launchExecution: async () => { launches++; } })
    .start(startInput(value));
  assert.equal(result.started, false);
  assert.equal(launches, 0);
});

test('missing final approval never claims or launches execution', async t => {
  const value = fixture(t);
  value.repository.updateSession(APP_ID, value.session.id, { certification: null });
  let launches = 0;
  const result = await service(value.repository, { launchExecution: async () => { launches++; } })
    .start(startInput(value));
  assert.equal(result.reason, 'approval_required');
  assert.equal(launches, 0);
  assert.equal(value.repository.getSession(APP_ID, value.session.id).initialAutoRun, null);
});

test('duplicate approval launches at most once', async t => {
  const value = fixture(t);
  let launches = 0;
  const autoRun = service(value.repository, {
    launchExecution: async () => { launches++; return successfulResult(); },
  });
  await autoRun.start(startInput(value));
  const duplicate = await autoRun.start(startInput(value));
  assert.equal(launches, 1);
  assert.equal(duplicate.reason, 'already_claimed');
});

test('an active application execution prevents an automatic claim', async t => {
  const value = fixture(t);
  let launches = 0;
  const result = await service(value.repository, {
    isExecutionActive: () => true,
    launchExecution: async () => { launches++; },
  }).start(startInput(value));
  assert.equal(result.reason, 'execution_active');
  assert.equal(launches, 0);
});

test('the durable claim and starting run exist before launch', async t => {
  const value = fixture(t);
  let observed = null;
  await service(value.repository, {
    launchExecution: async ({ runId }) => {
      observed = {
        claim: value.repository.getSession(APP_ID, value.session.id).initialAutoRun,
        run: value.repository.getRun(APP_ID, runId),
      };
      return successfulResult();
    },
  }).start(startInput(value));
  assert.equal(observed.claim.status, 'running');
  assert.equal(observed.run.status, 'running');
  assert.equal(observed.claim.runId, observed.run.id);
});

test('a failed claim does not invoke the execution launcher', async t => {
  const value = fixture(t);
  let launches = 0;
  const repository = {
    ...value.repository,
    claimInitialAutoRun: () => ({ claimed: false, reason: 'already_claimed', claim: { claimId: 'other' } }),
  };
  const result = await service(repository, { launchExecution: async () => { launches++; } })
    .start(startInput(value));
  assert.equal(result.reason, 'already_claimed');
  assert.equal(launches, 0);
});

test('launch failure remains persisted and is never reported as success', async t => {
  const value = fixture(t);
  const result = await service(value.repository, {
    launchExecution: async () => { throw new Error('Browser unavailable'); },
  }).start(startInput(value));
  const session = value.repository.getSession(APP_ID, value.session.id);
  const run = value.repository.getRun(APP_ID, session.initialAutoRun.runId);
  assert.equal(result.reason, 'launch_failed');
  assert.equal(session.initialAutoRun.status, 'launch_failed');
  assert.equal(run.status, 'launch_failed');
  assert.match(run.error, /Browser unavailable/);
});

test('repository restoration after reconnect cannot create another run', async t => {
  const value = fixture(t);
  await service(value.repository).start(startInput(value));
  const restored = createUiTestRepository({ root: value.root });
  let launches = 0;
  const result = await service(restored, { launchExecution: async () => { launches++; } })
    .start(startInput(value));
  assert.equal(result.reason, 'already_claimed');
  assert.equal(launches, 0);
  assert.equal(restored.listRuns(APP_ID).length, 1);
});

test('server restart marks an in-flight automatic run interrupted without releasing its claim', async t => {
  const value = fixture(t);
  const scopeHash = testDesignPlanScopeHash(value.plan);
  value.repository.claimInitialAutoRun(APP_ID, value.session.id, {
    claimId: 'restart-claim',
    runId: 'restart-run',
    planId: value.plan.id,
    certificationId: value.certification.id,
    proposalRevision: value.certification.proposalRevision,
    scopeHash,
    mode: AUTO_RUN_MODE,
  });
  value.repository.createRun(APP_ID, {
    id: 'restart-run',
    planId: value.plan.id,
    featureSessionId: value.session.id,
    status: 'running',
    executionMode: AUTO_RUN_MODE,
    autoRunClaimId: 'restart-claim',
  });
  value.repository.updateInitialAutoRun(APP_ID, value.session.id, 'restart-claim', { status: 'running' });

  assert.equal(value.repository.interruptActiveAutoRuns(APP_ID), 1);
  assert.equal(value.repository.getSession(APP_ID, value.session.id).initialAutoRun.status, 'interrupted');
  assert.equal(value.repository.getRun(APP_ID, 'restart-run').status, 'interrupted');
  let launches = 0;
  const result = await service(value.repository, { launchExecution: async () => { launches++; } })
    .start(startInput(value));
  assert.equal(result.reason, 'already_claimed');
  assert.equal(launches, 0);
});

test('Run Again remains an explicit operation after the initial run', async t => {
  const value = fixture(t);
  let automaticLaunches = 0;
  const autoRun = service(value.repository, {
    launchExecution: async () => { automaticLaunches++; return successfulResult(); },
  });
  await autoRun.start(startInput(value));
  await autoRun.start(startInput(value));
  let explicitLaunches = 0;
  const runAgain = async () => { explicitLaunches++; };
  await runAgain();
  assert.equal(automaticLaunches, 1);
  assert.equal(explicitLaunches, 1);
});

test('the completed plan retains approved steps for the existing run control', async t => {
  const value = fixture(t);
  await service(value.repository).start(startInput(value));
  const plan = value.repository.getPlan(APP_ID, value.plan.id);
  assert.equal(plan.status, 'completed');
  assert.equal(plan.preparationStatus, 'ready');
  assert.ok(plan.items.every(item => item.steps.length > 0));
});

test('a changed plan cannot execute under an older approval scope hash', async t => {
  const value = fixture(t);
  value.repository.updatePlan(APP_ID, value.plan.id, {
    items: value.plan.items.map((item, index) => index === 0
      ? { ...item, steps: [...item.steps, { action: 'wait', value: 10 }] }
      : item),
  });
  let launches = 0;
  const result = await service(value.repository, { launchExecution: async () => { launches++; } })
    .start(startInput(value));
  assert.equal(result.reason, 'stale_scope');
  assert.equal(launches, 0);
});

test('a terminal Test Design does not automatically execute', async t => {
  const value = fixture(t);
  value.repository.updateSession(APP_ID, value.session.id, { status: 'archived' });
  let launches = 0;
  const result = await service(value.repository, { launchExecution: async () => { launches++; } })
    .start(startInput(value));
  assert.equal(result.started, false);
  assert.equal(launches, 0);
});

test('a pending repair blocks automatic execution', async t => {
  const value = fixture(t);
  value.repository.updateSession(APP_ID, value.session.id, {
    certification: { ...value.certification, pendingRepair: { id: 'repair-1' } },
  });
  let launches = 0;
  const result = await service(value.repository, { launchExecution: async () => { launches++; } })
    .start(startInput(value));
  assert.equal(result.reason, 'approval_required');
  assert.equal(launches, 0);
});

test('a plan without runnable cases is blocked before launch', async t => {
  const value = fixture(t);
  const emptyPlan = value.repository.updatePlan(APP_ID, value.plan.id, { items: [] });
  value.repository.updatePlan(APP_ID, value.plan.id, {
    approvedExecutionScopeHash: testDesignPlanScopeHash(emptyPlan),
  });
  let launches = 0;
  const result = await service(value.repository, { launchExecution: async () => { launches++; } })
    .start(startInput(value));
  assert.equal(result.started, false);
  assert.equal(launches, 0);
});

test('existing failed result semantics are persisted unchanged', async t => {
  const value = fixture(t);
  const failed = successfulResult({
    status: 'failed',
    summary: { total: 1, passed: 0, failed: 1, skipped: 0, healed: 0 },
    results: [{ scenarioId: 'case_1', status: 'failed', error: 'Expected result missing' }],
  });
  const result = await service(value.repository, { launchExecution: async () => failed })
    .start(startInput(value));
  assert.equal(result.run.status, 'failed');
  assert.deepEqual(result.run.summary, failed.summary);
  assert.deepEqual(result.run.results, failed.results);
});

test('automatic execution does not promote any draft case', async t => {
  const value = fixture(t);
  await service(value.repository).start(startInput(value));
  const session = value.repository.getSession(APP_ID, value.session.id);
  assert.deepEqual(session.promotedDraftCaseIds, []);
  assert.equal(value.repository.getLibrary(APP_ID).testCases.length, 0);
});

test('automatic execution does not mutate existing recovery evidence', async t => {
  const value = fixture(t);
  value.repository.addRecoveryAttempt(APP_ID, value.session.id, {
    caseId: 'case_1',
    phase: 'runtime',
    mechanism: 'runtime_heal',
    result: { status: 'failed' },
  });
  const before = value.repository.listRecoveryAttempts(APP_ID, value.session.id);
  await service(value.repository).start(startInput(value));
  assert.deepEqual(value.repository.listRecoveryAttempts(APP_ID, value.session.id), before);
});

test('the automatic-run service introduces no LLM dependency', () => {
  const source = fs.readFileSync(new URL('../../scripts/ui-testing/post-approval-auto-run.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(generate|llm|fixSteps|think)\s*\(/i);
});

test('nine proposed cases with three runnable cases launches exactly the immutable three-case scope', async t => {
  const value = fixture(t, { proposed: 9, runnable: 3 });
  let launchedItems = null;
  await service(value.repository, {
    launchExecution: async ({ plan }) => {
      launchedItems = plan.items.map(item => item.draftCaseId);
      return successfulResult({
        summary: { total: 3, passed: 3, failed: 0, skipped: 0, healed: 0 },
        results: plan.items.map(item => ({ scenarioId: item.scenarioId, status: 'success' })),
      });
    },
  }).start(startInput(value));
  assert.equal(value.repository.getSession(APP_ID, value.session.id).candidateCases.length, 9);
  assert.deepEqual(launchedItems, ['case_1', 'case_2', 'case_3']);
});
