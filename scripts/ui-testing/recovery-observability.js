import {
  normalizeRecoveryAttempt,
} from './recovery-attempt-ledger.js';
import {
  RECOVERY_DECISION_QUALITY,
  normalizeRecoveryDecisionEvaluation,
} from './recovery-decision-evaluation.js';
import { RECOVERY_EVALUATION_STATUS } from './recovery-evaluation.js';

export const RECOVERY_OBSERVABILITY_SCHEMA_VERSION = 1;
export const RECOVERY_COMPARISON_MIN_SAMPLE = 5;

export const INTEGRATED_RECOVERY_MECHANISMS = Object.freeze([
  'preflight_retry',
  'automation_repair',
  'targeted_auto_fix',
]);

export const RECOVERY_FAILURE_CATEGORY = Object.freeze({
  SELECTOR: 'selector',
  PREPARATION: 'preparation',
  AUTOMATION: 'automation',
  ENVIRONMENT: 'environment',
  APPLICATION: 'application',
  AMBIGUOUS: 'ambiguous',
});

const EXECUTABLE_DECISIONS = new Set(['REPAIR', 'RETRY', 'REINSPECT']);
const ESCALATION_DECISIONS = new Set(['ESCALATE', 'STOP_EXHAUSTED']);
const SUCCESS_ATTEMPT_STATUSES = new Set(['success', 'pass', 'passed', 'recovered', 'completed']);
const OUTCOME_STATUSES = [...Object.values(RECOVERY_EVALUATION_STATUS), 'UNKNOWN'];
const FAILURE_CATEGORIES = Object.values(RECOVERY_FAILURE_CATEGORY);

const SELECTOR_TYPES = new Set(['SELECTOR', 'SELECTOR_ISSUE']);
const PREPARATION_TYPES = new Set(['PREPARATION', 'PREPARATION_ERROR']);
const AUTOMATION_TYPES = new Set(['AUTOMATION', 'AUTOMATION_UNRESOLVED']);
const ENVIRONMENT_TYPES = new Set([
  'NETWORK',
  'ENVIRONMENT',
  'ENVIRONMENT_ERROR',
  'RESET_ERROR',
  'BROWSER_ERROR',
  'INTERRUPTED',
]);
const APPLICATION_TYPES = new Set([
  'FUNCTIONAL',
  'ASSERTION',
  'NAVIGATION',
  'FUNCTIONAL_DEFECT',
  'PRODUCT_MISMATCH',
]);

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function token(value) {
  return String(value || '').trim().toUpperCase();
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function increment(record, key, amount = 1) {
  if (!key) return;
  record[key] = (record[key] || 0) + amount;
}

function initializedCounts(keys) {
  return Object.fromEntries(keys.map(key => [key, 0]));
}

function classificationCategory(classification) {
  const type = token(classification?.type || classification);
  if (SELECTOR_TYPES.has(type)) return RECOVERY_FAILURE_CATEGORY.SELECTOR;
  if (PREPARATION_TYPES.has(type)) return RECOVERY_FAILURE_CATEGORY.PREPARATION;
  if (AUTOMATION_TYPES.has(type)) return RECOVERY_FAILURE_CATEGORY.AUTOMATION;
  if (ENVIRONMENT_TYPES.has(type)) return RECOVERY_FAILURE_CATEGORY.ENVIRONMENT;
  if (APPLICATION_TYPES.has(type)) return RECOVERY_FAILURE_CATEGORY.APPLICATION;
  return RECOVERY_FAILURE_CATEGORY.AMBIGUOUS;
}

function safeRecords(records, { kind, idKey, normalize }) {
  const valid = [];
  const incomplete = [];
  for (const [index, record] of (Array.isArray(records) ? records : []).entries()) {
    const reasons = [];
    if (!record || typeof record !== 'object' || Array.isArray(record)) reasons.push('record_not_an_object');
    if (!record?.[idKey]) reasons.push(`${idKey}_missing`);
    if (reasons.length) {
      incomplete.push({ kind, index, id: record?.[idKey] || null, reasons });
      continue;
    }
    try {
      valid.push(normalize(record));
    } catch (error) {
      incomplete.push({ kind, index, id: String(record[idKey]), reasons: [error.message] });
    }
  }
  return { valid, incomplete };
}

function telemetryRecords(records) {
  const valid = [];
  const incomplete = [];
  for (const [index, record] of (Array.isArray(records) ? records : []).entries()) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      incomplete.push({ kind: 'telemetry', index, id: null, reasons: ['record_not_an_object'] });
      continue;
    }
    valid.push(clone(record));
  }
  return { valid, incomplete };
}

function attemptSucceeded(attempt) {
  return SUCCESS_ATTEMPT_STATUSES.has(String(attempt?.result?.status || '').toLowerCase());
}

function isIntegratedMechanism(mechanism) {
  return INTEGRATED_RECOVERY_MECHANISMS.includes(String(mechanism || ''));
}

function wasDispatched(evaluation, telemetryByEvaluationId) {
  if (!EXECUTABLE_DECISIONS.has(token(evaluation?.decision))) return false;
  if (evaluation?.attemptId || evaluation?.relatedAttemptIds?.length) return true;
  const telemetry = telemetryByEvaluationId.get(evaluation?.evaluationId);
  return !!(telemetry?.attemptId || Number(telemetry?.attemptCount) > 0);
}

function isEscalation(evaluation) {
  return ESCALATION_DECISIONS.has(token(evaluation?.decision))
    || evaluation?.intervention?.type === 'escalated';
}

function isRedundant(evaluation) {
  return evaluation?.quality === RECOVERY_DECISION_QUALITY.REDUNDANT
    || token(evaluation?.decision) === 'STOP_REDUNDANT'
    || evaluation?.flags?.redundancyPrevented === true;
}

function outcomeStatus(evaluation) {
  return evaluation?.outcome?.status || 'UNKNOWN';
}

function evaluationCategory(evaluation, attemptsById) {
  const direct = evaluation?.evidence?.classification;
  if (direct?.type) return classificationCategory(direct);
  for (const attemptId of evaluation?.relatedAttemptIds || []) {
    const attempt = attemptsById.get(attemptId);
    if (attempt?.classification?.type) return classificationCategory(attempt.classification);
  }
  const primary = attemptsById.get(evaluation?.attemptId);
  return classificationCategory(primary?.classification || null);
}

function summarizeEvaluations(evaluations, telemetryByEvaluationId, attemptsById) {
  const measured = evaluations.filter(record => typeof record.outcome?.effective === 'boolean');
  const successful = measured.filter(record => record.outcome.effective === true);
  const failed = measured.filter(record => record.outcome.effective === false);
  const dispatched = evaluations.filter(record => wasDispatched(record, telemetryByEvaluationId));
  const attemptCounts = dispatched
    .map(record => Number(record.efficiency?.attemptCount))
    .filter(value => Number.isInteger(value) && value >= 0);
  const llmUsage = { used: 0, notUsed: 0, unknown: 0 };
  const outcomes = initializedCounts(OUTCOME_STATUSES);
  const qualities = initializedCounts(Object.values(RECOVERY_DECISION_QUALITY));
  const failureCategories = initializedCounts(FAILURE_CATEGORIES);

  for (const evaluation of evaluations) {
    increment(outcomes, OUTCOME_STATUSES.includes(outcomeStatus(evaluation)) ? outcomeStatus(evaluation) : 'UNKNOWN');
    increment(qualities, evaluation.quality || RECOVERY_DECISION_QUALITY.INSUFFICIENT_EVIDENCE);
    increment(failureCategories, evaluationCategory(evaluation, attemptsById));
    if (evaluation.efficiency?.llmUsed === true) llmUsage.used += 1;
    else if (evaluation.efficiency?.llmUsed === false) llmUsage.notUsed += 1;
    else llmUsage.unknown += 1;
  }

  return {
    totalDecisions: evaluations.length,
    totalMechanismDispatches: dispatched.length,
    measuredOutcomes: measured.length,
    successfulRecoveries: successful.length,
    failedRecoveries: failed.length,
    escalations: evaluations.filter(isEscalation).length,
    redundantDecisions: evaluations.filter(isRedundant).length,
    recoverySuccessRate: ratio(successful.length, measured.length),
    escalationRate: ratio(evaluations.filter(isEscalation).length, evaluations.length),
    averageAttempts: attemptCounts.length
      ? attemptCounts.reduce((total, value) => total + value, 0) / attemptCounts.length
      : null,
    attemptsObserved: attemptCounts.length,
    llmUsage,
    outcomes,
    decisionQuality: qualities,
    failureCategories,
  };
}

function groupBy(records, readKey) {
  const groups = new Map();
  for (const record of records) {
    const key = readKey(record);
    if (!key) continue;
    const group = groups.get(key) || [];
    group.push(record);
    groups.set(key, group);
  }
  return groups;
}

function repeatedFingerprints(attempts, key) {
  return [...groupBy(attempts, attempt => attempt[key]).entries()]
    .filter(([, records]) => records.length > 1)
    .map(([fingerprint, records]) => ({
      fingerprint,
      count: records.length,
      attemptIds: records.map(record => record.attemptId),
    }))
    .sort((left, right) => right.count - left.count || left.fingerprint.localeCompare(right.fingerprint));
}

function sameFailureAcrossCases(attempts) {
  return [...groupBy(attempts, attempt => attempt.failureFingerprint).entries()]
    .map(([fingerprint, records]) => ({
      fingerprint,
      count: records.length,
      caseIds: [...new Set(records.map(record => record.caseId).filter(Boolean))].sort(),
      attemptIds: records.map(record => record.attemptId),
    }))
    .filter(group => group.caseIds.length > 1)
    .sort((left, right) => right.count - left.count || left.fingerprint.localeCompare(right.fingerprint));
}

function sameActionAcrossFailureTypes(attempts) {
  return [...groupBy(attempts, attempt => attempt.actionFingerprint).entries()]
    .map(([fingerprint, records]) => ({
      fingerprint,
      count: records.length,
      failureCategories: [...new Set(records.map(record => classificationCategory(record.classification)))].sort(),
      attemptIds: records.map(record => record.attemptId),
    }))
    .filter(group => group.failureCategories.length > 1)
    .sort((left, right) => right.count - left.count || left.fingerprint.localeCompare(right.fingerprint));
}

function failurePatterns(evaluations, attempts) {
  const attemptGroups = groupBy(attempts, attempt => attempt.failureFingerprint);
  return [...groupBy(evaluations, evaluation => evaluation.evidence?.failureFingerprint).entries()]
    .map(([fingerprint, records]) => {
      const matchingAttempts = attemptGroups.get(fingerprint) || [];
      const outcomes = initializedCounts(OUTCOME_STATUSES);
      const mechanisms = initializedCounts(INTEGRATED_RECOVERY_MECHANISMS);
      for (const record of records) {
        increment(outcomes, OUTCOME_STATUSES.includes(outcomeStatus(record)) ? outcomeStatus(record) : 'UNKNOWN');
        if (isIntegratedMechanism(record.mechanism)) increment(mechanisms, record.mechanism);
      }
      return {
        fingerprint,
        occurrences: records.length,
        attemptOccurrences: matchingAttempts.length,
        caseIds: [...new Set([
          ...records.map(record => record.caseId),
          ...matchingAttempts.map(record => record.caseId),
        ].filter(Boolean))].sort(),
        mechanisms,
        outcomes,
        successfulRecoveries: records.filter(record => record.outcome?.effective === true).length,
        unresolvedRecoveries: records.filter(record => record.outcome?.effective === false).length,
        escalations: records.filter(isEscalation).length,
      };
    })
    .sort((left, right) => right.occurrences - left.occurrences
      || left.fingerprint.localeCompare(right.fingerprint));
}

function recoveryPairs(evaluations) {
  return groupBy(evaluations, evaluation => {
    const failureId = evaluation.evidence?.failureFingerprint;
    const actionId = evaluation.evidence?.actionFingerprint;
    return failureId && actionId ? `${failureId}:${actionId}` : null;
  });
}

function selectorTransformations(attempts) {
  return [...groupBy(attempts, attempt => {
    const from = attempt.action?.originalStep?.selector;
    const to = attempt.action?.repairedStep?.selector;
    return from && to && from !== to ? `${from}\u0000${to}` : null;
  }).entries()]
    .filter(([, records]) => records.length > 1)
    .map(([key, records]) => {
      const [from, to] = key.split('\u0000');
      return { from, to, count: records.length, attemptIds: records.map(record => record.attemptId) };
    })
    .sort((left, right) => right.count - left.count || left.from.localeCompare(right.from));
}

function experienceCandidates(evaluations, attempts, patterns) {
  const pairs = [...recoveryPairs(evaluations).entries()];
  const deterministicRepairOpportunities = pairs
    .filter(([, records]) => records.length > 1
      && records.every(record => record.efficiency?.llmUsed === false && record.outcome?.effective === true))
    .map(([key, records]) => ({
      failureFingerprint: key.split(':')[0],
      actionFingerprint: key.split(':')[1],
      occurrences: records.length,
      evaluationIds: records.map(record => record.evaluationId),
    }));
  const consistentlyUnproductiveActions = [...groupBy(attempts, attempt => attempt.actionFingerprint).entries()]
    .filter(([, records]) => records.length > 1 && records.every(record => !attemptSucceeded(record)))
    .map(([actionFingerprint, records]) => ({
      actionFingerprint,
      occurrences: records.length,
      attemptIds: records.map(record => record.attemptId),
    }));
  const repeatedSuccessfulRecoveryPatterns = pairs
    .filter(([, records]) => records.filter(record => record.outcome?.effective === true).length > 1)
    .map(([key, records]) => ({
      failureFingerprint: key.split(':')[0],
      actionFingerprint: key.split(':')[1],
      successfulRecoveries: records.filter(record => record.outcome?.effective === true).length,
      evaluationIds: records.filter(record => record.outcome?.effective === true)
        .map(record => record.evaluationId),
    }));
  return {
    deterministicRepairOpportunities,
    recurringSelectorTransformations: selectorTransformations(attempts),
    consistentlyUnproductiveActions,
    alwaysEscalatedFailures: patterns
      .filter(pattern => pattern.occurrences > 1 && pattern.escalations === pattern.occurrences)
      .map(pattern => ({
        failureFingerprint: pattern.fingerprint,
        occurrences: pattern.occurrences,
        caseIds: pattern.caseIds,
      })),
    repeatedSuccessfulRecoveryPatterns,
  };
}

function dataQuality({ rawAttempts, attempts, rawEvaluations, evaluations, telemetry, incomplete }) {
  const evaluationAttemptIds = new Set(evaluations.flatMap(record => [
    record.attemptId,
    ...(record.relatedAttemptIds || []),
  ]).filter(Boolean));
  const telemetryEvaluationIds = new Set(telemetry.map(record => record.decisionEvaluationId).filter(Boolean));
  const evaluationIds = new Set(evaluations.map(record => record.evaluationId));
  const missingEvaluationAttemptIds = attempts
    .filter(record => !evaluationAttemptIds.has(record.attemptId))
    .map(record => record.attemptId);
  const missingEvaluationTelemetry = telemetry
    .filter(record => !record.decisionEvaluationId || !evaluationIds.has(record.decisionEvaluationId));
  const orphanEvaluations = evaluations
    .filter(record => telemetryEvaluationIds.size > 0 && !telemetryEvaluationIds.has(record.evaluationId))
    .map(record => record.evaluationId);
  const missingFailureFingerprints = [
    ...attempts.filter(record => !record.failureFingerprint).map(record => record.attemptId),
    ...evaluations.filter(record => !record.evidence?.failureFingerprint).map(record => record.evaluationId),
  ];
  const missingActionFingerprints = [
    ...attempts.filter(record => !record.actionFingerprint).map(record => record.attemptId),
    ...evaluations.filter(record => wasDispatched(record, new Map()) && !record.evidence?.actionFingerprint)
      .map(record => record.evaluationId),
  ];
  const missingAttemptIds = (Array.isArray(rawAttempts) ? rawAttempts : [])
    .filter(record => !record?.attemptId).length;
  const missingEvaluationIds = (Array.isArray(rawEvaluations) ? rawEvaluations : [])
    .filter(record => !record?.evaluationId).length;
  const unknownLlmUsage = evaluations.filter(record => typeof record.efficiency?.llmUsed !== 'boolean').length;
  const issues = [];
  if (missingEvaluationAttemptIds.length || missingEvaluationTelemetry.length) issues.push('missing_evaluation');
  if (unknownLlmUsage) issues.push('unknown_llm_usage');
  if (missingFailureFingerprints.length) issues.push('missing_failure_fingerprint');
  if (missingActionFingerprints.length) issues.push('missing_action_fingerprint');
  if (missingAttemptIds) issues.push('missing_attempt_id');
  if (missingEvaluationIds) issues.push('missing_evaluation_id');
  if (incomplete.length) issues.push('incomplete_historical_record');
  return {
    complete: issues.length === 0,
    missingEvaluation: {
      count: missingEvaluationAttemptIds.length + missingEvaluationTelemetry.length,
      attemptIds: missingEvaluationAttemptIds,
      telemetryRecords: missingEvaluationTelemetry.length,
      orphanEvaluationIds: orphanEvaluations,
    },
    unknownLlmUsage,
    missingFailureFingerprints,
    missingActionFingerprints,
    missingAttemptIds,
    missingEvaluationIds,
    incompleteHistoricalRecords: clone(incomplete),
    issues,
  };
}

export function projectRecoveryObservability({
  attempts: rawAttempts = [],
  decisionEvaluations: rawEvaluations = [],
  telemetry: rawTelemetry = [],
} = {}) {
  const attemptRecords = safeRecords(rawAttempts, {
    kind: 'attempt',
    idKey: 'attemptId',
    normalize: normalizeRecoveryAttempt,
  });
  const evaluationRecords = safeRecords(rawEvaluations, {
    kind: 'decision_evaluation',
    idKey: 'evaluationId',
    normalize: normalizeRecoveryDecisionEvaluation,
  });
  const telemetryInput = telemetryRecords(rawTelemetry);
  const attempts = attemptRecords.valid.filter(record => isIntegratedMechanism(record.mechanism));
  const evaluations = evaluationRecords.valid.filter(record => isIntegratedMechanism(record.mechanism));
  const telemetry = telemetryInput.valid.filter(record => isIntegratedMechanism(record.mechanism));
  const attemptsById = new Map(attempts.map(record => [record.attemptId, record]));
  const telemetryByEvaluationId = new Map(telemetry
    .filter(record => record.decisionEvaluationId)
    .map(record => [record.decisionEvaluationId, record]));
  const overall = summarizeEvaluations(evaluations, telemetryByEvaluationId, attemptsById);
  const byMechanism = Object.fromEntries(INTEGRATED_RECOVERY_MECHANISMS.map(mechanism => [
    mechanism,
    summarizeEvaluations(
      evaluations.filter(record => record.mechanism === mechanism),
      telemetryByEvaluationId,
      attemptsById,
    ),
  ]));
  const patterns = failurePatterns(evaluations, attempts);
  const quality = dataQuality({
    rawAttempts,
    attempts,
    rawEvaluations,
    evaluations,
    telemetry,
    incomplete: [
      ...attemptRecords.incomplete,
      ...evaluationRecords.incomplete,
      ...telemetryInput.incomplete,
    ],
  });
  const comparisonReady = INTEGRATED_RECOVERY_MECHANISMS.every(mechanism =>
    byMechanism[mechanism].totalDecisions >= RECOVERY_COMPARISON_MIN_SAMPLE
  );
  quality.insufficientSampleSize = !comparisonReady;
  if (!comparisonReady) quality.issues.push('insufficient_sample_size');
  quality.complete = quality.issues.length === 0;

  const dispatched = evaluations.filter(record => wasDispatched(record, telemetryByEvaluationId));
  const successful = evaluations.filter(record => record.outcome?.effective === true);
  const attemptsPerRecovery = dispatched.map(record => ({
    evaluationId: record.evaluationId,
    caseId: record.caseId || null,
    mechanism: record.mechanism,
    attempts: Number.isInteger(Number(record.efficiency?.attemptCount))
      ? Number(record.efficiency.attemptCount)
      : null,
  }));

  return {
    schemaVersion: RECOVERY_OBSERVABILITY_SCHEMA_VERSION,
    scope: {
      mechanisms: [...INTEGRATED_RECOVERY_MECHANISMS],
      paths: ['preflight_automation_recovery', 'preflight_targeted_auto_fix'],
    },
    overall,
    byMechanism,
    byFailureCategory: clone(overall.failureCategories),
    byLlmUsage: clone(overall.llmUsage),
    byOutcome: clone(overall.outcomes),
    decisionQuality: clone(overall.decisionQuality),
    attemptAnalysis: {
      totalAttempts: attempts.length,
      attemptsPerRecovery,
      successfulAfterOneAttempt: successful.filter(record => Number(record.efficiency?.attemptCount) === 1).length,
      successfulAfterMultipleAttempts: successful.filter(record => Number(record.efficiency?.attemptCount) > 1).length,
      repeatedFailureFingerprints: repeatedFingerprints(attempts, 'failureFingerprint'),
      repeatedActionFingerprints: repeatedFingerprints(attempts, 'actionFingerprint'),
      sameFailureAcrossCases: sameFailureAcrossCases(attempts),
      sameActionAcrossFailureTypes: sameActionAcrossFailureTypes(attempts),
    },
    fingerprintSemantics: {
      failureFingerprintIncludesCaseId: true,
      crossCaseFailureIdentity: 'UNAVAILABLE',
      actionFingerprintIncludesMechanism: true,
    },
    failurePatterns: patterns,
    comparison: {
      status: comparisonReady ? 'AVAILABLE' : 'INSUFFICIENT_DATA',
      minimumDecisionsPerMechanism: RECOVERY_COMPARISON_MIN_SAMPLE,
      mechanisms: clone(byMechanism),
    },
    llmMetadata: {
      providerAvailable: false,
      providers: null,
    },
    dataQuality: quality,
    experienceCandidates: experienceCandidates(evaluations, attempts, patterns),
  };
}
