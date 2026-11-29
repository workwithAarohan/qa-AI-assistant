import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createExecutionLeaseManager } from '../../scripts/execution/execution-lease.js';
import { createIntakePreflightService } from '../../scripts/ui-testing/preflight-service.js';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { STEP_GROUNDING_VERSION } from '../../scripts/ui-testing/step-grounding.js';

const APP_ID = 'testapp';

function contract(id = 'invite-member') {
  return {
    id,
    title: 'Invite a teammate',
    objective: 'Invite a valid teammate and display the pending member.',
    preconditions: [],
    expectedResults: ['A pending member is displayed.'],
    expectedOutcomes: [{ description: 'A pending member is displayed.', evidenceIds: ['source:r1'] }],
    dependencies: [],
    priority: 'critical',
    route: 'http://localhost:4000/team',
    requirementEvidenceIds: ['source:r1'],
    evidenceIds: ['source:r1'],
    browserEvidenceIds: ['browser:team'],
    testDataRows: [],
    stateEffects: [],
    feasibility: 'ready',
    selected: true,
  };
}

function preparedPlan(testCase, selector = '#selector-a') {
  return {
    id: `plan-${testCase.id}`,
    draftCaseId: testCase.id,
    module: 'team_invitation',
    scenario: testCase.id,
    groundingVersion: STEP_GROUNDING_VERSION,
    preparationContextHash: `context-${testCase.id}`,
    steps: [
      { action: 'navigate', value: '/team' },
      { action: 'click', selector },
    ],
  };
}

function failedExecution(step, error = `Element ${step.selector || step.value} was not found after 10000ms`) {
  return {
    result: {
      status: 'failed',
      error,
      results: [
        { status: 'success', step: { action: 'navigate', value: '/team' } },
        { status: 'failed', step, error },
      ],
    },
    liveUrl: 'http://localhost:4000/team',
    liveDom: '<main><button id="selector-c">Invite</button></main>',
    durationMs: 4,
    evidence: { screenshotPath: '/private/failure.png', tracePath: '/private/failure.zip' },
  };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-preflight-live-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repository = createUiTestRepository({ root });
  const testCase = contract();
  const created = repository.createIntake(APP_ID);
  repository.updateIntake(APP_ID, created.id, {
    status: 'reviewing_cases',
    title: 'Team invitation',
    goal: 'Validate the controlled preflight recovery integration.',
    analysis: {
      schemaVersion: 3,
      id: 'analysis-live-recovery',
      status: 'ready',
      inputHash: 'source-hash',
      analyzedAt: '2026-08-14T10:00:00.000Z',
      sourceSummaries: [],
      facts: [{ id: 'source:r1', kind: 'requirement', text: testCase.expectedResults[0] }],
      conflicts: [],
      gaps: [],
      riskCounts: { critical: 1, high: 0, medium: 0, low: 0 },
      proposedCases: [testCase],
      proposalStatus: 'confirmed',
      approvedAt: null,
      error: null,
    },
    proposedCases: [testCase],
    contracts: [testCase],
    selectedCaseIds: [testCase.id],
    proposalRevision: 1,
    reconnaissance: {
      version: 1,
      status: 'ready',
      inputHash: 'source-hash',
      adapterId: 'isolated-browser',
      adapterVersion: 1,
      routes: [],
      browserEvidence: [{ id: 'browser:team', route: testCase.route }],
      mismatches: [],
      environmentStatus: 'ready',
      browserContextAvailable: true,
      fallbackReason: null,
      snapshotHash: 'browser-snapshot',
      inspectedAt: '2026-08-14T10:01:00.000Z',
    },
  });
  return { repository, intake: repository.getIntake(APP_ID, created.id), testCase };
}

function serviceFor(repository, overrides = {}) {
  const events = [];
  const service = createIntakePreflightService({
    repository,
    executionLeases: createExecutionLeaseManager(),
    adapterRegistry: {
      resolve: () => ({
        async healthCheck() {},
        async reset() {},
        async seed() {},
        async cleanup() {},
      }),
    },
    getApplication: () => ({ id: APP_ID, testEnvironment: { adapter: 'isolated-browser' } }),
    preparePlans: async ({ selectedCases }) => selectedCases.map(testCase => preparedPlan(testCase)),
    executePlan: async () => ({ result: { status: 'success', results: [] }, durationMs: 4, evidence: {} }),
    repairPlan: async ({ plan }) => ({ plan, diff: {}, llmUsed: false }),
    classifyFailure: () => ({
      type: 'automation',
      decision: 'HEAL',
      confidence: 'high',
      reason: 'An equivalent control is available under a different selector.',
    }),
    onEvent: event => events.push(event),
    ...overrides,
  });
  return { service, events };
}

async function run(service, intake, runtime = { skipAutomaticTargetedRecovery: true }) {
  service.start(APP_ID, intake.id, {
    analysisId: intake.analysis.id,
    proposalRevision: intake.proposalRevision,
  }, runtime);
  return service.waitForIdle(APP_ID, intake.id);
}

test('compile-only retry corrects one generated case and preserves prepared neighbors', async t => {
  const { repository, intake, testCase } = fixture(t);
  const secondCase = contract('message-replacement');
  repository.updateIntake(APP_ID, intake.id, {
    proposedCases: [testCase, secondCase],
    contracts: [testCase, secondCase],
    selectedCaseIds: [testCase.id, secondCase.id],
  });
  const current = repository.getIntake(APP_ID, intake.id);
  let secondAttempts = 0;
  let executions = 0;
  const { service } = serviceFor(repository, {
    preparePlans: async ({ selectedCases, runtime }) => {
      const selected = selectedCases[0];
      if (selected.id === secondCase.id && ++secondAttempts === 1) {
        throw new Error('Step 2 action "assertText" has an empty value');
      }
      if (selected.id === secondCase.id) assert.match(runtime.validationFeedback, /empty value/);
      return [preparedPlan(selected)];
    },
    executePlan: async () => { executions++; throw new Error('Compile-only retry must not execute Playwright.'); },
  });

  service.prepare(APP_ID, intake.id, {
    analysisId: current.analysis.id,
    proposalRevision: current.proposalRevision,
  }, { context: 'documented Team behavior' });
  await service.waitForIdle(APP_ID, intake.id);
  const partial = repository.getIntake(APP_ID, intake.id);
  assert.equal(partial.preflight.status, 'needs_review');
  assert.equal(partial.preflight.preparedPlans.length, 1);
  assert.equal(partial.preflight.caseIssues[0].type, 'preparation_error');
  assert.ok(partial.preflight.caseIssues[0].availableActions.includes('retry_case'));
  assert.equal(partial.preflight.caseIssues[0].maxAttempts, 3);
  const firstPlan = partial.preflight.preparedPlans[0];

  service.retryCase(APP_ID, intake.id, {
    analysisId: current.analysis.id,
    proposalRevision: current.proposalRevision,
    preflightId: partial.preflight.id,
    caseId: secondCase.id,
  }, { context: 'documented Team behavior' });
  await service.waitForIdle(APP_ID, intake.id);
  const completed = repository.getIntake(APP_ID, intake.id);
  assert.equal(completed.preflight.status, 'prepared');
  assert.equal(completed.preflight.preparedPlans.length, 2);
  assert.deepEqual(completed.preflight.preparedPlans.find(plan => plan.draftCaseId === testCase.id), firstPlan);
  assert.equal(completed.preflight.caseIssues.length, 0);
  assert.equal(secondAttempts, 2);
  assert.equal(executions, 0);
});

test('eligible preparation recovery dispatches automatically without exposing a manual Auto Fix', async t => {
  const { repository, intake, testCase } = fixture(t);
  let preparationCalls = 0;
  const { service } = serviceFor(repository, {
    preparePlans: async ({ runtime }) => {
      preparationCalls += 1;
      if (preparationCalls === 1) throw new Error('Selector #selector-a was not found');
      assert.match(runtime.validationFeedback || '', /Selector #selector-a/);
      return [preparedPlan(testCase)];
    },
  });

  await run(service, intake, {});

  const completed = repository.getIntake(APP_ID, intake.id);
  const targeted = repository.listRecoveryAttempts(APP_ID, intake.id)
    .filter(attempt => attempt.mechanism === 'targeted_auto_fix');
  assert.equal(completed.preflight.status, 'passed');
  assert.equal(preparationCalls, 2);
  assert.equal(targeted.length, 1);
  assert.equal(completed.preflight.caseIssues.length, 0);
  assert.equal(completed.preflight.recoveryTelemetry.at(-1).policyDecision, 'REPAIR');
});

test('failed automatic preparation recovery stops at review without a stale Auto Fix action', async t => {
  const { repository, intake } = fixture(t);
  let preparationCalls = 0;
  const { service } = serviceFor(repository, {
    preparePlans: async () => {
      preparationCalls += 1;
      throw new Error('Selector #selector-a was not found');
    },
  });

  await run(service, intake, {});

  const blocked = repository.getIntake(APP_ID, intake.id);
  const issue = blocked.preflight.caseIssues[0];
  assert.equal(blocked.preflight.status, 'needs_review');
  assert.equal(preparationCalls, 2);
  assert.deepEqual(issue.availableActions, ['review_manually']);
  assert.equal(issue.recoveryAuthority, 'human_review');
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id)
    .filter(attempt => attempt.mechanism === 'targeted_auto_fix').length, 1);
});

test('selector recovery is coordinated once while the existing repair loop owns its attempts', async t => {
  const { repository, intake } = fixture(t);
  let executionCalls = 0;
  let repairCalls = 0;
  const { service, events } = serviceFor(repository, {
    executePlan: async ({ plan }) => {
      executionCalls += 1;
      const step = plan.steps[1];
      if (step.selector === '#selector-c') {
        return { result: { status: 'success', results: [] }, durationMs: 4, evidence: {} };
      }
      return failedExecution(step);
    },
    repairPlan: async ({ plan, repairAttempt }) => {
      repairCalls += 1;
      const selector = repairAttempt === 1 ? '#selector-b' : '#selector-c';
      return {
        plan: { ...plan, steps: plan.steps.map((step, index) => index === 1 ? { ...step, selector } : step) },
        diff: { selector },
        llmUsed: true,
      };
    },
  });

  await run(service, intake);

  const completed = repository.getIntake(APP_ID, intake.id);
  const attempts = repository.listRecoveryAttempts(APP_ID, intake.id);
  const decisionEvaluations = repository.listRecoveryDecisionEvaluations(APP_ID, intake.id);
  const telemetry = completed.preflight.recoveryTelemetry;
  assert.equal(completed.preflight.status, 'passed');
  assert.equal(executionCalls, 3);
  assert.equal(repairCalls, 2);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts.map(attempt => attempt.result.status), ['failed', 'success']);
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].coordinatorInvoked, true);
  assert.equal(telemetry[0].policyDecision, 'REPAIR');
  assert.equal(telemetry[0].mechanism, 'automation_repair');
  assert.equal(telemetry[0].attemptCount, 2);
  assert.equal(telemetry[0].llmUsed, true);
  assert.equal(telemetry[0].evaluationResult, 'RECOVERED_AND_VALIDATED');
  assert.equal(decisionEvaluations.length, 1);
  assert.equal(decisionEvaluations[0].quality, 'EFFECTIVE_BUT_COSTLY');
  assert.equal(decisionEvaluations[0].outcome.effective, true);
  assert.equal(telemetry[0].decisionEvaluationId, decisionEvaluations[0].evaluationId);
  assert.equal(telemetry[0].failureFingerprint, decisionEvaluations[0].evidence.failureFingerprint);
  assert.equal(events.filter(event => event.type === 'recovery_telemetry').length, 1);
});

test('exhausted automatic repair is evaluated as unresolved automation', async t => {
  const { repository, intake } = fixture(t);
  let repairCalls = 0;
  const { service } = serviceFor(repository, {
    executePlan: async ({ plan }) => failedExecution(plan.steps[1]),
    repairPlan: async ({ plan, repairAttempt }) => {
      repairCalls += 1;
      const selector = `#selector-${repairAttempt + 1}`;
      return {
        plan: { ...plan, steps: plan.steps.map((step, index) => index === 1 ? { ...step, selector } : step) },
        diff: { selector },
        llmUsed: true,
      };
    },
  });

  await run(service, intake);

  const completed = repository.getIntake(APP_ID, intake.id);
  assert.equal(repairCalls, 3);
  assert.equal(completed.preflight.status, 'needs_review');
  assert.equal(completed.preflight.caseIssues[0].type, 'automation_unresolved');
  assert.equal(completed.preflight.recoveryTelemetry[0].evaluationResult, 'AUTOMATION_UNRESOLVED');
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id).length, 3);
  assert.equal(repository.listRecoveryDecisionEvaluations(APP_ID, intake.id)[0].quality, 'INEFFECTIVE');
});

test('functional and non-retry environment failures retain their existing review paths', async t => {
  const functional = fixture(t);
  const assertion = { action: 'assertText', selector: '#invite-success', value: 'Invitation sent' };
  const functionalService = serviceFor(functional.repository, {
    executePlan: async () => failedExecution(assertion, 'Invitation confirmation was not displayed.'),
    classifyFailure: () => ({ type: 'assertion', decision: 'BUG_REPORT', confidence: 'high' }),
  }).service;
  await run(functionalService, functional.intake);
  const functionalState = functional.repository.getIntake(APP_ID, functional.intake.id);
  assert.equal(functionalState.preflight.caseIssues[0].type, 'functional_defect');
  assert.equal(functionalState.preflight.recoveryTelemetry.length, 0);

  const environment = fixture(t);
  const environmentService = serviceFor(environment.repository, {
    executePlan: async ({ plan }) => failedExecution(plan.steps[1], 'Target browser context closed.'),
    classifyFailure: () => ({ type: 'environment', decision: 'ASK', confidence: 'medium' }),
  }).service;
  await run(environmentService, environment.intake);
  const environmentState = environment.repository.getIntake(APP_ID, environment.intake.id);
  assert.equal(environmentState.preflight.caseIssues[0].type, 'environment_error');
  assert.equal(environmentState.preflight.recoveryTelemetry.length, 0);
  assert.equal(environment.repository.listRecoveryAttempts(APP_ID, environment.intake.id).length, 0);
});

test('malformed generated actions remain preparation errors and are never retried as environment failures', async t => {
  const { repository, intake } = fixture(t);
  let executionCalls = 0;
  const { service } = serviceFor(repository, {
    executePlan: async () => {
      executionCalls += 1;
      const step = { action: 'expectText', selector: '#invite-success', value: 'Invitation sent' };
      return failedExecution(step, 'Step 5 has invalid action "expectText". Supported: navigate, type, fill, click, expect, expectUrl, assertText, waitForNavigation, wait, select');
    },
    classifyFailure: () => ({ type: 'environment', decision: 'RETRY', confidence: 'high' }),
  });

  await run(service, intake);

  const blocked = repository.getIntake(APP_ID, intake.id);
  assert.equal(executionCalls, 1);
  assert.equal(blocked.preflight.caseIssues[0].type, 'preparation_error');
  assert.equal(blocked.preflight.recoveryTelemetry.length, 0);
});

test('one coordinated network retry can recover and validate preflight without an LLM or plan mutation', async t => {
  const { repository, intake } = fixture(t);
  let executionCalls = 0;
  let repairCalls = 0;
  const originalPlan = preparedPlan(contract());
  const planSnapshot = structuredClone(originalPlan);
  const { service, events } = serviceFor(repository, {
    preparePlans: async () => [originalPlan],
    executePlan: async ({ plan, networkRetry }) => {
      executionCalls += 1;
      assert.deepEqual(plan.steps, planSnapshot.steps);
      return networkRetry
        ? { result: { status: 'success', results: [] }, durationMs: 4, evidence: {} }
        : failedExecution(plan.steps[1], 'net::ERR_CONNECTION_REFUSED');
    },
    repairPlan: async () => {
      repairCalls += 1;
      throw new Error('Network retry must not invoke automation repair.');
    },
    classifyFailure: () => ({ type: 'network', decision: 'RETRY', confidence: 'high' }),
  });

  await run(service, intake);

  const completed = repository.getIntake(APP_ID, intake.id);
  const attempts = repository.listRecoveryAttempts(APP_ID, intake.id);
  const evaluations = repository.listRecoveryDecisionEvaluations(APP_ID, intake.id);
  const telemetry = completed.preflight.recoveryTelemetry;
  assert.equal(completed.preflight.status, 'passed');
  assert.equal(executionCalls, 2);
  assert.equal(repairCalls, 0);
  assert.deepEqual(originalPlan, planSnapshot);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].mechanism, 'preflight_retry');
  assert.equal(attempts[0].action.type, 'retry_preflight');
  assert.equal(attempts[0].result.status, 'success');
  assert.equal(evaluations.length, 1);
  assert.equal(evaluations[0].outcome.status, 'RECOVERED_AND_VALIDATED');
  assert.equal(evaluations[0].outcome.effective, true);
  assert.equal(evaluations[0].efficiency.llmUsed, false);
  assert.equal(evaluations[0].quality, 'CORRECT');
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].coordinatorInvoked, true);
  assert.equal(telemetry[0].policyDecision, 'RETRY');
  assert.equal(telemetry[0].mechanism, 'preflight_retry');
  assert.equal(telemetry[0].attemptCount, 1);
  assert.equal(telemetry[0].llmUsed, false);
  assert.equal(telemetry[0].evaluationResult, 'RECOVERED_AND_VALIDATED');
  assert.equal(events.filter(event => event.type === 'recovery_telemetry').length, 1);
});

test('a repeated network failure consumes the existing one-retry budget and remains environmental', async t => {
  const { repository, intake } = fixture(t);
  let executionCalls = 0;
  let repairCalls = 0;
  const { service } = serviceFor(repository, {
    executePlan: async ({ plan }) => {
      executionCalls += 1;
      return failedExecution(plan.steps[1], 'net::ERR_CONNECTION_REFUSED');
    },
    repairPlan: async () => {
      repairCalls += 1;
      throw new Error('Network retry must not invoke automation repair.');
    },
    classifyFailure: () => ({ type: 'network', decision: 'RETRY', confidence: 'high' }),
  });

  await run(service, intake);

  const completed = repository.getIntake(APP_ID, intake.id);
  const attempts = repository.listRecoveryAttempts(APP_ID, intake.id);
  const evaluations = repository.listRecoveryDecisionEvaluations(APP_ID, intake.id);
  assert.equal(completed.preflight.status, 'needs_review');
  assert.equal(completed.preflight.caseIssues[0].type, 'environment_error');
  assert.equal(executionCalls, 2);
  assert.equal(repairCalls, 0);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].mechanism, 'preflight_retry');
  assert.equal(attempts[0].result.status, 'failed');
  assert.equal(evaluations.length, 1);
  assert.equal(evaluations[0].outcome.status, 'ENVIRONMENT_UNRESOLVED');
  assert.equal(evaluations[0].quality, 'INEFFECTIVE');
  assert.equal(evaluations[0].efficiency.llmUsed, false);
  assert.equal(completed.preflight.recoveryTelemetry[0].policyDecision, 'RETRY');
  assert.equal(completed.preflight.recoveryTelemetry[0].evaluationResult, 'ENVIRONMENT_UNRESOLVED');
});

test('the policy prevents another network dispatch for the same failed retry', async t => {
  const { repository, intake } = fixture(t);
  let executionCalls = 0;
  const { service } = serviceFor(repository, {
    executePlan: async ({ plan }) => {
      executionCalls += 1;
      return failedExecution(plan.steps[1], 'net::ERR_CONNECTION_REFUSED');
    },
    classifyFailure: () => ({ type: 'network', decision: 'RETRY', confidence: 'high' }),
  });
  await run(service, intake);
  assert.equal(executionCalls, 2);
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id).length, 1);

  await run(service, repository.getIntake(APP_ID, intake.id));

  const completed = repository.getIntake(APP_ID, intake.id);
  assert.equal(executionCalls, 3);
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id).length, 1);
  assert.equal(completed.preflight.recoveryTelemetry[0].policyDecision, 'STOP_REDUNDANT');
  assert.equal(completed.preflight.recoveryTelemetry[0].attemptCount, 0);
  const evaluation = repository.listRecoveryDecisionEvaluations(APP_ID, intake.id).at(-1);
  assert.equal(evaluation.quality, 'CORRECT');
  assert.equal(evaluation.flags.redundancyPrevented, true);
});

test('the network mechanism remains single-dispatch if a coordinator requests it twice', async t => {
  const { repository, intake } = fixture(t);
  let executionCalls = 0;
  const { service } = serviceFor(repository, {
    recoveryCoordinator: {
      async coordinateRecovery(input) {
        const [first, second] = await Promise.all([
          input.context.runNetworkRetry(),
          input.context.runNetworkRetry(),
        ]);
        return {
          decision: 'RETRY',
          mechanism: 'preflight_retry',
          executed: true,
          result: first,
          attemptId: second.attemptId,
          status: 'recovered',
        };
      },
    },
    executePlan: async ({ plan, networkRetry }) => {
      executionCalls += 1;
      return networkRetry
        ? { result: { status: 'success', results: [] }, durationMs: 4, evidence: {} }
        : failedExecution(plan.steps[1], 'net::ERR_CONNECTION_REFUSED');
    },
    classifyFailure: () => ({ type: 'network', decision: 'RETRY', confidence: 'high' }),
  });

  await run(service, intake);

  assert.equal(executionCalls, 2);
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id)
    .filter(attempt => attempt.mechanism === 'preflight_retry').length, 1);
  assert.equal(repository.getIntake(APP_ID, intake.id).preflight.status, 'passed');
});

test('unsupported network coordination falls back to exactly one existing retry', async t => {
  const { repository, intake } = fixture(t);
  let executionCalls = 0;
  const { service } = serviceFor(repository, {
    recoveryCoordinator: {
      async coordinateRecovery() {
        return { decision: 'RETRY', mechanism: 'preflight_retry', status: 'mechanism_unavailable' };
      },
    },
    executePlan: async ({ plan, networkRetry }) => {
      executionCalls += 1;
      return networkRetry
        ? { result: { status: 'success', results: [] }, durationMs: 4, evidence: {} }
        : failedExecution(plan.steps[1], 'net::ERR_CONNECTION_REFUSED');
    },
    classifyFailure: () => ({ type: 'network', decision: 'RETRY', confidence: 'high' }),
  });

  await run(service, intake);

  const completed = repository.getIntake(APP_ID, intake.id);
  assert.equal(executionCalls, 2);
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id).length, 1);
  assert.equal(completed.preflight.status, 'passed');
  assert.equal(completed.preflight.recoveryTelemetry[0].fallback, true);
  assert.equal(completed.preflight.recoveryTelemetry[0].fallbackReason, 'mechanism_unavailable');
});

test('the policy prevents a redundant live dispatch for the same failure and prior failed action', async t => {
  const { repository, intake } = fixture(t);
  let repairCalls = 0;
  const { service } = serviceFor(repository, {
    executePlan: async ({ plan }) => failedExecution(plan.steps[1]),
    repairPlan: async ({ plan }) => {
      repairCalls += 1;
      return {
        plan: { ...plan, steps: plan.steps.map((step, index) => index === 1 ? { ...step, selector: '#selector-b' } : step) },
        diff: { selector: '#selector-b' },
        llmUsed: true,
      };
    },
  });
  await run(service, intake);
  assert.equal(repairCalls, 3);
  const firstAttemptCount = repository.listRecoveryAttempts(APP_ID, intake.id).length;

  await run(service, repository.getIntake(APP_ID, intake.id));

  const completed = repository.getIntake(APP_ID, intake.id);
  assert.equal(repairCalls, 3);
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id).length, firstAttemptCount);
  assert.equal(completed.preflight.recoveryTelemetry[0].policyDecision, 'STOP_REDUNDANT');
  assert.equal(completed.preflight.recoveryTelemetry[0].attemptCount, 0);
  const decisionEvaluation = repository.listRecoveryDecisionEvaluations(APP_ID, intake.id).at(-1);
  assert.equal(decisionEvaluation.quality, 'CORRECT');
  assert.equal(decisionEvaluation.flags.redundancyPrevented, true);
});

test('an unsupported coordinator result falls back to the unchanged repair mechanism', async t => {
  const { repository, intake } = fixture(t);
  let coordinatorCalls = 0;
  let repairCalls = 0;
  const { service } = serviceFor(repository, {
    recoveryCoordinator: {
      async coordinateRecovery() {
        coordinatorCalls += 1;
        return { status: 'mechanism_unavailable', decision: 'REPAIR', mechanism: 'automation_repair' };
      },
    },
    executePlan: async ({ plan }) => plan.steps[1].selector === '#selector-b'
      ? { result: { status: 'success', results: [] }, durationMs: 4, evidence: {} }
      : failedExecution(plan.steps[1]),
    repairPlan: async ({ plan }) => {
      repairCalls += 1;
      return {
        plan: { ...plan, steps: plan.steps.map((step, index) => index === 1 ? { ...step, selector: '#selector-b' } : step) },
        diff: { selector: '#selector-b' },
        llmUsed: false,
      };
    },
  });

  await run(service, intake);

  const completed = repository.getIntake(APP_ID, intake.id);
  assert.equal(coordinatorCalls, 1);
  assert.equal(repairCalls, 1);
  assert.equal(completed.preflight.status, 'passed');
  assert.equal(completed.preflight.recoveryTelemetry[0].fallback, true);
  assert.equal(completed.preflight.recoveryTelemetry[0].fallbackReason, 'mechanism_unavailable');
});

test('a coordinator error after dispatch never starts a second repair loop', async t => {
  const { repository, intake } = fixture(t);
  let repairCalls = 0;
  const { service } = serviceFor(repository, {
    recoveryCoordinator: {
      async coordinateRecovery(input) {
        await input.context.runAutomationRepair();
        throw new Error('Telemetry handoff failed after dispatch.');
      },
    },
    executePlan: async ({ plan }) => plan.steps[1].selector === '#selector-b'
      ? { result: { status: 'success', results: [] }, durationMs: 4, evidence: {} }
      : failedExecution(plan.steps[1]),
    repairPlan: async ({ plan }) => {
      repairCalls += 1;
      return {
        plan: { ...plan, steps: plan.steps.map((step, index) => index === 1 ? { ...step, selector: '#selector-b' } : step) },
        diff: { selector: '#selector-b' },
        llmUsed: false,
      };
    },
  });

  await run(service, intake);

  const completed = repository.getIntake(APP_ID, intake.id);
  assert.equal(repairCalls, 1);
  assert.equal(completed.preflight.status, 'passed');
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id).length, 1);
  assert.match(completed.preflight.recoveryTelemetry[0].fallbackReason, /after mechanism dispatch/);
});

test('explicit Auto Fix is coordinated once and does not double-run automation repair', async t => {
  const { repository, intake, testCase } = fixture(t);
  let canCompile = false;
  let repairCalls = 0;
  const { service } = serviceFor(repository, {
    preparePlans: async () => {
      if (!canCompile) throw new Error('Selector #selector-a was not found');
      return [preparedPlan(testCase)];
    },
    executePlan: async ({ plan }) => plan.steps[1].selector === '#selector-b'
      ? { result: { status: 'success', results: [] }, durationMs: 4, evidence: {} }
      : failedExecution(plan.steps[1]),
    repairPlan: async ({ plan }) => {
      repairCalls += 1;
      return {
        plan: { ...plan, steps: plan.steps.map((step, index) => index === 1 ? { ...step, selector: '#selector-b' } : step) },
        diff: { selector: '#selector-b' },
        llmUsed: true,
      };
    },
  });
  await run(service, intake);
  const blocked = repository.getIntake(APP_ID, intake.id);
  canCompile = true;
  service.retryCase(APP_ID, intake.id, {
    analysisId: blocked.analysis.id,
    proposalRevision: blocked.proposalRevision,
    preflightId: blocked.preflight.id,
    caseId: testCase.id,
  });
  await service.waitForIdle(APP_ID, intake.id);

  const completed = repository.getIntake(APP_ID, intake.id);
  const mechanisms = repository.listRecoveryAttempts(APP_ID, intake.id).map(attempt => attempt.mechanism);
  assert.equal(completed.preflight.status, 'passed');
  assert.equal(repairCalls, 1);
  assert.deepEqual(mechanisms, ['automation_repair', 'targeted_auto_fix']);
  assert.equal(completed.preflight.recoveryTelemetry.length, 1);
  assert.equal(completed.preflight.recoveryTelemetry[0].coordinatorInvoked, true);
  assert.equal(completed.preflight.recoveryTelemetry[0].policyDecision, 'REPAIR');
  assert.equal(completed.preflight.recoveryTelemetry[0].mechanism, 'targeted_auto_fix');
  assert.equal(completed.preflight.recoveryTelemetry[0].evaluationResult, 'RECOVERED_AND_VALIDATED');
  const evaluations = repository.listRecoveryDecisionEvaluations(APP_ID, intake.id);
  assert.equal(evaluations.length, 1);
  assert.equal(evaluations[0].outcome.effective, true);
  assert.equal(evaluations[0].efficiency.attemptCount, 2);
});

test('failed explicit Auto Fix is evaluated once and the same request is stopped as redundant', async t => {
  const { repository, intake, testCase } = fixture(t);
  let preparationCalls = 0;
  const { service } = serviceFor(repository, {
    preparePlans: async () => {
      preparationCalls += 1;
      throw new Error('Selector #selector-a was not found');
    },
  });
  await run(service, intake);
  const blocked = repository.getIntake(APP_ID, intake.id);

  service.retryCase(APP_ID, intake.id, {
    analysisId: blocked.analysis.id,
    proposalRevision: blocked.proposalRevision,
    preflightId: blocked.preflight.id,
    caseId: testCase.id,
  });
  await service.waitForIdle(APP_ID, intake.id);

  const failed = repository.getIntake(APP_ID, intake.id);
  const callsAfterFailure = preparationCalls;
  const attemptsAfterFailure = repository.listRecoveryAttempts(APP_ID, intake.id);
  assert.equal(attemptsAfterFailure.filter(attempt => attempt.mechanism === 'targeted_auto_fix').length, 1);
  assert.equal(failed.preflight.recoveryTelemetry.at(-1).evaluationResult, 'AUTOMATION_UNRESOLVED');

  service.retryCase(APP_ID, intake.id, {
    analysisId: failed.analysis.id,
    proposalRevision: failed.proposalRevision,
    preflightId: failed.preflight.id,
    caseId: testCase.id,
  });
  await service.waitForIdle(APP_ID, intake.id);

  const stopped = repository.getIntake(APP_ID, intake.id);
  assert.equal(preparationCalls, callsAfterFailure);
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id).length, attemptsAfterFailure.length);
  assert.equal(stopped.preflight.recoveryTelemetry.at(-1).policyDecision, 'STOP_REDUNDANT');
  assert.equal(stopped.preflight.recoveryTelemetry.at(-1).attemptCount, 0);
  assert.equal(stopped.preflight.caseIssues[0].availableActions.includes('auto_fix'), false);
  assert.equal(repository.listRecoveryDecisionEvaluations(APP_ID, intake.id).at(-1).flags.redundancyPrevented, true);
});

test('a new targeted failure fingerprint receives a fresh coordinator decision', async t => {
  const { repository, intake, testCase } = fixture(t);
  let selector = '#selector-a';
  let preparationCalls = 0;
  const { service } = serviceFor(repository, {
    preparePlans: async () => {
      preparationCalls += 1;
      throw new Error(`Selector ${selector} was not found`);
    },
  });
  await run(service, intake);
  let current = repository.getIntake(APP_ID, intake.id);
  service.retryCase(APP_ID, intake.id, {
    analysisId: current.analysis.id,
    proposalRevision: current.proposalRevision,
    preflightId: current.preflight.id,
    caseId: testCase.id,
  });
  await service.waitForIdle(APP_ID, intake.id);

  selector = '#selector-b';
  current = repository.getIntake(APP_ID, intake.id);
  const caseIssues = current.preflight.caseIssues.map(issue => String(issue.caseId) === testCase.id
    ? { ...issue, error: 'Selector #selector-b was not found' }
    : issue);
  repository.updateIntakePreflight(APP_ID, intake.id, {
    caseIssues,
    blockedIssue: caseIssues.find(issue => String(issue.caseId) === testCase.id),
  });
  current = repository.getIntake(APP_ID, intake.id);
  service.retryCase(APP_ID, intake.id, {
    analysisId: current.analysis.id,
    proposalRevision: current.proposalRevision,
    preflightId: current.preflight.id,
    caseId: testCase.id,
  });
  await service.waitForIdle(APP_ID, intake.id);

  const targetedAttempts = repository.listRecoveryAttempts(APP_ID, intake.id)
    .filter(attempt => attempt.mechanism === 'targeted_auto_fix');
  assert.equal(preparationCalls, 3);
  assert.equal(targetedAttempts.length, 2);
  assert.notEqual(targetedAttempts[0].failureFingerprint, targetedAttempts[1].failureFingerprint);
  assert.equal(repository.getIntake(APP_ID, intake.id).preflight.recoveryTelemetry.at(-1).policyDecision, 'REPAIR');
});

test('targeted Auto Fix honors terminal coordinator decisions without dispatch', async t => {
  for (const [decision, status] of [
    ['STOP_REDUNDANT', 'stopped_redundant'],
    ['STOP_EXHAUSTED', 'stopped_exhausted'],
    ['ESCALATE', 'escalated'],
    ['NO_ACTION', 'no_action'],
  ]) {
    await t.test(decision, async nested => {
      const { repository, intake, testCase } = fixture(nested);
      let preparationCalls = 0;
      const { service } = serviceFor(repository, {
        recoveryCoordinator: {
          async coordinateRecovery(input) {
            return {
              decision,
              policy: {
                outcome: decision,
                reason: `test_${decision.toLowerCase()}`,
                failureFingerprint: 'failure-id',
                actionFingerprint: 'action-id',
              },
              mechanism: 'targeted_auto_fix',
              executed: false,
              status,
            };
          },
        },
        preparePlans: async () => {
          preparationCalls += 1;
          throw new Error('Selector #selector-a was not found');
        },
      });
      await run(service, intake);
      const blocked = repository.getIntake(APP_ID, intake.id);
      const before = preparationCalls;
      service.retryCase(APP_ID, intake.id, {
        analysisId: blocked.analysis.id,
        proposalRevision: blocked.proposalRevision,
        preflightId: blocked.preflight.id,
        caseId: testCase.id,
      });
      await service.waitForIdle(APP_ID, intake.id);

      assert.equal(preparationCalls, before);
      assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id).length, 0);
      assert.equal(repository.getIntake(APP_ID, intake.id).preflight.recoveryTelemetry.at(-1).policyDecision, decision);
      assert.equal(repository.listRecoveryDecisionEvaluations(APP_ID, intake.id).length, 1);
    });
  }
});

test('the existing selector-correction budget produces STOP_EXHAUSTED before dispatch', async t => {
  const { repository, intake, testCase } = fixture(t);
  let preparationCalls = 0;
  const { service } = serviceFor(repository, {
    preparePlans: async () => {
      preparationCalls += 1;
      throw new Error('Selector #selector-a was not found');
    },
  });
  await run(service, intake);
  let blocked = repository.getIntake(APP_ID, intake.id);
  const caseIssues = blocked.preflight.caseIssues.map(issue => ({
    ...issue,
    attempts: 3,
    type: 'selector_issue',
    availableActions: ['auto_fix', 'review_manually'],
  }));
  repository.updateIntakePreflight(APP_ID, intake.id, {
    caseIssues,
    blockedIssue: caseIssues[0],
  });
  blocked = repository.getIntake(APP_ID, intake.id);
  const before = preparationCalls;

  service.retryCase(APP_ID, intake.id, {
    analysisId: blocked.analysis.id,
    proposalRevision: blocked.proposalRevision,
    preflightId: blocked.preflight.id,
    caseId: testCase.id,
  });
  await service.waitForIdle(APP_ID, intake.id);

  const stopped = repository.getIntake(APP_ID, intake.id);
  assert.equal(preparationCalls, before);
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id).length, 0);
  assert.equal(stopped.preflight.recoveryTelemetry.at(-1).policyDecision, 'STOP_EXHAUSTED');
  assert.equal(stopped.preflight.caseIssues[0].availableActions.includes('auto_fix'), false);
});

test('unsupported coordination falls back to one legacy Auto Fix dispatch', async t => {
  const { repository, intake, testCase } = fixture(t);
  let canCompile = false;
  let preparationCalls = 0;
  const { service } = serviceFor(repository, {
    recoveryCoordinator: {
      async coordinateRecovery() {
        return {
          decision: 'REPAIR',
          mechanism: 'targeted_auto_fix',
          status: 'mechanism_unavailable',
        };
      },
    },
    preparePlans: async () => {
      preparationCalls += 1;
      if (!canCompile) throw new Error('Selector #selector-a was not found');
      return [preparedPlan(testCase)];
    },
  });
  await run(service, intake);
  const blocked = repository.getIntake(APP_ID, intake.id);
  canCompile = true;
  service.retryCase(APP_ID, intake.id, {
    analysisId: blocked.analysis.id,
    proposalRevision: blocked.proposalRevision,
    preflightId: blocked.preflight.id,
    caseId: testCase.id,
  });
  await service.waitForIdle(APP_ID, intake.id);

  const completed = repository.getIntake(APP_ID, intake.id);
  assert.equal(completed.preflight.status, 'passed');
  assert.equal(preparationCalls, 2);
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id)
    .filter(attempt => attempt.mechanism === 'targeted_auto_fix').length, 1);
  assert.equal(completed.preflight.recoveryTelemetry.at(-1).fallback, true);
  assert.equal(completed.preflight.recoveryTelemetry.at(-1).fallbackReason, 'mechanism_unavailable');
});

test('the targeted mechanism remains single-dispatch even if a coordinator calls its callback twice', async t => {
  const { repository, intake, testCase } = fixture(t);
  let canCompile = false;
  let preparationCalls = 0;
  const { service } = serviceFor(repository, {
    recoveryCoordinator: {
      async coordinateRecovery(input) {
        const [first, second] = await Promise.all([
          input.context.runTargetedAutoFix(),
          input.context.runTargetedAutoFix(),
        ]);
        return {
          decision: 'REPAIR',
          mechanism: 'targeted_auto_fix',
          executed: true,
          result: first,
          attemptId: second.attemptId,
          status: 'recovered',
        };
      },
    },
    preparePlans: async () => {
      preparationCalls += 1;
      if (!canCompile) throw new Error('Selector #selector-a was not found');
      return [preparedPlan(testCase)];
    },
  });
  await run(service, intake);
  const blocked = repository.getIntake(APP_ID, intake.id);
  canCompile = true;
  service.retryCase(APP_ID, intake.id, {
    analysisId: blocked.analysis.id,
    proposalRevision: blocked.proposalRevision,
    preflightId: blocked.preflight.id,
    caseId: testCase.id,
  });
  await service.waitForIdle(APP_ID, intake.id);

  assert.equal(preparationCalls, 2);
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id)
    .filter(attempt => attempt.mechanism === 'targeted_auto_fix').length, 1);
});

test('environment issues are escalated and functional defects retain the existing QA gate', async t => {
  const environment = fixture(t);
  let executionCalls = 0;
  const environmentService = serviceFor(environment.repository, {
    executePlan: async ({ plan, networkRetry }) => {
      executionCalls += 1;
      return failedExecution(plan.steps[1], networkRetry
        ? 'net::ERR_CONNECTION_REFUSED after retry'
        : 'net::ERR_CONNECTION_REFUSED');
    },
    classifyFailure: () => ({ type: 'network', decision: 'RETRY', confidence: 'high' }),
  }).service;
  await run(environmentService, environment.intake);
  const blockedEnvironment = environment.repository.getIntake(APP_ID, environment.intake.id);
  const callsBeforeAutoFix = executionCalls;
  environmentService.retryCase(APP_ID, environment.intake.id, {
    analysisId: blockedEnvironment.analysis.id,
    proposalRevision: blockedEnvironment.proposalRevision,
    preflightId: blockedEnvironment.preflight.id,
    caseId: environment.testCase.id,
  });
  await environmentService.waitForIdle(APP_ID, environment.intake.id);
  assert.equal(executionCalls, callsBeforeAutoFix);
  assert.equal(environment.repository.getIntake(APP_ID, environment.intake.id)
    .preflight.recoveryTelemetry.at(-1).policyDecision, 'ESCALATE');

  const functional = fixture(t);
  const assertion = { action: 'assertText', selector: '#invite-success', value: 'Invitation sent' };
  const functionalService = serviceFor(functional.repository, {
    executePlan: async () => failedExecution(assertion, 'Invitation confirmation was not displayed.'),
    classifyFailure: () => ({ type: 'assertion', decision: 'BUG_REPORT', confidence: 'high' }),
  }).service;
  await run(functionalService, functional.intake);
  const blockedFunctional = functional.repository.getIntake(APP_ID, functional.intake.id);
  assert.throws(() => functionalService.retryCase(APP_ID, functional.intake.id, {
    analysisId: blockedFunctional.analysis.id,
    proposalRevision: blockedFunctional.proposalRevision,
    preflightId: blockedFunctional.preflight.id,
    caseId: functional.testCase.id,
  }), /requires a QA decision/);
  assert.equal(functional.repository.listRecoveryAttempts(APP_ID, functional.intake.id).length, 0);
});
