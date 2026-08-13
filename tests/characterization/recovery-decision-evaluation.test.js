import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  RECOVERY_DECISION_QUALITY,
  RECOVERY_INTERVENTION,
  evaluateRecoveryDecision,
  projectRecoveryDecisionEvaluations,
} from '../../scripts/ui-testing/recovery-decision-evaluation.js';
import {
  RECOVERY_EVALUATION_STATUS,
  RECOVERY_FAILURE_TRANSITION,
  RECOVERY_NEXT_STATE,
} from '../../scripts/ui-testing/recovery-evaluation.js';
import {
  failureFingerprint,
  recoveryActionFingerprint,
} from '../../scripts/ui-testing/recovery-attempt-ledger.js';
import { createRecoveryCoordinator } from '../../scripts/ui-testing/recovery-coordinator.js';
import { decideRecoveryPolicy } from '../../scripts/ui-testing/recovery-policy.js';
import {
  createUiTestRepository,
  projectCandidateCaseState,
} from '../../scripts/ui-testing/repository.js';

const APP_ID = 'testapp';

function failure(selector = '#selector-a', overrides = {}) {
  const value = {
    phase: 'preflight',
    caseId: 'invite-member',
    stepId: '1',
    observation: {
      error: `Selector ${selector} was not found`,
      failedStep: { action: 'click', selector },
      failedIndex: 1,
      ...(overrides.observation || {}),
    },
    classification: {
      type: 'AUTOMATION',
      decision: 'HEAL',
      confidence: 'high',
      ...(overrides.classification || {}),
    },
    ...overrides,
  };
  value.failureFingerprint = failureFingerprint(value);
  return value;
}

function repair(originalSelector = '#selector-a', repairedSelector = '#selector-b') {
  const proposed = {
    mechanism: 'automation_repair',
    action: {
      type: 'automation_repair',
      originalStep: { action: 'click', selector: originalSelector },
      repairedStep: { action: 'click', selector: repairedSelector },
    },
  };
  return { ...proposed, actionFingerprint: recoveryActionFingerprint(proposed) };
}

function attempt({
  id = 'attempt-1',
  sourceFailure = failure(),
  recovery = repair(),
  status = 'success',
  sequence = 1,
} = {}) {
  return {
    attemptId: id,
    sequence,
    caseId: sourceFailure.caseId,
    stepId: sourceFailure.stepId,
    phase: sourceFailure.phase,
    mechanism: recovery.mechanism,
    observation: sourceFailure.observation,
    classification: sourceFailure.classification,
    decision: sourceFailure.classification.decision,
    action: recovery.action,
    result: { status },
    failureFingerprint: sourceFailure.failureFingerprint,
    actionFingerprint: recovery.actionFingerprint,
  };
}

function outcome(status, overrides = {}) {
  const recovered = status === RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED;
  return {
    status,
    recovered,
    validated: recovered,
    runnable: recovered,
    evidenceLevel: recovered ? 'EXPECTED_OUTCOME' : 'EXECUTION',
    nextState: recovered ? RECOVERY_NEXT_STATE.READY : RECOVERY_NEXT_STATE.REVIEW_AUTOMATION,
    failure: {
      originalFingerprint: 'failure-1',
      currentFingerprint: recovered ? null : 'failure-1',
      transition: recovered
        ? RECOVERY_FAILURE_TRANSITION.RESOLVED
        : RECOVERY_FAILURE_TRANSITION.SAME_FAILURE,
    },
    evidence: {
      operationSucceeded: recovered,
      groundingValidated: true,
      executionObserved: true,
      expectedOutcomeObserved: recovered,
    },
    ...overrides,
  };
}

function decision({
  outcome: policyOutcome = 'REPAIR',
  sourceFailure = failure(),
  recovery = repair(),
  reason = 'recovery_allowed_for_current_failure',
} = {}) {
  return {
    decision: policyOutcome,
    mechanism: recovery.mechanism,
    caseId: sourceFailure.caseId,
    policy: {
      outcome: policyOutcome,
      reason,
      failureFingerprint: sourceFailure.failureFingerprint,
      actionFingerprint: recovery.actionFingerprint,
    },
  };
}

function evaluate({
  policyOutcome = 'REPAIR',
  recoveryStatus = RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED,
  sourceFailure = failure(),
  recovery = repair(),
  attemptHistory = [],
  attempts = null,
  outcomeOverrides = {},
  efficiency = {},
} = {}) {
  const currentAttempts = attempts || [attempt({ sourceFailure, recovery })];
  return evaluateRecoveryDecision({
    coordinatorDecision: decision({ outcome: policyOutcome, sourceFailure, recovery }),
    recoveryOutcome: outcome(recoveryStatus, outcomeOverrides),
    attemptHistory,
    decisionAttempts: currentAttempts,
    attempt: currentAttempts.at(-1) || null,
    efficiency,
  });
}

function repositoryFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-recovery-decision-evaluation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return createUiTestRepository({ root });
}

test('REPAIR followed by grounded recovery is effective and correct', () => {
  const result = evaluate();
  assert.equal(result.quality, RECOVERY_DECISION_QUALITY.CORRECT);
  assert.equal(result.outcome.effective, true);
  assert.equal(result.outcome.validated, true);
  assert.equal(result.intervention.type, RECOVERY_INTERVENTION.AUTONOMOUS);
});

test('REPAIR followed by unresolved automation is ineffective', () => {
  const result = evaluate({ recoveryStatus: RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED });
  assert.equal(result.quality, RECOVERY_DECISION_QUALITY.INEFFECTIVE);
  assert.equal(result.outcome.effective, false);
  assert.equal(result.intervention.type, RECOVERY_INTERVENTION.BLOCKED);
});

test('RETRY with the same unresolved failure is ineffective', () => {
  const networkFailure = failure('#team', {
    classification: { type: 'NETWORK', decision: 'RETRY', confidence: 'high' },
  });
  const retry = {
    mechanism: 'preflight_retry',
    action: { type: 'retry_preflight' },
  };
  retry.actionFingerprint = recoveryActionFingerprint(retry);
  const result = evaluate({
    policyOutcome: 'RETRY',
    recoveryStatus: RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED,
    sourceFailure: networkFailure,
    recovery: retry,
  });
  assert.equal(result.quality, RECOVERY_DECISION_QUALITY.INEFFECTIVE);
  assert.equal(result.outcome.failureTransition, RECOVERY_FAILURE_TRANSITION.SAME_FAILURE);
});

test('REPAIR that produces a new failure remains insufficient evidence', () => {
  const result = evaluate({
    recoveryStatus: RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW,
    outcomeOverrides: {
      failure: {
        originalFingerprint: 'failure-1',
        currentFingerprint: 'failure-2',
        transition: RECOVERY_FAILURE_TRANSITION.NEW_FAILURE,
      },
      nextState: RECOVERY_NEXT_STATE.REVIEW_REQUIRED,
    },
  });
  assert.equal(result.quality, RECOVERY_DECISION_QUALITY.INSUFFICIENT_EVIDENCE);
  assert.equal(result.outcome.failureTransition, RECOVERY_FAILURE_TRANSITION.NEW_FAILURE);
});

test('ESCALATE is correct for a confirmed functional defect', () => {
  const result = evaluate({
    policyOutcome: 'ESCALATE',
    recoveryStatus: RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT,
    attempts: [],
    outcomeOverrides: {
      nextState: RECOVERY_NEXT_STATE.REVIEW_APPLICATION_DEFECT,
      classification: { type: 'FUNCTIONAL', decision: 'BUG_REPORT' },
    },
  });
  assert.equal(result.quality, RECOVERY_DECISION_QUALITY.CORRECT);
  assert.equal(result.outcome.effective, null);
  assert.equal(result.intervention.type, RECOVERY_INTERVENTION.ESCALATED);
});

test('ESCALATE preserves ambiguity instead of claiming success or failure', () => {
  const result = evaluate({
    policyOutcome: 'ESCALATE',
    recoveryStatus: RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW,
    attempts: [],
    outcomeOverrides: { nextState: RECOVERY_NEXT_STATE.REVIEW_REQUIRED },
  });
  assert.equal(result.quality, RECOVERY_DECISION_QUALITY.INSUFFICIENT_EVIDENCE);
  assert.equal(result.outcome.effective, null);
  assert.equal(result.intervention.type, RECOVERY_INTERVENTION.ESCALATED);
});

test('a repeated identical failed action is detected retrospectively as redundant', () => {
  const sourceFailure = failure('#selector-a');
  const recovery = repair('#selector-a', '#selector-b');
  const prior = attempt({ id: 'attempt-a-b', sourceFailure, recovery, status: 'failed' });
  const current = attempt({ id: 'attempt-a-b-repeat', sourceFailure, recovery, status: 'failed', sequence: 2 });
  const result = evaluate({
    sourceFailure,
    recovery,
    recoveryStatus: RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED,
    attemptHistory: [prior],
    attempts: [current],
  });
  assert.equal(result.quality, RECOVERY_DECISION_QUALITY.REDUNDANT);
  assert.equal(result.flags.redundant, true);
  assert.deepEqual(result.evidence.priorMatchingAttemptIds, ['attempt-a-b']);
});

test('successful recovery after several attempts is effective but costly', () => {
  const sourceFailure = failure('#selector-a');
  const firstRecovery = repair('#selector-a', '#selector-b');
  const secondFailure = failure('#selector-b');
  const secondRecovery = repair('#selector-b', '#selector-c');
  const attempts = [
    attempt({ id: 'attempt-a-b', sourceFailure, recovery: firstRecovery, status: 'failed' }),
    attempt({ id: 'attempt-b-c', sourceFailure: secondFailure, recovery: secondRecovery, status: 'success', sequence: 2 }),
  ];
  const result = evaluate({
    sourceFailure,
    recovery: firstRecovery,
    attempts,
    efficiency: { attemptCount: 2, durationMs: 140, llmUsed: true },
  });
  assert.equal(result.quality, RECOVERY_DECISION_QUALITY.EFFECTIVE_BUT_COSTLY);
  assert.equal(result.outcome.effective, true);
  assert.equal(result.flags.excessive, true);
  assert.equal(result.efficiency.attemptCount, 2);
  assert.equal(result.efficiency.changedStepCount, 2);
});

test('human approval is recorded factually without judging it', () => {
  const result = evaluate({
    recoveryStatus: RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW,
    outcomeOverrides: {
      validated: true,
      recovered: false,
      nextState: RECOVERY_NEXT_STATE.REVIEW_REQUIRED,
      failure: {
        originalFingerprint: 'failure-1',
        currentFingerprint: null,
        transition: RECOVERY_FAILURE_TRANSITION.RESOLVED,
      },
    },
  });
  assert.equal(result.intervention.type, RECOVERY_INTERVENTION.APPROVAL_REQUIRED);
  assert.equal(result.intervention.requiresHumanReview, true);
  assert.equal(result.quality, RECOVERY_DECISION_QUALITY.INSUFFICIENT_EVIDENCE);
});

test('decision evaluation is pure, deterministic, and introduces no LLM dependency', () => {
  const source = {
    coordinatorDecision: decision(),
    recoveryOutcome: outcome(RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED),
    decisionAttempts: [attempt()],
    efficiency: { attemptCount: 1, durationMs: 25, llmUsed: false },
  };
  const snapshot = structuredClone(source);
  const first = evaluateRecoveryDecision(source);
  const second = evaluateRecoveryDecision(source);
  const moduleSource = fs.readFileSync(new URL('../../scripts/ui-testing/recovery-decision-evaluation.js', import.meta.url), 'utf8');
  assert.deepEqual(first, second);
  assert.deepEqual(source, snapshot);
  assert.doesNotMatch(moduleSource, /agent\.js|generateContent|\.generate\(/);
});

test('repository appends immutable evaluations without rewriting attempts', t => {
  const repository = repositoryFixture(t);
  const intake = repository.createIntake(APP_ID);
  const sourceFailure = failure();
  const sourceAttempt = repository.addRecoveryAttempt(APP_ID, intake.id, attempt({ sourceFailure, status: 'failed' }));
  const sourceEvaluation = evaluate({
    sourceFailure,
    recoveryStatus: RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED,
    attempts: [sourceAttempt],
  });
  const stored = repository.addRecoveryDecisionEvaluation(APP_ID, intake.id, {
    ...sourceEvaluation,
    evaluationId: 'evaluation-1',
  });
  stored.quality = RECOVERY_DECISION_QUALITY.CORRECT;
  sourceAttempt.result.status = 'success';

  assert.throws(() => repository.addRecoveryDecisionEvaluation(APP_ID, intake.id, {
    ...sourceEvaluation,
    evaluationId: 'evaluation-1',
  }), /already exists/);
  assert.equal(repository.listRecoveryDecisionEvaluations(APP_ID, intake.id)[0].quality, RECOVERY_DECISION_QUALITY.INEFFECTIVE);
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id)[0].result.status, 'failed');
});

test('dashboard projection uses only recorded outcomes and actual efficiency facts', () => {
  const records = [
    { ...evaluate(), evaluationId: 'evaluation-1', sequence: 1, evaluatedAt: '2026-08-14T10:00:00.000Z' },
    {
      ...evaluate({
        recoveryStatus: RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED,
        efficiency: { attemptCount: 3, durationMs: 90, llmUsed: true },
      }),
      evaluationId: 'evaluation-2',
      sequence: 2,
      evaluatedAt: '2026-08-14T10:01:00.000Z',
    },
  ];
  records[0].efficiency.llmUsed = false;
  const projection = projectRecoveryDecisionEvaluations(records);
  assert.equal(projection.totalDecisions, 2);
  assert.equal(projection.successfulRecoveries, 1);
  assert.equal(projection.ineffectiveRecoveries, 1);
  assert.equal(projection.llmAssistedRecoveries, 1);
  assert.equal(projection.deterministicRecoveries, 1);
  assert.equal(projection.averageAttempts, 2);
  assert.equal(projection.recoverySuccessRate, 0.5);
});

test('evaluation does not change policy or coordinator behavior', async t => {
  const repository = repositoryFixture(t);
  const intake = repository.createIntake(APP_ID);
  const sourceFailure = failure();
  const recovery = repair();
  const policyInput = {
    failure: sourceFailure,
    proposedRecovery: recovery,
    availableRecoveryMechanisms: ['automation_repair'],
  };
  const before = decideRecoveryPolicy(policyInput);
  evaluate({ sourceFailure, recovery });
  assert.deepEqual(decideRecoveryPolicy(policyInput), before);

  let dispatches = 0;
  const coordinator = createRecoveryCoordinator({
    repository,
    mechanisms: {
      automation_repair: {
        phases: ['preflight'],
        decisions: ['REPAIR'],
        async dispatch() {
          dispatches += 1;
          return { status: 'success', action: recovery.action };
        },
      },
    },
  });
  const result = await coordinator.coordinateRecovery({
    appId: APP_ID,
    ownerId: intake.id,
    phase: 'preflight',
    caseId: sourceFailure.caseId,
    failure: sourceFailure,
    proposedRecovery: recovery,
    availableRecoveryMechanisms: ['automation_repair'],
  });
  assert.equal(dispatches, 1);
  assert.equal(result.status, 'recovered');
  assert.equal(repository.listRecoveryAttempts(APP_ID, intake.id).length, 1);
});

test('decision evaluation leaves nine-to-three Test Design scope unchanged', () => {
  const records = Array.from({ length: 9 }, (_, index) => {
    const runnable = index < 3;
    const proposal = { id: `case-${index + 1}`, title: `Case ${index + 1}` };
    return {
      id: proposal.id,
      originalProposal: proposal,
      currentProposal: proposal,
      selected: runnable,
      status: runnable ? 'preflight_passed' : index < 5 ? 'excluded' : 'known_defect',
      compilation: { status: 'passed', planHash: `plan-${index + 1}` },
      preflight: { status: runnable ? 'passed' : 'failed', issue: runnable ? null : { status: 'resolved' } },
      decision: runnable ? null : { type: index < 5 ? 'exclude' : 'known_defect' },
      finalScope: { included: runnable, reason: runnable ? 'preflight_passed' : index < 5 ? 'excluded' : 'known_defect' },
    };
  });
  const before = projectCandidateCaseState(records);
  evaluate();
  const after = projectCandidateCaseState(records);
  assert.deepEqual(after.counts, before.counts);
  assert.equal(after.counts.proposed, 9);
  assert.equal(after.counts.excluded, 2);
  assert.equal(after.counts.knownDefect, 4);
  assert.equal(after.counts.runnable, 3);
});
