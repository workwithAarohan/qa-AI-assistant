import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RECOVERY_EVALUATION_STATUS,
  RECOVERY_FAILURE_TRANSITION,
  RECOVERY_NEXT_STATE,
  evaluateRecoveryResult,
} from '../../scripts/ui-testing/recovery-evaluation.js';
import { failureFingerprint } from '../../scripts/ui-testing/recovery-attempt-ledger.js';
import { decideRecoveryPolicy } from '../../scripts/ui-testing/recovery-policy.js';
import { projectCandidateCaseState } from '../../scripts/ui-testing/repository.js';

function failure(selector = '#invite-button', overrides = {}) {
  const base = {
    phase: 'preflight',
    caseId: 'invite-case',
    stepId: '1',
    observation: {
      error: `Selector ${selector} was not found`,
      failedStep: { action: 'click', selector },
      failedIndex: 1,
      preflightId: 'preflight-1',
    },
    classification: {
      type: 'AUTOMATION',
      decision: 'HEAL',
      confidence: 'high',
    },
  };
  const value = {
    ...base,
    ...overrides,
    observation: { ...base.observation, ...(overrides.observation || {}) },
    classification: { ...base.classification, ...(overrides.classification || {}) },
  };
  return { ...value, failureFingerprint: failureFingerprint(value) };
}

function attempt({
  id = 'attempt-1',
  sourceFailure = failure(),
  status = 'success',
  originalSelector = '#invite-button',
  repairedSelector = '#send-invitation-btn',
} = {}) {
  return {
    attemptId: id,
    sequence: 1,
    caseId: sourceFailure.caseId,
    stepId: sourceFailure.stepId,
    phase: sourceFailure.phase,
    mechanism: 'automation_repair',
    observation: sourceFailure.observation,
    classification: sourceFailure.classification,
    decision: sourceFailure.classification.decision,
    action: {
      type: 'automation_repair',
      originalStep: { action: 'click', selector: originalSelector },
      repairedStep: { action: 'click', selector: repairedSelector },
    },
    result: { status },
    failureFingerprint: sourceFailure.failureFingerprint,
  };
}

function groundedCaseState(preflightStatus = 'not_started') {
  return {
    id: 'invite-case',
    compilation: { status: 'passed', planHash: 'plan-hash' },
    preflight: {
      status: preflightStatus,
      result: preflightStatus === 'passed' ? { caseId: 'invite-case', status: 'passed' } : null,
    },
  };
}

function assertionFailure(selector = '#invite-success') {
  const step = { action: 'assertText', selector, value: 'Invitation sent' };
  return {
    result: {
      status: 'failed',
      error: 'Text validation failed. Expected "Invitation sent" but found ""',
      results: [{ status: 'failed', step, error: 'Expected "Invitation sent" but found ""' }],
    },
    liveDom: '<div id="invite-success"></div>',
    liveUrl: 'http://localhost:4000/team',
  };
}

test('successful repair operation without validation is not recovered or ready', () => {
  const result = evaluateRecoveryResult({ recoveryAttempt: attempt() });

  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.OPERATION_SUCCEEDED);
  assert.equal(result.nextState, RECOVERY_NEXT_STATE.VALIDATE_RECOVERY);
  assert.equal(result.recovered, false);
  assert.equal(result.validated, false);
  assert.equal(result.runnable, false);
  assert.equal(result.attemptId, 'attempt-1');
});

test('grounded repair with passed preflight is recovered, validated, and runnable', () => {
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt(),
    caseState: groundedCaseState('passed'),
  });

  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED);
  assert.equal(result.failure.transition, RECOVERY_FAILURE_TRANSITION.RESOLVED);
  assert.equal(result.nextState, RECOVERY_NEXT_STATE.READY);
  assert.equal(result.validated, true);
  assert.equal(result.runnable, true);
});

test('same failure after repair remains unresolved automation', () => {
  const original = failure();
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt({ sourceFailure: original, status: 'failed' }),
    validationEvidence: { currentFailure: original },
  });

  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED);
  assert.equal(result.failure.transition, RECOVERY_FAILURE_TRANSITION.SAME_FAILURE);
  assert.equal(result.runnable, false);
});

test('materially new failure is retained for review without becoming a defect', () => {
  const original = failure('#selector-a');
  const changed = failure('#selector-b', {
    observation: { error: 'Selector #selector-b was not found' },
  });
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt({ sourceFailure: original, status: 'failed' }),
    validationEvidence: { currentFailure: changed },
  });

  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW);
  assert.equal(result.failure.transition, RECOVERY_FAILURE_TRANSITION.NEW_FAILURE);
  assert.notEqual(result.status, RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT);
});

test('exhausted automation without valid assertion evidence is not a functional defect', () => {
  const original = failure();
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt({ sourceFailure: original, status: 'failed' }),
    caseState: {
      compilation: { status: 'failed' },
      preflight: {
        status: 'failed',
        issue: { type: 'functional_defect', attempts: 3 },
      },
    },
    validationEvidence: { recoveryExhausted: true },
  });

  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED);
  assert.equal(result.reason, 'automation_recovery_exhausted_without_valid_application_assertion');
  assert.equal(result.runnable, false);
});

test('grounded executed application assertion failure is a functional defect', () => {
  const original = failure();
  const current = failure('#invite-success', {
    observation: {
      error: 'Text validation failed. Expected "Invitation sent" but found ""',
      failedStep: { action: 'assertText', selector: '#invite-success', value: 'Invitation sent' },
    },
    classification: { type: 'ASSERTION', decision: 'BUG_REPORT', confidence: 'high' },
  });
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt({ sourceFailure: original }),
    caseState: groundedCaseState('failed'),
    validationEvidence: {
      currentFailure: current,
      execution: assertionFailure(),
    },
  });

  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT);
  assert.equal(result.nextState, RECOVERY_NEXT_STATE.REVIEW_APPLICATION_DEFECT);
  assert.equal(result.runnable, false);
});

test('environment and reset failures remain environment failures', () => {
  const original = failure();
  const current = failure('#invite-button', {
    observation: { error: 'Application reset failed: ECONNREFUSED' },
    classification: { type: 'NETWORK', decision: 'RETRY', confidence: 'high' },
  });
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt({ sourceFailure: original, status: 'failed' }),
    validationEvidence: {
      currentFailure: current,
      environment: { status: 'failed' },
    },
  });

  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED);
  assert.equal(result.nextState, RECOVERY_NEXT_STATE.REVIEW_ENVIRONMENT);
  assert.notEqual(result.status, RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT);
});

test('successful network retry with passed preflight is recovered and validated', () => {
  const sourceFailure = failure('#invite-button', {
    observation: { error: 'net::ERR_CONNECTION_REFUSED' },
    classification: { type: 'NETWORK', decision: 'RETRY', confidence: 'high' },
  });
  const networkAttempt = {
    ...attempt({ sourceFailure }),
    mechanism: 'preflight_retry',
    action: { type: 'retry_preflight' },
    result: { status: 'success' },
  };
  const result = evaluateRecoveryResult({
    recoveryAttempt: networkAttempt,
    caseState: groundedCaseState('passed'),
  });

  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED);
  assert.equal(result.failure.transition, RECOVERY_FAILURE_TRANSITION.RESOLVED);
  assert.equal(result.runnable, true);
  assert.notEqual(result.status, RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED);
});

test('failed recovery operation without subsequent failure evidence remains a recovery failure', () => {
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt({ status: 'failed' }),
  });

  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.RECOVERY_FAILED);
  assert.equal(result.nextState, RECOVERY_NEXT_STATE.REVIEW_RECOVERY_FAILURE);
  assert.equal(result.failure.transition, RECOVERY_FAILURE_TRANSITION.NOT_OBSERVED);
  assert.equal(result.runnable, false);
});

test('validated repair awaiting QA approval is not runnable until review completes', () => {
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt(),
    caseState: groundedCaseState('passed'),
    validationEvidence: { awaitingReview: true },
  });

  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW);
  assert.equal(result.validated, true);
  assert.equal(result.runnable, false);
});

test('critical A to B failure remains unresolved and B to C pass becomes recovered and validated', () => {
  const initial = failure('#selector-a');
  const expectedOutcomeFailure = failure('#invite-success', {
    observation: {
      error: 'Text validation failed. Expected "Invitation sent" but found ""',
      failedStep: { action: 'assertText', selector: '#invite-success', value: 'Invitation sent' },
    },
    classification: { type: 'UNKNOWN', decision: 'ASK', confidence: 'low' },
  });
  const first = evaluateRecoveryResult({
    recoveryAttempt: attempt({ sourceFailure: initial, repairedSelector: '#selector-b' }),
    caseState: groundedCaseState('failed'),
    validationEvidence: {
      currentFailure: expectedOutcomeFailure,
      execution: assertionFailure(),
    },
  });
  const second = evaluateRecoveryResult({
    recoveryAttempt: attempt({
      id: 'attempt-2',
      sourceFailure: expectedOutcomeFailure,
      originalSelector: '#selector-b',
      repairedSelector: '#selector-c',
    }),
    caseState: groundedCaseState('passed'),
  });

  assert.equal(first.status, RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW);
  assert.equal(first.failure.transition, RECOVERY_FAILURE_TRANSITION.NEW_FAILURE);
  assert.notEqual(first.status, RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT);
  assert.equal(second.status, RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED);
  assert.equal(second.runnable, true);
});

test('evaluation is pure and leaves the immutable attempt unchanged', () => {
  const source = attempt({ status: 'failed' });
  const snapshot = structuredClone(source);
  Object.freeze(source.action.originalStep);
  Object.freeze(source.action.repairedStep);
  Object.freeze(source.action);
  Object.freeze(source.result);
  Object.freeze(source);

  const first = evaluateRecoveryResult({ recoveryAttempt: source });
  const second = evaluateRecoveryResult({ recoveryAttempt: source });

  assert.deepEqual(first, second);
  assert.deepEqual(source, snapshot);
});

test('recovery evaluation does not change policy decisions or nine-to-three scope', () => {
  const records = Array.from({ length: 9 }, (_, index) => {
    const passed = index < 3;
    const proposal = { id: `case-${index + 1}`, title: `Case ${index + 1}` };
    return {
      id: proposal.id,
      originalProposal: proposal,
      currentProposal: proposal,
      status: passed ? 'preflight_passed' : index < 5 ? 'excluded' : 'known_defect',
      selected: passed,
      compilation: { status: 'passed', planHash: `plan-${index + 1}` },
      preflight: { status: passed ? 'passed' : 'failed', issue: passed ? null : { status: 'resolved' } },
      decision: passed ? null : { type: index < 5 ? 'exclude' : 'known_defect' },
      finalScope: { included: passed, reason: passed ? 'preflight_passed' : index < 5 ? 'excluded' : 'known_defect' },
    };
  });
  const before = projectCandidateCaseState(records);
  const sourceFailure = failure();
  const policyInput = {
    failure: sourceFailure,
    proposedRecovery: {
      mechanism: 'automation_repair',
      action: {
        type: 'automation_repair',
        originalStep: { action: 'click', selector: '#invite-button' },
        repairedStep: { action: 'click', selector: '#send-invitation-btn' },
      },
    },
    availableRecoveryMechanisms: ['automation_repair'],
  };
  const policyBefore = decideRecoveryPolicy(policyInput);

  evaluateRecoveryResult({ recoveryAttempt: attempt({ sourceFailure }) });

  assert.deepEqual(decideRecoveryPolicy(policyInput), policyBefore);
  assert.deepEqual(projectCandidateCaseState(records).counts, before.counts);
  assert.equal(before.counts.proposed, 9);
  assert.equal(before.counts.excluded, 2);
  assert.equal(before.counts.knownDefect, 4);
  assert.equal(before.counts.runnable, 3);
});
