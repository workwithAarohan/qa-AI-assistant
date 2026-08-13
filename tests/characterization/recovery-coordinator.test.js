import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  createPreflightRecoveryMechanisms,
  createRecoveryCoordinator,
} from '../../scripts/ui-testing/recovery-coordinator.js';
import {
  RECOVERY_BUDGETS,
  RECOVERY_POLICY_OUTCOME,
} from '../../scripts/ui-testing/recovery-policy.js';
import {
  failureFingerprint,
  recoveryActionFingerprint,
} from '../../scripts/ui-testing/recovery-attempt-ledger.js';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';

const APP_ID = 'testapp';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-recovery-coordinator-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repository = createUiTestRepository({ root });
  const intake = repository.createIntake(APP_ID);
  return { repository, ownerId: intake.id };
}

function automationFailure(selector = '#selector-a', overrides = {}) {
  return {
    phase: 'preflight',
    caseId: 'case-1',
    stepId: '1',
    observation: {
      error: `Element ${selector} was not found after 10000ms`,
      failedStep: { action: 'click', selector },
      failedIndex: 1,
    },
    classification: { type: 'AUTOMATION', decision: 'HEAL', confidence: 'high' },
    ...overrides,
  };
}

function networkFailure() {
  return automationFailure('/team', {
    observation: {
      error: 'net::ERR_CONNECTION_REFUSED',
      failedStep: { action: 'navigate', value: '/team' },
      failedIndex: 0,
    },
    classification: { type: 'NETWORK', decision: 'RETRY', confidence: 'high' },
  });
}

function repair(originalSelector = '#selector-a', repairedSelector = '#selector-b', mechanism = 'automation_repair') {
  return {
    mechanism,
    action: {
      type: mechanism,
      originalStep: { action: 'click', selector: originalSelector },
      repairedStep: { action: 'click', selector: repairedSelector },
      diff: { selector: { from: originalSelector, to: repairedSelector } },
    },
  };
}

function retryAction() {
  return {
    mechanism: 'preflight_retry',
    action: { type: 'retry_preflight' },
  };
}

function mechanism(decision, dispatch, options = {}) {
  return {
    phases: options.phases || ['preflight'],
    decisions: [decision],
    recordsAttempts: options.recordsAttempts === true,
    requiresApproval: options.requiresApproval === true,
    dispatch,
  };
}

function coordinate(coordinator, ownerId, failure, proposedRecovery, overrides = {}) {
  return coordinator.coordinateRecovery({
    appId: APP_ID,
    ownerId,
    phase: failure.phase,
    caseId: failure.caseId,
    failure,
    proposedRecovery,
    availableRecoveryMechanisms: [proposedRecovery.mechanism],
    ...overrides,
  });
}

test('coordinator loads ledger history and calls the recovery policy', async t => {
  const { repository, ownerId } = fixture(t);
  const failure = automationFailure();
  const proposedRecovery = repair();
  repository.addRecoveryAttempt(APP_ID, ownerId, {
    attemptId: 'existing-attempt',
    caseId: failure.caseId,
    stepId: failure.stepId,
    phase: failure.phase,
    mechanism: 'automation_repair',
    observation: failure.observation,
    classification: failure.classification,
    action: repair('#old', '#older').action,
    result: { status: 'failed' },
  });
  let policyInput = null;
  const coordinator = createRecoveryCoordinator({
    repository,
    policy: input => {
      policyInput = input;
      return { outcome: RECOVERY_POLICY_OUTCOME.NO_ACTION, reason: 'test' };
    },
    mechanisms: {
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => ({ status: 'success' })),
    },
  });

  const result = await coordinate(coordinator, ownerId, failure, proposedRecovery);

  assert.equal(policyInput.attemptHistory.length, 1);
  assert.equal(policyInput.attemptHistory[0].attemptId, 'existing-attempt');
  assert.deepEqual(policyInput.availableRecoveryMechanisms, ['automation_repair']);
  assert.equal(result.status, 'no_action');
});

test('coordinator dispatches exactly one selected mechanism', async t => {
  const { repository, ownerId } = fixture(t);
  let dispatches = 0;
  const coordinator = createRecoveryCoordinator({
    repository,
    policy: () => ({ outcome: RECOVERY_POLICY_OUTCOME.REPAIR }),
    mechanisms: {
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
        dispatches += 1;
        return { status: 'success' };
      }),
    },
  });

  const result = await coordinate(coordinator, ownerId, automationFailure(), repair());

  assert.equal(dispatches, 1);
  assert.equal(result.executed, true);
  assert.equal(result.status, 'recovered');
  assert.equal(repository.listRecoveryAttempts(APP_ID, ownerId).length, 1);
});

test('RETRY dispatches the network retry mechanism', async t => {
  const { repository, ownerId } = fixture(t);
  const calls = [];
  const coordinator = createRecoveryCoordinator({
    repository,
    mechanisms: {
      preflight_retry: mechanism(RECOVERY_POLICY_OUTCOME.RETRY, async () => {
        calls.push('preflight_retry');
        return { status: 'success' };
      }),
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
        calls.push('automation_repair');
        return { status: 'success' };
      }),
    },
  });

  const result = await coordinate(coordinator, ownerId, networkFailure(), retryAction(), {
    availableRecoveryMechanisms: ['preflight_retry', 'automation_repair'],
  });

  assert.equal(result.decision, RECOVERY_POLICY_OUTCOME.RETRY);
  assert.deepEqual(calls, ['preflight_retry']);
});

test('REPAIR dispatches the automation repair mechanism', async t => {
  const { repository, ownerId } = fixture(t);
  const calls = [];
  const coordinator = createRecoveryCoordinator({
    repository,
    mechanisms: {
      preflight_retry: mechanism(RECOVERY_POLICY_OUTCOME.RETRY, async () => calls.push('retry')),
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
        calls.push('repair');
        return { status: 'success' };
      }),
    },
  });

  const result = await coordinate(coordinator, ownerId, automationFailure(), repair(), {
    availableRecoveryMechanisms: ['preflight_retry', 'automation_repair'],
  });

  assert.equal(result.decision, RECOVERY_POLICY_OUTCOME.REPAIR);
  assert.deepEqual(calls, ['repair']);
});

test('REINSPECT dispatches only when its mechanism is available', async t => {
  const { repository, ownerId } = fixture(t);
  let dispatches = 0;
  const proposedRecovery = {
    mechanism: 'browser_reinspection',
    action: { type: 'browser_reinspection', strategy: 'capture_live_dom' },
  };
  const coordinator = createRecoveryCoordinator({
    repository,
    policy: () => ({ outcome: 'REINSPECT' }),
    mechanisms: {
      browser_reinspection: mechanism('REINSPECT', async () => {
        dispatches += 1;
        return { status: 'success' };
      }),
    },
  });

  const unavailable = await coordinate(coordinator, ownerId, automationFailure(), proposedRecovery, {
    availableRecoveryMechanisms: [],
  });
  const available = await coordinate(coordinator, ownerId, automationFailure(), proposedRecovery);

  assert.equal(unavailable.executed, false);
  assert.equal(unavailable.status, 'mechanism_unavailable');
  assert.equal(available.executed, true);
  assert.equal(dispatches, 1);
});

for (const [outcome, status] of [
  [RECOVERY_POLICY_OUTCOME.STOP_REDUNDANT, 'stopped_redundant'],
  [RECOVERY_POLICY_OUTCOME.STOP_EXHAUSTED, 'stopped_exhausted'],
  [RECOVERY_POLICY_OUTCOME.ESCALATE, 'escalated'],
  [RECOVERY_POLICY_OUTCOME.NO_ACTION, 'no_action'],
]) {
  test(`${outcome} returns without dispatch`, async t => {
    const { repository, ownerId } = fixture(t);
    let dispatches = 0;
    const coordinator = createRecoveryCoordinator({
      repository,
      policy: () => ({ outcome }),
      mechanisms: {
        automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
          dispatches += 1;
        }),
      },
    });

    const result = await coordinate(coordinator, ownerId, automationFailure(), repair());

    assert.equal(result.executed, false);
    assert.equal(result.status, status);
    assert.equal(dispatches, 0);
    assert.equal(repository.listRecoveryAttempts(APP_ID, ownerId).length, 0);
  });
}

test('coordinator passes existing local budgets to policy and respects exhaustion', async t => {
  const { repository, ownerId } = fixture(t);
  let dispatches = 0;
  const coordinator = createRecoveryCoordinator({
    repository,
    mechanisms: {
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
        dispatches += 1;
      }),
    },
  });

  const result = await coordinate(coordinator, ownerId, automationFailure(), repair(), {
    budget: {
      usedAttempts: RECOVERY_BUDGETS.preflight.automationRepairs,
      maxAttempts: RECOVERY_BUDGETS.preflight.automationRepairs,
    },
  });

  assert.equal(result.decision, RECOVERY_POLICY_OUTCOME.STOP_EXHAUSTED);
  assert.equal(dispatches, 0);
});

test('mechanism-owned ledger recording is not duplicated by the coordinator', async t => {
  const { repository, ownerId } = fixture(t);
  const failure = automationFailure();
  const proposedRecovery = repair();
  const coordinator = createRecoveryCoordinator({
    repository,
    policy: () => ({ outcome: RECOVERY_POLICY_OUTCOME.REPAIR }),
    mechanisms: {
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
        repository.addRecoveryAttempt(APP_ID, ownerId, {
          attemptId: 'mechanism-attempt',
          caseId: failure.caseId,
          stepId: failure.stepId,
          phase: failure.phase,
          mechanism: proposedRecovery.mechanism,
          observation: failure.observation,
          classification: failure.classification,
          action: proposedRecovery.action,
          result: { status: 'success' },
        });
        return { status: 'success', attemptId: 'mechanism-attempt' };
      }, { recordsAttempts: true }),
    },
  });

  const result = await coordinate(coordinator, ownerId, failure, proposedRecovery);

  assert.equal(result.attemptId, 'mechanism-attempt');
  assert.equal(repository.listRecoveryAttempts(APP_ID, ownerId).length, 1);
});

test('an existing mechanism keeps its internal retries inside one coordinator dispatch', async t => {
  const { repository, ownerId } = fixture(t);
  let coordinatorDispatches = 0;
  let internalAttempts = 0;
  const coordinator = createRecoveryCoordinator({
    repository,
    policy: () => ({ outcome: RECOVERY_POLICY_OUTCOME.REPAIR }),
    mechanisms: {
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
        coordinatorDispatches += 1;
        for (let attempt = 0; attempt < RECOVERY_BUDGETS.preflight.automationRepairs; attempt += 1) {
          internalAttempts += 1;
        }
        return { status: 'failed', error: 'Repair exhausted.' };
      }),
    },
  });

  const result = await coordinate(coordinator, ownerId, automationFailure(), repair());

  assert.equal(coordinatorDispatches, 1);
  assert.equal(internalAttempts, 3);
  assert.equal(result.status, 'recovery_failed');
  assert.equal(repository.listRecoveryAttempts(APP_ID, ownerId).length, 1);
});

test('a second call reads the first failed attempt and stops the redundant action', async t => {
  const { repository, ownerId } = fixture(t);
  let dispatches = 0;
  const coordinator = createRecoveryCoordinator({
    repository,
    mechanisms: {
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
        dispatches += 1;
        return { status: 'failed', error: 'Selector B also failed.' };
      }),
    },
  });
  const failure = automationFailure();
  const proposedRecovery = repair();

  const first = await coordinate(coordinator, ownerId, failure, proposedRecovery);
  const second = await coordinate(coordinator, ownerId, failure, proposedRecovery);

  assert.equal(first.executed, true);
  assert.equal(second.decision, RECOVERY_POLICY_OUTCOME.STOP_REDUNDANT);
  assert.equal(second.executed, false);
  assert.equal(dispatches, 1);
});

test('a new failure fingerprint can dispatch a new recovery action', async t => {
  const { repository, ownerId } = fixture(t);
  let dispatches = 0;
  const coordinator = createRecoveryCoordinator({
    repository,
    mechanisms: {
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
        dispatches += 1;
        return { status: 'failed' };
      }),
    },
  });

  await coordinate(coordinator, ownerId, automationFailure('#selector-a'), repair('#selector-a', '#selector-b'));
  const next = await coordinate(
    coordinator,
    ownerId,
    automationFailure('#selector-c'),
    repair('#selector-c', '#selector-d'),
  );

  assert.equal(next.decision, RECOVERY_POLICY_OUTCOME.REPAIR);
  assert.equal(next.executed, true);
  assert.equal(dispatches, 2);
});

test('application defects escalate without invoking test repair', async t => {
  const { repository, ownerId } = fixture(t);
  let dispatches = 0;
  const coordinator = createRecoveryCoordinator({
    repository,
    mechanisms: {
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
        dispatches += 1;
      }),
    },
  });
  const failure = automationFailure('#invite-error', {
    classification: { type: 'ASSERTION', decision: 'BUG_REPORT', confidence: 'high' },
  });

  const result = await coordinate(coordinator, ownerId, failure, repair('#invite-error', '#invite-success'));

  assert.equal(result.status, 'escalated');
  assert.equal(dispatches, 0);
});

test('ambiguous failures escalate without arbitrary repair', async t => {
  const { repository, ownerId } = fixture(t);
  let dispatches = 0;
  const coordinator = createRecoveryCoordinator({
    repository,
    mechanisms: {
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
        dispatches += 1;
      }),
    },
  });
  const failure = automationFailure('#unknown', {
    classification: { type: 'UNKNOWN', decision: 'ASK', confidence: 'low' },
  });

  const result = await coordinate(coordinator, ownerId, failure, repair('#unknown', '#guess'));

  assert.equal(result.status, 'escalated');
  assert.equal(dispatches, 0);
});

test('runtime HEAL retains explicit approval before dispatch', async t => {
  const { repository, ownerId } = fixture(t);
  let dispatches = 0;
  const proposedRecovery = repair('#selector-a', '#selector-b', 'runtime_heal');
  const coordinator = createRecoveryCoordinator({
    repository,
    mechanisms: {
      runtime_heal: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => {
        dispatches += 1;
        return { status: 'success' };
      }, { phases: ['runtime'], requiresApproval: true }),
    },
  });
  const failure = automationFailure('#selector-a', { phase: 'runtime' });

  const waiting = await coordinate(coordinator, ownerId, failure, proposedRecovery);
  const approved = await coordinate(coordinator, ownerId, failure, proposedRecovery, {
    context: { approved: true },
  });

  assert.equal(waiting.status, 'awaiting_approval');
  assert.equal(waiting.executed, false);
  assert.equal(approved.executed, true);
  assert.equal(dispatches, 1);
});

test('coordinator source contains no direct LLM integration', () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), 'scripts', 'ui-testing', 'recovery-coordinator.js'),
    'utf8',
  );

  assert.doesNotMatch(source, /from\s+['"].*(?:llm|agent)['"]/i);
  assert.doesNotMatch(source, /\b(?:generate|fixSteps)\s*\(/);
});

test('coordinator is deterministic for the same terminal inputs and ledger state', async t => {
  const { repository, ownerId } = fixture(t);
  const coordinator = createRecoveryCoordinator({
    repository,
    mechanisms: {
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => ({ status: 'success' })),
    },
  });
  const input = {
    budget: { usedAttempts: 3, maxAttempts: 3 },
  };

  const first = await coordinate(coordinator, ownerId, automationFailure(), repair(), input);
  const second = await coordinate(coordinator, ownerId, automationFailure(), repair(), input);

  assert.deepEqual(first, second);
  assert.equal(first.status, 'stopped_exhausted');
});

test('preflight adapters invoke existing services once and preserve their ledger ownership', async t => {
  const { repository, ownerId } = fixture(t);
  let retryCalls = 0;
  let retryCaseCalls = 0;
  let waitCalls = 0;
  const preflightService = {
    retry() { retryCalls += 1; },
    retryCase() { retryCaseCalls += 1; },
    async waitForIdle() {
      waitCalls += 1;
      return { preflight: { status: 'passed' } };
    },
  };
  const mechanisms = createPreflightRecoveryMechanisms({ preflightService });
  const retryCoordinator = createRecoveryCoordinator({
    repository,
    policy: () => ({ outcome: RECOVERY_POLICY_OUTCOME.RETRY }),
    mechanisms,
  });
  const repairCoordinator = createRecoveryCoordinator({
    repository,
    policy: () => ({ outcome: RECOVERY_POLICY_OUTCOME.REPAIR }),
    mechanisms,
  });

  await coordinate(retryCoordinator, ownerId, networkFailure(), retryAction());
  await coordinate(
    repairCoordinator,
    ownerId,
    automationFailure(),
    { mechanism: 'targeted_auto_fix', action: { type: 'targeted_auto_fix' } },
  );

  assert.equal(retryCalls, 1);
  assert.equal(retryCaseCalls, 1);
  assert.equal(waitCalls, 2);
  assert.equal(repository.listRecoveryAttempts(APP_ID, ownerId).length, 0);
});

test('coordinator does not alter the nine-to-three candidate projection', async t => {
  const { repository, ownerId } = fixture(t);
  const caseState = {
    counts: {
      proposed: 9,
      selected: 9,
      compiled: 9,
      preflightPassed: 3,
      preflightFailed: 6,
      issues: 6,
      knownDefect: 4,
      excluded: 2,
      finalIncluded: 3,
      runnable: 3,
    },
  };
  const snapshot = structuredClone(caseState);
  const coordinator = createRecoveryCoordinator({
    repository,
    policy: () => ({ outcome: RECOVERY_POLICY_OUTCOME.NO_ACTION }),
  });

  await coordinate(coordinator, ownerId, automationFailure(), repair(), { caseState });

  assert.deepEqual(caseState, snapshot);
});

test('coordinator uses canonical Phase 4B fingerprints for policy and ledger identity', async t => {
  const { repository, ownerId } = fixture(t);
  const failure = automationFailure();
  const proposedRecovery = repair();
  const coordinator = createRecoveryCoordinator({
    repository,
    mechanisms: {
      automation_repair: mechanism(RECOVERY_POLICY_OUTCOME.REPAIR, async () => ({ status: 'failed' })),
    },
  });

  const result = await coordinate(coordinator, ownerId, failure, proposedRecovery);
  const attempt = repository.listRecoveryAttempts(APP_ID, ownerId)[0];

  assert.equal(attempt.attemptId, result.attemptId);
  assert.equal(attempt.failureFingerprint, failureFingerprint(failure));
  assert.equal(attempt.actionFingerprint, recoveryActionFingerprint(proposedRecovery));
});
