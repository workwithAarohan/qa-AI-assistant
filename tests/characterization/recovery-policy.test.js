import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RECOVERY_BUDGETS,
  RECOVERY_POLICY_OUTCOME,
  decideRecoveryPolicy,
} from '../../scripts/ui-testing/recovery-policy.js';
import {
  failureFingerprint,
  recoveryActionFingerprint,
} from '../../scripts/ui-testing/recovery-attempt-ledger.js';

function automationFailure(selector = '#selector-a', overrides = {}) {
  const failedStep = { action: 'click', selector };
  return {
    phase: 'preflight',
    caseId: 'case-1',
    stepId: '1',
    observation: {
      error: `Element ${selector} was not found after 10000ms`,
      failedStep,
      failedIndex: 1,
    },
    classification: {
      type: 'AUTOMATION',
      decision: 'HEAL',
      confidence: 'high',
    },
    ...overrides,
  };
}

function repair(originalSelector, repairedSelector, mechanism = 'automation_repair') {
  return {
    mechanism,
    action: {
      type: mechanism,
      originalStep: { action: 'click', selector: originalSelector },
      repairedStep: { action: 'click', selector: repairedSelector },
      diff: { selector: { from: originalSelector, to: repairedSelector } },
    },
  };
}

function recoveryAttempt({
  id,
  failure,
  recovery,
  status = 'failed',
  sequence = 1,
  parentAttemptId = null,
}) {
  return {
    attemptId: id,
    sequence,
    caseId: failure.caseId,
    stepId: failure.stepId,
    phase: failure.phase,
    mechanism: recovery.mechanism,
    observation: failure.observation,
    classification: failure.classification,
    decision: failure.classification?.decision,
    action: recovery.action,
    result: { status },
    failureFingerprint: failureFingerprint(failure),
    actionFingerprint: recoveryActionFingerprint(recovery),
    parentAttemptId,
  };
}

function decide(failure, proposedRecovery, attemptHistory = [], overrides = {}) {
  return decideRecoveryPolicy({
    failure,
    proposedRecovery,
    attemptHistory,
    availableRecoveryMechanisms: [proposedRecovery.mechanism],
    ...overrides,
  });
}

test('same failure and same action is stopped as redundant', () => {
  const failure = automationFailure();
  const action = repair('#selector-a', '#selector-b');
  const history = [recoveryAttempt({ id: 'attempt-1', failure, recovery: action })];

  const result = decide(failure, action, history);

  assert.equal(result.outcome, RECOVERY_POLICY_OUTCOME.STOP_REDUNDANT);
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'same_failure_and_action_already_attempted');
  assert.deepEqual(result.matchingAttemptIds, ['attempt-1']);
});

test('same failure and materially different action is evaluated independently', () => {
  const failure = automationFailure();
  const firstAction = repair('#selector-a', '#selector-b');
  const nextAction = repair('#selector-a', '#selector-c');
  const history = [recoveryAttempt({ id: 'attempt-1', failure, recovery: firstAction })];

  const result = decide(failure, nextAction, history);

  assert.equal(result.outcome, RECOVERY_POLICY_OUTCOME.REPAIR);
  assert.equal(result.allowed, true);
  assert.equal(result.reason, 'materially_different_recovery_action_available');
});

test('successful prior recovery prevents another action for the resolved failure', () => {
  const failure = automationFailure();
  const firstAction = repair('#selector-a', '#selector-b');
  const nextAction = repair('#selector-a', '#selector-c');
  const history = [recoveryAttempt({
    id: 'attempt-1',
    failure,
    recovery: firstAction,
    status: 'success',
  })];

  const result = decide(failure, nextAction, history);

  assert.equal(result.outcome, RECOVERY_POLICY_OUTCOME.NO_ACTION);
  assert.equal(result.reason, 'failure_already_recovered');
  assert.deepEqual(result.matchingAttemptIds, ['attempt-1']);
});

test('materially new failure fingerprint is reassessed', () => {
  const firstFailure = automationFailure('#selector-a');
  const currentFailure = automationFailure('#selector-b');
  const action = repair('#selector-b', '#selector-c');
  const history = [recoveryAttempt({
    id: 'attempt-1',
    failure: firstFailure,
    recovery: repair('#selector-a', '#selector-b'),
  })];

  const result = decide(currentFailure, action, history);

  assert.equal(result.outcome, RECOVERY_POLICY_OUTCOME.REPAIR);
  assert.equal(result.reason, 'recovery_allowed_for_current_failure');
  assert.deepEqual(result.matchingAttemptIds, []);
});

test('existing mechanism budget stops recovery when its local limit is exhausted', () => {
  const failure = automationFailure();
  const action = repair('#selector-a', '#selector-b');

  const result = decide(failure, action, [], {
    budget: {
      usedAttempts: RECOVERY_BUDGETS.preflight.automationRepairs,
      maxAttempts: RECOVERY_BUDGETS.preflight.automationRepairs,
    },
  });

  assert.equal(RECOVERY_BUDGETS.preflight.networkRetries, 1);
  assert.equal(RECOVERY_BUDGETS.preflight.automationRepairs, 3);
  assert.equal(RECOVERY_BUDGETS.certification.networkRetries, 1);
  assert.equal(RECOVERY_BUDGETS.certification.automationRepairs, 2);
  assert.equal(RECOVERY_BUDGETS.certification.cycles, 3);
  assert.equal(RECOVERY_BUDGETS.runtime.healsPerExecution, 1);
  assert.equal(result.outcome, RECOVERY_POLICY_OUTCOME.STOP_EXHAUSTED);
  assert.deepEqual(result.budget, { usedAttempts: 3, maxAttempts: 3, remainingAttempts: 0 });
});

test('recovery mechanism boundaries preserve classifier semantics', () => {
  const networkFailure = automationFailure('#route', {
    observation: {
      error: 'net::ERR_CONNECTION_REFUSED',
      failedStep: { action: 'navigate', value: '/team' },
      failedIndex: 0,
    },
    classification: { type: 'NETWORK', decision: 'RETRY', confidence: 'high' },
  });
  const invalidRepair = repair('#route', '#other-route', 'runtime_heal');
  const unavailableRetry = {
    mechanism: 'preflight_retry',
    action: { type: 'retry_preflight' },
  };

  const invalid = decide(networkFailure, invalidRepair);
  const validRetry = decide(networkFailure, unavailableRetry);
  const unavailable = decideRecoveryPolicy({
    failure: networkFailure,
    proposedRecovery: unavailableRetry,
    availableRecoveryMechanisms: ['runtime_heal'],
  });

  assert.equal(invalid.outcome, RECOVERY_POLICY_OUTCOME.ESCALATE);
  assert.equal(invalid.reason, 'recovery_mechanism_not_valid_for_failure');
  assert.equal(validRetry.outcome, RECOVERY_POLICY_OUTCOME.RETRY);
  assert.equal(validRetry.allowed, true);
  assert.equal(unavailable.outcome, RECOVERY_POLICY_OUTCOME.NO_ACTION);
  assert.equal(unavailable.reason, 'recovery_mechanism_not_available');
});

test('functional defects never permit test mutation', () => {
  const failure = automationFailure('#invite-error', {
    observation: {
      error: 'Expected duplicate invitation message but found no message',
      failedStep: { action: 'assertText', selector: '#invite-error', value: 'Already invited' },
      failedIndex: 4,
    },
    classification: { type: 'ASSERTION', decision: 'BUG_REPORT', confidence: 'high' },
  });

  const result = decide(failure, repair('#invite-error', '#invite-success'));

  assert.equal(result.outcome, RECOVERY_POLICY_OUTCOME.ESCALATE);
  assert.equal(result.reason, 'application_defect_requires_review');
  assert.equal(result.allowed, false);
});

test('ambiguous failures escalate without invented certainty', () => {
  const failure = automationFailure('#unknown', {
    classification: { type: 'UNKNOWN', decision: 'ASK', confidence: 'low' },
  });

  const result = decide(failure, repair('#unknown', '#guess'));

  assert.equal(result.outcome, RECOVERY_POLICY_OUTCOME.ESCALATE);
  assert.equal(result.reason, 'ambiguous_failure_requires_review');
});

test('multiple mechanisms produce independent decisions without duplicate recovery', () => {
  const failure = automationFailure();
  const automationRepair = repair('#selector-a', '#selector-b');
  const runtimeHeal = repair('#selector-a', '#selector-b', 'runtime_heal');
  const history = [recoveryAttempt({
    id: 'attempt-1',
    failure,
    recovery: automationRepair,
  })];
  const available = ['automation_repair', 'runtime_heal'];

  const duplicate = decideRecoveryPolicy({
    failure,
    proposedRecovery: automationRepair,
    attemptHistory: history,
    availableRecoveryMechanisms: available,
  });
  const independent = decideRecoveryPolicy({
    failure,
    proposedRecovery: runtimeHeal,
    attemptHistory: history,
    availableRecoveryMechanisms: available,
  });

  assert.equal(duplicate.outcome, RECOVERY_POLICY_OUTCOME.STOP_REDUNDANT);
  assert.equal(independent.outcome, RECOVERY_POLICY_OUTCOME.REPAIR);
});

test('policy is pure and leaves the append-only attempt ledger unchanged', () => {
  const failure = automationFailure();
  const firstAction = repair('#selector-a', '#selector-b');
  const nextAction = repair('#selector-a', '#selector-c');
  const history = [recoveryAttempt({ id: 'attempt-1', failure, recovery: firstAction })];
  const input = {
    failure,
    proposedRecovery: nextAction,
    attemptHistory: history,
    availableRecoveryMechanisms: ['automation_repair'],
    budget: { usedAttempts: 1, maxAttempts: 3 },
  };
  const snapshot = structuredClone(input);
  Object.freeze(input.attemptHistory[0]);
  Object.freeze(input.attemptHistory);
  Object.freeze(input);

  const first = decideRecoveryPolicy(input);
  const second = decideRecoveryPolicy(input);

  assert.deepEqual(first, second);
  assert.deepEqual(input, snapshot);
  assert.equal(input.attemptHistory.length, 1);
  assert.equal(input.attemptHistory[0].attemptId, 'attempt-1');
});

test('failed A to B remains redundant after a different B to C recovery succeeds', () => {
  const failureA = automationFailure('#selector-a');
  const failureB = automationFailure('#selector-b');
  const actionAtoB = repair('#selector-a', '#selector-b');
  const actionBtoC = repair('#selector-b', '#selector-c');
  const first = recoveryAttempt({
    id: 'attempt-1',
    failure: failureA,
    recovery: actionAtoB,
    status: 'failed',
    sequence: 1,
  });
  const second = recoveryAttempt({
    id: 'attempt-2',
    failure: failureB,
    recovery: actionBtoC,
    status: 'success',
    sequence: 2,
    parentAttemptId: first.attemptId,
  });

  const result = decide(failureA, actionAtoB, [first, second]);

  assert.equal(result.outcome, RECOVERY_POLICY_OUTCOME.STOP_REDUNDANT);
  assert.deepEqual(result.matchingAttemptIds, ['attempt-1']);
});

test('recovery policy does not alter the nine-to-three candidate projection', () => {
  const caseState = {
    counts: {
      proposed: 9,
      selected: 9,
      compiled: 9,
      preflightPassed: 3,
      preflightFailed: 6,
      issues: 6,
      repairPending: 0,
      repaired: 0,
      knownDefect: 4,
      excluded: 2,
      finalIncluded: 3,
      runnable: 3,
      executed: 0,
      passed: 0,
      failed: 0,
    },
  };
  const snapshot = structuredClone(caseState);
  const failure = automationFailure();

  const result = decideRecoveryPolicy({
    failure,
    caseState,
    proposedRecovery: repair('#selector-a', '#selector-b'),
    availableRecoveryMechanisms: ['automation_repair'],
  });

  assert.equal(result.outcome, RECOVERY_POLICY_OUTCOME.REPAIR);
  assert.deepEqual(caseState, snapshot);
  assert.deepEqual(caseState.counts, snapshot.counts);
});
