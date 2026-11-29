import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createExecutionLeaseManager } from '../../scripts/execution/execution-lease.js';
import { createIntakePreflightService } from '../../scripts/ui-testing/preflight-service.js';
import {
  failureFingerprint,
  projectRecoveryAttemptLedger,
  recoveryActionFingerprint,
} from '../../scripts/ui-testing/recovery-attempt-ledger.js';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { STEP_GROUNDING_VERSION } from '../../scripts/ui-testing/step-grounding.js';

const APP_ID = 'testapp';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-recovery-ledger-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return createUiTestRepository({ root });
}

function testCase() {
  return {
    id: 'tc-01',
    title: 'Invite a teammate',
    objective: 'Verify a valid invitation creates a pending member.',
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

function plan(selector = '#selector-a') {
  return {
    id: 'plan-tc-01',
    draftCaseId: 'tc-01',
    module: 'team_invitation',
    scenario: 'tc-01',
    groundingVersion: STEP_GROUNDING_VERSION,
    preparationContextHash: 'context-tc-01',
    steps: [
      { action: 'navigate', value: '/team' },
      { action: 'click', selector },
    ],
  };
}

function stagedIntake(repository) {
  const contract = testCase();
  const intake = repository.createIntake(APP_ID);
  repository.updateIntake(APP_ID, intake.id, {
    status: 'reviewing_cases',
    title: 'Team invitation recovery',
    goal: 'Verify selector repair history remains available without changing preflight behavior.',
    featureName: 'Team invitation',
    analysis: {
      schemaVersion: 3,
      id: 'analysis-1',
      status: 'ready',
      inputHash: 'source-hash',
      analyzedAt: '2026-08-14T10:00:00.000Z',
      sourceSummaries: [],
      facts: [{ id: 'source:r1', kind: 'requirement', text: contract.expectedResults[0] }],
      conflicts: [],
      gaps: [],
      riskCounts: { critical: 1, high: 0, medium: 0, low: 0 },
      proposedCases: [contract],
      proposalStatus: 'confirmed',
      approvedAt: null,
      error: null,
    },
    proposedCases: [contract],
    contracts: [contract],
    selectedCaseIds: [contract.id],
    proposalRevision: 1,
    reconnaissance: {
      version: 1,
      status: 'ready',
      inputHash: 'source-hash',
      adapterId: 'isolated-browser',
      adapterVersion: 1,
      routes: [],
      browserEvidence: [{ id: 'browser:team', route: contract.route }],
      mismatches: [],
      environmentStatus: 'ready',
      browserContextAvailable: true,
      fallbackReason: null,
      snapshotHash: 'browser-snapshot',
      inspectedAt: '2026-08-14T10:01:00.000Z',
    },
  });
  return repository.getIntake(APP_ID, intake.id);
}

function failedExecution(selector, error = `Element ${selector} was not found after 10000ms`) {
  const step = { action: 'click', selector };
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
    evidence: {
      screenshotPath: `/private/${selector.slice(1)}.png`,
      tracePath: `/private/${selector.slice(1)}.zip`,
    },
  };
}

test('failure and action fingerprints are deterministic without volatile values', () => {
  const base = {
    phase: 'preflight',
    caseId: 'tc-01',
    stepId: '1',
    classification: { type: 'automation', decision: 'HEAL' },
    observation: {
      error: 'Element #selector-a was not found after 10000ms at 2026-08-14T10:00:00.000Z',
      failedStep: { action: 'click', selector: '#selector-a' },
      failedIndex: 1,
    },
  };
  const equivalent = {
    ...base,
    observation: {
      ...base.observation,
      error: 'Element #selector-a was not found after 15000ms at 2026-08-15T11:00:00.000Z',
    },
  };
  assert.equal(failureFingerprint(base), failureFingerprint(equivalent));
  assert.notEqual(failureFingerprint(base), failureFingerprint({
    ...base,
    observation: { ...base.observation, failedStep: { action: 'click', selector: '#selector-b' } },
  }));
  assert.notEqual(failureFingerprint(base), failureFingerprint({ ...base, caseId: 'tc-02' }));

  const correction = {
    mechanism: 'automation_repair',
    action: {
      type: 'automation_repair',
      originalStep: { action: 'click', selector: '#selector-a' },
      repairedStep: { action: 'click', selector: '#selector-b' },
    },
  };
  assert.equal(recoveryActionFingerprint(correction), recoveryActionFingerprint(correction));
  assert.notEqual(recoveryActionFingerprint(correction), recoveryActionFingerprint({
    ...correction,
    action: { ...correction.action, repairedStep: { action: 'click', selector: '#selector-c' } },
  }));
});

test('repository appends immutable ordered attempts and projects repeated recovery history', t => {
  const repository = fixture(t);
  const intake = repository.createIntake(APP_ID);
  const common = {
    caseId: 'tc-01',
    stepId: '1',
    phase: 'preflight',
    mechanism: 'preflight_retry',
    observation: {
      error: 'Network request failed after 10000ms',
      failedStep: { action: 'navigate', value: '/team' },
      failedIndex: 0,
    },
    classification: { type: 'network', decision: 'RETRY', confidence: 'high' },
    decision: 'RETRY',
    action: { type: 'retry_preflight' },
  };
  const first = repository.addRecoveryAttempt(APP_ID, intake.id, {
    ...common,
    attemptId: 'attempt-1',
    startedAt: '2026-08-14T10:00:00.000Z',
    result: { status: 'failed', error: 'Network request failed' },
    evidence: { screenshotPath: '/private/failure.png', liveDom: '<html>not stored</html>' },
  });
  const second = repository.addRecoveryAttempt(APP_ID, intake.id, {
    ...common,
    attemptId: 'attempt-2',
    startedAt: '2026-08-14T10:01:00.000Z',
    result: { status: 'success' },
    parentAttemptId: first.attemptId,
  });

  assert.notEqual(first.attemptId, second.attemptId);
  assert.equal(first.sequence, 1);
  assert.equal(second.sequence, 2);
  assert.equal(second.parentAttemptId, first.attemptId);
  assert.equal(first.evidence.liveDom, undefined);
  assert.throws(() => repository.addRecoveryAttempt(APP_ID, intake.id, { ...common, attemptId: 'attempt-1' }), /already exists/);

  first.result.status = 'success';
  repository.updateIntake(APP_ID, intake.id, { recoveryAttempts: [] });
  const stored = repository.listRecoveryAttempts(APP_ID, intake.id);
  assert.equal(stored[0].result.status, 'failed');
  assert.deepEqual(stored.map(attempt => attempt.attemptId), ['attempt-1', 'attempt-2']);

  const projection = repository.getRecoveryAttemptLedger(APP_ID, intake.id);
  assert.equal(projection.totalAttempts, 2);
  assert.equal(projection.countsByMechanism.preflight_retry, 2);
  assert.equal(projection.countsByClassification.network, 2);
  assert.equal(projection.attemptsByCase['tc-01'].length, 2);
  assert.equal(projection.latestAttempt.attemptId, 'attempt-2');
  assert.equal(projection.latestFailedAttempt.attemptId, 'attempt-1');
  assert.equal(projection.repeatedFailureFingerprints[0].count, 2);
  assert.equal(projection.repeatedActions[0].count, 2);

  const pureProjection = projectRecoveryAttemptLedger(stored);
  pureProjection.attempts[0].result.status = 'changed';
  assert.equal(projectRecoveryAttemptLedger(stored).attempts[0].result.status, 'failed');
});

test('intake recovery history transfers to the canonical Test Design on conversion', t => {
  const repository = fixture(t);
  const intake = stagedIntake(repository);
  repository.addRecoveryAttempt(APP_ID, intake.id, {
    attemptId: 'transfer-attempt',
    caseId: 'tc-01',
    phase: 'preflight',
    mechanism: 'automation_repair',
    observation: {
      error: 'Element #selector-a was not found',
      failedStep: { action: 'click', selector: '#selector-a' },
      failedIndex: 1,
    },
    classification: { type: 'automation', decision: 'HEAL' },
    decision: 'HEAL',
    action: {
      type: 'automation_repair',
      originalStep: { action: 'click', selector: '#selector-a' },
      repairedStep: { action: 'click', selector: '#selector-b' },
    },
    result: { status: 'success' },
  });
  repository.addRecoveryDecisionEvaluation(APP_ID, intake.id, {
    evaluationId: 'transfer-evaluation',
    caseId: 'tc-01',
    attemptId: 'transfer-attempt',
    relatedAttemptIds: ['transfer-attempt'],
    decision: 'REPAIR',
    mechanism: 'automation_repair',
    quality: 'CORRECT',
    rationale: 'recovery_resolved_and_validated_the_failure',
    outcome: {
      status: 'RECOVERED_AND_VALIDATED',
      recovered: true,
      validated: true,
      effective: true,
      failureTransition: 'RESOLVED',
      nextState: 'READY',
    },
    evidence: { failureFingerprint: 'failure-transfer', actionFingerprint: 'action-transfer' },
  });

  const session = repository.approveIntake(APP_ID, intake.id, {
    analysisId: intake.analysis.id,
    proposalRevision: intake.proposalRevision,
    caseIds: intake.selectedCaseIds,
    preparedPlans: [plan('#selector-b')],
  });

  assert.equal(repository.getSession(APP_ID, session.id).recoveryAttempts.length, 1);
  assert.equal(repository.getSession(APP_ID, session.id).recoveryAttempts[0].attemptId, 'transfer-attempt');
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id)[0].attemptId, 'transfer-attempt');
  assert.equal(repository.getSession(APP_ID, session.id).recoveryDecisionEvaluations.length, 1);
  assert.equal(repository.listRecoveryDecisionEvaluations(APP_ID, intake.id)[0].evaluationId, 'transfer-evaluation');
});

test('automation repair records selector A to B failure and B to C success without changing calls', async t => {
  const repository = fixture(t);
  const intake = stagedIntake(repository);
  let executionCalls = 0;
  let repairCalls = 0;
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
    preparePlans: async () => [plan('#selector-a')],
    executePlan: async ({ plan: currentPlan }) => {
      executionCalls += 1;
      const selector = currentPlan.steps[1].selector;
      return selector === '#selector-c'
        ? { result: { status: 'success', results: [], error: null }, evidence: {}, durationMs: 5 }
        : failedExecution(selector);
    },
    repairPlan: async ({ plan: currentPlan, repairAttempt }) => {
      repairCalls += 1;
      const nextSelector = repairAttempt === 1 ? '#selector-b' : '#selector-c';
      return {
        plan: {
          ...currentPlan,
          steps: currentPlan.steps.map((step, index) => index === 1 ? { ...step, selector: nextSelector } : step),
        },
        diff: { changes: [{ index: 1, selector: nextSelector }] },
      };
    },
    classifyFailure: () => ({
      type: 'automation',
      decision: 'HEAL',
      confidence: 'high',
      reason: 'An equivalent control is available under a different selector.',
    }),
  });

  service.start(APP_ID, intake.id, {
    analysisId: intake.analysis.id,
    proposalRevision: intake.proposalRevision,
  });
  await service.waitForIdle(APP_ID, intake.id);

  const completed = repository.getIntake(APP_ID, intake.id);
  const attempts = repository.listRecoveryAttempts(APP_ID, intake.id);
  assert.equal(completed.preflight.status, 'passed');
  assert.equal(executionCalls, 3);
  assert.equal(repairCalls, 2);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts.map(attempt => attempt.result.status), ['failed', 'success']);
  assert.equal(attempts[0].action.originalStep.selector, '#selector-a');
  assert.equal(attempts[0].action.repairedStep.selector, '#selector-b');
  assert.equal(attempts[1].action.originalStep.selector, '#selector-b');
  assert.equal(attempts[1].action.repairedStep.selector, '#selector-c');
  assert.equal(attempts[1].parentAttemptId, attempts[0].attemptId);
  assert.notEqual(attempts[0].actionFingerprint, attempts[1].actionFingerprint);
  assert.equal(completed.preflight.selectorCorrections[0].repairedStep.selector, '#selector-c');
});
