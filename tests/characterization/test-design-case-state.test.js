import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createFeatureSessionService } from '../../scripts/ui-testing/feature-session-service.js';
import {
  createUiTestRepository,
  projectIntakeCandidateState,
} from '../../scripts/ui-testing/repository.js';
import { STEP_GROUNDING_VERSION } from '../../scripts/ui-testing/step-grounding.js';
import { projectTestDesignReadModel } from '../../scripts/ui-testing/test-design-read-model.js';
import {
  TEST_DESIGN_GATES,
  TEST_DESIGN_STATUSES,
  projectTestDesignLifecycle,
} from '../../scripts/ui-testing/test-design-lifecycle.js';

const APP_ID = 'testapp';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-case-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return createUiTestRepository({ root });
}

function candidate(index) {
  const id = `candidate_${index}`;
  return {
    id,
    title: `Candidate ${index}`,
    objective: `Exercise candidate behavior ${index}.`,
    preconditions: [],
    expectedResults: [`Candidate outcome ${index} is visible.`],
    expectedOutcomes: [{
      description: `Candidate outcome ${index} is visible.`,
      evidenceIds: [`source:${id}`],
    }],
    dependencies: [],
    priority: index <= 3 ? 'critical' : 'high',
    route: 'http://localhost:4000/team',
    requirementEvidenceIds: [`source:${id}`],
    evidenceIds: [`source:${id}`],
    browserEvidenceIds: ['browser:team'],
    testDataRows: [],
    stateEffects: [],
    feasibility: 'ready',
    selected: true,
  };
}

function analysis(cases) {
  return {
    schemaVersion: 3,
    id: 'analysis-1',
    status: 'ready',
    inputHash: 'source-hash',
    analyzedAt: '2026-08-09T08:00:00.000Z',
    sourceSummaries: [],
    facts: cases.map(testCase => ({
      id: testCase.requirementEvidenceIds[0],
      kind: 'requirement',
      text: testCase.expectedResults[0],
    })),
    conflicts: [],
    gaps: [],
    riskCounts: { critical: 3, high: 6, medium: 0, low: 0 },
    proposedCases: cases,
    proposalStatus: 'confirmed',
    approvedAt: '2026-08-09T08:01:00.000Z',
    error: null,
  };
}

function preparedPlan(testCase) {
  return {
    id: `plan-${testCase.id}`,
    draftCaseId: testCase.id,
    module: 'team_invitation',
    scenario: testCase.id,
    groundingVersion: STEP_GROUNDING_VERSION,
    preparationContextHash: `context-${testCase.id}`,
    planHash: `plan-hash-${testCase.id}`,
    steps: [
      { action: 'navigate', value: '/team' },
      { action: 'assertText', selector: '#team-heading', value: 'Team access' },
    ],
  };
}

function stageNineCaseReview(repository) {
  const cases = Array.from({ length: 9 }, (_, index) => candidate(index + 1));
  const intake = repository.createIntake(APP_ID);
  repository.updateIntake(APP_ID, intake.id, {
    status: 'preflight_blocked',
    title: 'Team invitation coverage',
    goal: 'Verify the complete Team invitation workflow with preserved candidate evidence.',
    featureName: 'Team invitation',
    analysis: analysis(cases),
    proposedCases: cases,
    contracts: cases,
    selectedCaseIds: cases.map(testCase => testCase.id),
    proposalRevision: 1,
    reconnaissance: {
      status: 'ready',
      browserEvidence: [{ id: 'browser:team', kind: 'route', route: 'http://localhost:4000/team' }],
    },
    preflight: {
      id: 'preflight-1',
      status: 'needs_review',
      analysisId: 'analysis-1',
      proposalRevision: 1,
      completedCases: 3,
      totalCases: 9,
      currentCaseId: null,
      preparedPlans: cases.map(preparedPlan),
      caseResults: cases.map((testCase, index) => ({
        caseId: testCase.id,
        title: testCase.title,
        status: index < 3 ? 'passed' : 'failed',
        repaired: false,
        planHash: `plan-hash-${testCase.id}`,
      })),
      caseIssues: cases.slice(3).map(testCase => ({
        id: `issue-${testCase.id}`,
        caseId: testCase.id,
        caseTitle: testCase.title,
        type: 'functional_defect',
        status: 'unresolved',
        attempts: 1,
        error: `${testCase.title} did not produce the expected outcome.`,
        availableActions: ['review_manually'],
      })),
      selectorCorrections: [],
      excludedDefects: cases.slice(3).map(testCase => ({
        id: `issue-${testCase.id}`,
        caseId: testCase.id,
        caseTitle: testCase.title,
        type: 'functional_defect',
        status: 'unresolved',
        error: `${testCase.title} did not produce the expected outcome.`,
      })),
      blockedIssue: { caseId: 'candidate_4', type: 'functional_defect' },
    },
  });
  return { intakeId: intake.id, cases };
}

test('candidate evidence remains immutable while nine reviewed cases derive a three-case runnable plan', t => {
  const repository = fixture(t);
  const { intakeId, cases } = stageNineCaseReview(repository);
  const featureService = createFeatureSessionService({ repository });
  const beforeReview = repository.getIntake(APP_ID, intakeId);
  const originalProposals = beforeReview.candidateCases.map(record => record.originalProposal);
  const initialProjection = projectIntakeCandidateState(beforeReview);

  assert.equal(initialProjection.counts.proposed, 9);
  assert.equal(initialProjection.counts.selected, 9);
  assert.equal(initialProjection.counts.compiled, 9);
  assert.equal(initialProjection.counts.preflightPassed, 3);
  assert.equal(initialProjection.counts.preflightFailed, 6);
  assert.equal(initialProjection.counts.runnable, 3);
  assert.equal(repository.listSessions(APP_ID).length, 0);

  const decisions = [
    ['candidate_4', 'exclude'],
    ['candidate_5', 'exclude'],
    ['candidate_6', 'known_defect'],
    ['candidate_7', 'known_defect'],
    ['candidate_8', 'known_defect'],
    ['candidate_9', 'known_defect'],
  ];
  let reviewed = beforeReview;
  for (const [caseId, decision] of decisions) {
    reviewed = featureService.resolveIntakeDefect(APP_ID, intakeId, {
      preflightId: 'preflight-1',
      caseId,
      decision,
    });
  }

  const projection = projectIntakeCandidateState(reviewed);
  const candidateSnapshot = structuredClone(reviewed.candidateCases);
  const reviewedReadModel = projectTestDesignReadModel({ intake: reviewed });
  assert.equal(reviewed.status, 'validation_complete');
  assert.equal(reviewed.preflight.status, 'passed');
  assert.equal(reviewed.proposedCases.length, 9);
  assert.equal(reviewed.candidateCases.length, 9);
  assert.deepEqual(reviewed.candidateCases.map(record => record.originalProposal), originalProposals);
  assert.deepEqual(reviewed.selectedCaseIds, ['candidate_1', 'candidate_2', 'candidate_3']);
  assert.deepEqual(projection.finalRunnableCases.map(testCase => testCase.id), reviewed.selectedCaseIds);
  assert.deepEqual(projection.counts, {
    proposed: 9,
    selected: 9,
    compiled: 9,
    preflightPassed: 3,
    preflightFailed: 6,
    issues: 6,
    repairPending: 0,
    repaired: 0,
    knownDefect: 4,
    excluded: 2,
    finalIncluded: 3,
    runnable: 3,
    executed: 0,
    passed: 0,
    failed: 0,
  });
  assert.deepEqual(reviewedReadModel.counts, projection.counts);
  assert.deepEqual(reviewedReadModel.cases, candidateSnapshot);
  assert.deepEqual(reviewed.candidateCases, candidateSnapshot);
  assert.equal(reviewedReadModel.lifecycle.status, TEST_DESIGN_STATUSES.VALIDATION_COMPLETE);
  assert.equal(reviewedReadModel.lifecycle.gate, TEST_DESIGN_GATES.NEEDS_VALIDATION_APPROVAL);
  assert.equal(reviewedReadModel.readiness.finalRunnableScopeExists, true);
  assert.equal(reviewedReadModel.readiness.allowedToExecute, false);
  assert.deepEqual(
    reviewedReadModel.lifecycle,
    projectTestDesignLifecycle({ intake: reviewed }),
  );
  for (const [caseId, decision] of decisions) {
    const record = reviewed.candidateCases.find(candidateRecord => candidateRecord.id === caseId);
    assert.equal(record.decision.type, decision);
    assert.equal(record.finalScope.included, false);
    assert.equal(record.finalScope.reason, decision === 'exclude' ? 'excluded' : 'known_defect');
    assert.ok(record.history.some(entry => entry.status === record.status));
  }

  const session = repository.approveIntake(APP_ID, intakeId, {
    analysisId: reviewed.analysis.id,
    proposalRevision: reviewed.proposalRevision,
    caseIds: reviewed.selectedCaseIds,
    preparedPlans: reviewed.preflight.preparedPlans,
  });
  const converted = repository.getIntake(APP_ID, intakeId);
  const storedSession = repository.getSession(APP_ID, session.id);
  const plan = repository.getPlan(APP_ID, storedSession.planId);

  assert.equal(converted.candidateCases.length, 9);
  assert.equal(converted.proposedCases.length, 3);
  assert.equal(storedSession.candidateCases.length, 9);
  assert.deepEqual(storedSession.finalIncludedCaseIds, ['candidate_1', 'candidate_2', 'candidate_3']);
  assert.equal(storedSession.draftCases.length, 3);
  assert.equal(plan.items.length, 3);
  assert.equal(plan.preparationStatus, 'ready');
  const readyReadModel = projectTestDesignReadModel({
    intake: converted,
    session: storedSession,
    plan,
  });
  assert.equal(readyReadModel.lifecycle.status, TEST_DESIGN_STATUSES.READY_TO_RUN);
  assert.equal(readyReadModel.counts.proposed, 9);
  assert.equal(readyReadModel.counts.selected, 9);
  assert.equal(readyReadModel.counts.runnable, 3);
  assert.equal(readyReadModel.readiness.planReady, true);
  assert.equal(readyReadModel.readiness.allowedToExecute, true);
  assert.deepEqual(readyReadModel.blockers, []);
  assert.deepEqual(
    storedSession.candidateCases.map(record => record.originalProposal.id),
    cases.map(testCase => testCase.id),
  );
});

test('candidate selection and proposal editing preserve original proposal identity and values', t => {
  const repository = fixture(t);
  const cases = [candidate(1), candidate(2)];
  const intake = repository.createIntake(APP_ID);
  repository.updateIntake(APP_ID, intake.id, {
    status: 'waiting_for_confirmation',
    analysis: analysis(cases),
    proposedCases: cases,
    contracts: cases,
    selectedCaseIds: cases.map(testCase => testCase.id),
    proposalRevision: 1,
  });
  const original = repository.getIntake(APP_ID, intake.id).candidateCases[0].originalProposal;
  const edited = { ...cases[0], title: 'Edited candidate title', priority: 'low' };

  repository.updateIntake(APP_ID, intake.id, {
    proposedCases: [edited, cases[1]],
    contracts: [edited, cases[1]],
    selectedCaseIds: [edited.id],
    proposalRevision: 2,
  });

  const restored = repository.getIntake(APP_ID, intake.id);
  assert.equal(restored.candidateCases.length, 2);
  assert.deepEqual(restored.candidateCases[0].originalProposal, original);
  assert.equal(restored.candidateCases[0].currentProposal.title, 'Edited candidate title');
  assert.equal(restored.candidateCases[0].priority, 'low');
  assert.equal(restored.candidateCases[1].selected, false);
  assert.equal(restored.proposedCases.length, 2);

  restored.candidateCases[0].originalProposal.title = 'Mutated outside repository';
  assert.equal(repository.getIntake(APP_ID, intake.id).candidateCases[0].originalProposal.title, original.title);
});

test('candidate read state uses recovery authority instead of legacy Auto Fix actions', t => {
  const repository = fixture(t);
  const testCase = candidate(1);
  const intake = repository.createIntake(APP_ID);
  repository.updateIntake(APP_ID, intake.id, {
    status: 'preflight_blocked',
    analysis: analysis([testCase]),
    proposedCases: [testCase],
    contracts: [testCase],
    selectedCaseIds: [testCase.id],
    proposalRevision: 1,
    preflight: {
      id: 'preflight-legacy',
      status: 'needs_review',
      completedCases: 0,
      totalCases: 1,
      preparedPlans: [],
      caseResults: [{ caseId: testCase.id, status: 'failed' }],
      caseIssues: [{
        id: 'issue-legacy',
        caseId: testCase.id,
        caseTitle: testCase.title,
        type: 'preparation_error',
        status: 'unresolved',
        availableActions: ['auto_fix', 'review_manually'],
        recoveryAuthority: 'human_review',
      }],
      selectorCorrections: [],
      excludedDefects: [],
      blockedIssue: { caseId: testCase.id },
    },
  });

  const projection = projectIntakeCandidateState(repository.getIntake(APP_ID, intake.id));
  assert.equal(projection.candidateCases[0].status, 'issue_review');
  assert.equal(projection.counts.repairPending, 0);

  repository.updateIntake(APP_ID, intake.id, {
    preflight: {
      ...repository.getIntake(APP_ID, intake.id).preflight,
      caseIssues: [{
        ...repository.getIntake(APP_ID, intake.id).preflight.caseIssues[0],
        availableActions: ['review_manually'],
        recoveryAuthority: 'automatic',
      }],
    },
  });
  const automatic = projectIntakeCandidateState(repository.getIntake(APP_ID, intake.id));
  assert.equal(automatic.candidateCases[0].status, 'repair_pending');
  assert.equal(automatic.counts.repairPending, 1);
});
