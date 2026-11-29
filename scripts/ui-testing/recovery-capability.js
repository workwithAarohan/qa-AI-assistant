import { RECOVERY_POLICY_OUTCOME } from './recovery-policy.js';

export const RECOVERY_CAPABILITY_SCHEMA_VERSION = 1;

function normalizedTokens(values) {
  return Object.freeze((Array.isArray(values) ? values : []).map(String));
}

function approvalResolver(value) {
  if (typeof value === 'function') return value;
  return () => value === true;
}

export function createRecoveryCapability({
  id,
  phases = [],
  decisions = [],
  recordsAttempts = false,
  requiresApproval = false,
  canHandle = () => true,
  execute,
} = {}) {
  const capabilityId = String(id || '').trim();
  if (!capabilityId) throw new Error('Recovery capability requires an ID.');
  if (typeof canHandle !== 'function') {
    throw new Error(`Recovery capability "${capabilityId}" requires a canHandle function.`);
  }
  if (typeof execute !== 'function') {
    throw new Error(`Recovery capability "${capabilityId}" requires an execute function.`);
  }
  const supportedPhases = normalizedTokens(phases);
  const supportedDecisions = normalizedTokens(decisions);
  const approvalRequired = approvalResolver(requiresApproval);

  return Object.freeze({
    schemaVersion: RECOVERY_CAPABILITY_SCHEMA_VERSION,
    id: capabilityId,
    phases: supportedPhases,
    decisions: supportedDecisions,
    recordsAttempts: recordsAttempts === true,
    canHandle(context = {}) {
      const phase = String(context.phase || context.failure?.phase || '').trim();
      if (supportedPhases.length && !supportedPhases.includes(phase)) return false;
      return canHandle(context) !== false;
    },
    requiresApproval(context = {}) {
      return approvalRequired(context) === true;
    },
    execute(context = {}) {
      return execute(context);
    },
  });
}

function isCapability(value) {
  return value
    && typeof value.id === 'string'
    && typeof value.canHandle === 'function'
    && typeof value.requiresApproval === 'function'
    && typeof value.execute === 'function';
}

function capabilityFromLegacyDescriptor(id, descriptor = {}) {
  return createRecoveryCapability({
    id,
    phases: descriptor.phases,
    decisions: descriptor.decisions,
    recordsAttempts: descriptor.recordsAttempts,
    requiresApproval: descriptor.requiresApproval,
    canHandle: typeof descriptor.isAvailable === 'function'
      ? context => descriptor.isAvailable(context)
      : () => true,
    execute: descriptor.dispatch,
  });
}

function normalizedCapabilities(capabilities) {
  const entries = Array.isArray(capabilities)
    ? capabilities.map(capability => [capability?.id, capability])
    : Object.entries(capabilities || {});
  return entries.map(([id, value]) => {
    const capability = isCapability(value)
      ? value
      : capabilityFromLegacyDescriptor(id, value);
    if (capability.id !== String(id || capability.id)) {
      throw new Error(`Recovery capability key "${id}" does not match ID "${capability.id}".`);
    }
    return capability;
  });
}

function requestedIds(requested) {
  if (!Array.isArray(requested)) return null;
  return new Set(requested.map(item => String(item?.mechanism || item || '').trim()).filter(Boolean));
}

export function createRecoveryCapabilityRegistry({ capabilities = [] } = {}) {
  const entries = normalizedCapabilities(capabilities);
  const byId = new Map();
  for (const capability of entries) {
    if (byId.has(capability.id)) {
      throw new Error(`Recovery capability "${capability.id}" is already registered.`);
    }
    byId.set(capability.id, capability);
  }

  return Object.freeze({
    list() {
      return [...byId.values()];
    },
    get(id) {
      return byId.get(String(id || '')) || null;
    },
    resolve(id, context = {}) {
      const capability = byId.get(String(id || '')) || null;
      return capability?.canHandle(context) ? capability : null;
    },
    available(context = {}, requested = null) {
      const allowed = requestedIds(requested);
      return [...byId.values()].filter(capability =>
        (!allowed || allowed.has(capability.id)) && capability.canHandle(context)
      );
    },
  });
}

export function createPreflightExecutionRecoveryCapabilities() {
  return [
    createRecoveryCapability({
      id: 'preflight_retry',
      phases: ['preflight'],
      decisions: [RECOVERY_POLICY_OUTCOME.RETRY],
      recordsAttempts: true,
      canHandle: input => typeof input.context?.runNetworkRetry === 'function',
      execute: input => input.context.runNetworkRetry(),
    }),
    createRecoveryCapability({
      id: 'automation_repair',
      phases: ['preflight'],
      decisions: [RECOVERY_POLICY_OUTCOME.REPAIR],
      recordsAttempts: true,
      canHandle: input => typeof input.context?.runAutomationRepair === 'function',
      execute: input => input.context.runAutomationRepair(),
    }),
    createRecoveryCapability({
      id: 'targeted_auto_fix',
      phases: ['preflight'],
      decisions: [RECOVERY_POLICY_OUTCOME.REPAIR],
      recordsAttempts: true,
      canHandle: input => (input.context?.automatic === true || input.context?.userRequested === true)
        && typeof input.context?.runTargetedAutoFix === 'function',
      execute: input => input.context.runTargetedAutoFix(),
    }),
  ];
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
  const capabilities = [
    createRecoveryCapability({
      id: 'preflight_retry',
      phases: ['preflight'],
      decisions: [RECOVERY_POLICY_OUTCOME.RETRY],
      recordsAttempts: true,
      execute: async ({ appId, ownerId, context = {} }) => {
        preflightService.retry(appId, ownerId, context.commandInput || {}, context.runtime || {});
        return preflightResult(await preflightService.waitForIdle(appId, ownerId));
      },
    }),
    createRecoveryCapability({
      id: 'targeted_auto_fix',
      phases: ['preflight'],
      decisions: [RECOVERY_POLICY_OUTCOME.REPAIR],
      recordsAttempts: true,
      execute: async ({ appId, ownerId, context = {} }) => {
        preflightService.retryCase(appId, ownerId, context.commandInput || {}, {
          ...(context.runtime || {}),
          coordinatorDispatch: true,
        });
        return preflightResult(await preflightService.waitForIdle(appId, ownerId));
      },
    }),
  ];
  return Object.fromEntries(capabilities.map(capability => [capability.id, capability]));
}
