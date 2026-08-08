import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TEST_DESIGN_GATES as GATE,
  TEST_DESIGN_NEXT_ACTIONS as ACTION,
  TEST_DESIGN_OUTCOMES as OUTCOME,
  TEST_DESIGN_PHASES as PHASE,
  TEST_DESIGN_STATUSES as STATUS,
  TEST_DESIGN_WAITING_FOR as WAITING,
  projectTestDesignLifecycle,
} from '../../scripts/ui-testing/test-design-lifecycle.js';

function intake(status, overrides = {}) {
  return {
    id: 'intake-1',
    status,
    analysis: { status: 'not_started', gaps: [] },
    reconnaissance: { status: 'not_started' },
    preflight: null,
    certification: null,
    ...overrides,
  };
}

function session(overrides = {}) {
  return {
    id: 'session-1',
    status: 'active',
    analysisStatus: 'ready',
    analysis: { status: 'ready', gaps: [] },
    draftCases: [{ id: 'case-1' }],
    planId: null,
    runIds: [],
    promotedDraftCaseIds: [],
    ...overrides,
  };
}

function assertLifecycle(actual, expected) {
  for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key);
}

test('projects an empty source as initial context collection', () => {
  assertLifecycle(projectTestDesignLifecycle(), {
    phase: PHASE.UNDERSTAND,
    status: STATUS.INITIAL,
    gate: GATE.NEEDS_CONTEXT,
    nextAction: ACTION.PROVIDE_CONTEXT,
  });
});

test('projects intake preparation and context collection', () => {
  const actual = projectTestDesignLifecycle({ intake: intake('collecting_context') });
  assertLifecycle(actual, {
    phase: PHASE.UNDERSTAND,
    status: STATUS.COLLECTING_CONTEXT,
    gate: GATE.NEEDS_CONTEXT,
    nextAction: ACTION.PROVIDE_CONTEXT,
  });
  assert.equal(actual.waitingFor, WAITING.USER);
});

test('projects live browser context analysis and exposes its recorded activity', () => {
  const actual = projectTestDesignLifecycle({
    intake: intake('analyzing', {
      analysis: { status: 'analyzing', analyzedAt: null },
      reconnaissance: {
        status: 'inspecting',
        inspectedAt: '2026-08-08T10:00:00.000Z',
        environmentStatus: 'checking',
        browserContextAvailable: false,
      },
    }),
  });
  assertLifecycle(actual, {
    phase: PHASE.UNDERSTAND,
    status: STATUS.SEARCHING_BROWSER_CONTEXT,
    gate: GATE.NONE,
    nextAction: ACTION.WAIT_FOR_BROWSER_CONTEXT,
  });
  assert.equal(actual.waitingFor, WAITING.SYSTEM);
  assert.deepEqual(actual.activities.map(item => item.type), ['REQUIREMENT_ANALYSIS', 'BROWSER_RECONNAISSANCE']);
  assert.equal(actual.activities[1].timestamp, '2026-08-08T10:00:00.000Z');
});

test('projects requirement gaps as a user decision gate', () => {
  assertLifecycle(projectTestDesignLifecycle({ intake: intake('awaiting_answers') }), {
    phase: PHASE.DECIDE,
    status: STATUS.REQUIREMENTS_NEED_INPUT,
    gate: GATE.NEEDS_REQUIREMENT_DECISION,
    nextAction: ACTION.RESOLVE_REQUIREMENT_GAPS,
  });
});

test('projects a ready proposal before detailed review', () => {
  assertLifecycle(projectTestDesignLifecycle({ intake: intake('waiting_for_confirmation') }), {
    phase: PHASE.DECIDE,
    status: STATUS.PROPOSAL_READY,
    gate: GATE.NEEDS_PROPOSAL_APPROVAL,
    nextAction: ACTION.REVIEW_TEST_CASES,
  });
});

test('projects a reviewed proposal awaiting explicit approval', () => {
  assertLifecycle(projectTestDesignLifecycle({ intake: intake('reviewing_cases') }), {
    phase: PHASE.DECIDE,
    status: STATUS.AWAITING_PROPOSAL_APPROVAL,
    gate: GATE.NEEDS_PROPOSAL_APPROVAL,
    nextAction: ACTION.APPROVE_TEST_CASES,
  });
});

test('projects active preflight validation', () => {
  const actual = projectTestDesignLifecycle({
    intake: intake('preflighting', {
      preflight: {
        id: 'preflight-1',
        status: 'running',
        completedCases: 2,
        totalCases: 5,
        activity: { phase: 'running', message: 'Running preflight 3 of 5.' },
        updatedAt: '2026-08-08T10:01:00.000Z',
      },
    }),
  });
  assertLifecycle(actual, {
    phase: PHASE.VALIDATE,
    status: STATUS.PREFLIGHT_RUNNING,
    gate: GATE.NONE,
    nextAction: ACTION.WAIT_FOR_VALIDATION,
  });
  assert.equal(actual.activities[0].type, 'PREFLIGHT');
  assert.deepEqual(actual.activities[0].details.activity, { phase: 'running', message: 'Running preflight 3 of 5.' });
});

test('projects validation that requires user review', () => {
  assertLifecycle(projectTestDesignLifecycle({
    intake: intake('preflight_blocked', {
      preflight: { id: 'preflight-1', status: 'needs_review', caseIssues: [{ caseId: 'case-1' }] },
    }),
  }), {
    phase: PHASE.VALIDATE,
    status: STATUS.VALIDATION_REQUIRES_REVIEW,
    gate: GATE.NEEDS_VALIDATION_REVIEW,
    nextAction: ACTION.REVIEW_VALIDATION,
  });
});

test('projects certification as system-owned validation work', () => {
  const actual = projectTestDesignLifecycle({
    intake: intake('certifying', {
      certification: {
        id: 'certification-1',
        status: 'final_sweep',
        cycle: 1,
        completedCases: 4,
        totalCases: 5,
        activity: { phase: 'final_sweep', message: 'Running final verification.' },
      },
    }),
  });
  assertLifecycle(actual, {
    phase: PHASE.VALIDATE,
    status: STATUS.CERTIFYING,
    gate: GATE.NONE,
    nextAction: ACTION.WAIT_FOR_CERTIFICATION,
  });
  assert.equal(actual.activities[0].type, 'CERTIFICATION');
});

test('projects active execution from a canonical session run', () => {
  assertLifecycle(projectTestDesignLifecycle({
    session: session({ planId: 'plan-1' }),
    plan: { id: 'plan-1', status: 'ready', preparationStatus: 'ready' },
    run: { id: 'run-1', status: 'running', startedAt: '2026-08-08T10:02:00.000Z' },
  }), {
    phase: PHASE.RUN,
    status: STATUS.EXECUTING,
    gate: GATE.NONE,
    nextAction: ACTION.NONE,
  });
});

test('projects a successful execution as ready for reuse', () => {
  const actual = projectTestDesignLifecycle({
    session: session({ planId: 'plan-1', runIds: ['run-1'] }),
    plan: { id: 'plan-1', status: 'completed', preparationStatus: 'ready' },
    run: { id: 'run-1', status: 'success', completedAt: '2026-08-08T10:03:00.000Z' },
  });
  assertLifecycle(actual, {
    phase: PHASE.REUSE,
    status: STATUS.READY_FOR_REUSE,
    gate: GATE.READY_TO_REUSE,
    nextAction: ACTION.SAVE_TO_TEST_LIBRARY,
  });
  assert.equal(actual.activities.at(-1).type, 'EXECUTION');
});

test('projects fully promoted session cases as reusable', () => {
  assertLifecycle(projectTestDesignLifecycle({
    session: session({
      planId: 'plan-1',
      runIds: ['run-1'],
      promotedDraftCaseIds: ['case-1'],
    }),
    plan: { id: 'plan-1', status: 'completed', preparationStatus: 'ready' },
    run: { id: 'run-1', status: 'success' },
  }), {
    phase: PHASE.REUSE,
    status: STATUS.REUSABLE,
    gate: GATE.NONE,
    nextAction: ACTION.NONE,
  });
});

test('projects completed canonical sessions as terminal', () => {
  const actual = projectTestDesignLifecycle({ session: session({ status: 'completed' }) });
  assertLifecycle(actual, {
    phase: PHASE.REUSE,
    status: STATUS.COMPLETED,
    gate: GATE.NONE,
    nextAction: ACTION.NONE,
  });
  assert.equal(actual.outcome, OUTCOME.COMPLETED);
  assert.equal(actual.terminal, true);
});

test('projects a converted intake as terminal when its canonical session is unavailable', () => {
  const actual = projectTestDesignLifecycle({ intake: intake('converted', { convertedSessionId: 'session-1' }) });
  assertLifecycle(actual, {
    phase: PHASE.REUSE,
    status: STATUS.COMPLETED,
    gate: GATE.NONE,
    nextAction: ACTION.NONE,
  });
  assert.equal(actual.outcome, OUTCOME.COMPLETED);
  assert.equal(actual.terminal, true);
});

test('projects failed analysis as a recoverable failure requiring review', () => {
  const actual = projectTestDesignLifecycle({
    intake: intake('failed', { analysis: { status: 'failed', error: 'Invalid source analysis.' } }),
  });
  assertLifecycle(actual, {
    phase: PHASE.UNDERSTAND,
    status: STATUS.FAILED,
    gate: GATE.NEEDS_FAILURE_REVIEW,
    nextAction: ACTION.REVIEW_FAILURE,
  });
  assert.equal(actual.outcome, OUTCOME.FAILED);
  assert.equal(actual.terminal, false);
});

test('projects a ready canonical plan as ready to run', () => {
  assertLifecycle(projectTestDesignLifecycle({
    session: session({ planId: 'plan-1' }),
    plan: { id: 'plan-1', status: 'ready', preparationStatus: 'ready' },
  }), {
    phase: PHASE.RUN,
    status: STATUS.READY_TO_RUN,
    gate: GATE.READY_TO_RUN,
    nextAction: ACTION.RUN_TESTS,
  });
});

test('projects a completed plan as ready for reuse even when its prepared steps remain ready', () => {
  assertLifecycle(projectTestDesignLifecycle({
    session: session({ planId: 'plan-1', runIds: ['run-1'] }),
    plan: { id: 'plan-1', status: 'completed', preparationStatus: 'ready' },
  }), {
    phase: PHASE.REUSE,
    status: STATUS.READY_FOR_REUSE,
    gate: GATE.READY_TO_REUSE,
    nextAction: ACTION.SAVE_TO_TEST_LIBRARY,
  });
});

test('reports an explicit ambiguity when a session plan snapshot is unavailable', () => {
  const actual = projectTestDesignLifecycle({ session: session({ planId: 'plan-1' }) });
  assert.equal(actual.status, STATUS.PLAN_STATE_UNKNOWN);
  assert.equal(actual.ambiguities.length, 1);
});

test('does not mutate source records and returns independent activity details', () => {
  const source = {
    intake: intake('preflighting', {
      analysis: { status: 'ready', analyzedAt: '2026-08-08T10:00:00.000Z' },
      preflight: {
        id: 'preflight-1',
        status: 'running',
        activity: { phase: 'running', message: 'Preparing case.' },
      },
    }),
  };
  const before = structuredClone(source);
  const actual = projectTestDesignLifecycle(source);
  assert.deepEqual(source, before);
  actual.activities.find(item => item.type === 'PREFLIGHT').details.activity.message = 'changed';
  assert.equal(source.intake.preflight.activity.message, 'Preparing case.');
});
