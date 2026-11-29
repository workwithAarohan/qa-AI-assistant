import {
  projectCandidateCaseState,
  projectIntakeCandidateState,
} from './repository.js';
import {
  TEST_DESIGN_GATES,
  TEST_DESIGN_PHASES,
  TEST_DESIGN_STATUSES,
  TEST_DESIGN_WAITING_FOR,
  projectTestDesignLifecycle,
} from './test-design-lifecycle.js';
import { normalizeSemanticCoverage } from './semantic-coverage.js';
import {
  projectTestDesignReview,
  testDesignReviewScopeHash,
} from './test-design-review.js';
import { testDesignPlanScopeHash } from './execution-scope.js';

export const TEST_DESIGN_BLOCKERS = Object.freeze({
  MISSING_CONTEXT: 'missing_context',
  REQUIREMENT_DECISIONS_REQUIRED: 'requirement_decisions_required',
  PROPOSAL_APPROVAL_REQUIRED: 'proposal_approval_required',
  PREFLIGHT_ISSUES_REQUIRE_DECISION: 'preflight_issues_require_decision',
  VALIDATION_APPROVAL_REQUIRED: 'validation_approval_required',
  REPAIR_APPROVAL_REQUIRED: 'repair_approval_required',
  FAILURE_REVIEW_REQUIRED: 'failure_review_required',
  CERTIFICATION_FAILURE_REVIEW: 'certification_failure_review',
  EXECUTION_FAILURE_REVIEW: 'execution_failure_review',
  NO_RUNNABLE_CASES: 'no_runnable_cases',
  PLAN_STATE_UNKNOWN: 'plan_state_unknown',
});

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function planItems(plan) {
  return Array.isArray(plan?.items) ? plan.items : [];
}

function planIsReady(plan) {
  const items = planItems(plan);
  if (!items.length || items.some(item => !Array.isArray(item.steps) || !item.steps.length)) return false;
  const status = String(plan?.status || '').toLowerCase();
  const preparationStatus = String(plan?.preparationStatus || '').toLowerCase();
  return status === 'ready' || preparationStatus === 'ready';
}

function executionCompleted(run) {
  return !!run && !['running', 'starting'].includes(String(run.status || '').toLowerCase());
}

function unresolvedIssueCount(candidateCases) {
  return candidateCases.filter(record => record.preflight?.issue
    && record.preflight.issue.status !== 'resolved'
    && !record.decision).length;
}

function blocker(code, message, count) {
  return {
    code,
    message,
    ...(Number.isFinite(count) ? { count } : {}),
  };
}

function lifecycleBlockers(lifecycle, issueCount) {
  switch (lifecycle.gate) {
    case TEST_DESIGN_GATES.NEEDS_CONTEXT:
      return [blocker(TEST_DESIGN_BLOCKERS.MISSING_CONTEXT, 'Testing context is required.')];
    case TEST_DESIGN_GATES.NEEDS_REQUIREMENT_DECISION:
      return [blocker(
        TEST_DESIGN_BLOCKERS.REQUIREMENT_DECISIONS_REQUIRED,
        'Requirement decisions must be resolved before cases can proceed.',
      )];
    case TEST_DESIGN_GATES.NEEDS_PROPOSAL_APPROVAL:
      return [blocker(TEST_DESIGN_BLOCKERS.PROPOSAL_APPROVAL_REQUIRED, 'The candidate proposal requires approval.')];
    case TEST_DESIGN_GATES.NEEDS_VALIDATION_REVIEW:
      return [blocker(
        TEST_DESIGN_BLOCKERS.PREFLIGHT_ISSUES_REQUIRE_DECISION,
        'Preflight issues require a QA decision.',
        issueCount,
      )];
    case TEST_DESIGN_GATES.NEEDS_VALIDATION_APPROVAL:
      return [blocker(
        TEST_DESIGN_BLOCKERS.VALIDATION_APPROVAL_REQUIRED,
        'Validated cases require approval before certification.',
      )];
    case TEST_DESIGN_GATES.NEEDS_REPAIR_APPROVAL:
      return [blocker(TEST_DESIGN_BLOCKERS.REPAIR_APPROVAL_REQUIRED, 'A repaired step requires QA approval.')];
    case TEST_DESIGN_GATES.NEEDS_FAILURE_REVIEW:
      if (lifecycle.status === TEST_DESIGN_STATUSES.CERTIFICATION_BLOCKED) {
        return [blocker(
          TEST_DESIGN_BLOCKERS.CERTIFICATION_FAILURE_REVIEW,
          'A certification failure requires QA review.',
        )];
      }
      if (lifecycle.status === TEST_DESIGN_STATUSES.EXECUTION_FAILED) {
        return [blocker(
          TEST_DESIGN_BLOCKERS.EXECUTION_FAILURE_REVIEW,
          'The completed execution contains a failure that requires review.',
        )];
      }
      return [blocker(TEST_DESIGN_BLOCKERS.FAILURE_REVIEW_REQUIRED, 'A failure requires QA review.')];
    default:
      if (lifecycle.status === TEST_DESIGN_STATUSES.PLAN_STATE_UNKNOWN) {
        return [blocker(
          TEST_DESIGN_BLOCKERS.PLAN_STATE_UNKNOWN,
          'The referenced plan snapshot is unavailable.',
        )];
      }
      return [];
  }
}

function emptyCandidateProjection() {
  return projectCandidateCaseState([]);
}

/**
 * Builds a read-only semantic view over the existing lifecycle, candidate,
 * plan, and run records. The lifecycle remains authoritative for workflow
 * gates; this projection only explains scope and readiness.
 */
export function projectTestDesignReadModel({
  intake = null,
  session = null,
  plan = null,
  run = null,
} = {}) {
  const lifecycle = projectTestDesignLifecycle({ intake, session, plan, run });
  const useSession = lifecycle.entity.type === 'session';
  const owner = useSession ? session : intake;
  const hasCandidateHistory = Array.isArray(owner?.candidateCases) && owner.candidateCases.length > 0;
  const candidateProjection = hasCandidateHistory
    ? (useSession
        ? projectCandidateCaseState(owner.candidateCases, { run })
        : projectIntakeCandidateState(owner, { run }))
    : emptyCandidateProjection();
  const readyPlan = planIsReady(plan);
  const planRunnableCount = readyPlan ? planItems(plan).length : 0;
  const counts = clone(candidateProjection.counts);
  const ambiguities = [...(lifecycle.ambiguities || [])];

  const approval = session?.executionApproval;
  const approvedCompiledScope = approval?.status === 'approved'
    && approval.planId === plan?.id
    && Number(approval.proposalRevision) === Number(session?.caseRevision)
    && approval.scopeHash === plan?.approvedExecutionScopeHash
    && approval.scopeHash === testDesignPlanScopeHash(plan);
  const compiledPlanCases = approvedCompiledScope && hasCandidateHistory
    ? planItems(plan).filter(item => candidateProjection.candidateCases.some(record =>
      record.id === String(item.draftCaseId || item.testCaseId || '')
      && record.selected
      && record.compilation.status === 'passed'
      && (!record.preflight.issue
        || record.preflight.issue.status === 'resolved'
        || !!record.decision)
    ))
    : [];
  const finalRunnableCases = compiledPlanCases.length
    ? compiledPlanCases.map(item => clone(item))
    : hasCandidateHistory
      ? candidateProjection.finalRunnableCases
      : readyPlan
        ? planItems(plan).map(item => clone(item))
        : [];
  if (approvedCompiledScope && compiledPlanCases.length) {
    counts.finalIncluded = compiledPlanCases.length;
    counts.runnable = compiledPlanCases.length;
  }

  if (!hasCandidateHistory && planRunnableCount) {
    counts.runnable = planRunnableCount;
    ambiguities.push('Candidate history is unavailable; runnable scope is derived from the immutable ready plan only.');
  }

  const issueCount = unresolvedIssueCount(candidateProjection.candidateCases);
  const blockers = lifecycleBlockers(lifecycle, issueCount);
  const candidatesProcessing = lifecycle.waitingFor === TEST_DESIGN_WAITING_FOR.SYSTEM
    && [
      TEST_DESIGN_PHASES.UNDERSTAND,
      TEST_DESIGN_PHASES.DECIDE,
      TEST_DESIGN_PHASES.VALIDATE,
    ].includes(lifecycle.phase);
  const finalRunnableScopeExists = finalRunnableCases.length > 0;
  const allowedToExecute = lifecycle.status === TEST_DESIGN_STATUSES.READY_TO_RUN
    && readyPlan
    && finalRunnableScopeExists;
  const validatedWithoutScope = hasCandidateHistory
    && lifecycle.phase === TEST_DESIGN_PHASES.VALIDATE
    && !candidatesProcessing
    && !finalRunnableScopeExists
    && counts.proposed > 0;

  if (validatedWithoutScope
    && !blockers.some(item => item.code === TEST_DESIGN_BLOCKERS.NO_RUNNABLE_CASES)) {
    blockers.push(blocker(
      TEST_DESIGN_BLOCKERS.NO_RUNNABLE_CASES,
      'No candidate currently satisfies the final runnable-scope requirements.',
    ));
  }

  const certification = intake?.certification || session?.certification || plan?.certification || null;
  const analysis = owner?.analysis || {};
  const semanticCases = hasCandidateHistory
    ? candidateProjection.candidateCases.map(record => record.currentProposal)
    : Array.isArray(analysis.proposedCases) ? analysis.proposedCases : owner?.draftCases || [];
  const semanticCoverage = normalizeSemanticCoverage(analysis.semanticCoverage, {
    requirementIntelligence: analysis.requirementIntelligence,
    cases: semanticCases,
    allowedEvidenceIds: [
      ...(analysis.facts || []).map(fact => fact.id),
      ...(analysis.conflicts || []).map(conflict => conflict.id),
      ...(intake?.reconnaissance?.browserEvidence || []).map(evidence => evidence.id),
    ],
  });
  const reviewEvidence = [
    ...(analysis.facts || []),
    ...(analysis.conflicts || []),
    ...(intake?.reconnaissance?.browserEvidence || []),
  ].map(item => ({ id: String(item.id), text: String(item.text || ''), kind: item.kind || item.type || 'evidence' }));
  const testDesignReview = projectTestDesignReview(analysis.testDesignReview, {
    requirementIntelligence: analysis.requirementIntelligence,
    cases: semanticCases,
    allowedEvidenceIds: reviewEvidence.map(item => item.id),
    scopeHash: testDesignReviewScopeHash({
      featureSummary: analysis.featureSummary || '',
      requirementIntelligence: analysis.requirementIntelligence,
      semanticCoverage,
      cases: semanticCases,
      gaps: analysis.gaps || [],
      evidence: reviewEvidence,
    }),
  });
  return {
    schemaVersion: 1,
    entity: clone(lifecycle.entity),
    lifecycle: clone(lifecycle),
    counts,
    cases: clone(candidateProjection.candidateCases),
    finalRunnableCases,
    readiness: {
      candidatesExist: counts.proposed > 0,
      candidatesProcessing,
      issuesRequireDecision: issueCount > 0
        || lifecycle.gate === TEST_DESIGN_GATES.NEEDS_VALIDATION_REVIEW,
      finalRunnableScopeExists,
      planReady: readyPlan,
      certificationComplete: String(certification?.status || '').toLowerCase() === 'completed',
      allowedToExecute,
      executionActive: lifecycle.status === TEST_DESIGN_STATUSES.EXECUTING,
      executionCompleted: executionCompleted(run),
      ready: allowedToExecute,
    },
    blockers,
    evidence: {
      candidateHistory: hasCandidateHistory ? 'complete' : 'unavailable',
      runnableScope: hasCandidateHistory ? 'candidate_cases' : readyPlan ? 'ready_plan' : 'unavailable',
      countsComplete: hasCandidateHistory,
    },
    semanticCoverage,
    testDesignReview,
    ambiguities,
  };
}
