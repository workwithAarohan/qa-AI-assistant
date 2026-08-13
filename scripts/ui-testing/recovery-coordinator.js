import crypto from 'crypto';
import {
  RECOVERY_POLICY_OUTCOME,
  decideRecoveryPolicy,
} from './recovery-policy.js';
import { failureFingerprint } from './recovery-attempt-ledger.js';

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

function normalizeMechanismDescriptor(name, descriptor = {}) {
  if (typeof descriptor.dispatch !== 'function') {
    throw new Error(`Recovery mechanism "${name}" requires a dispatch function.`);
  }
  const phases = Array.isArray(descriptor.phases)
    ? descriptor.phases.map(String)
    : [];
  const decisions = Array.isArray(descriptor.decisions)
    ? descriptor.decisions.map(String)
    : [];
  return {
    name,
    dispatch: descriptor.dispatch,
    phases: new Set(phases),
    decisions: new Set(decisions),
    recordsAttempts: descriptor.recordsAttempts === true,
    requiresApproval: descriptor.requiresApproval === true,
    isAvailable: typeof descriptor.isAvailable === 'function'
      ? descriptor.isAvailable
      : () => true,
  };
}

function normalizeRegistry(mechanisms) {
  return new Map(Object.entries(mechanisms || {}).map(([name, descriptor]) => [
    name,
    normalizeMechanismDescriptor(name, descriptor),
  ]));
}

function mechanismIsAvailable(descriptor, phase, input) {
  if (!descriptor) return false;
  if (descriptor.phases.size && !descriptor.phases.has(phase)) return false;
  return descriptor.isAvailable(input) !== false;
}

function availableMechanisms(registry, phase, requested, input) {
  const requestedNames = Array.isArray(requested)
    ? new Set(requested.map(item => String(item?.mechanism || item || '')).filter(Boolean))
    : null;
  return [...registry.values()]
    .filter(descriptor => !requestedNames || requestedNames.has(descriptor.name))
    .filter(descriptor => mechanismIsAvailable(descriptor, phase, input))
    .map(descriptor => descriptor.name);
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
  mechanisms = {},
} = {}) {
  if (!repository
    || typeof repository.listRecoveryAttempts !== 'function'
    || typeof repository.addRecoveryAttempt !== 'function') {
    throw new Error('Recovery Coordinator requires an Attempt Ledger repository.');
  }
  if (typeof policy !== 'function') throw new Error('Recovery Coordinator requires a recovery policy.');
  const registry = normalizeRegistry(mechanisms);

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
    const available = availableMechanisms(
      registry,
      phase,
      input.availableRecoveryMechanisms,
      input,
    );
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

    const descriptor = mechanism ? registry.get(mechanism) : null;
    if (!descriptor || !available.includes(mechanism)) {
      return coordinatorResult({
        policy: policyDecision,
        mechanism,
        action: proposedRecovery?.action || null,
        status: 'mechanism_unavailable',
        available,
      });
    }
    if (descriptor.decisions.size && !descriptor.decisions.has(policyDecision.outcome)) {
      return coordinatorResult({
        policy: policyDecision,
        mechanism,
        action: proposedRecovery?.action || null,
        status: 'mechanism_boundary',
        available,
      });
    }
    if (descriptor.requiresApproval && input.context?.approved !== true) {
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
      mechanismResult = await descriptor.dispatch({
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
    if (descriptor.recordsAttempts) {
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

function preflightResult(state) {
  const status = String(state?.preflight?.status || '').toLowerCase();
  if (status === 'passed') return { status: 'success' };
  if (['blocked', 'needs_review'].includes(status)) {
    return {
      status: 'failed',
      error: state.preflight.blockedIssue?.error || null,
    };
  }
  return { status: status || 'pending' };
}

export function createPreflightRecoveryMechanisms({ preflightService } = {}) {
  if (!preflightService
    || typeof preflightService.retry !== 'function'
    || typeof preflightService.retryCase !== 'function'
    || typeof preflightService.waitForIdle !== 'function') {
    throw new Error('Preflight recovery mechanisms require the existing preflight service.');
  }
  return {
    preflight_retry: {
      phases: ['preflight'],
      decisions: [RECOVERY_POLICY_OUTCOME.RETRY],
      recordsAttempts: true,
      async dispatch({ appId, ownerId, context = {} }) {
        preflightService.retry(appId, ownerId, context.commandInput || {}, context.runtime || {});
        return preflightResult(await preflightService.waitForIdle(appId, ownerId));
      },
    },
    targeted_auto_fix: {
      phases: ['preflight'],
      decisions: [RECOVERY_POLICY_OUTCOME.REPAIR],
      recordsAttempts: true,
      async dispatch({ appId, ownerId, context = {} }) {
        preflightService.retryCase(appId, ownerId, context.commandInput || {}, context.runtime || {});
        return preflightResult(await preflightService.waitForIdle(appId, ownerId));
      },
    },
  };
}
