import { FAILURE_TYPE, HEAL_DECISION } from '../failure-classifier.js';
import {
  failureFingerprint,
  normalizeRecoveryAttempt,
} from './recovery-attempt-ledger.js';

export const RECOVERY_EVALUATION_SCHEMA_VERSION = 1;

export const RECOVERY_EVALUATION_STATUS = Object.freeze({
  OPERATION_SUCCEEDED: 'RECOVERY_OPERATION_SUCCEEDED',
  RECOVERED_AND_VALIDATED: 'RECOVERED_AND_VALIDATED',
  FUNCTIONAL_DEFECT: 'FUNCTIONAL_DEFECT',
  AUTOMATION_UNRESOLVED: 'AUTOMATION_UNRESOLVED',
  ENVIRONMENT_UNRESOLVED: 'ENVIRONMENT_UNRESOLVED',
  RECOVERY_FAILED: 'RECOVERY_FAILED',
  AWAITING_REVIEW: 'AWAITING_REVIEW',
});

export const RECOVERY_EVIDENCE_LEVEL = Object.freeze({
  NONE: 'NONE',
  OPERATION: 'OPERATION',
  GROUNDING: 'GROUNDING',
  EXECUTION: 'EXECUTION',
  EXPECTED_OUTCOME: 'EXPECTED_OUTCOME',
});

export const RECOVERY_FAILURE_TRANSITION = Object.freeze({
  NOT_OBSERVED: 'NOT_OBSERVED',
  RESOLVED: 'RESOLVED',
  SAME_FAILURE: 'SAME_FAILURE',
  NEW_FAILURE: 'NEW_FAILURE',
});

export const RECOVERY_NEXT_STATE = Object.freeze({
  VALIDATE_RECOVERY: 'VALIDATE_RECOVERY',
  READY: 'READY',
  REVIEW_APPLICATION_DEFECT: 'REVIEW_APPLICATION_DEFECT',
  REVIEW_AUTOMATION: 'REVIEW_AUTOMATION',
  REVIEW_ENVIRONMENT: 'REVIEW_ENVIRONMENT',
  REVIEW_RECOVERY_FAILURE: 'REVIEW_RECOVERY_FAILURE',
  REVIEW_REQUIRED: 'REVIEW_REQUIRED',
});

const SUCCESS_STATUSES = new Set(['success', 'pass', 'passed', 'recovered', 'completed']);
const FAILURE_STATUSES = new Set(['failed', 'fail', 'error', 'blocked', 'recovery_failed']);
const VALID_STATUSES = new Set(['success', 'pass', 'passed', 'ready', 'valid', 'validated', 'completed']);
const ASSERTION_ACTIONS = new Set(['assert', 'asserttext', 'expect', 'expecturl', 'verify']);
const ENVIRONMENT_TYPES = new Set([
  FAILURE_TYPE.NETWORK,
  'ENVIRONMENT',
  'ENVIRONMENT_ERROR',
  'RESET_ERROR',
  'BROWSER_ERROR',
  'INTERRUPTED',
]);
const AUTOMATION_TYPES = new Set([
  FAILURE_TYPE.AUTOMATION,
  'SELECTOR_ISSUE',
  'PREPARATION_ERROR',
  'AUTOMATION_UNRESOLVED',
]);
const ENVIRONMENT_ERROR_PATTERNS = [
  /net::err|err_connection|econnrefused|enotfound|etimedout|err_timed_out/i,
  /target (?:page|browser|context).*closed/i,
  /(?:page|browser|context).*(?:closed|crashed|disconnected)/i,
  /browser.*(?:launch|start).*(?:timed?\s*out|timeout)/i,
  /(?:reset|seed|health check).*(?:failed|unavailable|timed?\s*out)/i,
];

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function token(value) {
  return String(value || '').trim().toUpperCase();
}

function statusOf(value) {
  if (typeof value === 'string') return value.toLowerCase();
  return String(value?.status || '').toLowerCase();
}

function hasValidStatus(value) {
  if (value === true) return true;
  return VALID_STATUSES.has(statusOf(value));
}

function firstFailedStep(execution) {
  const result = execution?.result || execution || null;
  const rows = Array.isArray(result?.results)
    ? result.results
    : Array.isArray(result?.steps) ? result.steps : [];
  const row = rows.find(item => ['failed', 'fail', 'error'].includes(statusOf(item))) || null;
  return {
    row,
    step: row?.step || execution?.failedStep || result?.failedStep || null,
    error: row?.error || execution?.error || result?.error || null,
  };
}

function executionEvidence(validationEvidence, caseState) {
  return validationEvidence?.execution
    || validationEvidence?.preflight?.execution
    || validationEvidence?.certification?.execution
    || caseState?.preflight?.result?.execution
    || null;
}

function currentFailureEvidence(validationEvidence, mechanismResult, caseState, attempt) {
  const candidate = validationEvidence?.currentFailure
    || mechanismResult?.failure
    || caseState?.preflight?.issue
    || caseState?.issue
    || null;
  if (!candidate) return null;
  return {
    ...candidate,
    phase: candidate.phase || attempt.phase,
    caseId: candidate.caseId || attempt.caseId,
    stepId: candidate.stepId || null,
    observation: candidate.observation || {
      error: candidate.error || null,
      failedStep: candidate.failedStep || null,
      failedIndex: candidate.failedIndex ?? null,
      url: candidate.url || null,
      preflightId: candidate.preflightId || null,
      certificationId: candidate.certificationId || null,
      planHash: candidate.planHash || null,
    },
    classification: candidate.classification || null,
  };
}

function applicationObservationAvailable(validationEvidence, currentFailure, execution) {
  if (validationEvidence?.applicationObservation === true) return true;
  if (validationEvidence?.actualApplicationState !== undefined
    && validationEvidence.actualApplicationState !== null) return true;
  if (execution?.liveDom || execution?.liveUrl || execution?.response) return true;
  if (currentFailure?.observation?.url || currentFailure?.observation?.failedStep) return true;
  return !!firstFailedStep(execution).error;
}

function classificationFor(attempt, currentFailure) {
  return clone(currentFailure?.classification || attempt.classification || null);
}

function environmentFailure(classification, currentFailure, validationEvidence, attempt) {
  const type = token(classification?.type || currentFailure?.type);
  const decision = token(classification?.decision || currentFailure?.decision);
  const environmentStatus = statusOf(validationEvidence?.environment);
  const errors = [
    currentFailure?.observation?.error,
    currentFailure?.error,
    attempt?.observation?.error,
    attempt?.result?.error,
    validationEvidence?.environment?.error,
  ].filter(Boolean).join(' ');
  return ENVIRONMENT_TYPES.has(type)
    || decision === HEAL_DECISION.RETRY
    || validationEvidence?.environmentFailure === true
    || ['failed', 'error', 'blocked', 'unavailable', 'interrupted'].includes(environmentStatus)
    || ENVIRONMENT_ERROR_PATTERNS.some(pattern => pattern.test(errors));
}

function validApplicationAssertionFailure({
  classification,
  currentFailure,
  execution,
  groundingValidated,
  validationEvidence,
}) {
  if (!groundingValidated || !execution) return false;
  const failed = firstFailedStep(execution);
  const step = failed.step || currentFailure?.observation?.failedStep || currentFailure?.failedStep || null;
  const action = token(step?.action).toLowerCase();
  const resultStatus = statusOf(execution?.result || execution);
  const executionFailed = FAILURE_STATUSES.has(resultStatus) || !!failed.row;
  const classifiedAsDefect = token(classification?.decision) === HEAL_DECISION.BUG_REPORT
    || ['FUNCTIONAL', 'ASSERTION', 'NAVIGATION', 'FUNCTIONAL_DEFECT', 'PRODUCT_MISMATCH']
      .includes(token(classification?.type || currentFailure?.type));
  return executionFailed
    && ASSERTION_ACTIONS.has(action)
    && classifiedAsDefect
    && applicationObservationAvailable(validationEvidence, currentFailure, execution);
}

function evaluationResult({
  attempt,
  status,
  evidenceLevel,
  classification,
  classificationSource,
  nextState,
  failureTransition,
  currentFailureFingerprint,
  operationSucceeded,
  groundingValidated,
  executionObserved,
  expectedOutcomeObserved,
  validated,
  runnable,
  reason,
}) {
  return {
    schemaVersion: RECOVERY_EVALUATION_SCHEMA_VERSION,
    attemptId: attempt.attemptId,
    status,
    evidenceLevel,
    classification,
    classificationSource,
    nextState,
    recovered: status === RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED,
    validated,
    runnable,
    reason,
    failure: {
      originalFingerprint: attempt.failureFingerprint,
      currentFingerprint: currentFailureFingerprint,
      transition: failureTransition,
    },
    evidence: {
      operationSucceeded,
      groundingValidated,
      executionObserved,
      expectedOutcomeObserved,
    },
  };
}

export function evaluateRecoveryResult({
  recoveryAttempt,
  mechanismResult = null,
  caseState = null,
  validationEvidence = {},
} = {}) {
  const attempt = normalizeRecoveryAttempt(recoveryAttempt);
  const operationStatus = statusOf(attempt.result || mechanismResult);
  const operationSucceeded = SUCCESS_STATUSES.has(operationStatus);
  const operationFailed = FAILURE_STATUSES.has(operationStatus);
  const groundingValidated = validationEvidence?.groundingValidated === true
    || hasValidStatus(validationEvidence?.grounding)
    || hasValidStatus(caseState?.compilation);
  const preflightPassed = hasValidStatus(validationEvidence?.preflight)
    || hasValidStatus(caseState?.preflight);
  const certificationPassed = hasValidStatus(validationEvidence?.certification);
  const execution = executionEvidence(validationEvidence, caseState);
  const executionStatus = statusOf(execution?.result || execution);
  const executionObserved = !!execution
    || preflightPassed
    || certificationPassed;
  const expectedOutcomeObserved = validationEvidence?.expectedOutcomeObserved === true
    || (groundingValidated && (preflightPassed || certificationPassed))
    || (groundingValidated && SUCCESS_STATUSES.has(executionStatus));
  const validated = groundingValidated && expectedOutcomeObserved;
  const currentFailure = currentFailureEvidence(validationEvidence, mechanismResult, caseState, attempt);
  const currentFailureFingerprint = currentFailure
    ? currentFailure.failureFingerprint || failureFingerprint(currentFailure)
    : null;
  const failureTransition = validated
    ? RECOVERY_FAILURE_TRANSITION.RESOLVED
    : currentFailureFingerprint === null
      ? RECOVERY_FAILURE_TRANSITION.NOT_OBSERVED
      : currentFailureFingerprint === attempt.failureFingerprint
        ? RECOVERY_FAILURE_TRANSITION.SAME_FAILURE
        : RECOVERY_FAILURE_TRANSITION.NEW_FAILURE;
  const classification = classificationFor(attempt, currentFailure);
  const classificationSource = currentFailure?.classification
    ? 'current_failure'
    : attempt.classification ? 'recovery_attempt' : null;
  const evidenceLevel = expectedOutcomeObserved
    ? RECOVERY_EVIDENCE_LEVEL.EXPECTED_OUTCOME
    : executionObserved ? RECOVERY_EVIDENCE_LEVEL.EXECUTION
      : groundingValidated ? RECOVERY_EVIDENCE_LEVEL.GROUNDING
        : operationSucceeded || operationFailed ? RECOVERY_EVIDENCE_LEVEL.OPERATION
          : RECOVERY_EVIDENCE_LEVEL.NONE;
  const awaitingReview = validationEvidence?.awaitingReview === true
    || validationEvidence?.approvalRequired === true;

  if (!validated && environmentFailure(classification, currentFailure, validationEvidence, attempt)) {
    return evaluationResult({
      attempt,
      status: RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED,
      evidenceLevel,
      classification,
      classificationSource,
      nextState: RECOVERY_NEXT_STATE.REVIEW_ENVIRONMENT,
      failureTransition,
      currentFailureFingerprint,
      operationSucceeded,
      groundingValidated,
      executionObserved,
      expectedOutcomeObserved,
      validated: false,
      runnable: false,
      reason: 'environment_failure_prevented_validation',
    });
  }

  if (validApplicationAssertionFailure({
    classification,
    currentFailure,
    execution,
    groundingValidated,
    validationEvidence,
  })) {
    return evaluationResult({
      attempt,
      status: RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT,
      evidenceLevel: RECOVERY_EVIDENCE_LEVEL.EXECUTION,
      classification,
      classificationSource,
      nextState: RECOVERY_NEXT_STATE.REVIEW_APPLICATION_DEFECT,
      failureTransition,
      currentFailureFingerprint,
      operationSucceeded,
      groundingValidated,
      executionObserved: true,
      expectedOutcomeObserved: false,
      validated: false,
      runnable: false,
      reason: 'grounded_application_assertion_failed',
    });
  }

  if (validated) {
    return evaluationResult({
      attempt,
      status: awaitingReview
        ? RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW
        : RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED,
      evidenceLevel,
      classification,
      classificationSource,
      nextState: awaitingReview ? RECOVERY_NEXT_STATE.REVIEW_REQUIRED : RECOVERY_NEXT_STATE.READY,
      failureTransition,
      currentFailureFingerprint,
      operationSucceeded,
      groundingValidated,
      executionObserved,
      expectedOutcomeObserved,
      validated: true,
      runnable: !awaitingReview,
      reason: awaitingReview ? 'validated_recovery_requires_review' : 'grounded_recovery_passed_validation',
    });
  }

  const classificationType = token(classification?.type || currentFailure?.type);
  const classificationDecision = token(classification?.decision || currentFailure?.decision);
  const automationContext = AUTOMATION_TYPES.has(classificationType)
    || classificationDecision === HEAL_DECISION.HEAL
    || AUTOMATION_TYPES.has(token(attempt.classification?.type));
  const recoveryExhausted = validationEvidence?.recoveryExhausted === true;

  if (automationContext
    && (failureTransition === RECOVERY_FAILURE_TRANSITION.SAME_FAILURE || recoveryExhausted)) {
    return evaluationResult({
      attempt,
      status: RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED,
      evidenceLevel,
      classification,
      classificationSource,
      nextState: RECOVERY_NEXT_STATE.REVIEW_AUTOMATION,
      failureTransition,
      currentFailureFingerprint,
      operationSucceeded,
      groundingValidated,
      executionObserved,
      expectedOutcomeObserved,
      validated: false,
      runnable: false,
      reason: recoveryExhausted
        ? 'automation_recovery_exhausted_without_valid_application_assertion'
        : 'same_automation_failure_remains',
    });
  }

  const ambiguousClassification = !classificationType
    || classificationDecision === HEAL_DECISION.ASK
    || classificationType === FAILURE_TYPE.UNKNOWN;

  if (ambiguousClassification) {
    return evaluationResult({
      attempt,
      status: RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW,
      evidenceLevel,
      classification,
      classificationSource,
      nextState: RECOVERY_NEXT_STATE.REVIEW_REQUIRED,
      failureTransition,
      currentFailureFingerprint,
      operationSucceeded,
      groundingValidated,
      executionObserved,
      expectedOutcomeObserved,
      validated: false,
      runnable: false,
      reason: 'failure_classification_is_ambiguous',
    });
  }

  if (failureTransition === RECOVERY_FAILURE_TRANSITION.NEW_FAILURE || awaitingReview) {
    return evaluationResult({
      attempt,
      status: RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW,
      evidenceLevel,
      classification,
      classificationSource,
      nextState: RECOVERY_NEXT_STATE.REVIEW_REQUIRED,
      failureTransition,
      currentFailureFingerprint,
      operationSucceeded,
      groundingValidated,
      executionObserved,
      expectedOutcomeObserved,
      validated: false,
      runnable: false,
      reason: failureTransition === RECOVERY_FAILURE_TRANSITION.NEW_FAILURE
        ? 'recovery_changed_failure_state'
        : 'recovery_requires_review',
    });
  }

  if (operationSucceeded) {
    return evaluationResult({
      attempt,
      status: RECOVERY_EVALUATION_STATUS.OPERATION_SUCCEEDED,
      evidenceLevel,
      classification,
      classificationSource,
      nextState: RECOVERY_NEXT_STATE.VALIDATE_RECOVERY,
      failureTransition,
      currentFailureFingerprint,
      operationSucceeded,
      groundingValidated,
      executionObserved,
      expectedOutcomeObserved,
      validated: false,
      runnable: false,
      reason: groundingValidated
        ? 'recovery_is_grounded_but_not_preflight_validated'
        : 'recovery_operation_completed_without_validation',
    });
  }

  if (operationFailed) {
    return evaluationResult({
      attempt,
      status: RECOVERY_EVALUATION_STATUS.RECOVERY_FAILED,
      evidenceLevel,
      classification,
      classificationSource,
      nextState: RECOVERY_NEXT_STATE.REVIEW_RECOVERY_FAILURE,
      failureTransition,
      currentFailureFingerprint,
      operationSucceeded,
      groundingValidated,
      executionObserved,
      expectedOutcomeObserved,
      validated: false,
      runnable: false,
      reason: 'recovery_operation_failed',
    });
  }

  return evaluationResult({
    attempt,
    status: RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW,
    evidenceLevel,
    classification,
    classificationSource,
    nextState: RECOVERY_NEXT_STATE.REVIEW_REQUIRED,
    failureTransition,
    currentFailureFingerprint,
    operationSucceeded,
    groundingValidated,
    executionObserved,
    expectedOutcomeObserved,
    validated: false,
    runnable: false,
    reason: 'recovery_result_is_ambiguous',
  });
}
