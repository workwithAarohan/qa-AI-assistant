import crypto from 'crypto';

export const RECOVERY_ATTEMPT_SCHEMA_VERSION = 1;

const MAX_TEXT_LENGTH = 2000;
const MAX_ARRAY_LENGTH = 20;

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function boundedText(value, maxLength = MAX_TEXT_LENGTH) {
  if (value === undefined || value === null) return null;
  return String(value).slice(0, maxLength);
}

function boundedValue(value, depth = 0) {
  if (value === undefined || value === null) return value ?? null;
  if (typeof value === 'string') return boundedText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 3) return boundedText(JSON.stringify(value), 500);
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY_LENGTH).map(item => boundedValue(item, depth + 1));
  if (typeof value !== 'object') return boundedText(value);
  return Object.fromEntries(
    Object.entries(value).slice(0, MAX_ARRAY_LENGTH).map(([key, item]) => [key, boundedValue(item, depth + 1)]),
  );
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, canonicalValue(value[key])]),
  );
}

function hash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalValue(value))).digest('hex');
}

function normalizeFailureMessage(value) {
  return String(value || '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z\b/gi, '<timestamp>')
    .replace(/\b\d+(?:\.\d+)?\s*ms\b/gi, '<duration>')
    .replace(/0x[0-9a-f]+/gi, '<address>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normalizeStep(step) {
  if (!step || typeof step !== 'object') return null;
  const normalized = {};
  for (const key of ['id', 'action', 'selector', 'value', 'target', 'text']) {
    if (step[key] !== undefined && step[key] !== null) normalized[key] = boundedText(step[key], 500);
  }
  if (step.timeout !== undefined && Number.isFinite(Number(step.timeout))) normalized.timeout = Number(step.timeout);
  return Object.keys(normalized).length ? normalized : null;
}

function normalizeClassification(classification) {
  if (!classification || typeof classification !== 'object') return null;
  const result = {};
  for (const key of ['type', 'decision', 'confidence', 'reason']) {
    if (classification[key] !== undefined && classification[key] !== null) {
      result[key] = boundedText(classification[key], key === 'reason' ? 1000 : 200);
    }
  }
  return Object.keys(result).length ? result : null;
}

function normalizeObservation(observation) {
  if (!observation || typeof observation !== 'object') return null;
  const result = {
    error: boundedText(observation.error),
    failedStep: normalizeStep(observation.failedStep),
    failedIndex: Number.isInteger(observation.failedIndex) ? observation.failedIndex : null,
    url: boundedText(observation.url, 1000),
    preflightId: boundedText(observation.preflightId, 200),
    certificationId: boundedText(observation.certificationId, 200),
    planHash: boundedText(observation.planHash, 200),
  };
  return Object.values(result).some(value => value !== null) ? result : null;
}

function normalizeAction(action) {
  if (!action || typeof action !== 'object') return null;
  const result = {
    type: boundedText(action.type, 200),
    strategy: boundedText(action.strategy, 200),
    repairAttempt: Number.isInteger(action.repairAttempt) ? action.repairAttempt : null,
    originalStep: normalizeStep(action.originalStep),
    repairedStep: normalizeStep(action.repairedStep),
    diff: action.diff === undefined ? null : boundedValue(action.diff),
  };
  return Object.values(result).some(value => value !== null) ? result : null;
}

function normalizeResult(result) {
  if (!result || typeof result !== 'object') return null;
  const normalized = {
    status: boundedText(result.status, 100),
    error: boundedText(result.error),
  };
  return Object.values(normalized).some(value => value !== null) ? normalized : null;
}

function normalizeEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') return null;
  const result = {};
  for (const key of ['screenshotPath', 'tracePath', 'planHash', 'browserSnapshotHash', 'liveUrl']) {
    if (evidence[key] !== undefined && evidence[key] !== null) result[key] = boundedText(evidence[key], 1000);
  }
  return Object.keys(result).length ? result : null;
}

export function failureFingerprint({ phase, caseId, stepId, observation, classification } = {}) {
  const normalizedObservation = normalizeObservation(observation);
  const normalizedClassification = normalizeClassification(classification);
  return hash({
    phase: boundedText(phase, 100),
    caseId: boundedText(caseId, 200),
    stepId: boundedText(stepId, 200),
    classification: normalizedClassification ? {
      type: normalizedClassification.type || null,
      decision: normalizedClassification.decision || null,
    } : null,
    failedIndex: normalizedObservation?.failedIndex ?? null,
    failedStep: normalizedObservation?.failedStep || null,
    error: normalizeFailureMessage(normalizedObservation?.error),
  });
}

export function recoveryActionFingerprint({ mechanism, action } = {}) {
  const normalizedAction = normalizeAction(action);
  if (!normalizedAction) return null;
  return hash({
    mechanism: boundedText(mechanism, 100),
    type: normalizedAction.type,
    strategy: normalizedAction.strategy,
    originalStep: normalizedAction.originalStep,
    repairedStep: normalizedAction.repairedStep,
    diff: normalizedAction.diff,
  });
}

export function normalizeRecoveryAttempt(attempt) {
  if (!attempt?.attemptId) throw new Error('Recovery attempt ID is required.');
  const observation = normalizeObservation(attempt.observation);
  const classification = normalizeClassification(attempt.classification);
  const action = normalizeAction(attempt.action);
  const mechanism = boundedText(attempt.mechanism, 100);
  const normalized = {
    schemaVersion: RECOVERY_ATTEMPT_SCHEMA_VERSION,
    attemptId: String(attempt.attemptId),
    sequence: Number.isInteger(attempt.sequence) && attempt.sequence > 0 ? attempt.sequence : 0,
    caseId: boundedText(attempt.caseId, 200),
    stepId: boundedText(attempt.stepId, 200),
    phase: boundedText(attempt.phase, 100),
    mechanism,
    startedAt: boundedText(attempt.startedAt, 100),
    completedAt: boundedText(attempt.completedAt, 100),
    observation,
    classification,
    decision: boundedText(attempt.decision, 100),
    action,
    result: normalizeResult(attempt.result),
    failureFingerprint: boundedText(attempt.failureFingerprint, 200) || failureFingerprint({
      phase: attempt.phase,
      caseId: attempt.caseId,
      stepId: attempt.stepId,
      observation,
      classification,
    }),
    actionFingerprint: boundedText(attempt.actionFingerprint, 200) || recoveryActionFingerprint({ mechanism, action }),
    evidence: normalizeEvidence(attempt.evidence),
    parentAttemptId: boundedText(attempt.parentAttemptId, 200),
  };
  return normalized;
}

export function normalizeRecoveryAttempts(attempts) {
  if (!Array.isArray(attempts)) return [];
  return attempts
    .map(normalizeRecoveryAttempt)
    .sort((left, right) => left.sequence - right.sequence
      || String(left.startedAt || '').localeCompare(String(right.startedAt || ''))
      || left.attemptId.localeCompare(right.attemptId));
}

function countBy(attempts, readKey) {
  const counts = {};
  for (const attempt of attempts) {
    const key = readKey(attempt);
    if (!key) continue;
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function repeatedBy(attempts, readKey) {
  const groups = new Map();
  for (const attempt of attempts) {
    const key = readKey(attempt);
    if (!key) continue;
    const group = groups.get(key) || [];
    group.push(attempt.attemptId);
    groups.set(key, group);
  }
  return [...groups.entries()]
    .filter(([, attemptIds]) => attemptIds.length > 1)
    .map(([fingerprint, attemptIds]) => ({ fingerprint, count: attemptIds.length, attemptIds }));
}

export function projectRecoveryAttemptLedger(attempts) {
  const ordered = normalizeRecoveryAttempts(attempts);
  const failed = ordered.filter(attempt => !['success', 'passed', 'pass'].includes(String(attempt.result?.status || '').toLowerCase()));
  const byCase = {};
  for (const attempt of ordered) {
    if (!attempt.caseId) continue;
    (byCase[attempt.caseId] ||= []).push(clone(attempt));
  }
  return {
    schemaVersion: RECOVERY_ATTEMPT_SCHEMA_VERSION,
    totalAttempts: ordered.length,
    attempts: clone(ordered),
    attemptsByCase: byCase,
    countsByMechanism: countBy(ordered, attempt => attempt.mechanism),
    countsByClassification: countBy(ordered, attempt => attempt.classification?.type),
    latestAttempt: clone(ordered.at(-1) || null),
    latestFailedAttempt: clone(failed.at(-1) || null),
    repeatedFailureFingerprints: repeatedBy(ordered, attempt => attempt.failureFingerprint),
    repeatedActions: repeatedBy(ordered, attempt => attempt.actionFingerprint),
  };
}
