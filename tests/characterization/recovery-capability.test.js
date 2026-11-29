import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  RECOVERY_CAPABILITY_SCHEMA_VERSION,
  createPreflightExecutionRecoveryCapabilities,
  createRecoveryCapability,
  createRecoveryCapabilityRegistry,
} from '../../scripts/ui-testing/recovery-capability.js';
import { createRecoveryCoordinator } from '../../scripts/ui-testing/recovery-coordinator.js';
import {
  RECOVERY_BUDGETS,
  RECOVERY_POLICY_OUTCOME,
} from '../../scripts/ui-testing/recovery-policy.js';
import { createUiTestRepository, projectCandidateCaseState } from '../../scripts/ui-testing/repository.js';

const APP_ID = 'testapp';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-recovery-capability-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repository = createUiTestRepository({ root });
  const intake = repository.createIntake(APP_ID);
  return { repository, ownerId: intake.id };
}

function failure({ type = 'AUTOMATION', decision = 'HEAL' } = {}) {
  return {
    phase: 'preflight',
    caseId: 'case-1',
    stepId: '1',
    observation: {
      error: type === 'NETWORK' ? 'net::ERR_CONNECTION_REFUSED' : 'Selector #old was not found',
      failedStep: type === 'NETWORK'
        ? { action: 'navigate', value: '/team' }
        : { action: 'click', selector: '#old' },
      failedIndex: 1,
    },
    classification: { type, decision, confidence: 'high' },
  };
}

function recovery(mechanism = 'automation_repair') {
  return {
    mechanism,
    action: mechanism === 'preflight_retry'
      ? { type: 'retry_preflight' }
      : { type: mechanism, originalStep: { action: 'click', selector: '#old' } },
  };
}

test('recovery capability exposes the minimal immutable execution contract', async () => {
  const input = { phase: 'preflight', evidence: { id: 'evidence-1' } };
  const snapshot = structuredClone(input);
  const capability = createRecoveryCapability({
    id: 'fixture_recovery',
    phases: ['preflight'],
    decisions: ['REPAIR'],
    recordsAttempts: true,
    canHandle: context => context.evidence?.id === 'evidence-1',
    execute: async context => ({ status: 'success', evidence: context.evidence }),
  });

  assert.equal(capability.schemaVersion, RECOVERY_CAPABILITY_SCHEMA_VERSION);
  assert.equal(capability.id, 'fixture_recovery');
  assert.deepEqual(capability.phases, ['preflight']);
  assert.deepEqual(capability.decisions, ['REPAIR']);
  assert.equal(capability.recordsAttempts, true);
  assert.equal(capability.canHandle(input), true);
  assert.equal(capability.requiresApproval(input), false);
  assert.deepEqual(await capability.execute(input), {
    status: 'success',
    evidence: { id: 'evidence-1' },
  });
  assert.equal(Object.isFrozen(capability), true);
  assert.equal(Object.isFrozen(capability.phases), true);
  assert.equal(Object.isFrozen(capability.decisions), true);
  assert.deepEqual(input, snapshot);
});

test('preflight registry discovers the three current capabilities within their real context boundaries', () => {
  const registry = createRecoveryCapabilityRegistry({
    capabilities: createPreflightExecutionRecoveryCapabilities(),
  });
  assert.deepEqual(registry.list().map(capability => capability.id), [
    'preflight_retry',
    'automation_repair',
    'targeted_auto_fix',
  ]);

  const network = registry.available({
    phase: 'preflight',
    context: { runNetworkRetry() {} },
  });
  const repair = registry.available({
    phase: 'preflight',
    context: { runAutomationRepair() {} },
  });
  const targeted = registry.available({
    phase: 'preflight',
    context: { userRequested: true, runTargetedAutoFix() {} },
  });

  assert.deepEqual(network.map(capability => capability.id), ['preflight_retry']);
  assert.deepEqual(repair.map(capability => capability.id), ['automation_repair']);
  assert.deepEqual(targeted.map(capability => capability.id), ['targeted_auto_fix']);
  assert.equal(registry.resolve('preflight_retry', { phase: 'runtime', context: { runNetworkRetry() {} } }), null);
  assert.equal(registry.resolve('targeted_auto_fix', {
    phase: 'preflight',
    context: { runTargetedAutoFix() {} },
  }), null);
  assert.deepEqual(registry.available({ phase: 'preflight', context: {} }), []);
});

test('capability metadata preserves approval and attempt ownership without duplicating budgets', () => {
  const current = createPreflightExecutionRecoveryCapabilities();
  for (const capability of current) {
    assert.equal(capability.recordsAttempts, true, capability.id);
    assert.equal(capability.requiresApproval({ phase: 'preflight' }), false, capability.id);
    assert.equal('getBudget' in capability, false, capability.id);
    assert.equal('budget' in capability, false, capability.id);
  }
  const approvalCapability = createRecoveryCapability({
    id: 'approval_fixture',
    phases: ['runtime'],
    decisions: ['REPAIR'],
    requiresApproval: context => context.context?.approved !== true,
    execute: async () => ({ status: 'success' }),
  });
  assert.equal(approvalCapability.requiresApproval({ context: {} }), true);
  assert.equal(approvalCapability.requiresApproval({ context: { approved: true } }), false);
  assert.equal(RECOVERY_BUDGETS.preflight.networkRetries, 1);
  assert.equal(RECOVERY_BUDGETS.preflight.automationRepairs, 3);
  assert.equal(RECOVERY_BUDGETS.preflight.selectorCorrections, 3);
});

test('coordinator resolves and executes exactly one capability through the registry', async t => {
  const { repository, ownerId } = fixture(t);
  let availableCalls = 0;
  let resolveCalls = 0;
  let executions = 0;
  const capability = createRecoveryCapability({
    id: 'automation_repair',
    phases: ['preflight'],
    decisions: [RECOVERY_POLICY_OUTCOME.REPAIR],
    execute: async () => {
      executions += 1;
      return { status: 'success', evidence: { repaired: true } };
    },
  });
  const baseRegistry = createRecoveryCapabilityRegistry({ capabilities: [capability] });
  const capabilityRegistry = {
    available(...args) {
      availableCalls += 1;
      return baseRegistry.available(...args);
    },
    resolve(...args) {
      resolveCalls += 1;
      return baseRegistry.resolve(...args);
    },
  };
  const coordinator = createRecoveryCoordinator({
    repository,
    capabilityRegistry,
    policy: () => ({ outcome: RECOVERY_POLICY_OUTCOME.REPAIR }),
  });

  const result = await coordinator.coordinateRecovery({
    appId: APP_ID,
    ownerId,
    phase: 'preflight',
    caseId: 'case-1',
    failure: failure(),
    proposedRecovery: recovery(),
    availableRecoveryMechanisms: ['automation_repair'],
  });

  assert.equal(availableCalls, 1);
  assert.equal(resolveCalls, 1);
  assert.equal(executions, 1);
  assert.equal(result.status, 'recovered');
  assert.equal(result.mechanism, 'automation_repair');
  assert.equal(repository.listRecoveryAttempts(APP_ID, ownerId).length, 1);
});

test('capability-owned internal attempts remain one coordinator dispatch and one ledger owner', async t => {
  const { repository, ownerId } = fixture(t);
  let capabilityDispatches = 0;
  let internalAttempts = 0;
  const sourceFailure = failure();
  const sourceRecovery = recovery();
  const capability = createRecoveryCapability({
    id: 'automation_repair',
    phases: ['preflight'],
    decisions: [RECOVERY_POLICY_OUTCOME.REPAIR],
    recordsAttempts: true,
    execute: async () => {
      capabilityDispatches += 1;
      for (let index = 0; index < RECOVERY_BUDGETS.preflight.automationRepairs; index += 1) {
        internalAttempts += 1;
      }
      repository.addRecoveryAttempt(APP_ID, ownerId, {
        attemptId: 'owned-attempt',
        caseId: sourceFailure.caseId,
        stepId: sourceFailure.stepId,
        phase: sourceFailure.phase,
        mechanism: sourceRecovery.mechanism,
        observation: sourceFailure.observation,
        classification: sourceFailure.classification,
        action: sourceRecovery.action,
        result: { status: 'failed' },
      });
      return { status: 'failed', attemptId: 'owned-attempt' };
    },
  });
  const coordinator = createRecoveryCoordinator({
    repository,
    capabilities: [capability],
    policy: () => ({ outcome: RECOVERY_POLICY_OUTCOME.REPAIR }),
  });

  const result = await coordinator.coordinateRecovery({
    appId: APP_ID,
    ownerId,
    phase: 'preflight',
    failure: sourceFailure,
    proposedRecovery: sourceRecovery,
    availableRecoveryMechanisms: ['automation_repair'],
  });

  assert.equal(capabilityDispatches, 1);
  assert.equal(internalAttempts, RECOVERY_BUDGETS.preflight.automationRepairs);
  assert.equal(result.attemptId, 'owned-attempt');
  assert.equal(repository.listRecoveryAttempts(APP_ID, ownerId).length, 1);
});

test('capability extraction has no required LLM or concrete coordinator service dependency', () => {
  const capabilitySource = fs.readFileSync(
    path.join(process.cwd(), 'scripts', 'ui-testing', 'recovery-capability.js'),
    'utf8',
  );
  const coordinatorSource = fs.readFileSync(
    path.join(process.cwd(), 'scripts', 'ui-testing', 'recovery-coordinator.js'),
    'utf8',
  );

  assert.doesNotMatch(capabilitySource, /from\s+['"].*(?:llm|agent)['"]/i);
  assert.doesNotMatch(capabilitySource, /\bmodel\s*:/i);
  assert.doesNotMatch(coordinatorSource, /\.(?:retryCase|retry|repairPlan|executePlan)\s*\(/);
  assert.doesNotMatch(coordinatorSource, /\.dispatch\s*\(/);
  assert.match(coordinatorSource, /registry\.available/);
  assert.match(coordinatorSource, /capability\.execute/);
});

test('capability discovery and execution leave nine-to-three readiness unchanged', async t => {
  const { repository, ownerId } = fixture(t);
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
  const before = projectCandidateCaseState(records);
  const snapshot = structuredClone(records);
  const coordinator = createRecoveryCoordinator({
    repository,
    capabilities: createPreflightExecutionRecoveryCapabilities(),
    policy: () => ({ outcome: RECOVERY_POLICY_OUTCOME.NO_ACTION }),
  });

  await coordinator.coordinateRecovery({
    appId: APP_ID,
    ownerId,
    phase: 'preflight',
    failure: failure(),
    proposedRecovery: recovery(),
    availableRecoveryMechanisms: ['automation_repair'],
    context: { runAutomationRepair: async () => ({ status: 'success' }) },
    caseState: before,
  });

  assert.deepEqual(records, snapshot);
  assert.deepEqual(projectCandidateCaseState(records).counts, before.counts);
  assert.equal(before.counts.proposed, 9);
  assert.equal(before.counts.excluded, 2);
  assert.equal(before.counts.knownDefect, 4);
  assert.equal(before.counts.runnable, 3);
});
