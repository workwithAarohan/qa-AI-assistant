import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FAILURE_TYPE,
  HEAL_DECISION,
  classifyFailure,
} from '../../scripts/failure-classifier.js';
import {
  RECOVERY_EVALUATION_STATUS,
  evaluateRecoveryResult,
} from '../../scripts/ui-testing/recovery-evaluation.js';
import {
  failureFingerprint,
  normalizeRecoveryAttempt,
} from '../../scripts/ui-testing/recovery-attempt-ledger.js';
import {
  RECOVERY_POLICY_OUTCOME,
  decideRecoveryPolicy,
} from '../../scripts/ui-testing/recovery-policy.js';
import { projectCandidateCaseState } from '../../scripts/ui-testing/repository.js';

function failure({
  action = 'click',
  selector = '#invite-button',
  value,
  error = `Selector ${selector} was not found`,
  type = FAILURE_TYPE.AUTOMATION,
  decision = HEAL_DECISION.HEAL,
  caseId = 'invite-case',
} = {}) {
  const step = { action, selector, ...(value === undefined ? {} : { value }) };
  const candidate = {
    phase: 'preflight',
    caseId,
    stepId: '1',
    observation: { error, failedStep: step, failedIndex: 1 },
    classification: { type, decision, confidence: 'high' },
  };
  return { ...candidate, failureFingerprint: failureFingerprint(candidate) };
}

function attempt(sourceFailure, status = 'failed') {
  return {
    attemptId: 'attempt-1',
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
      originalStep: sourceFailure.observation.failedStep,
      repairedStep: { ...sourceFailure.observation.failedStep, selector: '#send-invitation-btn' },
    },
    result: { status },
    failureFingerprint: sourceFailure.failureFingerprint,
  };
}

function failedExecution(sourceFailure) {
  const step = sourceFailure.observation.failedStep;
  return {
    result: {
      status: 'failed',
      error: sourceFailure.observation.error,
      results: [{ status: 'failed', step, error: sourceFailure.observation.error }],
    },
    liveDom: '<main id="team"><button id="invite-button">Invite</button></main>',
    liveUrl: 'http://localhost:4000/team',
  };
}

function groundedState(preflightStatus = 'failed') {
  return {
    compilation: { status: 'passed', planHash: 'plan-hash' },
    preflight: { status: preflightStatus },
  };
}

test('exhausted selector repair is automation unresolved without assertion evidence', () => {
  const source = failure();
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt(source),
    caseState: { compilation: { status: 'failed' }, preflight: { status: 'failed' } },
    validationEvidence: { currentFailure: source, recoveryExhausted: true },
  });
  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED);
  assert.notEqual(result.status, RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT);
});

test('compile-time missing selector remains automation rather than a functional defect', () => {
  const classification = classifyFailure(
    { action: 'click', selector: '#missing-control' },
    'Selector #missing-control did not match any element',
  );
  assert.equal(classification.type, FAILURE_TYPE.AUTOMATION);
  assert.equal(classification.decision, HEAL_DECISION.HEAL);
});

test('grounded executed application assertion failure is a functional defect', () => {
  const source = failure();
  const assertion = failure({
    action: 'assertText',
    selector: '#invite-success',
    value: 'Invitation sent',
    error: 'Text validation failed. Expected "Invitation sent" but found ""',
    type: FAILURE_TYPE.ASSERTION,
    decision: HEAL_DECISION.BUG_REPORT,
  });
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt(source),
    caseState: groundedState(),
    validationEvidence: { currentFailure: assertion, execution: failedExecution(assertion) },
  });
  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT);
});

test('reset failure is environment unresolved even with a legacy automation classification', () => {
  const source = failure({ error: 'Application reset failed before execution' });
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt(source),
    validationEvidence: { currentFailure: source },
  });
  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED);
});

test('browser crash is classified as environment infrastructure', () => {
  const classification = classifyFailure(
    { action: 'click', selector: '#invite-button' },
    'Target page, context or browser has been closed',
  );
  assert.equal(classification.type, FAILURE_TYPE.ENVIRONMENT);
  assert.equal(classification.decision, HEAL_DECISION.ASK);
});

test('browser crash evidence evaluates as environment unresolved for older attempts', () => {
  const source = failure({ error: 'Target page crashed during preflight' });
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt(source),
    validationEvidence: { currentFailure: source },
  });
  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED);
});

test('network failure preventing an assertion is environment unresolved', () => {
  const classification = classifyFailure(
    { action: 'navigate', value: '/team' },
    'net::ERR_CONNECTION_REFUSED',
  );
  const source = failure({
    action: 'navigate',
    selector: undefined,
    error: 'net::ERR_CONNECTION_REFUSED',
    type: classification.type,
    decision: classification.decision,
  });
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt(source),
    validationEvidence: { currentFailure: source },
  });
  assert.equal(classification.type, FAILURE_TYPE.NETWORK);
  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED);
});

test('unknown repeated failure remains awaiting review', () => {
  const source = failure({
    error: 'The operation ended in an unrecognized state',
    type: FAILURE_TYPE.UNKNOWN,
    decision: HEAL_DECISION.ASK,
  });
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt(source),
    validationEvidence: { currentFailure: source },
  });
  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW);
});

test('timeout with locator evidence is a recoverable automation classification', () => {
  const result = classifyFailure(
    { action: 'click', selector: '#invite-button' },
    'Timeout 10000ms exceeded while waiting for locator("#invite-button")',
  );
  assert.equal(result.type, FAILURE_TYPE.AUTOMATION);
  assert.equal(result.decision, HEAL_DECISION.HEAL);
});

test('generic timeout without locator or environment evidence remains ambiguous', () => {
  const result = classifyFailure(
    { action: 'click', selector: '#invite-button' },
    'Timeout 10000ms exceeded',
  );
  assert.equal(result.type, FAILURE_TYPE.UNKNOWN);
  assert.equal(result.decision, HEAL_DECISION.ASK);
});

test('environment timeout remains environment unresolved', () => {
  const classification = classifyFailure(
    { action: 'navigate', value: '/team' },
    'Browser launch timed out after 30000ms',
  );
  const source = failure({
    action: 'navigate',
    error: 'Browser launch timed out after 30000ms',
    type: classification.type,
    decision: classification.decision,
  });
  assert.equal(classification.type, FAILURE_TYPE.ENVIRONMENT);
  assert.equal(evaluateRecoveryResult({
    recoveryAttempt: attempt(source),
    validationEvidence: { currentFailure: source },
  }).status, RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED);
});

test('grounded wrong-URL assertion can establish a functional defect', () => {
  const classification = classifyFailure(
    { action: 'expectUrl', value: '/dashboard' },
    'Expected URL /dashboard but got /login',
  );
  const current = failure({
    action: 'expectUrl',
    value: '/dashboard',
    error: 'Expected URL /dashboard but got /login',
    type: classification.type,
    decision: classification.decision,
  });
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt(failure()),
    caseState: groundedState(),
    validationEvidence: { currentFailure: current, execution: failedExecution(current) },
  });
  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT);
});

test('wrong URL reported on a navigation action is not a functional defect', () => {
  const classification = classifyFailure(
    { action: 'navigate', value: '/dashboard' },
    'URL does not match /dashboard',
  );
  const current = failure({
    action: 'navigate',
    error: 'URL does not match /dashboard',
    type: classification.type,
    decision: classification.decision,
  });
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt(current),
    caseState: groundedState(),
    validationEvidence: { currentFailure: current, execution: failedExecution(current) },
  });
  assert.equal(classification.type, FAILURE_TYPE.UNKNOWN);
  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW);
});

test('successful grounded recovery retains the Phase 4E canonical outcome', () => {
  const source = failure();
  const result = evaluateRecoveryResult({
    recoveryAttempt: attempt(source, 'success'),
    caseState: groundedState('passed'),
  });
  assert.equal(result.status, RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED);
  assert.equal(result.runnable, true);
});

test('failure classification alignment does not alter recovery policy decisions', () => {
  const source = failure();
  const result = decideRecoveryPolicy({
    failure: source,
    proposedRecovery: {
      mechanism: 'automation_repair',
      action: {
        type: 'automation_repair',
        originalStep: source.observation.failedStep,
        repairedStep: { ...source.observation.failedStep, selector: '#send-invitation-btn' },
      },
    },
    availableRecoveryMechanisms: ['automation_repair'],
  });
  assert.equal(result.outcome, RECOVERY_POLICY_OUTCOME.REPAIR);
});

test('evaluation and normalization leave the attempt ledger input immutable', () => {
  const source = failure();
  const recoveryAttempt = attempt(source);
  const snapshot = structuredClone(recoveryAttempt);
  Object.freeze(recoveryAttempt);
  normalizeRecoveryAttempt(recoveryAttempt);
  evaluateRecoveryResult({ recoveryAttempt });
  assert.deepEqual(recoveryAttempt, snapshot);
});

test('classification alignment preserves nine-to-three candidate readiness semantics', () => {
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
  const projection = projectCandidateCaseState(records);
  assert.equal(projection.counts.proposed, 9);
  assert.equal(projection.counts.excluded, 2);
  assert.equal(projection.counts.knownDefect, 4);
  assert.equal(projection.counts.runnable, 3);
});
