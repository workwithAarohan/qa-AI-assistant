import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createExecutionLeaseManager } from '../../scripts/execution/execution-lease.js';
import { createIntakeCertificationService } from '../../scripts/ui-testing/certification-service.js';
import { createFeatureSessionService } from '../../scripts/ui-testing/feature-session-service.js';
import { createIntakePreflightService } from '../../scripts/ui-testing/preflight-service.js';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { createPostApprovalAutoRunService } from '../../scripts/ui-testing/post-approval-auto-run.js';
import { STEP_GROUNDING_VERSION } from '../../scripts/ui-testing/step-grounding.js';
import {
  TEST_DESIGN_GATES as GATE,
  TEST_DESIGN_NEXT_ACTIONS as ACTION,
  TEST_DESIGN_PHASES as PHASE,
  TEST_DESIGN_STATUSES as STATUS,
  TEST_DESIGN_WAITING_FOR as WAITING,
  projectTestDesignLifecycle,
} from '../../scripts/ui-testing/test-design-lifecycle.js';

const APP_ID = 'testapp';
const FEATURE_URL = 'http://localhost:4000/team';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-approval-contract-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, repository: createUiTestRepository({ root }) };
}

function contract(id = 'invite_member', overrides = {}) {
  return {
    id,
    title: id === 'invite_member' ? 'Invite a member' : 'Reject a duplicate invitation',
    objective: id === 'invite_member'
      ? 'Verify a valid invitation creates a pending member.'
      : 'Verify a duplicate pending invitation is rejected.',
    preconditions: [],
    expectedResults: id === 'invite_member'
      ? ['A pending member is displayed.']
      : ['A duplicate invitation error is displayed.'],
    expectedOutcomes: [{
      description: id === 'invite_member'
        ? 'A pending member is displayed.'
        : 'A duplicate invitation error is displayed.',
      evidenceIds: [`source:${id}`],
    }],
    dependencies: [],
    priority: id === 'invite_member' ? 'critical' : 'high',
    route: FEATURE_URL,
    requirementEvidenceIds: [`source:${id}`],
    evidenceIds: [`source:${id}`],
    browserEvidenceIds: ['browser:team-route'],
    testDataRows: [],
    stateEffects: [],
    feasibility: 'ready',
    selected: true,
    ...overrides,
  };
}

function analysis(cases = [], overrides = {}) {
  return {
    schemaVersion: 3,
    id: 'analysis-1',
    status: cases.length ? 'ready' : 'awaiting_gap_resolution',
    inputHash: 'source-input-hash',
    analyzedAt: '2026-08-08T10:00:00.000Z',
    sourceSummaries: [],
    facts: cases.map(testCase => ({
      id: testCase.requirementEvidenceIds[0],
      kind: 'requirement',
      section: 'Acceptance criteria',
      text: testCase.expectedResults[0],
    })),
    conflicts: [],
    gaps: [],
    riskCounts: {
      critical: cases.filter(item => item.priority === 'critical').length,
      high: cases.filter(item => item.priority === 'high').length,
      medium: cases.filter(item => item.priority === 'medium').length,
      low: cases.filter(item => item.priority === 'low').length,
    },
    proposedCases: cases,
    proposalStatus: cases.length ? 'pending' : null,
    approvedAt: null,
    error: null,
    ...overrides,
  };
}

function reconnaissance() {
  return {
    version: 1,
    status: 'ready',
    inputHash: 'source-input-hash',
    adapterId: 'isolated-browser',
    adapterVersion: 1,
    routes: [{ requestedUrl: FEATURE_URL, ok: true, domSnapshot: '<main><h1>Team access</h1></main>' }],
    browserEvidence: [{
      id: 'browser:team-route',
      kind: 'route',
      route: FEATURE_URL,
      text: 'The Team access page is available.',
    }],
    mismatches: [],
    environmentStatus: 'ready',
    browserContextAvailable: true,
    fallbackReason: null,
    snapshotHash: 'browser-snapshot-hash',
    inspectedAt: '2026-08-08T10:00:01.000Z',
  };
}

function preparedPlan(testCase, overrides = {}) {
  return {
    id: `plan-${testCase.id}`,
    draftCaseId: testCase.id,
    module: 'team_invitation',
    scenario: testCase.id,
    groundingVersion: STEP_GROUNDING_VERSION,
    preparationContextHash: `context-${testCase.id}`,
    steps: [
      { action: 'navigate', value: '/team' },
      { action: 'assertText', selector: '#team-heading', value: 'Team access' },
    ],
    ...overrides,
  };
}

function stageProposal(repository, cases = [contract()], overrides = {}) {
  const created = repository.createIntake(APP_ID);
  return repository.updateIntake(APP_ID, created.id, {
    status: 'waiting_for_confirmation',
    title: 'Team invitations',
    goal: 'Verify workspace administrators can invite teammates and observe the expected outcome.',
    featureName: 'Team invitations',
    analysis: analysis(cases),
    proposedCases: cases,
    contracts: cases,
    selectedCaseIds: cases.map(testCase => testCase.id),
    proposalRevision: 1,
    reconnaissance: reconnaissance(),
    preflight: null,
    certification: null,
    ...overrides,
  });
}

function stageValidationComplete(repository, cases = [contract()]) {
  const intake = stageProposal(repository, cases);
  const plans = cases.map(preparedPlan);
  return repository.updateIntake(APP_ID, intake.id, {
    status: 'validation_complete',
    analysis: { ...intake.analysis, proposalStatus: 'confirmed' },
    preflight: {
      id: 'preflight-1',
      status: 'passed',
      analysisId: intake.analysis.id,
      proposalRevision: intake.proposalRevision,
      completedCases: cases.length,
      totalCases: cases.length,
      currentCaseId: null,
      caseResults: cases.map(testCase => ({ caseId: testCase.id, status: 'passed' })),
      preparedPlans: plans,
      selectorCorrections: [],
      excludedDefects: [],
      caseIssues: [],
      blockedIssue: null,
      completedAt: '2026-08-08T10:05:00.000Z',
    },
  });
}

function adapterRegistry() {
  return {
    resolve: () => ({
      id: 'isolated-browser',
      version: 1,
      async healthCheck() {},
      async reset() {},
      async seed() {},
      async cleanup() {},
    }),
  };
}

function application() {
  return {
    id: APP_ID,
    baseUrl: 'http://localhost:4000/testapp',
    testEnvironment: { adapter: 'isolated-browser' },
  };
}

function createPreflight(repository, overrides = {}) {
  return createIntakePreflightService({
    repository,
    adapterRegistry: adapterRegistry(),
    getApplication: application,
    executionLeases: createExecutionLeaseManager(),
    preparePlans: async ({ selectedCases }) => selectedCases.map(preparedPlan),
    executePlan: async () => ({ result: { status: 'success', results: [] }, evidence: {}, durationMs: 5 }),
    repairPlan: async ({ plan }) => ({ plan, diff: { changes: [] } }),
    classifyFailure: () => ({
      type: 'unknown',
      decision: 'ASK',
      confidence: 'low',
      reason: 'QA review is required.',
    }),
    ...overrides,
  });
}

function createCertification(repository, overrides = {}) {
  return createIntakeCertificationService({
    repository,
    executionLeases: createExecutionLeaseManager(),
    preparePlans: async ({ selectedCases }) => selectedCases.map(preparedPlan),
    executePlan: async () => ({ result: { status: 'success', results: [] }, evidence: {}, durationMs: 5 }),
    repairPlan: async ({ plan }) => ({ plan, diff: { changes: [] } }),
    classifyFailure: () => ({
      type: 'unknown',
      decision: 'ASK',
      confidence: 'low',
      reason: 'QA review is required.',
    }),
    ...overrides,
  });
}

function createFeatureService(repository, overrides = {}) {
  return createFeatureSessionService({
    repository,
    generate: async () => ({
      response: {
        text: () => JSON.stringify({
          testCases: [{
            id: 'invite_member',
            title: 'Invite a member',
            objective: 'Verify a valid invitation creates a pending member.',
            route: FEATURE_URL,
            preconditions: [],
            expectedResults: ['A pending member is displayed.'],
            priority: 'critical',
            evidenceIds: ['source:invite_member'],
            browserEvidenceIds: ['browser:team-route'],
            stateEffects: [],
          }],
        }),
      },
    }),
    reconnaissanceService: {},
    ...overrides,
  });
}

function assertLifecycle(actual, expected) {
  for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key);
}

test('missing context remains at the context gate and analysis does not skip it', async t => {
  const { repository } = fixture(t);
  const intake = repository.createIntake(APP_ID);
  const service = createFeatureService(repository);

  const analyzed = await service.analyzeIntake(APP_ID, intake.id);
  const lifecycle = projectTestDesignLifecycle({ intake: analyzed });

  assert.equal(analyzed.status, 'collecting_context');
  assertLifecycle(lifecycle, {
    phase: PHASE.UNDERSTAND,
    status: STATUS.COLLECTING_CONTEXT,
    gate: GATE.NEEDS_CONTEXT,
    nextAction: ACTION.PROVIDE_CONTEXT,
    waitingFor: WAITING.USER,
  });
  assert.equal(analyzed.analysis.status, 'not_started');
  assert.equal(analyzed.proposedCases.length, 0);
});

test('requirement answers stop at layer selection until QA explicitly generates cases', async t => {
  const { repository } = fixture(t);
  const created = stageProposal(repository, [], {
    status: 'awaiting_answers',
    analysis: analysis([], {
      status: 'awaiting_gap_resolution',
      facts: [{
        id: 'source:invite_member',
        kind: 'acceptance_criterion',
        section: 'Acceptance criteria',
        text: 'A valid invitation creates a pending member.',
      }],
      gaps: [
        {
          id: 'gap-role',
          question: 'Which role is selected by default?',
          impact: 'The initial role assertion depends on this decision.',
          classification: 'business_rule',
          blocking: true,
          evidenceIds: ['source:invite_member'],
          options: [
            { id: 'viewer', label: 'Viewer', resolution: 'Viewer is selected by default.' },
            { id: 'editor', label: 'Editor', resolution: 'Editor is selected by default.' },
          ],
          selectedOptionId: null,
        },
        {
          id: 'gap-status',
          question: 'Which status is shown after invitation?',
          impact: 'The created member assertion depends on this decision.',
          classification: 'expected_outcome',
          blocking: true,
          evidenceIds: ['source:invite_member'],
          options: [
            { id: 'pending', label: 'Pending', resolution: 'The invited member is Pending.' },
            { id: 'invited', label: 'Invited', resolution: 'The invited member is Invited.' },
          ],
          selectedOptionId: null,
        },
      ],
    }),
    activeQuestionGapId: 'gap-role',
    draftGapAnswers: {},
  });
  const service = createFeatureService(repository);

  assertLifecycle(projectTestDesignLifecycle({ intake: created }), {
    phase: PHASE.DECIDE,
    status: STATUS.REQUIREMENTS_NEED_INPUT,
    gate: GATE.NEEDS_REQUIREMENT_DECISION,
    nextAction: ACTION.RESOLVE_REQUIREMENT_GAPS,
    waitingFor: WAITING.USER,
  });
  await assert.rejects(
    service.submitIntakeGapAnswers(APP_ID, created.id, {
      analysisId: created.analysis.id,
      answers: [{ gapId: 'gap-role', optionId: 'viewer' }],
    }),
    /Which status is shown/,
  );
  const stillWaiting = repository.getIntake(APP_ID, created.id);
  assert.equal(stillWaiting.status, 'awaiting_answers');
  assert.equal(stillWaiting.proposedCases.length, 0);

  const layerSelection = await service.submitIntakeGapAnswers(APP_ID, created.id, {
    analysisId: created.analysis.id,
    answers: [
      { gapId: 'gap-role', optionId: 'viewer' },
      { gapId: 'gap-status', optionId: 'pending' },
    ],
  });
  assert.equal(layerSelection.status, 'awaiting_layer_selection');
  assert.equal(layerSelection.proposedCases.length, 0);
  assertLifecycle(projectTestDesignLifecycle({ intake: layerSelection }), {
    phase: PHASE.DECIDE,
    status: STATUS.SELECTING_TESTING_LAYERS,
    gate: GATE.NONE,
    nextAction: ACTION.SELECT_TESTING_LAYERS,
    waitingFor: WAITING.USER,
  });
  const proposed = await service.generateIntakeCases(APP_ID, created.id, {
    analysisId: layerSelection.analysis.id,
    selectedLayers: ['UI'],
  });
  assert.equal(
    proposed.status,
    'waiting_for_confirmation',
    proposed.analysis?.technicalError || proposed.analysis?.error,
  );
  assert.equal(proposed.proposedCases.length, 1);
  assert.ok(proposed.analysis.gaps.every(gap => gap.selectedOptionId));
  assertLifecycle(projectTestDesignLifecycle({ intake: proposed }), {
    phase: PHASE.DECIDE,
    status: STATUS.PROPOSAL_READY,
    gate: GATE.NEEDS_PROPOSAL_APPROVAL,
    nextAction: ACTION.REVIEW_TEST_CASES,
    waitingFor: WAITING.USER,
  });
});

test('approving a proposal automatically starts the application run after browser steps compile', async t => {
  const { repository } = fixture(t);
  const intake = stageProposal(repository);
  const preflight = createPreflight(repository);
  const certification = createCertification(repository);
  let automaticExecutions = 0;
  const service = createFeatureService(repository, {
    preflightService: preflight,
    certificationService: certification,
    onIntakeApproved: async ({ appId, session, plan }) => {
      const result = await createPostApprovalAutoRunService({
        repository,
        launchExecution: async () => {
          automaticExecutions++;
          return {
            status: 'success',
            summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
            results: [{ scenarioId: 'invite_member', status: 'success' }],
          };
        },
      }).start({ appId, sessionId: session.id, planId: plan.id, approvalId: session.executionApproval.id });
      assert.equal(result.started, true, result.reason);
    },
  });

  service.confirmIntakeCases(APP_ID, intake.id, {
    analysisId: intake.analysis.id,
    proposalRevision: intake.proposalRevision,
    action: 'approve',
    caseIds: [intake.proposedCases[0].id],
  });
  await preflight.waitForIdle(APP_ID, intake.id);
  const completed = repository.getIntake(APP_ID, intake.id);
  assert.equal(completed.status, 'converted');
  assert.equal(completed.certification, null);
  assert.equal(automaticExecutions, 1);
});

test('proposal approval compiles then automatically runs without a certification approval', async t => {
  const { repository } = fixture(t);
  const proposed = stageProposal(repository);
  let preparationExecutions = 0;
  let certificationExecutions = 0;
  let automaticExecutions = 0;
  let automaticSessionId = null;
  const preflight = createPreflight(repository, {
    executePlan: async () => {
      preparationExecutions++;
      return { result: { status: 'success', results: [] }, evidence: {}, durationMs: 5 };
    },
  });
  const certification = createCertification(repository, {
    executePlan: async () => {
      certificationExecutions++;
      return { result: { status: 'success', results: [] }, evidence: {}, durationMs: 5 };
    },
  });
  const service = createFeatureService(repository, {
    preflightService: preflight,
    certificationService: certification,
    onIntakeApproved: async ({ appId, session, plan }) => {
      automaticSessionId = session.id;
      const result = await createPostApprovalAutoRunService({
        repository,
        launchExecution: async () => {
          automaticExecutions++;
          return {
            status: 'success',
            summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
            results: [{ scenarioId: 'invite_member', status: 'success' }],
          };
        },
      }).start({ appId, sessionId: session.id, planId: plan.id, approvalId: session.executionApproval.id });
      assert.equal(result.started, true, result.reason);
    },
  });
  const decision = {
    analysisId: proposed.analysis.id,
    proposalRevision: proposed.proposalRevision,
    caseIds: proposed.selectedCaseIds,
  };

  const reviewed = service.confirmIntakeCases(APP_ID, proposed.id, { ...decision, action: 'review' });
  assert.equal(reviewed.status, 'waiting_for_confirmation');
  assert.equal(reviewed.preflight, null);
  const modifying = service.confirmIntakeCases(APP_ID, proposed.id, { ...decision, action: 'modify' });
  assert.equal(modifying.status, 'reviewing_cases');
  assertLifecycle(projectTestDesignLifecycle({ intake: modifying }), {
    phase: PHASE.DECIDE,
    status: STATUS.AWAITING_PROPOSAL_APPROVAL,
    gate: GATE.NEEDS_PROPOSAL_APPROVAL,
    nextAction: ACTION.APPROVE_TEST_CASES,
    waitingFor: WAITING.USER,
  });
  assert.throws(
    () => service.confirmIntakeCases(APP_ID, proposed.id, { ...decision, action: 'reject' }),
    /Choose Review cases, Approve all, or Modify/,
  );
  assert.equal(repository.getIntake(APP_ID, proposed.id).status, 'reviewing_cases');

  const started = service.confirmIntakeCases(APP_ID, proposed.id, { ...decision, action: 'approve' });
  assert.equal(started.status, 'preflighting');
  assert.equal(started.analysis.proposalStatus, 'confirmed');
  assertLifecycle(projectTestDesignLifecycle({ intake: started }), {
    phase: PHASE.VALIDATE,
    status: STATUS.PREFLIGHT_PREPARING,
    gate: GATE.NONE,
    nextAction: ACTION.WAIT_FOR_VALIDATION,
    waitingFor: WAITING.SYSTEM,
  });
  await preflight.waitForIdle(APP_ID, proposed.id);
  const prepared = repository.getIntake(APP_ID, proposed.id);
  assert.ok(['preparation_complete', 'preparing_plan', 'certifying', 'converted'].includes(prepared.status));
  assert.equal(prepared.preflight.status, 'prepared');
  assert.deepEqual(prepared.preflight.caseResults.map(result => result.status), ['prepared']);
  assert.equal(preparationExecutions, 0, 'step compilation must not execute the application');
  assert.equal(certificationExecutions, 0, 'the separate certification approval path is no longer used');
  assert.equal(automaticExecutions, 1, 'the approved plan starts one automatic application run');
  assert.equal(repository.getIntake(APP_ID, proposed.id).status, 'converted');
  const completedSession = repository.getSession(APP_ID, automaticSessionId);
  assert.equal(completedSession.sourceIntakeId, proposed.id);
  assert.equal(completedSession.processSummary.outcome, 'completed');
  assert.match(completedSession.processSummary.overview, /1 of 1 approved cases passed in the automatic application run/);
  assert.ok(completedSession.processSummary.updates.some(update => /automatic run in the application completed successfully/.test(update.text)));
});

test('preflight executes ready cases while the next cases are still being prepared', async t => {
  const { repository } = fixture(t);
  const cases = [contract('invite_member'), contract('duplicate_invitation')];
  const proposed = stageProposal(repository, cases);
  let secondPreparationStarted = false;
  let releaseSecondPreparation;
  let firstRunOverlappedPreparation = false;
  const preflight = createPreflight(repository, {
    preparePlans: async ({ selectedCases }) => {
      const testCase = selectedCases[0];
      if (testCase.id === 'duplicate_invitation') {
        secondPreparationStarted = true;
        await new Promise(resolve => { releaseSecondPreparation = resolve; });
      }
      return [preparedPlan(testCase)];
    },
    executePlan: async ({ testCase }) => {
      if (testCase.id === 'invite_member') {
        firstRunOverlappedPreparation = secondPreparationStarted;
        releaseSecondPreparation?.();
      }
      return { result: { status: 'success', results: [] }, evidence: {}, durationMs: 5 };
    },
  });
  preflight.start(APP_ID, proposed.id, {
    analysisId: proposed.analysis.id,
    proposalRevision: proposed.proposalRevision,
  });
  await preflight.waitForIdle(APP_ID, proposed.id);

  const completed = repository.getIntake(APP_ID, proposed.id);
  assert.equal(firstRunOverlappedPreparation, true);
  assert.equal(completed.preflight.status, 'passed');
  assert.equal(completed.preflight.preparationProgress.completedCases, 2);
  assert.equal(completed.preflight.preparationProgress.completedPreparations, 2);
  assert.equal(completed.preflight.executionProgress.completedCases, 2);
});

test('preflight review preserves passed cases and requires an explicit defect decision', async t => {
  const { repository } = fixture(t);
  const cases = [contract('invite_member'), contract('duplicate_invitation')];
  const proposed = stageProposal(repository, cases);
  const preflight = createPreflight(repository, {
    executePlan: async ({ testCase }) => testCase.id === 'invite_member'
      ? { result: { status: 'success', results: [] }, evidence: {} }
      : {
          result: {
            status: 'failed',
            error: 'Duplicate invitation error was not displayed.',
            results: [{
              status: 'failed',
              step: { action: 'assertText', selector: '#invite-error', value: 'Already invited' },
              error: 'Duplicate invitation error was not displayed.',
            }],
          },
          evidence: { screenshotPath: '/private/duplicate-failure.png' },
        },
    classifyFailure: () => ({
      type: 'assertion',
      decision: 'BUG_REPORT',
      confidence: 'high',
      reason: 'The expected application outcome is absent.',
    }),
  });
  const feature = createFeatureService(repository, { preflightService: preflight });
  preflight.start(APP_ID, proposed.id, {
    analysisId: proposed.analysis.id,
    proposalRevision: proposed.proposalRevision,
  }, { skipAutomaticTargetedRecovery: true });
  await preflight.waitForIdle(APP_ID, proposed.id);

  const blocked = repository.getIntake(APP_ID, proposed.id);
  assert.equal(blocked.status, 'preflight_blocked');
  assert.equal(blocked.preflight.caseResults.find(result => result.caseId === 'invite_member').status, 'passed');
  assert.equal(blocked.preflight.blockedIssue.type, 'functional_defect');
  assertLifecycle(projectTestDesignLifecycle({ intake: blocked }), {
    phase: PHASE.VALIDATE,
    status: STATUS.VALIDATION_REQUIRES_REVIEW,
    gate: GATE.NEEDS_VALIDATION_REVIEW,
    nextAction: ACTION.REVIEW_VALIDATION,
    waitingFor: WAITING.USER,
  });
  assert.throws(() => preflight.retryCase(APP_ID, proposed.id, {
    preflightId: blocked.preflight.id,
    analysisId: blocked.analysis.id,
    proposalRevision: blocked.proposalRevision,
    caseId: 'duplicate_invitation',
  }), /requires a QA decision/);

  const kept = feature.resolveIntakeDefect(APP_ID, proposed.id, {
    preflightId: blocked.preflight.id,
    caseId: 'duplicate_invitation',
    decision: 'keep',
  });
  assert.equal(kept.status, 'preflight_blocked');
  assert.equal(kept.preflight.blockedIssue.caseId, 'duplicate_invitation');

  const excluded = feature.resolveIntakeDefect(APP_ID, proposed.id, {
    preflightId: blocked.preflight.id,
    caseId: 'duplicate_invitation',
    decision: 'exclude',
  });
  assert.equal(excluded.status, 'validation_complete');
  assert.deepEqual(excluded.selectedCaseIds, ['invite_member']);
  assert.equal(excluded.preflight.caseResults.find(result => result.caseId === 'invite_member').status, 'passed');
  assertLifecycle(projectTestDesignLifecycle({ intake: excluded }), {
    phase: PHASE.VALIDATE,
    status: STATUS.VALIDATION_COMPLETE,
    gate: GATE.NEEDS_VALIDATION_APPROVAL,
    nextAction: ACTION.APPROVE_VALIDATION,
    waitingFor: WAITING.USER,
  });
});

test('targeted preflight recovery reruns only the failed case and its passed peers remain intact', async t => {
  const { repository } = fixture(t);
  const cases = [contract('invite_member'), contract('duplicate_invitation')];
  const proposed = stageProposal(repository, cases);
  let correctionAvailable = false;
  const prepared = [];
  const executed = [];
  const preflight = createPreflight(repository, {
    preparePlans: async ({ selectedCases }) => {
      const [testCase] = selectedCases;
      prepared.push(testCase.id);
      if (testCase.id === 'duplicate_invitation' && !correctionAvailable) {
        throw new Error('Selector #duplicate-error was not found.');
      }
      return [preparedPlan(testCase)];
    },
    executePlan: async ({ testCase }) => {
      executed.push(testCase.id);
      return { result: { status: 'success', results: [] }, evidence: {} };
    },
  });
  preflight.start(APP_ID, proposed.id, {
    analysisId: proposed.analysis.id,
    proposalRevision: proposed.proposalRevision,
  }, { skipAutomaticTargetedRecovery: true });
  await preflight.waitForIdle(APP_ID, proposed.id);
  const blocked = repository.getIntake(APP_ID, proposed.id);
  assert.equal(blocked.status, 'preflight_blocked');
  assert.deepEqual(executed, ['invite_member']);
  assert.equal(blocked.preflight.caseResults.find(result => result.caseId === 'invite_member').status, 'passed');

  correctionAvailable = true;
  preflight.retryCase(APP_ID, proposed.id, {
    preflightId: blocked.preflight.id,
    analysisId: blocked.analysis.id,
    proposalRevision: blocked.proposalRevision,
    caseId: 'duplicate_invitation',
  });
  await preflight.waitForIdle(APP_ID, proposed.id);
  const recovered = repository.getIntake(APP_ID, proposed.id);
  assert.equal(recovered.status, 'validation_complete');
  assert.deepEqual(executed, ['invite_member', 'duplicate_invitation']);
  assert.equal(prepared.filter(id => id === 'invite_member').length, 1);
  assert.ok(recovered.preflight.caseResults.every(result => result.status === 'passed'));
});

test('validation approval is required before certification and successful certification converts once', async t => {
  const { repository } = fixture(t);
  const validated = stageValidationComplete(repository);
  const certification = createCertification(repository);

  assert.equal(repository.listSessions(APP_ID).length, 0);
  assertLifecycle(projectTestDesignLifecycle({ intake: validated }), {
    phase: PHASE.VALIDATE,
    status: STATUS.VALIDATION_COMPLETE,
    gate: GATE.NEEDS_VALIDATION_APPROVAL,
    nextAction: ACTION.APPROVE_VALIDATION,
    waitingFor: WAITING.USER,
  });
  assert.throws(() => repository.convertIntake(APP_ID, validated.id, {
    preparedPlans: validated.preflight.preparedPlans,
  }), /Finalize and approve/);
  assert.equal(repository.listSessions(APP_ID).length, 0);

  const started = certification.start(APP_ID, validated.id, {
    analysisId: validated.analysis.id,
    proposalRevision: validated.proposalRevision,
    caseIds: validated.selectedCaseIds,
  });
  assert.equal(started.status, 'preparing_plan');
  assertLifecycle(projectTestDesignLifecycle({ intake: started }), {
    phase: PHASE.VALIDATE,
    status: STATUS.PREPARING_CERTIFICATION,
    gate: GATE.NONE,
    nextAction: ACTION.WAIT_FOR_CERTIFICATION,
    waitingFor: WAITING.SYSTEM,
  });
  await certification.waitForIdle(APP_ID, validated.id);
  const completed = repository.getIntake(APP_ID, validated.id);
  assert.equal(completed.status, 'converted');
  assert.equal(repository.listSessions(APP_ID).length, 1);
  assert.equal(repository.getPlan(APP_ID, repository.listSessions(APP_ID)[0].planId).status, 'ready');

  certification.start(APP_ID, validated.id, {
    analysisId: validated.analysis.id,
    proposalRevision: validated.proposalRevision,
    caseIds: validated.selectedCaseIds,
  });
  assert.equal(repository.listSessions(APP_ID).length, 1);
});

function stageRepairReview(repository) {
  const validated = stageValidationComplete(repository);
  const original = preparedPlan(validated.proposedCases[0]);
  const repaired = preparedPlan(validated.proposedCases[0], {
    steps: [
      { action: 'navigate', value: '/team' },
      { action: 'assertText', selector: '#member-list', value: 'Pending' },
    ],
  });
  const begun = repository.beginIntakeCertification(APP_ID, validated.id, {
    analysisId: validated.analysis.id,
    proposalRevision: validated.proposalRevision,
    caseIds: validated.selectedCaseIds,
  }).intake;
  return repository.updateIntakeCertification(APP_ID, begun.id, {
    certificationId: begun.certification.id,
    proposalRevision: begun.proposalRevision,
    status: 'awaiting_repair_review',
    preparedPlans: [repaired],
    pendingRepair: {
      id: 'repair-1',
      caseId: validated.proposedCases[0].id,
      caseTitle: validated.proposedCases[0].title,
      originalPlan: original,
      repairedPlan: repaired,
      failedStep: original.steps[1],
      repairedStep: repaired.steps[1],
      failedIndex: 1,
      diff: { changes: [{ index: 1, type: 'changed' }] },
    },
  });
}

test('repair approval resumes certification while rejection blocks without conversion', async t => {
  const rejectedFixture = fixture(t);
  const rejected = stageRepairReview(rejectedFixture.repository);
  const rejectionService = createCertification(rejectedFixture.repository);
  assertLifecycle(projectTestDesignLifecycle({ intake: rejected }), {
    phase: PHASE.VALIDATE,
    status: STATUS.AWAITING_REPAIR_REVIEW,
    gate: GATE.NEEDS_REPAIR_APPROVAL,
    nextAction: ACTION.REVIEW_REPAIR,
    waitingFor: WAITING.USER,
  });
  const rejection = rejectionService.reviewRepair(APP_ID, rejected.id, {
    certificationId: rejected.certification.id,
    proposalRevision: rejected.proposalRevision,
    repairId: rejected.certification.pendingRepair.id,
    decision: 'reject',
  });
  assert.equal(rejection.status, 'certification_blocked');
  assert.equal(rejection.certification.blockedFailure.type, 'repair_rejected');
  assert.equal(rejectedFixture.repository.listSessions(APP_ID).length, 0);
  assertLifecycle(projectTestDesignLifecycle({ intake: rejection }), {
    phase: PHASE.VALIDATE,
    status: STATUS.CERTIFICATION_BLOCKED,
    gate: GATE.NEEDS_FAILURE_REVIEW,
    nextAction: ACTION.REVIEW_FAILURE,
    waitingFor: WAITING.USER,
  });

  const approvedFixture = fixture(t);
  const awaiting = stageRepairReview(approvedFixture.repository);
  const approvalService = createCertification(approvedFixture.repository);
  const approved = approvalService.reviewRepair(APP_ID, awaiting.id, {
    certificationId: awaiting.certification.id,
    proposalRevision: awaiting.proposalRevision,
    repairId: awaiting.certification.pendingRepair.id,
    decision: 'approve',
  });
  assert.equal(approved.status, 'preparing_plan');
  assert.equal(approved.certification.pendingRepair, null);
  assert.equal(approved.certification.approvedRepairs.length, 1);
  await approvalService.waitForIdle(APP_ID, awaiting.id);
  assert.equal(approvedFixture.repository.getIntake(APP_ID, awaiting.id).status, 'converted');
  assert.equal(approvedFixture.repository.listSessions(APP_ID).length, 1);
});

test('execution outcomes remain reviewable and promotion is the explicit reuse decision', t => {
  const { repository } = fixture(t);
  let session = repository.createSession(APP_ID, {
    title: 'Team invitations',
    goal: 'Verify workspace administrators can invite teammates and observe pending access.',
    featureName: 'Team invitations',
  });
  session = repository.setDraftCases(APP_ID, session.id, [contract()]);
  let plan = repository.createSessionPlan(APP_ID, session.id, { draftCaseIds: ['invite_member'] });
  plan = repository.updatePlan(APP_ID, plan.id, {
    status: 'completed',
    preparationStatus: 'ready',
    items: plan.items.map(item => ({ ...item, steps: preparedPlan(contract()).steps })),
  });
  const failedRun = repository.recordRun(APP_ID, {
    id: 'run-failed',
    planId: plan.id,
    featureSessionId: session.id,
    status: 'failed',
    results: [{ scenarioId: 'invite_member', status: 'failed' }],
  });
  session = repository.updateSession(APP_ID, session.id, { runIds: [failedRun.id] });
  assertLifecycle(projectTestDesignLifecycle({ session, plan, run: failedRun }), {
    phase: PHASE.RUN,
    status: STATUS.EXECUTION_FAILED,
    gate: GATE.NEEDS_FAILURE_REVIEW,
    nextAction: ACTION.REVIEW_EXECUTION_RESULT,
    waitingFor: WAITING.USER,
  });

  const passedRun = repository.recordRun(APP_ID, {
    id: 'run-passed',
    planId: plan.id,
    featureSessionId: session.id,
    status: 'success',
    results: [{ scenarioId: 'invite_member', status: 'success' }],
  });
  session = repository.updateSession(APP_ID, session.id, { runIds: [failedRun.id, passedRun.id] });
  const readyForReuse = projectTestDesignLifecycle({ session, plan, run: passedRun });
  assertLifecycle(readyForReuse, {
    phase: PHASE.REUSE,
    status: STATUS.READY_FOR_REUSE,
    gate: GATE.READY_TO_REUSE,
    nextAction: ACTION.SAVE_TO_TEST_LIBRARY,
    waitingFor: WAITING.USER,
  });
  assert.equal(repository.getLibrary(APP_ID).testCases.length, 0);
  assert.equal(repository.getSession(APP_ID, session.id).promotedDraftCaseIds.length, 0);

  const promoted = repository.promoteDraftCases(APP_ID, session.id, {
    draftCaseIds: ['invite_member'],
    featureName: 'Team invitations',
  });
  assert.equal(promoted.testCases.length, 1);
  assert.equal(promoted.testCases[0].status, 'draft');
  assertLifecycle(projectTestDesignLifecycle({ session: promoted.session, plan, run: passedRun }), {
    phase: PHASE.REUSE,
    status: STATUS.REUSABLE,
    gate: GATE.NONE,
    nextAction: ACTION.NONE,
    waitingFor: WAITING.NONE,
  });
});
