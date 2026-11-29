import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TEST_DESIGN_BLOCKERS,
  projectTestDesignReadModel,
} from '../../scripts/ui-testing/test-design-read-model.js';
import {
  TEST_DESIGN_GATES,
  TEST_DESIGN_STATUSES,
} from '../../scripts/ui-testing/test-design-lifecycle.js';

function candidateRecord(id, overrides = {}) {
  const proposal = {
    id,
    title: `Candidate ${id}`,
    objective: `Exercise ${id}.`,
    expectedResults: [`${id} succeeds.`],
    priority: 'high',
  };
  return {
    id,
    originalProposal: proposal,
    currentProposal: proposal,
    sourceRequirement: { evidenceIds: [`source:${id}`] },
    priority: 'high',
    status: 'preflight_passed',
    selected: true,
    compilation: { status: 'passed', planHash: `plan-${id}` },
    preflight: { status: 'passed', result: { caseId: id, status: 'passed' } },
    decision: null,
    finalScope: { included: true, reason: 'preflight_passed' },
    history: [],
    ...overrides,
  };
}

function readySession(records) {
  return {
    id: 'session-1',
    status: 'active',
    planId: 'plan-1',
    candidateCases: records,
    draftCases: records.filter(record => record.finalScope.included).map(record => record.currentProposal),
    promotedDraftCaseIds: [],
  };
}

function readyPlan(records) {
  return {
    id: 'plan-1',
    status: 'ready',
    preparationStatus: 'ready',
    items: records.filter(record => record.finalScope.included).map(record => ({
      id: `item-${record.id}`,
      draftCaseId: record.id,
      title: record.currentProposal.title,
      steps: [{ action: 'navigate', value: '/team' }],
    })),
  };
}

test('readiness blockers preserve the lifecycle approval boundaries', () => {
  const cases = [
    {
      name: 'context',
      intake: { id: 'intake-context', status: 'collecting_context', candidateCases: [] },
      status: TEST_DESIGN_STATUSES.COLLECTING_CONTEXT,
      gate: TEST_DESIGN_GATES.NEEDS_CONTEXT,
      blocker: TEST_DESIGN_BLOCKERS.MISSING_CONTEXT,
    },
    {
      name: 'requirements',
      intake: { id: 'intake-requirements', status: 'awaiting_answers', candidateCases: [] },
      status: TEST_DESIGN_STATUSES.REQUIREMENTS_NEED_INPUT,
      gate: TEST_DESIGN_GATES.NEEDS_REQUIREMENT_DECISION,
      blocker: TEST_DESIGN_BLOCKERS.REQUIREMENT_DECISIONS_REQUIRED,
    },
    {
      name: 'proposal',
      intake: { id: 'intake-proposal', status: 'waiting_for_confirmation', candidateCases: [] },
      status: TEST_DESIGN_STATUSES.PROPOSAL_READY,
      gate: TEST_DESIGN_GATES.NEEDS_PROPOSAL_APPROVAL,
      blocker: TEST_DESIGN_BLOCKERS.PROPOSAL_APPROVAL_REQUIRED,
    },
    {
      name: 'validation',
      intake: { id: 'intake-validation', status: 'preflight_blocked', candidateCases: [] },
      status: TEST_DESIGN_STATUSES.VALIDATION_REQUIRES_REVIEW,
      gate: TEST_DESIGN_GATES.NEEDS_VALIDATION_REVIEW,
      blocker: TEST_DESIGN_BLOCKERS.PREFLIGHT_ISSUES_REQUIRE_DECISION,
    },
  ];

  for (const state of cases) {
    const projection = projectTestDesignReadModel({ intake: state.intake });
    assert.equal(projection.lifecycle.status, state.status, state.name);
    assert.equal(projection.lifecycle.gate, state.gate, state.name);
    assert.equal(projection.blockers[0].code, state.blocker, state.name);
    assert.equal(projection.readiness.allowedToExecute, false, state.name);
  }
});

test('validated candidates without a final scope report a no-runnable-cases blocker', () => {
  const record = candidateRecord('case-1', {
    selected: false,
    status: 'excluded',
    decision: { type: 'exclude' },
    preflight: { status: 'failed', issue: { status: 'resolved' } },
    finalScope: { included: false, reason: 'excluded' },
  });
  const intake = {
    id: 'intake-empty-scope',
    status: 'validation_complete',
    proposedCases: [record.currentProposal],
    selectedCaseIds: [],
    candidateCases: [record],
    preflight: {
      status: 'passed',
      caseResults: [{ caseId: record.id, status: 'failed' }],
      caseIssues: [{ caseId: record.id, status: 'resolved', decision: 'exclude' }],
      preparedPlans: [],
    },
  };

  const projection = projectTestDesignReadModel({ intake });
  assert.equal(projection.counts.proposed, 1);
  assert.equal(projection.counts.runnable, 0);
  assert.equal(projection.readiness.finalRunnableScopeExists, false);
  assert.ok(projection.blockers.some(item => item.code === TEST_DESIGN_BLOCKERS.NO_RUNNABLE_CASES));
});

test('execution counts are derived only from results that match candidate identities', () => {
  const records = ['case-1', 'case-2', 'case-3'].map(candidateRecord);
  const session = readySession(records);
  const plan = readyPlan(records);
  const run = {
    id: 'run-1',
    status: 'failed',
    results: [
      { draftCaseId: 'case-1', status: 'passed' },
      { draftCaseId: 'case-2', status: 'success' },
      { draftCaseId: 'case-3', status: 'failed' },
      { draftCaseId: 'unrelated-case', status: 'passed' },
    ],
  };

  const projection = projectTestDesignReadModel({ session, plan, run });
  assert.equal(projection.counts.executed, 3);
  assert.equal(projection.counts.passed, 2);
  assert.equal(projection.counts.failed, 1);
  assert.equal(projection.lifecycle.status, TEST_DESIGN_STATUSES.EXECUTION_FAILED);
  assert.equal(projection.readiness.executionCompleted, true);
  assert.equal(projection.readiness.executionActive, false);
  assert.equal(projection.blockers[0].code, TEST_DESIGN_BLOCKERS.EXECUTION_FAILURE_REVIEW);
});

test('legacy ready plans expose supported runnable scope without inventing candidate counts', () => {
  const plan = readyPlan([candidateRecord('legacy-case')]);
  const session = {
    id: 'legacy-session',
    status: 'active',
    planId: plan.id,
    candidateCases: [],
    draftCases: [{ id: 'legacy-case' }],
  };

  const projection = projectTestDesignReadModel({ session, plan });
  assert.equal(projection.counts.proposed, 0);
  assert.equal(projection.counts.runnable, 1);
  assert.equal(projection.readiness.allowedToExecute, true);
  assert.equal(projection.evidence.countsComplete, false);
  assert.equal(projection.evidence.runnableScope, 'ready_plan');
  assert.ok(projection.ambiguities.some(message => message.includes('Candidate history is unavailable')));
});
