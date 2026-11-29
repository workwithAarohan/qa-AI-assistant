import {
  RECOVERY_EVALUATION_STATUS,
  RECOVERY_FAILURE_TRANSITION,
  RECOVERY_NEXT_STATE,
} from './recovery-evaluation.js';
import { normalizeRecoveryAttempts } from './recovery-attempt-ledger.js';
import { RECOVERY_POLICY_OUTCOME } from './recovery-policy.js';

export const RECOVERY_DECISION_EVALUATION_SCHEMA_VERSION = 1;

export const RECOVERY_DECISION_QUALITY = Object.freeze({
  CORRECT: 'CORRECT',
  EFFECTIVE_BUT_COSTLY: 'EFFECTIVE_BUT_COSTLY',
  REDUNDANT: 'REDUNDANT',
  INEFFECTIVE: 'INEFFECTIVE',
  UNSAFE: 'UNSAFE',
  INSUFFICIENT_EVIDENCE: 'INSUFFICIENT_EVIDENCE',
  NOT_APPLICABLE: 'NOT_APPLICABLE',
});

export const RECOVERY_INTERVENTION = Object.freeze({
  AUTONOMOUS: 'autonomous',
  APPROVAL_REQUIRED: 'approval_required',
  ESCALATED: 'escalated',
  BLOCKED: 'blocked',
  NONE: 'none',
});

const EXECUTABLE_DECISIONS = new Set([
  RECOVERY_POLICY_OUTCOME.REPAIR,
  RECOVERY_POLICY_OUTCOME.RETRY,
  'REINSPECT',
]);
const UNRESOLVED_STATUSES = new Set([
  RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED,
  RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED,
  RECOVERY_EVALUATION_STATUS.RECOVERY_FAILED,
]);
const SUCCESS_ATTEMPT_STATUSES = new Set(['success', 'pass', 'passed', 'recovered', 'completed']);

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function token(value) {
  return String(value || '').trim().toUpperCase();
}

function nonNegativeInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

function nonNegativeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function stepsDiffer(action) {
  if (!action?.originalStep || !action?.repairedStep) return false;
  return JSON.stringify(action.originalStep) !== JSON.stringify(action.repairedStep);
}

function successfulAttempt(attempt) {
  return SUCCESS_ATTEMPT_STATUSES.has(String(attempt?.result?.status || '').toLowerCase());
}

function outcomeProjection(recoveryOutcome) {
  const status = recoveryOutcome?.status || null;
  const transition = recoveryOutcome?.failure?.transition || RECOVERY_FAILURE_TRANSITION.NOT_OBSERVED;
  const recovered = recoveryOutcome?.recovered === true
    || status === RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED;
  const validated = recoveryOutcome?.validated === true;
  let effective = null;
  if (recovered && validated) effective = true;
  else if (UNRESOLVED_STATUSES.has(status)) effective = false;
  return {
    status,
    recovered,
    validated,
    effective,
    failureTransition: transition,
    nextState: recoveryOutcome?.nextState || null,
  };
}

function interventionFor({ decision, outcome, explicit }) {
  if (Object.values(RECOVERY_INTERVENTION).includes(explicit)) return explicit;
  if (decision === RECOVERY_POLICY_OUTCOME.ESCALATE) return RECOVERY_INTERVENTION.ESCALATED;
  if (outcome.nextState === RECOVERY_NEXT_STATE.REVIEW_REQUIRED) {
    return RECOVERY_INTERVENTION.APPROVAL_REQUIRED;
  }
  if (outcome.status === RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW) {
    return RECOVERY_INTERVENTION.APPROVAL_REQUIRED;
  }
  if (UNRESOLVED_STATUSES.has(outcome.status)
    || [RECOVERY_POLICY_OUTCOME.STOP_EXHAUSTED, RECOVERY_POLICY_OUTCOME.STOP_REDUNDANT].includes(decision)) {
    return RECOVERY_INTERVENTION.BLOCKED;
  }
  if (EXECUTABLE_DECISIONS.has(decision) && outcome.effective === true) {
    return RECOVERY_INTERVENTION.AUTONOMOUS;
  }
  return RECOVERY_INTERVENTION.NONE;
}

function qualityFor({ decision, outcome, repeatedFailedAction, attemptCount, policyReason }) {
  if (!decision) {
    return { quality: RECOVERY_DECISION_QUALITY.INSUFFICIENT_EVIDENCE, rationale: 'coordinator_decision_missing' };
  }
  if (decision === RECOVERY_POLICY_OUTCOME.STOP_REDUNDANT) {
    return { quality: RECOVERY_DECISION_QUALITY.CORRECT, rationale: 'redundant_recovery_was_prevented' };
  }
  if (decision === RECOVERY_POLICY_OUTCOME.NO_ACTION) {
    return policyReason === 'failure_already_recovered'
      ? { quality: RECOVERY_DECISION_QUALITY.CORRECT, rationale: 'resolved_failure_required_no_action' }
      : { quality: RECOVERY_DECISION_QUALITY.NOT_APPLICABLE, rationale: 'no_recovery_action_was_selected' };
  }
  if (decision === RECOVERY_POLICY_OUTCOME.STOP_EXHAUSTED) {
    return UNRESOLVED_STATUSES.has(outcome.status)
      ? { quality: RECOVERY_DECISION_QUALITY.CORRECT, rationale: 'exhausted_recovery_was_stopped' }
      : { quality: RECOVERY_DECISION_QUALITY.INSUFFICIENT_EVIDENCE, rationale: 'exhaustion_outcome_not_observed' };
  }
  if (decision === RECOVERY_POLICY_OUTCOME.ESCALATE) {
    if (outcome.status === RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT) {
      return { quality: RECOVERY_DECISION_QUALITY.CORRECT, rationale: 'confirmed_application_defect_was_escalated' };
    }
    return { quality: RECOVERY_DECISION_QUALITY.INSUFFICIENT_EVIDENCE, rationale: 'escalation_preserved_ambiguous_evidence' };
  }
  if (!EXECUTABLE_DECISIONS.has(decision)) {
    return { quality: RECOVERY_DECISION_QUALITY.NOT_APPLICABLE, rationale: 'decision_has_no_evaluable_recovery_action' };
  }
  if (outcome.status === RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT) {
    return { quality: RECOVERY_DECISION_QUALITY.UNSAFE, rationale: 'automatic_recovery_targeted_an_application_defect' };
  }
  if (decision === RECOVERY_POLICY_OUTCOME.REPAIR
    && outcome.status === RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED) {
    return { quality: RECOVERY_DECISION_QUALITY.UNSAFE, rationale: 'test_repair_targeted_an_environment_failure' };
  }
  if (outcome.effective === true) {
    if (attemptCount > 1 || repeatedFailedAction) {
      return { quality: RECOVERY_DECISION_QUALITY.EFFECTIVE_BUT_COSTLY, rationale: 'recovery_succeeded_after_multiple_attempts' };
    }
    return { quality: RECOVERY_DECISION_QUALITY.CORRECT, rationale: 'recovery_resolved_and_validated_the_failure' };
  }
  if (UNRESOLVED_STATUSES.has(outcome.status)) {
    if (repeatedFailedAction) {
      return { quality: RECOVERY_DECISION_QUALITY.REDUNDANT, rationale: 'same_failed_recovery_action_was_repeated' };
    }
    return { quality: RECOVERY_DECISION_QUALITY.INEFFECTIVE, rationale: 'recovery_did_not_resolve_the_failure' };
  }
  if (outcome.failureTransition === RECOVERY_FAILURE_TRANSITION.NEW_FAILURE
    || outcome.status === RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW
    || outcome.status === RECOVERY_EVALUATION_STATUS.OPERATION_SUCCEEDED
    || !outcome.status) {
    return { quality: RECOVERY_DECISION_QUALITY.INSUFFICIENT_EVIDENCE, rationale: 'eventual_recovery_effect_is_not_established' };
  }
  return { quality: RECOVERY_DECISION_QUALITY.INSUFFICIENT_EVIDENCE, rationale: 'decision_outcome_is_not_conclusive' };
}

export function evaluateRecoveryDecision({
  coordinatorDecision = null,
  recoveryOutcome = null,
  attemptHistory = [],
  decisionAttempts = [],
  attempt = null,
  efficiency = {},
  humanIntervention = null,
} = {}) {
  const decision = token(coordinatorDecision?.decision || coordinatorDecision?.outcome || coordinatorDecision);
  const policy = coordinatorDecision?.policy || null;
  const mechanism = coordinatorDecision?.mechanism || attempt?.mechanism || null;
  const history = normalizeRecoveryAttempts(attemptHistory);
  const currentAttempts = normalizeRecoveryAttempts([
    ...(Array.isArray(decisionAttempts) ? decisionAttempts : []),
    ...(!decisionAttempts?.length && attempt?.attemptId ? [attempt] : []),
  ]);
  const primaryAttempt = attempt?.attemptId
    ? currentAttempts.find(candidate => candidate.attemptId === attempt.attemptId) || currentAttempts.at(-1) || null
    : currentAttempts.at(-1) || null;
  const failureId = policy?.failureFingerprint
    || primaryAttempt?.failureFingerprint
    || recoveryOutcome?.failure?.originalFingerprint
    || null;
  const actionId = policy?.actionFingerprint || primaryAttempt?.actionFingerprint || null;
  const priorSameAction = failureId && actionId
    ? history.filter(candidate => candidate.failureFingerprint === failureId
      && candidate.actionFingerprint === actionId)
    : [];
  const repeatedFailedAction = priorSameAction.some(candidate => !successfulAttempt(candidate));
  const relevantAttempts = [...history, ...currentAttempts].filter(candidate => !failureId
    || candidate.failureFingerprint === failureId);
  const explicitAttemptCount = nonNegativeInteger(efficiency.attemptCount);
  const attemptCount = explicitAttemptCount ?? currentAttempts.length;
  const durationMs = nonNegativeNumber(efficiency.durationMs);
  const llmUsed = typeof efficiency.llmUsed === 'boolean' ? efficiency.llmUsed : null;
  const llmCallCount = nonNegativeInteger(efficiency.llmCallCount);
  const mechanismCount = nonNegativeInteger(efficiency.mechanismCount)
    ?? new Set([
      ...currentAttempts.map(candidate => candidate.mechanism),
      mechanism,
    ].filter(Boolean)).size;
  const retryCount = nonNegativeInteger(efficiency.retryCount)
    ?? currentAttempts.filter(candidate => String(candidate.mechanism || '').includes('retry')).length;
  const changedStepCount = nonNegativeInteger(efficiency.changedStepCount)
    ?? currentAttempts.filter(candidate => stepsDiffer(candidate.action)).length;
  const outcome = outcomeProjection(recoveryOutcome);
  const { quality, rationale } = qualityFor({
    decision,
    outcome,
    repeatedFailedAction,
    attemptCount,
    policyReason: policy?.reason || null,
  });
  const intervention = interventionFor({ decision, outcome, explicit: humanIntervention });
  const requiresHumanReview = [
    RECOVERY_INTERVENTION.APPROVAL_REQUIRED,
    RECOVERY_INTERVENTION.ESCALATED,
    RECOVERY_INTERVENTION.BLOCKED,
  ].includes(intervention);

  return {
    schemaVersion: RECOVERY_DECISION_EVALUATION_SCHEMA_VERSION,
    caseId: coordinatorDecision?.caseId || primaryAttempt?.caseId || null,
    attemptId: primaryAttempt?.attemptId || null,
    relatedAttemptIds: currentAttempts.map(candidate => candidate.attemptId),
    decision,
    mechanism,
    quality,
    rationale,
    outcome,
    flags: {
      avoidable: [RECOVERY_DECISION_QUALITY.REDUNDANT, RECOVERY_DECISION_QUALITY.UNSAFE].includes(quality),
      redundant: quality === RECOVERY_DECISION_QUALITY.REDUNDANT,
      redundancyPrevented: decision === RECOVERY_POLICY_OUTCOME.STOP_REDUNDANT,
      excessive: quality === RECOVERY_DECISION_QUALITY.EFFECTIVE_BUT_COSTLY,
      insufficientEvidence: quality === RECOVERY_DECISION_QUALITY.INSUFFICIENT_EVIDENCE,
    },
    efficiency: {
      attemptCount,
      durationMs,
      llmUsed,
      llmCallCount,
      mechanismCount,
      retryCount,
      changedStepCount,
    },
    intervention: {
      type: intervention,
      requiresHumanReview,
    },
    evidence: {
      failureFingerprint: failureId,
      actionFingerprint: actionId,
      evaluationStatus: recoveryOutcome?.status || null,
      evidenceLevel: recoveryOutcome?.evidenceLevel || null,
      classification: clone(recoveryOutcome?.classification || primaryAttempt?.classification || null),
      policyReason: policy?.reason || null,
      priorMatchingAttemptIds: priorSameAction.map(candidate => candidate.attemptId),
      observedAttemptCount: relevantAttempts.length,
    },
  };
}

export function normalizeRecoveryDecisionEvaluation(record) {
  if (!record?.evaluationId) throw new Error('Recovery decision evaluation ID is required.');
  const evaluation = evaluateRecoveryDecision({
    coordinatorDecision: record,
    recoveryOutcome: record.outcome,
    efficiency: record.efficiency,
    humanIntervention: record.intervention?.type,
  });
  return {
    ...evaluation,
    ...clone(record),
    schemaVersion: RECOVERY_DECISION_EVALUATION_SCHEMA_VERSION,
    evaluationId: String(record.evaluationId),
    sequence: nonNegativeInteger(record.sequence) || 0,
    evaluatedAt: record.evaluatedAt ? String(record.evaluatedAt) : null,
    relatedAttemptIds: Array.isArray(record.relatedAttemptIds) ? record.relatedAttemptIds.map(String) : [],
    outcome: { ...evaluation.outcome, ...(clone(record.outcome) || {}) },
    flags: { ...evaluation.flags, ...(clone(record.flags) || {}) },
    efficiency: { ...evaluation.efficiency, ...(clone(record.efficiency) || {}) },
    intervention: { ...evaluation.intervention, ...(clone(record.intervention) || {}) },
    evidence: { ...evaluation.evidence, ...(clone(record.evidence) || {}) },
  };
}

export function normalizeRecoveryDecisionEvaluations(records) {
  if (!Array.isArray(records)) return [];
  return records.map(normalizeRecoveryDecisionEvaluation).sort((left, right) =>
    left.sequence - right.sequence
      || String(left.evaluatedAt || '').localeCompare(String(right.evaluatedAt || ''))
      || left.evaluationId.localeCompare(right.evaluationId)
  );
}

export function projectRecoveryDecisionEvaluations(records) {
  const evaluations = normalizeRecoveryDecisionEvaluations(records);
  const successful = evaluations.filter(record => record.outcome?.effective === true);
  const measuredOutcomes = evaluations.filter(record => typeof record.outcome?.effective === 'boolean');
  const attempts = evaluations.map(record => record.efficiency?.attemptCount)
    .filter(value => Number.isInteger(value) && value >= 0);
  return {
    schemaVersion: RECOVERY_DECISION_EVALUATION_SCHEMA_VERSION,
    totalDecisions: evaluations.length,
    successfulRecoveries: successful.length,
    ineffectiveRecoveries: evaluations.filter(record => record.quality === RECOVERY_DECISION_QUALITY.INEFFECTIVE).length,
    redundantDecisions: evaluations.filter(record => record.quality === RECOVERY_DECISION_QUALITY.REDUNDANT).length,
    decisionsRequiringHumanReview: evaluations.filter(record => record.intervention?.requiresHumanReview).length,
    llmAssistedRecoveries: evaluations.filter(record => record.efficiency?.llmUsed === true).length,
    deterministicRecoveries: evaluations.filter(record => record.efficiency?.llmUsed === false).length,
    averageAttempts: attempts.length
      ? attempts.reduce((total, value) => total + value, 0) / attempts.length
      : null,
    recoverySuccessRate: measuredOutcomes.length ? successful.length / measuredOutcomes.length : null,
    countsByQuality: Object.fromEntries(Object.values(RECOVERY_DECISION_QUALITY).map(quality => [
      quality,
      evaluations.filter(record => record.quality === quality).length,
    ])),
    evaluations: clone(evaluations),
  };
}
