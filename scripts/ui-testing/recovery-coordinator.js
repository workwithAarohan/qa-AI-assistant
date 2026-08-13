import crypto from 'crypto';
import {
  RECOVERY_POLICY_OUTCOME,
  decideRecoveryPolicy,
} from './recovery-policy.js';
import { failureFingerprint } from './recovery-attempt-ledger.js';
import { createRecoveryCapabilityRegistry } from './recovery-capability.js';

export { createPreflightRecoveryMechanisms } from './recovery-capability.js';

const EXECUTABLE_DECISIONS = new Set([
  RECOVERY_POLICY_OUTCOME.RETRY,
  RECOVERY_POLICY_OUTCOME.REPAIR,
  'REINSPECT',
]);

const TERMINAL_STATUSES = Object.freeze({
  [RECOVERY_POLICY_OUTCOME.STOP_REDUNDANT]: 'stopped_redundant',
  [RECOVERY_POLICY_OUTCOME.STOP_EXHAUSTED]: 'stopped_exhausted',
  [RECOVERY_POLICY_OUTCOME.ESCALATE]: 'escalated',
  [RECOVERY_POLICY_OUTCOME.NO_ACTION]: 'no_action',
});

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function now() {
  return new Date().toISOString();
}

function resultStatus(result, dispatchError = null) {
  if (dispatchError) return 'recovery_failed';
  const status = String(result?.status || '').toLowerCase();
  if (['success', 'passed', 'pass', 'recovered', 'completed'].includes(status)) return 'recovered';
  if (['failed', 'fail', 'error', 'blocked'].includes(status)) return 'recovery_failed';
  return 'dispatched';
}

function attemptResult(result, dispatchError = null) {
  return {
    status: dispatchError ? 'failed' : String(result?.status || 'unknown'),
    error: dispatchError?.message || result?.error || null,
  };
}

function findMechanismAttempt({ beforeIds, attempts, mechanism, failureId, result }) {
  if (result?.attemptId) {
    const exact = attempts.find(attempt => attempt.attemptId === result.attemptId);
    if (exact) return exact;
  }
  const appended = attempts.filter(attempt => !beforeIds.has(attempt.attemptId));
  return appended.findLast(attempt => attempt.mechanism === mechanism
    && attempt.failureFingerprint === failureId)
    || appended.findLast(attempt => attempt.mechanism === mechanism)
    || appended.at(-1)
    || null;
}

function coordinatorResult({
  policy,
  mechanism = null,
  action = null,
  executed = false,
  result = null,
  attempt = null,
  status,
  available = [],
}) {
  return {
    decision: policy.outcome,
    policy: clone(policy),
    action: clone(action),
    mechanism,
    executed,
    result: clone(result),
    attemptId: attempt?.attemptId || null,
    status,
    availableRecoveryMechanisms: [...available],
  };
}

export function createRecoveryCoordinator({
  repository,
  policy = decideRecoveryPolicy,
  capabilityRegistry = null,
  capabilities = null,
  mechanisms = {},
} = {}) {
  if (!repository
    || typeof repository.listRecoveryAttempts !== 'function'
    || typeof repository.addRecoveryAttempt !== 'function') {
    throw new Error('Recovery Coordinator requires an Attempt Ledger repository.');
  }
  if (typeof policy !== 'function') throw new Error('Recovery Coordinator requires a recovery policy.');
  const registry = capabilityRegistry || createRecoveryCapabilityRegistry({
    capabilities: capabilities || mechanisms,
  });
  if (typeof registry.available !== 'function' || typeof registry.resolve !== 'function') {
    throw new Error('Recovery Coordinator requires a capability registry.');
  }

  async function coordinateRecovery(input = {}) {
    const appId = String(input.appId || '').trim();
    const ownerId = String(input.ownerId || input.intakeId || input.sessionId || '').trim();
    const failure = input.failure;
    const phase = String(input.phase || failure?.phase || '').trim();
    if (!appId) throw new Error('Recovery coordination requires an application ID.');
    if (!ownerId) throw new Error('Recovery coordination requires a ledger owner ID.');
    if (!failure || typeof failure !== 'object') throw new Error('Recovery coordination requires failure evidence.');
    if (!phase) throw new Error('Recovery coordination requires a recovery phase.');

    const attemptHistory = repository.listRecoveryAttempts(appId, ownerId);
    const proposedRecovery = input.proposedRecovery || null;
    const mechanism = String(proposedRecovery?.mechanism || '').trim() || null;
    const capabilityContext = { ...input, appId, ownerId, phase, failure };
    const availableCapabilities = registry.available(
      capabilityContext,
      input.availableRecoveryMechanisms,
    );
    const available = availableCapabilities.map(capability => capability.id);
    const policyDecision = policy({
      failure,
      caseState: input.caseState || null,
      attemptHistory,
      proposedRecovery,
      availableRecoveryMechanisms: available,
      budget: input.budget || null,
      context: input.context || null,
    });

    if (!policyDecision?.outcome) throw new Error('Recovery policy returned no decision.');
    if (TERMINAL_STATUSES[policyDecision.outcome]) {
      return coordinatorResult({
        policy: policyDecision,
        mechanism,
        action: proposedRecovery?.action || null,
        status: TERMINAL_STATUSES[policyDecision.outcome],
        available,
      });
    }
    if (!EXECUTABLE_DECISIONS.has(policyDecision.outcome)) {
      return coordinatorResult({
        policy: policyDecision,
        mechanism,
        action: proposedRecovery?.action || null,
        status: 'unsupported_decision',
        available,
      });
    }

    const capability = mechanism ? registry.resolve(mechanism, capabilityContext) : null;
    if (!capability || !available.includes(mechanism)) {
      return coordinatorResult({
        policy: policyDecision,
        mechanism,
        action: proposedRecovery?.action || null,
        status: 'mechanism_unavailable',
        available,
      });
    }
    if (capability.decisions.length && !capability.decisions.includes(policyDecision.outcome)) {
      return coordinatorResult({
        policy: policyDecision,
        mechanism,
        action: proposedRecovery?.action || null,
        status: 'mechanism_boundary',
        available,
      });
    }
    if (capability.requiresApproval(capabilityContext) && input.context?.approved !== true) {
      return coordinatorResult({
        policy: policyDecision,
        mechanism,
        action: proposedRecovery?.action || null,
        status: 'awaiting_approval',
        available,
      });
    }

    const beforeIds = new Set(attemptHistory.map(attempt => attempt.attemptId));
    const startedAt = now();
    let mechanismResult = null;
    let dispatchError = null;
    try {
      mechanismResult = await capability.execute({
        ...input,
        appId,
        ownerId,
        phase,
        failure: clone(failure),
        proposedRecovery: clone(proposedRecovery),
        policyDecision: clone(policyDecision),
        attemptHistory: clone(attemptHistory),
      });
    } catch (error) {
      dispatchError = error;
      mechanismResult = { status: 'failed', error: error.message };
    }

    const failureId = failure.failureFingerprint || failureFingerprint({ ...failure, phase });
    let attempt = null;
    if (capability.recordsAttempts) {
      const attempts = repository.listRecoveryAttempts(appId, ownerId);
      attempt = findMechanismAttempt({
        beforeIds,
        attempts,
        mechanism,
        failureId,
        result: mechanismResult,
      });
    } else {
      const sameFailureAttempts = attemptHistory.filter(candidate => candidate.failureFingerprint === failureId);
      const parentAttemptId = input.parentAttemptId
        || sameFailureAttempts.at(-1)?.attemptId
        || null;
      attempt = repository.addRecoveryAttempt(appId, ownerId, {
        attemptId: mechanismResult?.attemptId || crypto.randomUUID(),
        caseId: input.caseId || failure.caseId || null,
        stepId: failure.stepId || null,
        phase,
        mechanism,
        startedAt,
        completedAt: now(),
        observation: failure.observation || null,
        classification: failure.classification || null,
        decision: failure.classification?.decision || policyDecision.outcome,
        action: mechanismResult?.action || proposedRecovery?.action || null,
        result: attemptResult(mechanismResult, dispatchError),
        evidence: mechanismResult?.evidence || null,
        parentAttemptId,
      });
    }

    return coordinatorResult({
      policy: policyDecision,
      mechanism,
      action: mechanismResult?.action || proposedRecovery?.action || null,
      executed: true,
      result: mechanismResult,
      attempt,
      status: resultStatus(mechanismResult, dispatchError),
      available,
    });
  }

  return { coordinateRecovery };
}
