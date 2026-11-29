import { FAILURE_TYPE, HEAL_DECISION } from '../failure-classifier.js';
import {
  failureFingerprint,
  normalizeRecoveryAttempts,
  recoveryActionFingerprint,
} from './recovery-attempt-ledger.js';

export const RECOVERY_POLICY_OUTCOME = Object.freeze({
  RETRY: 'RETRY',
  REPAIR: 'REPAIR',
  STOP_REDUNDANT: 'STOP_REDUNDANT',
  STOP_EXHAUSTED: 'STOP_EXHAUSTED',
  ESCALATE: 'ESCALATE',
  NO_ACTION: 'NO_ACTION',
});

export const RECOVERY_BUDGETS = Object.freeze({
  preflight: Object.freeze({
    networkRetries: 1,
    automationRepairs: 3,
    selectorCorrections: 3,
  }),
  certification: Object.freeze({
    networkRetries: 1,
    automationRepairs: 2,
    cycles: 3,
  }),
  runtime: Object.freeze({
    healsPerExecution: 1,
  }),
});

const SUCCESS_STATUSES = new Set(['success', 'passed', 'pass', 'recovered', 'completed']);
const FUNCTIONAL_TYPES = new Set([
  FAILURE_TYPE.FUNCTIONAL,
  FAILURE_TYPE.ASSERTION,
  FAILURE_TYPE.NAVIGATION,
  'FUNCTIONAL_DEFECT',
  'PRODUCT_MISMATCH',
]);
const AMBIGUOUS_TYPES = new Set([FAILURE_TYPE.UNKNOWN, 'UNKNOWN']);

const MECHANISM_RULES = Object.freeze({
  preflight_retry: Object.freeze({
    outcome: RECOVERY_POLICY_OUTCOME.RETRY,
    decisions: new Set([HEAL_DECISION.RETRY]),
    types: new Set([
      FAILURE_TYPE.NETWORK,
      'ENVIRONMENT',
      'ENVIRONMENT_ERROR',
      'PREPARATION',
      'PREPARATION_ERROR',
      'INTERRUPTED',
    ]),
  }),
  automation_repair: Object.freeze({
    outcome: RECOVERY_POLICY_OUTCOME.REPAIR,
    decisions: new Set([HEAL_DECISION.HEAL]),
    types: new Set([FAILURE_TYPE.AUTOMATION]),
  }),
  targeted_auto_fix: Object.freeze({
    outcome: RECOVERY_POLICY_OUTCOME.REPAIR,
    decisions: new Set([HEAL_DECISION.HEAL]),
    types: new Set([FAILURE_TYPE.AUTOMATION, 'SELECTOR_ISSUE', 'PREPARATION_ERROR']),
  }),
  runtime_heal: Object.freeze({
    outcome: RECOVERY_POLICY_OUTCOME.REPAIR,
    decisions: new Set([HEAL_DECISION.HEAL]),
    types: new Set([FAILURE_TYPE.AUTOMATION]),
  }),
});

function normalizedToken(value) {
  return String(value || '').trim().toUpperCase();
}

function normalizedMechanisms(mechanisms) {
  if (!Array.isArray(mechanisms)) return new Set();
  return new Set(mechanisms.map(item => String(item?.mechanism || item || '').trim()).filter(Boolean));
}

function budgetProjection(budget) {
  if (!budget || typeof budget !== 'object') return null;
  const usedAttempts = Number(budget.usedAttempts);
  const maxAttempts = Number(budget.maxAttempts);
  if (!Number.isInteger(usedAttempts) || usedAttempts < 0) return null;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 0) return null;
  return {
    usedAttempts,
    maxAttempts,
    remainingAttempts: Math.max(0, maxAttempts - usedAttempts),
  };
}

function decisionResult({
  outcome,
  reason,
  mechanism = null,
  failureId,
  actionId = null,
  matchingAttempts = [],
  budget = null,
  classificationDecision = null,
}) {
  return {
    outcome,
    allowed: [RECOVERY_POLICY_OUTCOME.RETRY, RECOVERY_POLICY_OUTCOME.REPAIR].includes(outcome),
    reason,
    mechanism,
    failureFingerprint: failureId,
    actionFingerprint: actionId,
    matchingAttemptIds: matchingAttempts.map(attempt => attempt.attemptId),
    budget,
    classificationDecision,
  };
}

function mechanismPermits(rule, classificationType, classificationDecision) {
  return rule.decisions.has(classificationDecision) || rule.types.has(classificationType);
}

export function decideRecoveryPolicy({
  failure,
  attemptHistory = [],
  proposedRecovery = null,
  availableRecoveryMechanisms = [],
  budget = null,
} = {}) {
  const history = normalizeRecoveryAttempts(attemptHistory);
  const classification = failure?.classification || null;
  const classificationType = normalizedToken(classification?.type || failure?.type);
  const classificationDecision = normalizedToken(classification?.decision || failure?.decision);
  const failureId = failure?.failureFingerprint || failureFingerprint(failure);
  const sameFailureAttempts = history.filter(attempt => attempt.failureFingerprint === failureId);
  const successfulAttempt = sameFailureAttempts.find(attempt =>
    SUCCESS_STATUSES.has(String(attempt.result?.status || '').toLowerCase())
  );

  if (successfulAttempt) {
    return decisionResult({
      outcome: RECOVERY_POLICY_OUTCOME.NO_ACTION,
      reason: 'failure_already_recovered',
      failureId,
      matchingAttempts: [successfulAttempt],
      classificationDecision,
    });
  }

  if (classificationDecision === HEAL_DECISION.BUG_REPORT || FUNCTIONAL_TYPES.has(classificationType)) {
    return decisionResult({
      outcome: RECOVERY_POLICY_OUTCOME.ESCALATE,
      reason: 'application_defect_requires_review',
      failureId,
      matchingAttempts: sameFailureAttempts,
      classificationDecision,
    });
  }

  if (!classificationType
    || classificationDecision === HEAL_DECISION.ASK
    || AMBIGUOUS_TYPES.has(classificationType)) {
    return decisionResult({
      outcome: RECOVERY_POLICY_OUTCOME.ESCALATE,
      reason: 'ambiguous_failure_requires_review',
      failureId,
      matchingAttempts: sameFailureAttempts,
      classificationDecision,
    });
  }

  const mechanism = String(proposedRecovery?.mechanism || '').trim();
  const actionId = proposedRecovery?.actionFingerprint || recoveryActionFingerprint(proposedRecovery || {});
  if (!mechanism || !actionId) {
    return decisionResult({
      outcome: RECOVERY_POLICY_OUTCOME.NO_ACTION,
      reason: 'recovery_action_not_provided',
      mechanism: mechanism || null,
      failureId,
      actionId,
      matchingAttempts: sameFailureAttempts,
      classificationDecision,
    });
  }

  const sameActionAttempts = sameFailureAttempts.filter(attempt => attempt.actionFingerprint === actionId);
  if (sameActionAttempts.length) {
    return decisionResult({
      outcome: RECOVERY_POLICY_OUTCOME.STOP_REDUNDANT,
      reason: 'same_failure_and_action_already_attempted',
      mechanism,
      failureId,
      actionId,
      matchingAttempts: sameActionAttempts,
      budget: budgetProjection(budget),
      classificationDecision,
    });
  }

  if (!normalizedMechanisms(availableRecoveryMechanisms).has(mechanism)) {
    return decisionResult({
      outcome: RECOVERY_POLICY_OUTCOME.NO_ACTION,
      reason: 'recovery_mechanism_not_available',
      mechanism,
      failureId,
      actionId,
      matchingAttempts: sameFailureAttempts,
      budget: budgetProjection(budget),
      classificationDecision,
    });
  }

  const rule = MECHANISM_RULES[mechanism];
  if (!rule || !mechanismPermits(rule, classificationType, classificationDecision)) {
    return decisionResult({
      outcome: RECOVERY_POLICY_OUTCOME.ESCALATE,
      reason: 'recovery_mechanism_not_valid_for_failure',
      mechanism,
      failureId,
      actionId,
      matchingAttempts: sameFailureAttempts,
      budget: budgetProjection(budget),
      classificationDecision,
    });
  }

  const projectedBudget = budgetProjection(budget);
  if (projectedBudget && projectedBudget.remainingAttempts === 0) {
    return decisionResult({
      outcome: RECOVERY_POLICY_OUTCOME.STOP_EXHAUSTED,
      reason: 'recovery_budget_exhausted',
      mechanism,
      failureId,
      actionId,
      matchingAttempts: sameFailureAttempts,
      budget: projectedBudget,
      classificationDecision,
    });
  }

  return decisionResult({
    outcome: rule.outcome,
    reason: sameFailureAttempts.length
      ? 'materially_different_recovery_action_available'
      : 'recovery_allowed_for_current_failure',
    mechanism,
    failureId,
    actionId,
    matchingAttempts: sameFailureAttempts,
    budget: projectedBudget,
    classificationDecision,
  });
}
