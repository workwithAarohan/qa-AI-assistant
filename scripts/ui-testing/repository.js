import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { parseScenariosFromDoc } from '../applications/module-catalog.js';
import { validatePlan } from '../validator.js';
import { ANALYSIS_SCHEMA_VERSION } from './artifact-analysis.js';
import { STEP_GROUNDING_VERSION } from './step-grounding.js';
import {
  normalizeRecoveryAttempt,
  normalizeRecoveryAttempts,
  projectRecoveryAttemptLedger,
} from './recovery-attempt-ledger.js';
import {
  normalizeRecoveryDecisionEvaluation,
  normalizeRecoveryDecisionEvaluations,
  projectRecoveryDecisionEvaluations,
} from './recovery-decision-evaluation.js';
import { projectRecoveryObservability } from './recovery-observability.js';
import { RECOVERY_BUDGETS } from './recovery-policy.js';
import { testDesignPlanScopeHash } from './execution-scope.js';
import {
  emptyRequirementIntelligence,
  normalizeRequirementIntelligence,
} from './requirement-intelligence.js';
import {
  emptySemanticCoverage,
  normalizeCaseCoverage,
  normalizeSemanticCoverage,
} from './semantic-coverage.js';
import {
  emptyTestDesignReview,
  normalizeTestDesignReview,
  testDesignReviewScopeHash,
} from './test-design-review.js';
import { emptyTestStrategy, normalizeTestStrategy } from './test-strategy.js';
import { advanceTestDesignProcessClock } from './test-design-process-clock.js';
import { buildTestDesignProcessSummary } from './test-design-process-summary.js';

const SCHEMA_VERSION = 1;
const CANDIDATE_CASE_STATE_VERSION = 1;
const CASE_STATUSES = new Set(['draft', 'verified', 'review_required']);
const SESSION_STATUSES = new Set(['active', 'completed', 'archived']);
const INTAKE_STATUSES = new Set([
  'collecting_context',
  'analyzing',
  'awaiting_answers',
  'awaiting_layer_selection',
  'generating_cases',
  'waiting_for_confirmation',
  'reviewing_cases',
  'preflighting',
  'preparation_complete',
  'validation_complete',
  'preflight_blocked',
  'environment_blocked',
  'preparing_plan',
  'certifying',
  'awaiting_repair_review',
  'certification_blocked',
  'converting',
  'converted',
  'superseded',
  'failed',
]);
const TERMINAL_INTAKE_STATUSES = new Set(['converted', 'superseded']);
const LOCKED_INTAKE_STATUSES = new Set([
  'preparing_plan',
  'preflighting',
  'certifying',
  'awaiting_repair_review',
  'converting',
]);
const CERTIFICATION_STATUSES = new Set([
  'queued',
  'preparing',
  'running',
  'repairing',
  'awaiting_repair_review',
  'final_sweep',
  'blocked',
  'converting',
  'completed',
  'interrupted',
]);

function safeId(value, fallback = 'item') {
  return String(value || fallback).toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || fallback;
}

function titleCase(value) {
  return String(value || '').replace(/[-_]/g, ' ').replace(/\b\w/g, char => char.toUpperCase());
}

function now() {
  return new Date().toISOString();
}

function clone(value) {
  return structuredClone(value);
}

function emptyAnalysis() {
  return {
    schemaVersion: ANALYSIS_SCHEMA_VERSION,
    id: null,
    status: 'not_started',
    inputHash: null,
    analyzedAt: null,
    sourceSummaries: [],
    facts: [],
    conflicts: [],
    gaps: [],
    requirementIntelligence: emptyRequirementIntelligence(),
    semanticCoverage: emptySemanticCoverage(),
    testDesignReview: emptyTestDesignReview(),
    testStrategy: emptyTestStrategy(),
    riskCounts: { critical: 0, high: 0, medium: 0, low: 0 },
    proposedCases: [],
    proposalStatus: null,
    approvedAt: null,
    error: null,
  };
}

function emptyReconnaissance() {
  return {
    version: 1,
    status: 'not_started',
    inputHash: null,
    adapterId: null,
    adapterVersion: null,
    routes: [],
    browserEvidence: [],
    mismatches: [],
    environmentStatus: 'not_checked',
    browserContextAvailable: false,
    fallbackReason: null,
    snapshotHash: null,
    inspectedAt: null,
  };
}

function normalizeReconnaissance(reconnaissance) {
  if (!reconnaissance) return emptyReconnaissance();
  return {
    ...emptyReconnaissance(),
    ...reconnaissance,
    routes: Array.isArray(reconnaissance.routes) ? reconnaissance.routes : [],
    browserEvidence: Array.isArray(reconnaissance.browserEvidence) ? reconnaissance.browserEvidence : [],
    mismatches: Array.isArray(reconnaissance.mismatches) ? reconnaissance.mismatches : [],
  };
}

function normalizePreflight(preflight) {
  if (!preflight?.id) return null;
  return {
    id: String(preflight.id),
    status: String(preflight.status || 'interrupted'),
    mode: preflight.mode || 'sandbox',
    analysisId: preflight.analysisId || null,
    proposalRevision: Number(preflight.proposalRevision) || 0,
    completedCases: Number(preflight.completedCases) || 0,
    totalCases: Number(preflight.totalCases) || 0,
    currentCaseId: preflight.currentCaseId || null,
    preparationProgress: preflight.preparationProgress && typeof preflight.preparationProgress === 'object'
      ? {
          completedCases: Number(preflight.preparationProgress.completedCases) || 0,
          completedPreparations: Number(preflight.preparationProgress.completedPreparations) || 0,
          totalCases: Number(preflight.preparationProgress.totalCases) || 0,
          currentCaseId: preflight.preparationProgress.currentCaseId || null,
        }
      : null,
    executionProgress: preflight.executionProgress && typeof preflight.executionProgress === 'object'
      ? {
          completedCases: Number(preflight.executionProgress.completedCases) || 0,
          totalCases: Number(preflight.executionProgress.totalCases) || 0,
          currentCaseId: preflight.executionProgress.currentCaseId || null,
        }
      : null,
    caseResults: Array.isArray(preflight.caseResults) ? preflight.caseResults : [],
    preparedPlans: Array.isArray(preflight.preparedPlans) ? preflight.preparedPlans : [],
    selectorCorrections: Array.isArray(preflight.selectorCorrections) ? preflight.selectorCorrections : [],
    excludedDefects: Array.isArray(preflight.excludedDefects) ? preflight.excludedDefects : [],
    caseIssues: Array.isArray(preflight.caseIssues) ? preflight.caseIssues : [],
    recoveryTelemetry: Array.isArray(preflight.recoveryTelemetry) ? preflight.recoveryTelemetry : [],
    blockedIssue: preflight.blockedIssue || null,
    activity: preflight.activity || null,
    startedAt: preflight.startedAt || null,
    updatedAt: preflight.updatedAt || null,
    completedAt: preflight.completedAt || null,
  };
}

function normalizeCertification(certification) {
  if (!certification?.id) return null;
  const status = CERTIFICATION_STATUSES.has(certification.status)
    ? certification.status
    : 'interrupted';
  return {
    id: String(certification.id),
    status,
    proposalRevision: Number(certification.proposalRevision) || 0,
    cycle: Number(certification.cycle) || 0,
    maxCycles: Number(certification.maxCycles) || RECOVERY_BUDGETS.certification.cycles,
    currentCaseId: certification.currentCaseId || null,
    completedCases: Number(certification.completedCases) || 0,
    totalCases: Number(certification.totalCases) || 0,
    caseResults: Array.isArray(certification.caseResults) ? certification.caseResults : [],
    preparedPlans: Array.isArray(certification.preparedPlans) ? certification.preparedPlans : [],
    approvedRepairs: Array.isArray(certification.approvedRepairs) ? certification.approvedRepairs : [],
    pendingRepair: certification.pendingRepair || null,
    blockedFailure: certification.blockedFailure || null,
    activity: certification.activity || null,
    startedAt: certification.startedAt || null,
    updatedAt: certification.updatedAt || null,
    completedAt: certification.completedAt || null,
  };
}

function normalizeInitialAutoRun(value) {
  if (!value?.claimId) return null;
  return {
    claimId: String(value.claimId),
    runId: String(value.runId || ''),
    planId: String(value.planId || ''),
    certificationId: String(value.certificationId || ''),
    proposalRevision: Number(value.proposalRevision) || 0,
    scopeHash: value.scopeHash || null,
    mode: value.mode || 'automatic_after_approval',
    status: value.status || 'claimed',
    claimedAt: value.claimedAt || null,
    launchedAt: value.launchedAt || null,
    completedAt: value.completedAt || null,
    failedAt: value.failedAt || null,
    resultStatus: value.resultStatus || null,
    error: value.error || null,
  };
}

function semanticEvidenceIds(analysis, reconnaissance = null) {
  return [...new Set([
    ...(analysis?.facts || []).map(fact => String(fact.id)),
    ...(analysis?.conflicts || []).map(conflict => String(conflict.id)),
    ...(reconnaissance?.browserEvidence || []).map(evidence => String(evidence.id)),
  ])];
}

function testDesignReviewEvidence(analysis, reconnaissance = null) {
  return [
    ...(analysis?.facts || []),
    ...(analysis?.conflicts || []),
    ...(reconnaissance?.browserEvidence || []),
  ].map(item => ({ id: String(item.id), text: String(item.text || ''), kind: item.kind || item.type || 'evidence' }));
}

function normalizeStoredTestDesignReview(storedReview, analysis, cases, reconnaissance = null) {
  const evidence = testDesignReviewEvidence(analysis, reconnaissance);
  const scopeHash = testDesignReviewScopeHash({
    featureSummary: analysis.featureSummary || '',
    requirementIntelligence: analysis.requirementIntelligence,
    semanticCoverage: analysis.semanticCoverage,
    cases,
    gaps: analysis.gaps || [],
    evidence,
  });
  return normalizeTestDesignReview(storedReview, {
    requirementIntelligence: analysis.requirementIntelligence,
    cases,
    allowedEvidenceIds: evidence.map(item => item.id),
    scopeHash,
  });
}

function normalizeCaseForAnalysis(input, index, analysis, reconnaissance = null) {
  const testCase = normalizeDraftCase(input, index);
  const normalizedCoverage = normalizeCaseCoverage(input?.coverage, {
    requirementIntelligence: analysis?.requirementIntelligence,
    allowedEvidenceIds: semanticEvidenceIds(analysis, reconnaissance),
    caseId: testCase.id,
  });
  return {
    testCase: { ...testCase, coverage: normalizedCoverage.coverage },
    diagnostics: normalizedCoverage.diagnostics,
  };
}

function normalizeCasesForAnalysis(values, analysis, reconnaissance = null) {
  const diagnostics = [];
  const cases = (Array.isArray(values) ? values : []).map((value, index) => {
    const normalized = normalizeCaseForAnalysis(value, index, analysis, reconnaissance);
    diagnostics.push(...normalized.diagnostics);
    return normalized.testCase;
  });
  return { cases, diagnostics };
}

function revalidateCandidateCoverage(records, analysis, reconnaissance = null) {
  return normalizeCandidateCaseRecords(records).map((record, index) => ({
    ...record,
    originalProposal: normalizeCaseForAnalysis(record.originalProposal, index, analysis, reconnaissance).testCase,
    currentProposal: normalizeCaseForAnalysis(record.currentProposal, index, analysis, reconnaissance).testCase,
  }));
}

function normalizeSession(session) {
  if (!session) return null;
  const storedAnalysis = session.analysis || {};
  const analysis = { ...emptyAnalysis(), ...storedAnalysis };
  const reconnaissance = normalizeReconnaissance(session.reconnaissance);
  analysis.requirementIntelligence = normalizeRequirementIntelligence(storedAnalysis.requirementIntelligence, {
    sourceEvidenceIds: (analysis.facts || []).map(fact => fact.id),
    conflictEvidenceIds: (analysis.conflicts || []).map(conflict => conflict.id),
  });
  const rawDraftCases = Array.isArray(session.draftCases) ? session.draftCases : [];
  const rawProposedCases = Array.isArray(storedAnalysis.proposedCases)
    ? storedAnalysis.proposedCases
    : analysis.status === 'ready' ? rawDraftCases : [];
  const normalizedProposed = normalizeCasesForAnalysis(rawProposedCases, analysis);
  const draftCases = normalizeCasesForAnalysis(rawDraftCases, analysis).cases;
  analysis.proposedCases = normalizedProposed.cases;
  analysis.semanticCoverage = normalizeSemanticCoverage(storedAnalysis.semanticCoverage, {
    requirementIntelligence: analysis.requirementIntelligence,
    cases: analysis.proposedCases,
    allowedEvidenceIds: semanticEvidenceIds(analysis),
    relationshipDiagnostics: normalizedProposed.diagnostics,
  });
  analysis.testDesignReview = normalizeStoredTestDesignReview(
    storedAnalysis.testDesignReview,
    analysis,
    analysis.proposedCases,
  );
  analysis.testStrategy = normalizeTestStrategy(storedAnalysis.testStrategy, {
    allowedEvidenceIds: semanticEvidenceIds(analysis, reconnaissance),
  });
  const testStrategy = normalizeTestStrategy({
    ...analysis.testStrategy,
    ...(session.testStrategy || {}),
    recommendations: analysis.testStrategy.recommendations,
  }, { allowedEvidenceIds: semanticEvidenceIds(analysis, reconnaissance) });
  analysis.proposalStatus = storedAnalysis.proposalStatus
    || (analysis.status === 'ready' && draftCases.length ? 'approved' : null);
  return {
    ...session,
    analysis,
    reconnaissance,
    testStrategy,
    analysisStatus: session.analysisStatus || 'not_started',
    clarificationQuestions: Array.isArray(session.clarificationQuestions) ? session.clarificationQuestions : [],
    artifactIds: Array.isArray(session.artifactIds) ? session.artifactIds : [],
    conversation: Array.isArray(session.conversation) ? session.conversation : [],
    draftCases,
    caseRevision: Number(session.caseRevision) || 0,
    pendingCaseInstruction: session.pendingCaseInstruction || null,
    caseChangeHistory: Array.isArray(session.caseChangeHistory) ? session.caseChangeHistory.slice(-10) : [],
    candidateCases: revalidateCandidateCoverage(session.candidateCases, analysis),
    finalIncludedCaseIds: Array.isArray(session.finalIncludedCaseIds)
      ? session.finalIncludedCaseIds.map(String)
      : draftCases.map(testCase => testCase.id),
    certification: normalizeCertification(session.certification),
    initialAutoRun: normalizeInitialAutoRun(session.initialAutoRun),
    recoveryAttempts: normalizeRecoveryAttempts(session.recoveryAttempts),
    recoveryDecisionEvaluations: normalizeRecoveryDecisionEvaluations(session.recoveryDecisionEvaluations),
  };
}

function normalizeIntake(intake) {
  if (!intake) return null;
  const storedAnalysis = intake.analysis || {};
  const reconnaissance = normalizeReconnaissance(intake.reconnaissance);
  const staleAnalysis = !!storedAnalysis.id
    && Number(storedAnalysis.schemaVersion || 1) < ANALYSIS_SCHEMA_VERSION
    && !TERMINAL_INTAKE_STATUSES.has(intake.status);
  const analysis = { ...emptyAnalysis(), ...storedAnalysis };
  analysis.requirementIntelligence = normalizeRequirementIntelligence(storedAnalysis.requirementIntelligence, {
    sourceEvidenceIds: (analysis.facts || []).map(fact => fact.id),
    browserEvidenceIds: reconnaissance.browserEvidence.map(evidence => evidence.id),
    conflictEvidenceIds: (analysis.conflicts || []).map(conflict => conflict.id),
  });
  if (staleAnalysis) {
    analysis.status = 'stale';
    analysis.error = 'Source analysis is outdated. Analyze the retained files and conversation again.';
    analysis.gaps = [];
    analysis.proposedCases = [];
  }
  const normalizedProposed = normalizeCasesForAnalysis(
    Array.isArray(storedAnalysis.proposedCases) && !staleAnalysis ? storedAnalysis.proposedCases : [],
    analysis,
    reconnaissance,
  );
  analysis.proposedCases = normalizedProposed.cases;
  analysis.semanticCoverage = normalizeSemanticCoverage(staleAnalysis ? null : storedAnalysis.semanticCoverage, {
    requirementIntelligence: analysis.requirementIntelligence,
    cases: analysis.proposedCases,
    allowedEvidenceIds: semanticEvidenceIds(analysis, reconnaissance),
    relationshipDiagnostics: normalizedProposed.diagnostics,
  });
  analysis.testDesignReview = normalizeStoredTestDesignReview(
    staleAnalysis ? null : storedAnalysis.testDesignReview,
    analysis,
    analysis.proposedCases,
    reconnaissance,
  );
  analysis.testStrategy = normalizeTestStrategy(staleAnalysis ? null : storedAnalysis.testStrategy, {
    allowedEvidenceIds: semanticEvidenceIds(analysis, reconnaissance),
  });
  const testStrategy = normalizeTestStrategy({
    ...analysis.testStrategy,
    ...(intake.testStrategy || {}),
    recommendations: analysis.testStrategy.recommendations,
  }, { allowedEvidenceIds: semanticEvidenceIds(analysis, reconnaissance) });
  const normalized = {
    ...intake,
    status: staleAnalysis
      ? 'collecting_context'
      : INTAKE_STATUSES.has(intake.status) ? intake.status : 'collecting_context',
    title: String(intake.title || '').trim(),
    goal: String(intake.goal || '').trim(),
    featureTarget: intake.featureTarget || { mode: 'new', name: '' },
    artifactIds: Array.isArray(intake.artifactIds) ? intake.artifactIds : [],
    conversation: Array.isArray(intake.conversation) ? intake.conversation : [],
    analysis,
    testStrategy,
    proposedCases: !staleAnalysis && Array.isArray(intake.proposedCases)
      ? normalizeCasesForAnalysis(intake.proposedCases, analysis, reconnaissance).cases
      : analysis.proposedCases,
    proposalRevision: Number(intake.proposalRevision) || 0,
    selectedCaseIds: staleAnalysis
      ? []
      : Array.isArray(intake.selectedCaseIds) ? intake.selectedCaseIds.map(String) : [],
    caseChangeHistory: Array.isArray(intake.caseChangeHistory) ? intake.caseChangeHistory.slice(-10) : [],
    pendingCaseInstruction: intake.pendingCaseInstruction || null,
    activeQuestionGapId: staleAnalysis ? null : intake.activeQuestionGapId || null,
    draftGapAnswers: staleAnalysis || !intake.draftGapAnswers || typeof intake.draftGapAnswers !== 'object'
      ? {}
      : clone(intake.draftGapAnswers),
    reconnaissance: staleAnalysis ? emptyReconnaissance() : reconnaissance,
    contracts: !staleAnalysis && Array.isArray(intake.contracts)
      ? normalizeCasesForAnalysis(intake.contracts, analysis, reconnaissance).cases
      : [],
    preflight: staleAnalysis ? null : normalizePreflight(intake.preflight),
    certification: staleAnalysis ? null : normalizeCertification(intake.certification),
    recoveryAttempts: normalizeRecoveryAttempts(intake.recoveryAttempts),
    recoveryDecisionEvaluations: normalizeRecoveryDecisionEvaluations(intake.recoveryDecisionEvaluations),
    processClock: intake.processClock && typeof intake.processClock === 'object'
      ? {
          startedAt: intake.processClock.startedAt || null,
          elapsedMs: Math.max(0, Number(intake.processClock.elapsedMs) || 0),
          segmentStartedAt: intake.processClock.segmentStartedAt || null,
          stoppedAt: intake.processClock.stoppedAt || null,
          running: intake.processClock.running === true,
        }
      : null,
    convertedSessionId: intake.convertedSessionId || null,
    supersededAt: intake.supersededAt || null,
    supersededReason: intake.supersededReason || null,
  };
  normalized.candidateCases = staleAnalysis
    ? []
    : revalidateCandidateCoverage(projectCandidateCaseRecords(normalized, {
        previousRecords: intake.candidateCases,
        recordHistory: false,
      }), analysis, reconnaissance);
  return normalized;
}

function withoutTargetUrl(value) {
  if (!value) return value;
  const result = clone(value);
  delete result.targetUrl;
  return result;
}

export function definitionHash(testCase) {
  const definition = {
    objective: testCase.objective || '',
    preconditions: testCase.preconditions || [],
    expectedResults: testCase.expectedResults || [],
    featureId: testCase.featureId || '',
  };
  return crypto.createHash('sha256').update(JSON.stringify(definition)).digest('hex');
}

function defaultDocument(kind) {
  return { schemaVersion: SCHEMA_VERSION, [kind]: [] };
}

function normalizeDraftCase(input, index = 0) {
  const title = String(input.title || input.name || `Scenario ${index + 1}`).trim();
  const coverage = normalizeCaseCoverage(input.coverage, { validateReferences: false }).coverage;
  return {
    id: safeId(input.id || title, `scenario_${index + 1}`),
    title,
    objective: String(input.objective || input.description || '').trim(),
    preconditions: Array.isArray(input.preconditions) ? input.preconditions.map(String).filter(Boolean) : [],
    expectedResults: Array.isArray(input.expectedResults) ? input.expectedResults.map(String).filter(Boolean) : [],
    dependencies: Array.isArray(input.dependencies) ? input.dependencies.map(String).filter(Boolean) : [],
    priority: ['low', 'medium', 'high', 'critical'].includes(input.priority) ? input.priority : 'medium',
    layer: ['UI', 'API', 'DATA_VALIDATION', 'PERFORMANCE'].includes(String(input.layer || '').toUpperCase())
      ? String(input.layer).toUpperCase()
      : 'UI',
    route: input.route || null,
    requirementEvidenceIds: Array.isArray(input.requirementEvidenceIds)
      ? input.requirementEvidenceIds.map(String).filter(Boolean)
      : Array.isArray(input.evidenceIds) ? input.evidenceIds.map(String).filter(Boolean) : [],
    browserEvidenceIds: Array.isArray(input.browserEvidenceIds) ? input.browserEvidenceIds.map(String).filter(Boolean) : [],
    evidenceIds: Array.isArray(input.evidenceIds)
      ? input.evidenceIds.map(String).filter(Boolean)
      : Array.isArray(input.requirementEvidenceIds) ? input.requirementEvidenceIds.map(String).filter(Boolean) : [],
    expectedOutcomes: Array.isArray(input.expectedOutcomes)
      ? input.expectedOutcomes.filter(Boolean).map(outcome => typeof outcome === 'string'
        ? { description: outcome, evidenceIds: [] }
        : clone(outcome))
      : (Array.isArray(input.expectedResults) ? input.expectedResults : []).map(description => ({
          description: String(description),
          evidenceIds: [],
        })),
    testDataRows: Array.isArray(input.testDataRows) ? clone(input.testDataRows) : [],
    stateEffects: Array.isArray(input.stateEffects) ? input.stateEffects.map(String).filter(Boolean) : [],
    coverage,
    feasibility: ['ready', 'blocked', 'needs_context'].includes(input.feasibility)
      ? input.feasibility
      : 'needs_context',
    selected: input.selected !== false,
  };
}

function normalizeCandidateCaseRecord(input, index = 0) {
  if (!input) return null;
  const originalProposal = normalizeDraftCase(input.originalProposal || input.currentProposal || input, index);
  const currentProposal = normalizeDraftCase(input.currentProposal || input.originalProposal || input, index);
  return {
    schemaVersion: CANDIDATE_CASE_STATE_VERSION,
    id: String(input.id || originalProposal.id),
    originalProposal,
    currentProposal,
    sourceRequirement: {
      evidenceIds: Array.isArray(input.sourceRequirement?.evidenceIds)
        ? input.sourceRequirement.evidenceIds.map(String).filter(Boolean)
        : originalProposal.requirementEvidenceIds,
    },
    priority: currentProposal.priority,
    status: String(input.status || 'proposed'),
    selected: input.selected === true,
    compilation: {
      status: String(input.compilation?.status || 'not_started'),
      planHash: input.compilation?.planHash || null,
      attempts: Number(input.compilation?.attempts) || 0,
      error: input.compilation?.error || null,
      updatedAt: input.compilation?.updatedAt || null,
    },
    preflight: {
      status: String(input.preflight?.status || 'not_started'),
      result: input.preflight?.result ? clone(input.preflight.result) : null,
      issue: input.preflight?.issue ? clone(input.preflight.issue) : null,
      correction: input.preflight?.correction ? clone(input.preflight.correction) : null,
      updatedAt: input.preflight?.updatedAt || null,
    },
    decision: input.decision ? clone(input.decision) : null,
    finalScope: {
      included: input.finalScope?.included === true,
      reason: input.finalScope?.reason || 'not_ready',
      updatedAt: input.finalScope?.updatedAt || null,
    },
    history: Array.isArray(input.history) ? clone(input.history) : [],
    createdAt: input.createdAt || null,
    updatedAt: input.updatedAt || null,
  };
}

function normalizeCandidateCaseRecords(records) {
  return (Array.isArray(records) ? records : [])
    .map(normalizeCandidateCaseRecord)
    .filter(Boolean);
}

function candidateRecordSignature(record) {
  return JSON.stringify({
    status: record.status,
    selected: record.selected,
    compilation: record.compilation.status,
    preflight: record.preflight.status,
    decision: record.decision?.type || null,
    finalIncluded: record.finalScope.included,
    finalReason: record.finalScope.reason,
  });
}

function projectCandidateCaseRecords(intake, {
  previousRecords = intake?.candidateCases,
  recordHistory = false,
  transitionAt = intake?.updatedAt || null,
} = {}) {
  const previous = normalizeCandidateCaseRecords(previousRecords);
  const previousById = new Map(previous.map(record => [record.id, record]));
  const currentById = new Map();
  for (const collection of [
    intake?.analysis?.proposedCases,
    intake?.contracts,
    intake?.proposedCases,
  ]) {
    for (const testCase of Array.isArray(collection) ? collection : []) {
      const normalized = normalizeDraftCase(testCase);
      currentById.set(normalized.id, normalized);
    }
  }
  const ids = [...new Set([...previous.map(record => record.id), ...currentById.keys()])];
  const selectedIds = new Set((intake?.selectedCaseIds || []).map(String));
  const preflight = intake?.preflight || null;
  const results = new Map((preflight?.caseResults || []).map(result => [String(result.caseId), result]));
  const plans = new Map((preflight?.preparedPlans || []).map(plan => [String(plan.draftCaseId || plan.scenario), plan]));
  const corrections = new Map((preflight?.selectorCorrections || []).map(item => [String(item.caseId), item]));
  const issues = new Map();
  for (const issue of preflight?.caseIssues || []) issues.set(String(issue.caseId), issue);
  const at = transitionAt || new Date().toISOString();

  return ids.map((id, index) => {
    const prior = previousById.get(id) || null;
    const currentProposal = currentById.get(id) || prior?.currentProposal || prior?.originalProposal;
    if (!currentProposal) return null;
    const originalProposal = prior?.originalProposal || currentProposal;
    const selected = selectedIds.has(id);
    const result = results.get(id) || null;
    const plan = plans.get(id) || null;
    const issue = issues.get(id) || null;
    const correction = corrections.get(id) || null;
    const decision = issue?.decision
      ? {
          type: String(issue.decision),
          issueType: issue.type || null,
          reason: issue.error || null,
          decidedAt: issue.decidedAt || null,
        }
      : null;

    let compilationStatus = 'not_started';
    if (plan) compilationStatus = 'passed';
    else if (result?.planHash) compilationStatus = 'passed';
    else if (result?.status === 'failed') compilationStatus = 'failed';
    else if (preflight && selected) compilationStatus = ['queued', 'preparing'].includes(preflight.status)
      ? 'in_progress'
      : 'pending';

    let preflightStatus = 'not_started';
    if (result?.status === 'passed') preflightStatus = 'passed';
    else if (result?.status === 'failed') preflightStatus = 'failed';
    else if (preflight?.currentCaseId === id) preflightStatus = 'running';
    else if (preflight && selected) preflightStatus = 'pending';

    const unresolvedIssue = issue && issue.status !== 'resolved';
    const finalIncluded = selected && result?.status === 'passed' && !!plan && !unresolvedIssue;
    let finalReason = 'not_ready';
    if (decision?.type === 'exclude') finalReason = 'excluded';
    else if (decision?.type === 'known_defect') finalReason = 'known_defect';
    else if (!selected) finalReason = 'not_selected';
    else if (unresolvedIssue) finalReason = issue.type || 'issue_review';
    else if (finalIncluded) finalReason = 'preflight_passed';
    else if (preflightStatus === 'failed') finalReason = 'preflight_failed';
    else if (compilationStatus === 'failed') finalReason = 'compilation_failed';

    let status = selected ? 'selected' : 'proposed';
    if (compilationStatus === 'passed') status = 'compiled';
    if (preflightStatus === 'running' || preflightStatus === 'pending') status = 'preflighting';
    if (preflightStatus === 'passed') status = 'preflight_passed';
    if (preflightStatus === 'failed') status = issue?.recoveryAuthority === 'automatic'
      ? 'repair_pending'
      : 'issue_review';
    if (decision?.type === 'keep') status = 'kept';
    if (decision?.type === 'known_defect') status = 'known_defect';
    if (decision?.type === 'exclude') status = 'excluded';

    const next = normalizeCandidateCaseRecord({
      ...prior,
      id,
      originalProposal,
      currentProposal,
      sourceRequirement: {
        evidenceIds: originalProposal.requirementEvidenceIds?.length
          ? originalProposal.requirementEvidenceIds
          : originalProposal.evidenceIds,
      },
      priority: currentProposal.priority,
      status,
      selected,
      compilation: {
        status: compilationStatus,
        planHash: plan?.planHash || result?.planHash || null,
        attempts: issue && !plan ? Number(issue.attempts) || 0 : 0,
        error: compilationStatus === 'failed' ? issue?.error || result?.issue?.error || null : null,
        updatedAt: compilationStatus === prior?.compilation?.status ? prior?.compilation?.updatedAt : at,
      },
      preflight: {
        status: preflightStatus,
        result,
        issue,
        correction,
        updatedAt: preflightStatus === prior?.preflight?.status ? prior?.preflight?.updatedAt : at,
      },
      decision,
      finalScope: {
        included: finalIncluded,
        reason: finalReason,
        updatedAt: finalIncluded === prior?.finalScope?.included
          && finalReason === prior?.finalScope?.reason ? prior?.finalScope?.updatedAt : at,
      },
      history: prior?.history || [],
      createdAt: prior?.createdAt || intake?.createdAt || at,
      updatedAt: at,
    }, index);
    if (!recordHistory) return next;

    const history = [...(prior?.history || [])];
    if (!prior) history.push({ status: 'proposed', at: next.createdAt });
    if (!prior || candidateRecordSignature(prior) !== candidateRecordSignature(next)) {
      if (next.status !== 'proposed' || prior) {
        history.push({
          status: next.status,
          selected: next.selected,
          compilation: next.compilation.status,
          preflight: next.preflight.status,
          decision: next.decision?.type || null,
          finalIncluded: next.finalScope.included,
          reason: next.finalScope.reason,
          at,
        });
      }
    }
    return { ...next, history };
  }).filter(Boolean);
}

function executionCaseId(result) {
  return String(result?.draftCaseId || result?.testCaseId || result?.scenarioId || '');
}

export function projectCandidateCaseState(records, { run = null } = {}) {
  const candidateCases = normalizeCandidateCaseRecords(records);
  const finalRunnableCases = candidateCases
    .filter(record => record.finalScope.included
      && record.compilation.status === 'passed'
      && record.preflight.status === 'passed')
    .map(record => clone(record.currentProposal));
  const candidateIds = new Set(candidateCases.map(record => record.id));
  const executionResults = (Array.isArray(run?.results) ? run.results : [])
    .filter(result => candidateIds.has(executionCaseId(result)));
  const selectedForProcessing = candidateCases.filter(record =>
    record.selected
    || record.compilation.status !== 'not_started'
    || record.preflight.status !== 'not_started'
  );
  return {
    candidateCases: clone(candidateCases),
    finalRunnableCases,
    counts: {
      proposed: candidateCases.length,
      selected: selectedForProcessing.length,
      compiled: candidateCases.filter(record => record.compilation.status === 'passed').length,
      preflightPassed: candidateCases.filter(record => record.preflight.status === 'passed').length,
      preflightFailed: candidateCases.filter(record => record.preflight.status === 'failed').length,
      issues: candidateCases.filter(record => !!record.preflight.issue).length,
      repairPending: candidateCases.filter(record => record.status === 'repair_pending'
        || (record.preflight.issue?.status !== 'resolved'
          && record.preflight.issue?.recoveryAuthority === 'automatic')).length,
      repaired: candidateCases.filter(record => !!record.preflight.correction || record.preflight.result?.repaired === true).length,
      knownDefect: candidateCases.filter(record => record.decision?.type === 'known_defect').length,
      excluded: candidateCases.filter(record => record.decision?.type === 'exclude').length,
      finalIncluded: candidateCases.filter(record => record.finalScope.included).length,
      runnable: finalRunnableCases.length,
      executed: executionResults.length,
      passed: executionResults.filter(result => ['success', 'pass', 'passed', 'completed'].includes(String(result.status || '').toLowerCase())).length,
      failed: executionResults.filter(result => ['failed', 'fail', 'error'].includes(String(result.status || '').toLowerCase())).length,
    },
  };
}

export function projectIntakeCandidateState(intake, options = {}) {
  const candidateCases = projectCandidateCaseRecords(intake || {}, { recordHistory: false });
  return projectCandidateCaseState(candidateCases, options);
}

export function cachedPlanIsUsable(cached, expectedHash = null) {
  if (!cached?.steps?.length) return false;
  if (expectedHash && cached.definitionHash && cached.definitionHash !== expectedHash) return false;
  try {
    validatePlan(structuredClone({ ...cached, module: cached.module || 'feature', scenario: cached.scenario || 'scenario' }));
    return true;
  } catch {
    return false;
  }
}

export function createUiTestRepository({ root = process.cwd() } = {}) {
  const baseDir = path.join(root, 'data', 'ui-testing');

  function appDir(appId) {
    return path.join(baseDir, safeId(appId, 'testapp'));
  }

  function documentPath(appId, kind) {
    return path.join(appDir(appId), `${kind}.json`);
  }

  function readDocument(appId, kind) {
    const file = documentPath(appId, kind);
    if (!fs.existsSync(file)) return defaultDocument(kind);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { ...defaultDocument(kind), ...parsed, [kind]: Array.isArray(parsed[kind]) ? parsed[kind] : [] };
    } catch {
      return defaultDocument(kind);
    }
  }

  function writeDocument(appId, kind, value) {
    const dir = appDir(appId);
    fs.mkdirSync(dir, { recursive: true });
    const file = documentPath(appId, kind);
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ ...value, schemaVersion: SCHEMA_VERSION }, null, 2), 'utf8');
    fs.renameSync(temp, file);
  }

  function migrateApplication(app, docs, getCachedPlan) {
    const library = readDocument(app.id, 'library');
    library.features ||= [];
    library.testCases ||= [];
    let changed = false;

    for (const doc of docs) {
      const featureId = safeId(doc.name);
      if (!library.features.some(feature => feature.id === featureId)) {
        const description = doc.content.match(/##\s*Description\s*\n([\s\S]*?)(?=\n##|$)/i)?.[1]?.trim()?.split('\n')[0] || '';
        library.features.push({
          id: featureId,
          appId: app.id,
          name: titleCase(doc.name),
          description,
          sourceReferences: [{ type: 'markdown', path: doc.path || `${doc.name}.md` }],
          createdAt: now(),
          updatedAt: now(),
        });
        changed = true;
      }

      for (const scenario of parseScenariosFromDoc(doc)) {
        const id = `${featureId}__${safeId(scenario.id)}`;
        const cached = getCachedPlan?.(app.id, scenario.module, scenario.id) || null;
        const existing = library.testCases.find(testCase => testCase.id === id);
        if (!existing) {
          const testCase = {
            id,
            appId: app.id,
            type: 'ui',
            featureId,
            scenarioId: scenario.id,
            title: titleCase(scenario.name),
            objective: scenario.description,
            preconditions: [],
            expectedResults: [scenario.description],
            dependencies: [],
            origin: 'imported',
            status: 'draft',
            version: 1,
            stepReadiness: cachedPlanIsUsable(cached) ? 'ready' : 'needs_preparation',
            definitionHash: '',
            lastResult: null,
            lastRunAt: null,
            createdAt: now(),
            updatedAt: now(),
          };
          testCase.definitionHash = definitionHash(testCase);
          library.testCases.push(testCase);
          changed = true;
        } else {
          if (!existing.type) {
            existing.type = 'ui';
            changed = true;
          }
          const readiness = cachedPlanIsUsable(cached, existing.definitionHash) ? 'ready' : 'needs_preparation';
          if (existing.stepReadiness !== readiness) {
            existing.stepReadiness = readiness;
            existing.updatedAt = now();
            changed = true;
          }
        }
      }
    }

    for (const testCase of library.testCases) {
      if (testCase.type) continue;
      testCase.type = 'ui';
      testCase.updatedAt = now();
      changed = true;
    }

    if (changed) writeDocument(app.id, 'library', library);
    return getLibrary(app.id);
  }

  function getLibrary(appId) {
    const library = readDocument(appId, 'library');
    return clone({ features: library.features || [], testCases: library.testCases || [] });
  }

  function getTestCase(appId, testCaseId) {
    return getLibrary(appId).testCases.find(testCase => testCase.id === testCaseId) || null;
  }

  function resolvePlanCases(testCases, selectedIds) {
    const byId = new Map(testCases.map(testCase => [testCase.id, testCase]));
    const selected = new Set(selectedIds);
    const autoAdded = new Set();
    const visitDependencies = id => {
      const testCase = byId.get(id);
      if (!testCase) throw new Error(`Unknown test case: ${id}`);
      for (const dependencyId of testCase.dependencies || []) {
        if (!byId.has(dependencyId)) throw new Error(`Missing dependency ${dependencyId} required by ${id}.`);
        if (!selected.has(dependencyId)) {
          selected.add(dependencyId);
          autoAdded.add(dependencyId);
          visitDependencies(dependencyId);
        }
      }
    };
    [...selected].forEach(visitDependencies);

    const ordered = [];
    const visiting = new Set();
    const visited = new Set();
    const visit = id => {
      if (visited.has(id)) return;
      if (visiting.has(id)) throw new Error(`Circular test dependency involving ${id}.`);
      visiting.add(id);
      const testCase = byId.get(id);
      for (const dependencyId of testCase.dependencies || []) if (selected.has(dependencyId)) visit(dependencyId);
      visiting.delete(id);
      visited.add(id);
      ordered.push({ ...testCase, autoAdded: autoAdded.has(id) });
    };
    [...selected].forEach(visit);
    return ordered;
  }

  function createPlan(appId, input, getCachedPlan) {
    const selectedIds = [...new Set((input.testCaseIds || []).map(String))];
    if (!selectedIds.length) throw new Error('Select at least one test case.');
    const library = getLibrary(appId);
    const cases = resolvePlanCases(library.testCases, selectedIds);
    const createdAt = now();
    const items = cases.map((testCase, index) => {
      const cached = getCachedPlan?.(appId, testCase.featureId, testCase.scenarioId) || null;
      const cacheMatches = cachedPlanIsUsable(cached, testCase.definitionHash);
      return {
        order: index,
        testCaseId: testCase.id,
        version: testCase.version,
        definitionHash: testCase.definitionHash,
        featureId: testCase.featureId,
        scenarioId: testCase.scenarioId,
        title: testCase.title,
        objective: testCase.objective,
        status: testCase.status,
        autoAdded: !!testCase.autoAdded,
        steps: cacheMatches ? cached.steps : [],
      };
    });
    const commonFeature = new Set(items.map(item => item.featureId)).size === 1 ? titleCase(items[0].featureId) : null;
    const generatedName = items.length === 1
      ? items[0].title
      : commonFeature ? `${commonFeature} regression: ${items.length} tests` : `Cross-feature plan: ${items.length} tests`;
    const plan = {
      id: crypto.randomUUID(),
      appId,
      name: String(input.name || generatedName).trim(),
      source: input.source || 'library_selection',
      featureSessionId: input.featureSessionId || null,
      status: items.every(item => item.steps.length) ? 'ready' : 'draft',
      preparationStatus: items.every(item => item.steps.length) ? 'ready' : 'needs_preparation',
      containsDrafts: items.some(item => item.status !== 'verified'),
      items,
      createdAt,
      updatedAt: createdAt,
    };
    const plans = readDocument(appId, 'plans');
    plans.plans.push(plan);
    writeDocument(appId, 'plans', plans);
    return clone(plan);
  }

  function createSessionPlan(appId, sessionId, input = {}) {
    const session = getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    const selectedIds = new Set((input.draftCaseIds || []).map(String));
    const selected = session.draftCases.filter(draftCase => selectedIds.has(draftCase.id));
    if (!selected.length) throw new Error('Select at least one draft case.');
    const createdAt = now();
    const featureId = session.featureTarget?.id || safeId(session.featureTarget?.name || session.title);
    const plan = {
      id: crypto.randomUUID(),
      appId,
      name: String(input.name || `${session.title} plan`).trim(),
      source: 'feature_session',
      featureSessionId: session.id,
      status: 'draft',
      preparationStatus: 'needs_preparation',
      containsDrafts: true,
      items: selected.map((draftCase, index) => ({
        order: index,
        testCaseId: null,
        draftCaseId: draftCase.id,
        version: 1,
        definitionHash: crypto.createHash('sha256').update(JSON.stringify(draftCase)).digest('hex'),
        featureId,
        scenarioId: draftCase.id,
        title: draftCase.title,
        objective: draftCase.objective,
        status: 'session_draft',
        autoAdded: false,
        steps: [],
      })),
      createdAt,
      updatedAt: createdAt,
    };
    const plans = readDocument(appId, 'plans');
    plans.plans.push(plan);
    writeDocument(appId, 'plans', plans);
    updateSession(appId, sessionId, { planId: plan.id });
    return clone(plan);
  }

  function getPlan(appId, planId) {
    const stored = readDocument(appId, 'plans').plans.find(plan => plan.id === planId) || null;
    const plan = withoutTargetUrl(stored);
    if (!plan?.featureSessionId) return plan;
    const staleGrounding = plan.items.some(item =>
      item.steps?.length && Number(item.groundingVersion || 0) < STEP_GROUNDING_VERSION
    );
    if (!staleGrounding) return plan;
    return {
      ...plan,
      status: 'draft',
      preparationStatus: 'needs_preparation',
      items: plan.items.map(item => Number(item.groundingVersion || 0) < STEP_GROUNDING_VERSION
        ? { ...item, steps: [], groundingVersion: null, preparationContextHash: null }
        : item),
    };
  }

  function updatePlan(appId, planId, changes) {
    const plans = readDocument(appId, 'plans');
    const plan = plans.plans.find(item => item.id === planId);
    if (!plan) throw new Error('Plan not found.');
    if (changes.items) plan.items = changes.items;
    if (changes.status) plan.status = changes.status;
    if (changes.preparationStatus) plan.preparationStatus = changes.preparationStatus;
    if (changes.name) plan.name = String(changes.name).trim();
    if (changes.certification !== undefined) plan.certification = clone(changes.certification);
    if (changes.approvedExecutionScopeHash !== undefined) {
      plan.approvedExecutionScopeHash = changes.approvedExecutionScopeHash || null;
    }
    plan.updatedAt = now();
    writeDocument(appId, 'plans', plans);
    return withoutTargetUrl(plan);
  }

  function reorderPlan(appId, planId, orderedIds) {
    const plan = getPlan(appId, planId);
    if (!plan) throw new Error('Plan not found.');
    const byId = new Map(plan.items.map(item => [item.testCaseId || item.draftCaseId, item]));
    if (orderedIds.length !== plan.items.length || orderedIds.some(id => !byId.has(id))) throw new Error('Plan order must include every selected test case once.');
    const positions = new Map(orderedIds.map((id, index) => [id, index]));
    const library = getLibrary(appId);
    const cases = new Map(library.testCases.map(item => [item.id, item]));
    for (const id of orderedIds) {
      for (const dependency of cases.get(id)?.dependencies || []) {
        if (positions.has(dependency) && positions.get(dependency) > positions.get(id)) throw new Error(`${dependency} must run before ${id}.`);
      }
    }
    return updatePlan(appId, planId, { items: orderedIds.map((id, index) => ({ ...byId.get(id), order: index })) });
  }

  function createSession(appId, input) {
    const title = String(input.title || '').trim();
    const goal = String(input.goal || '').trim();
    const isDraft = input.draft === true;
    if (!isDraft && (!title || !goal)) throw new Error('Session title and testing goal are required.');
    const sessions = readDocument(appId, 'sessions');
    const createdAt = now();
    const session = {
      id: crypto.randomUUID(),
      appId,
      title: title || 'Untitled feature session',
      goal,
      featureTarget: input.featureId ? { mode: 'existing', id: safeId(input.featureId) } : { mode: 'new', name: String(input.featureName || title).trim() },
      type: 'feature',
      status: 'active',
      analysisStatus: 'not_started',
      clarificationQuestions: [],
      analysis: emptyAnalysis(),
      artifactIds: [],
      conversation: [],
      draftCases: [],
      caseRevision: 0,
      pendingCaseInstruction: null,
      testStrategy: emptyTestStrategy(),
      reconnaissance: emptyReconnaissance(),
      caseChangeHistory: [],
      candidateCases: [],
      finalIncludedCaseIds: [],
      recoveryAttempts: normalizeRecoveryAttempts(input.recoveryAttempts),
      recoveryDecisionEvaluations: normalizeRecoveryDecisionEvaluations(input.recoveryDecisionEvaluations),
      planId: null,
      runIds: [],
      initialAutoRun: null,
      promotedDraftCaseIds: [],
      createdAt,
      updatedAt: createdAt,
    };
    sessions.sessions.unshift(session);
    writeDocument(appId, 'sessions', sessions);
    return clone(session);
  }

  function createIntake(appId) {
    const intakes = readDocument(appId, 'intakes');
    const createdAt = now();
    const intake = {
      id: crypto.randomUUID(),
      appId,
      status: 'collecting_context',
      title: '',
      goal: '',
      featureTarget: { mode: 'new', name: '' },
      artifactIds: [],
      conversation: [],
      analysis: emptyAnalysis(),
      testStrategy: emptyTestStrategy(),
      reconnaissance: emptyReconnaissance(),
      proposedCases: [],
      candidateCases: [],
      proposalRevision: 0,
      selectedCaseIds: [],
      caseChangeHistory: [],
      pendingCaseInstruction: null,
      activeQuestionGapId: null,
      draftGapAnswers: {},
      reconnaissance: emptyReconnaissance(),
      contracts: [],
      preflight: null,
      certification: null,
      recoveryAttempts: [],
      recoveryDecisionEvaluations: [],
      processClock: null,
      convertedSessionId: null,
      supersededAt: null,
      supersededReason: null,
      createdAt,
      updatedAt: createdAt,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    };
    intakes.intakes.unshift(intake);
    writeDocument(appId, 'intakes', intakes);
    return clone(intake);
  }

  function getIntake(appId, intakeId) {
    return normalizeIntake(readDocument(appId, 'intakes').intakes.find(intake => intake.id === intakeId) || null);
  }

  function intakeExpired(intake) {
    return !!intake?.expiresAt && Date.parse(intake.expiresAt) <= Date.now();
  }

  function assertIntakeMutable(appId, intakeId) {
    const intake = getIntake(appId, intakeId);
    if (!intake) throw new Error('Test design intake not found.');
    if (intakeExpired(intake)) throw new Error('This Test Design intake has expired.');
    if (TERMINAL_INTAKE_STATUSES.has(intake.status)) {
      throw new Error(`This Test Design intake is ${intake.status} and can no longer be changed.`);
    }
    if (LOCKED_INTAKE_STATUSES.has(intake.status) && intake.certification?.id) {
      throw new Error('This Test Design is being certified and cannot be changed.');
    }
    if (intake.status === 'converting') throw new Error('This Test Design is already being created.');
    return intake;
  }

  function updateIntake(appId, intakeId, changes = {}, { allowTerminal = false } = {}) {
    const intakes = readDocument(appId, 'intakes');
    const intake = intakes.intakes.find(item => item.id === intakeId);
    if (!intake) throw new Error('Test design intake not found.');
    if (!allowTerminal) {
      if (intakeExpired(intake)) throw new Error('This Test Design intake has expired.');
      if (TERMINAL_INTAKE_STATUSES.has(intake.status) || intake.status === 'converting') {
        throw new Error(`This Test Design intake is ${intake.status} and can no longer be changed.`);
      }
    }
    const previous = normalizeIntake(intake);
    const previousStatus = intake.status;
    const analysisChanged = changes.analysis !== undefined
      && (changes.analysis?.id || null) !== (intake.analysis?.id || null);
    if (changes.status !== undefined && !INTAKE_STATUSES.has(changes.status)) throw new Error('Invalid Test Design intake status.');
    if (changes.title !== undefined) intake.title = String(changes.title).trim().slice(0, 100);
    if (changes.goal !== undefined) intake.goal = String(changes.goal).trim().slice(0, 2000);
    if (changes.featureId !== undefined || changes.featureName !== undefined) {
      intake.featureTarget = changes.featureId
        ? { mode: 'existing', id: safeId(changes.featureId) }
        : { mode: 'new', name: String(changes.featureName || intake.title).trim().slice(0, 80) };
    }
    for (const key of [
      'status', 'artifactIds', 'conversation', 'expiresAt', 'analysis', 'proposedCases', 'proposalRevision',
      'selectedCaseIds', 'caseChangeHistory', 'pendingCaseInstruction', 'activeQuestionGapId',
      'draftGapAnswers',
      'testStrategy',
      'reconnaissance', 'contracts', 'preflight', 'certification',
      'convertedSessionId', 'supersededAt', 'supersededReason',
    ]) {
      if (changes[key] !== undefined) intake[key] = clone(changes[key]);
    }
    intake.updatedAt = now();
    if (changes.status !== undefined && changes.status !== previousStatus) {
      intake.processClock = advanceTestDesignProcessClock(intake.processClock, previousStatus, changes.status, intake.updatedAt);
    }
    intake.candidateCases = projectCandidateCaseRecords(intake, {
      previousRecords: analysisChanged ? [] : previous.candidateCases,
      recordHistory: true,
      transitionAt: intake.updatedAt,
    });
    writeDocument(appId, 'intakes', intakes);
    return clone(normalizeIntake(intake));
  }

  function addIntakeConversation(appId, intakeId, role, input) {
    const intake = assertIntakeMutable(appId, intakeId);
    const message = typeof input === 'object' && input
      ? {
          id: input.id || crypto.randomUUID(),
          role,
          text: String(input.text || ''),
          kind: input.kind || 'text',
          structured: input.structured ? clone(input.structured) : undefined,
          at: input.at || now(),
        }
      : { id: crypto.randomUUID(), role, text: String(input), kind: 'text', at: now() };
    return updateIntake(appId, intakeId, {
      conversation: [...intake.conversation, message].slice(-100),
    });
  }

  function addIntakeMilestone(appId, intakeId, text, structured = null) {
    const intake = getIntake(appId, intakeId);
    if (!intake) throw new Error('Test design intake not found.');
    const message = {
      id: crypto.randomUUID(),
      role: 'agent',
      text: String(text || ''),
      kind: 'certification',
      structured: structured ? clone(structured) : undefined,
      at: now(),
    };
    return updateIntake(appId, intakeId, {
      conversation: [...intake.conversation, message].slice(-100),
    }, { allowTerminal: true });
  }

  function supersedeIntake(appId, intakeId, reason = 'context_changed') {
    const intake = getIntake(appId, intakeId);
    if (!intake) return null;
    if (intake.status === 'converted' || intake.status === 'superseded') return intake;
    if (intake.certification?.id && [
      'preflighting',
      'preparing_plan',
      'certifying',
      'awaiting_repair_review',
      'converting',
    ].includes(intake.status)) {
      return intake;
    }
    return updateIntake(appId, intakeId, {
      status: 'superseded',
      supersededAt: now(),
      supersededReason: String(reason || 'context_changed').slice(0, 80),
      activeQuestionGapId: null,
    }, { allowTerminal: true });
  }

  function deleteIntake(appId, intakeId, { preserveArtifacts = false } = {}) {
    const intakes = readDocument(appId, 'intakes');
    const before = intakes.intakes.length;
    intakes.intakes = intakes.intakes.filter(intake => intake.id !== intakeId);
    if (intakes.intakes.length === before) return false;
    writeDocument(appId, 'intakes', intakes);
    if (!preserveArtifacts) {
      const artifacts = readDocument(appId, 'artifacts');
      artifacts.artifacts = artifacts.artifacts.filter(artifact => artifact.sessionId !== intakeId);
      writeDocument(appId, 'artifacts', artifacts);
      const artifactDir = path.resolve(appDir(appId), 'artifacts', safeId(intakeId));
      const artifactRoot = path.resolve(appDir(appId), 'artifacts');
      if (artifactDir.startsWith(`${artifactRoot}${path.sep}`) && fs.existsSync(artifactDir)) {
        fs.rmSync(artifactDir, { recursive: true, force: true });
      }
    }
    return true;
  }

  function convertIntake(appId, intakeId, { preparedPlans = [], executionApproval = null } = {}) {
    const intake = getIntake(appId, intakeId);
    if (!intake) throw new Error('Test design intake not found.');
    if (intake.status === 'converted' && intake.convertedSessionId) {
      const existing = getSession(appId, intake.convertedSessionId);
      if (existing) {
        return {
          ...existing,
          preparedPlan: existing.planId ? getPlan(appId, existing.planId) : null,
        };
      }
    }
    if (intake.analysis?.proposalStatus !== 'approved' || !intake.proposedCases.length) {
      throw new Error('Finalize and approve the proposed test cases before creating the Test Design.');
    }
    if (intake.title.length < 4 || intake.goal.length < 12) {
      throw new Error('A meaningful title and testing goal are required before creating the test design.');
    }
    updateIntake(appId, intakeId, { status: 'converting' }, { allowTerminal: true });
    const input = {
      title: intake.title,
      goal: intake.goal,
      ...(intake.featureTarget?.mode === 'existing'
        ? { featureId: intake.featureTarget.id }
        : { featureName: intake.featureTarget?.name || intake.title }),
      recoveryAttempts: intake.recoveryAttempts,
      recoveryDecisionEvaluations: intake.recoveryDecisionEvaluations,
      testStrategy: intake.testStrategy,
      reconnaissance: intake.reconnaissance,
      sourceIntakeId: intakeId,
    };
    let session = null;
    const artifactSnapshot = readDocument(appId, 'artifacts');
    const planSnapshot = readDocument(appId, 'plans');
    const artifactRoot = path.resolve(appDir(appId), 'artifacts');
    const oldDir = path.resolve(artifactRoot, safeId(intakeId));
    let newDir = null;
    try {
      session = createSession(appId, input);
      const artifacts = readDocument(appId, 'artifacts');
      const ownedArtifacts = artifacts.artifacts.filter(artifact => artifact.sessionId === intakeId);
      newDir = path.resolve(artifactRoot, safeId(session.id));
      if (oldDir.startsWith(`${artifactRoot}${path.sep}`) && newDir.startsWith(`${artifactRoot}${path.sep}`) && fs.existsSync(oldDir)) {
        fs.renameSync(oldDir, newDir);
      }
      const oldPrefix = path.join('artifacts', safeId(intakeId));
      const newPrefix = path.join('artifacts', safeId(session.id));
      for (const artifact of ownedArtifacts) {
        artifact.sessionId = session.id;
        if (artifact.storagePath) artifact.storagePath = artifact.storagePath.replace(oldPrefix, newPrefix);
        if (artifact.extractedTextPath) artifact.extractedTextPath = artifact.extractedTextPath.replace(oldPrefix, newPrefix);
      }
      if (ownedArtifacts.length) writeDocument(appId, 'artifacts', artifacts);
      session = updateSession(appId, session.id, {
        sourceIntakeId: intakeId,
        artifactIds: ownedArtifacts.map(artifact => artifact.id),
        conversation: intake.conversation,
        analysis: intake.analysis,
        testStrategy: intake.testStrategy,
        reconnaissance: intake.reconnaissance,
        analysisStatus: 'ready',
        draftCases: intake.proposedCases,
        candidateCases: intake.candidateCases,
        finalIncludedCaseIds: intake.proposedCases.map(testCase => testCase.id),
        caseRevision: intake.proposalRevision,
        certification: intake.certification,
        ...(executionApproval ? { executionApproval } : {}),
      });
      const preparedByCaseId = new Map(preparedPlans.map(plan => [String(plan.draftCaseId || plan.scenario), plan]));
      const plan = createSessionPlan(appId, session.id, {
        draftCaseIds: intake.proposedCases.map(testCase => testCase.id),
      });
      const preparedItems = plan.items.map(item => {
        const prepared = preparedByCaseId.get(String(item.draftCaseId));
        if (!prepared?.steps?.length) {
          throw new Error(`Prepared steps are missing for "${item.title}".`);
        }
        validatePlan({
          ...prepared,
          module: prepared.module || item.featureId,
          scenario: prepared.scenario || item.scenarioId,
        });
        if (Number(prepared.groundingVersion || 0) < STEP_GROUNDING_VERSION) {
          throw new Error(`Prepared steps for "${item.title}" use outdated page grounding.`);
        }
        return {
          ...item,
          steps: clone(prepared.steps),
          groundingVersion: prepared.groundingVersion,
          preparationContextHash: prepared.preparationContextHash,
        };
      });
      const approvedPlan = {
        ...plan,
        items: preparedItems,
        status: 'ready',
        preparationStatus: 'ready',
        certification: intake.certification,
      };
      const preparedPlan = updatePlan(appId, plan.id, {
        items: preparedItems,
        status: 'ready',
        preparationStatus: 'ready',
        certification: intake.certification,
        approvedExecutionScopeHash: testDesignPlanScopeHash(approvedPlan),
      });
      if (executionApproval) {
        session = updateSession(appId, session.id, {
          executionApproval: {
            ...executionApproval,
            planId: preparedPlan.id,
            scopeHash: preparedPlan.approvedExecutionScopeHash,
          },
        });
      }
      updateIntake(appId, intakeId, {
        status: 'converted',
        convertedSessionId: session.id,
        activeQuestionGapId: null,
      }, { allowTerminal: true });
      const completedIntake = getIntake(appId, intakeId);
      const processSummary = buildTestDesignProcessSummary(completedIntake);
      const summaryMessageId = `process-summary:${intakeId}`;
      const summaryMessage = {
        id: summaryMessageId,
        role: 'agent',
        kind: 'process_summary',
        text: processSummary.overview,
        structured: { summary: processSummary },
        at: processSummary.generatedAt,
      };
      const conversation = [...(session.conversation || []).filter(message => message.id !== summaryMessageId), summaryMessage];
      session = updateSession(appId, session.id, {
        processClock: completedIntake.processClock,
        processSummary,
        conversation,
      });
      session = getSession(appId, session.id);
      return { ...session, preparedPlan };
    } catch (error) {
      if (session) {
        try {
          if (newDir?.startsWith(`${artifactRoot}${path.sep}`)
            && oldDir.startsWith(`${artifactRoot}${path.sep}`)
            && fs.existsSync(newDir)
            && !fs.existsSync(oldDir)) {
            fs.renameSync(newDir, oldDir);
          }
        } catch {}
        writeDocument(appId, 'artifacts', artifactSnapshot);
        deleteSession(appId, session.id);
        writeDocument(appId, 'artifacts', artifactSnapshot);
        writeDocument(appId, 'plans', planSnapshot);
      }
      updateIntake(appId, intakeId, { status: 'reviewing_cases' }, { allowTerminal: true });
      throw error;
    }
  }

  function validateIntakeApproval(appId, intakeId, input = {}) {
    const intake = getIntake(appId, intakeId);
    if (!intake) throw new Error('Test design intake not found.');
    if (intake.status === 'converted' && intake.convertedSessionId) {
      return { intake, selectedCases: [], converted: convertIntake(appId, intakeId) };
    }
    assertIntakeMutable(appId, intakeId);
    if (!['reviewing_cases', 'preparation_complete', 'validation_complete', 'preparing_plan', 'certification_blocked'].includes(intake.status) || intake.analysis?.status !== 'ready') {
      throw new Error('Review the latest proposed test cases before creating the Test Design.');
    }
    if (input.analysisId !== intake.analysis.id) throw new Error('These proposed cases are no longer current.');
    if (Number(input.proposalRevision) !== intake.proposalRevision) throw new Error('The proposed cases changed. Review the latest revision before approval.');
    const requestedIds = Array.isArray(input.caseIds) && input.caseIds.length
      ? input.caseIds.map(String)
      : intake.selectedCaseIds;
    const selectedIds = new Set(requestedIds);
    const selectedCases = intake.proposedCases.filter(testCase => selectedIds.has(testCase.id));
    if (!selectedCases.length) throw new Error('Select at least one proposed test case.');
    if (selectedCases.length !== selectedIds.size) throw new Error('One or more selected test cases are stale.');
    return { intake, selectedCases, converted: null };
  }

  function beginIntakeCertification(appId, intakeId, input = {}) {
    const current = getIntake(appId, intakeId);
    if (current?.status === 'converted' && current.convertedSessionId) {
      return { intake: current, selectedCases: [], converted: convertIntake(appId, intakeId) };
    }
    if (current?.certification?.id
      && current.certification.proposalRevision === Number(input.proposalRevision)
      && ['preparing_plan', 'certifying', 'awaiting_repair_review'].includes(current.status)) {
      const selected = current.proposedCases.filter(testCase => current.selectedCaseIds.includes(testCase.id));
      return { intake: current, selectedCases: selected, converted: null };
    }
    const approval = validateIntakeApproval(appId, intakeId, input);
    if (approval.converted) return approval;
    const { intake, selectedCases } = approval;
    if (!intake.preflight
      || !['prepared', 'passed'].includes(intake.preflight.status)
      || intake.preflight.analysisId !== intake.analysis.id
      || intake.preflight.proposalRevision !== intake.proposalRevision) {
      throw new Error('Every selected test case must have current validated browser steps before certification.');
    }
    const preflightCaseIds = new Set(intake.preflight.caseResults
      .filter(result => ['prepared', 'passed'].includes(result.status))
      .map(result => String(result.caseId)));
    if (selectedCases.some(testCase => !preflightCaseIds.has(testCase.id))) {
      throw new Error('One or more selected test cases do not have validated browser steps.');
    }
    const approvedAt = now();
    const certification = normalizeCertification({
      id: crypto.randomUUID(),
      status: 'queued',
      proposalRevision: intake.proposalRevision,
      cycle: 0,
      maxCycles: RECOVERY_BUDGETS.certification.cycles,
      currentCaseId: null,
      completedCases: 0,
      totalCases: selectedCases.length,
      caseResults: [],
      preparedPlans: intake.preflight.preparedPlans,
      approvedRepairs: [],
      pendingRepair: null,
      blockedFailure: null,
      activity: { phase: 'queued', message: 'Certification is queued.', at: approvedAt },
      startedAt: approvedAt,
      updatedAt: approvedAt,
      completedAt: null,
    });
    const approvedAnalysis = {
      ...intake.analysis,
      proposedCases: selectedCases,
      riskCounts: Object.fromEntries(['critical', 'high', 'medium', 'low'].map(priority => [
        priority,
        selectedCases.filter(testCase => testCase.priority === priority).length,
      ])),
      proposalStatus: 'approved',
      approvedAt,
    };
    const updated = updateIntake(appId, intakeId, {
      status: 'preparing_plan',
      analysis: approvedAnalysis,
      proposedCases: selectedCases,
      selectedCaseIds: selectedCases.map(testCase => testCase.id),
      certification,
    }, { allowTerminal: true });
    return { intake: updated, selectedCases, converted: null };
  }

  function updateIntakePreflight(appId, intakeId, changes = {}) {
    const intake = getIntake(appId, intakeId);
    if (!intake) throw new Error('Test design intake not found.');
    if (changes.preflightId && intake.preflight?.id && changes.preflightId !== intake.preflight.id) {
      throw new Error('This preflight state is stale.');
    }
    if (changes.analysisId && changes.analysisId !== intake.analysis?.id) {
      throw new Error('The source analysis changed during preflight.');
    }
    if (changes.proposalRevision !== undefined
      && Number(changes.proposalRevision) !== intake.proposalRevision) {
      throw new Error('The proposed cases changed during preflight.');
    }
    const nextPreflight = normalizePreflight({
      ...(intake.preflight || {}),
      ...changes,
      id: intake.preflight?.id || changes.id || crypto.randomUUID(),
      analysisId: intake.analysis?.id || changes.analysisId || null,
      proposalRevision: intake.proposalRevision,
      updatedAt: now(),
    });
    const status = ['blocked', 'needs_review'].includes(nextPreflight.status)
      ? 'preflight_blocked'
      : ['queued', 'preparing', 'running', 'repairing'].includes(nextPreflight.status)
        ? 'preflighting'
        : nextPreflight.status === 'prepared' ? 'preparation_complete'
          : nextPreflight.status === 'passed' ? 'validation_complete' : 'waiting_for_confirmation';
    return updateIntake(appId, intakeId, {
      status,
      preflight: nextPreflight,
    }, { allowTerminal: true });
  }

  function updateIntakeCertification(appId, intakeId, changes = {}) {
    const intake = getIntake(appId, intakeId);
    if (!intake?.certification) throw new Error('Test Design certification has not started.');
    if (changes.certificationId && changes.certificationId !== intake.certification.id) {
      throw new Error('This certification state is stale.');
    }
    if (changes.proposalRevision !== undefined
      && Number(changes.proposalRevision) !== intake.certification.proposalRevision) {
      throw new Error('The proposed cases changed after certification started.');
    }
    const nextCertification = normalizeCertification({
      ...intake.certification,
      ...changes,
      id: intake.certification.id,
      proposalRevision: intake.certification.proposalRevision,
      updatedAt: now(),
    });
    const statusMap = {
      queued: 'preparing_plan',
      preparing: 'preparing_plan',
      running: 'certifying',
      repairing: 'certifying',
      final_sweep: 'certifying',
      awaiting_repair_review: 'awaiting_repair_review',
      blocked: 'certification_blocked',
      converting: 'converting',
      completed: 'converted',
      interrupted: 'certification_blocked',
    };
    return updateIntake(appId, intakeId, {
      status: statusMap[nextCertification.status] || intake.status,
      certification: nextCertification,
    }, { allowTerminal: true });
  }

  function finalizeIntakeCertification(appId, intakeId, input = {}) {
    const intake = getIntake(appId, intakeId);
    if (!intake?.certification) throw new Error('Test Design certification has not started.');
    if (input.certificationId !== intake.certification.id) throw new Error('This certification result is stale.');
    if (Number(input.proposalRevision) !== intake.proposalRevision) {
      throw new Error('The proposed cases changed during certification.');
    }
    if (intake.certification.status !== 'converting') {
      throw new Error('Certification must complete a clean final sweep before conversion.');
    }
    if (!intake.certification.caseResults.length
      || intake.certification.caseResults.some(result => result.status !== 'passed')) {
      throw new Error('Every selected test case must pass the final certification sweep.');
    }
    if (intake.certification.pendingRepair) throw new Error('A repaired step still requires QA approval.');
    updateIntake(appId, intakeId, {
      status: 'converting',
      certification: normalizeCertification({
        ...intake.certification,
        status: 'completed',
        completedAt: intake.certification.completedAt || now(),
        activity: {
          phase: 'completed',
          message: 'Certification completed successfully.',
          at: now(),
        },
      }),
    }, { allowTerminal: true });
    return convertIntake(appId, intakeId, {
      preparedPlans: intake.certification.preparedPlans,
    });
  }

  function interruptActiveCertifications(appId) {
    const intakes = readDocument(appId, 'intakes');
    let changed = false;
    for (const intake of intakes.intakes) {
      const certification = normalizeCertification(intake.certification);
      if (certification && ['queued', 'preparing', 'running', 'repairing', 'final_sweep'].includes(certification.status)) {
        const previousStatus = intake.status;
        certification.status = 'interrupted';
        certification.activity = {
          phase: 'interrupted',
          message: 'Certification was interrupted by a server restart. Resume when the application is ready.',
          at: now(),
        };
        certification.updatedAt = now();
        intake.certification = certification;
        intake.status = 'certification_blocked';
        intake.updatedAt = now();
        intake.processClock = advanceTestDesignProcessClock(intake.processClock, previousStatus, intake.status, intake.updatedAt);
        changed = true;
        continue;
      }
      const preflight = normalizePreflight(intake.preflight);
      if (preflight && ['queued', 'preparing', 'running', 'repairing'].includes(preflight.status)) {
        const previousStatus = intake.status;
        preflight.status = 'blocked';
        preflight.blockedIssue = {
          type: 'environment_error',
          error: 'Sandbox preflight was interrupted by a server restart.',
        };
        preflight.activity = {
          phase: 'preflight_blocked',
          message: 'Sandbox preflight was interrupted. Retry when the application is ready.',
          at: now(),
        };
        preflight.updatedAt = now();
        intake.preflight = preflight;
        intake.status = 'preflight_blocked';
        intake.updatedAt = now();
        intake.processClock = advanceTestDesignProcessClock(intake.processClock, previousStatus, intake.status, intake.updatedAt);
        changed = true;
      }
    }
    if (changed) writeDocument(appId, 'intakes', intakes);
    return changed;
  }

  function approveIntake(appId, intakeId, input = {}) {
    const approval = validateIntakeApproval(appId, intakeId, input);
    if (approval.converted) return approval.converted;
    const { intake, selectedCases } = approval;
    const preparedPlans = Array.isArray(input.preparedPlans) ? input.preparedPlans : [];
    const preparedIds = new Set(preparedPlans.map(plan => String(plan.draftCaseId || plan.scenario)));
    if (selectedCases.some(testCase => !preparedIds.has(testCase.id))) {
      throw new Error('Every approved test case must have validated browser steps before the Test Design is created.');
    }
    const approvedAt = now();
    const approvedAnalysis = {
      ...intake.analysis,
      proposedCases: selectedCases,
      riskCounts: Object.fromEntries(['critical', 'high', 'medium', 'low'].map(priority => [
        priority,
        selectedCases.filter(testCase => testCase.priority === priority).length,
      ])),
      proposalStatus: 'approved',
      approvedAt,
    };
    updateIntake(appId, intakeId, {
      analysis: approvedAnalysis,
      proposedCases: selectedCases,
      selectedCaseIds: selectedCases.map(testCase => testCase.id),
    });
    return convertIntake(appId, intakeId, {
      preparedPlans,
      executionApproval: {
        id: crypto.randomUUID(),
        status: 'approved',
        proposalRevision: intake.proposalRevision,
        approvedAt,
      },
    });
  }

  function listSessions(appId, status = null) {
    const sessions = readDocument(appId, 'sessions').sessions.map(normalizeSession);
    return (status ? sessions.filter(session => session.status === status) : sessions).map(withoutTargetUrl);
  }

  function deleteSession(appId, sessionId) {
    const sessions = readDocument(appId, 'sessions');
    const before = sessions.sessions.length;
    sessions.sessions = sessions.sessions.filter(session => session.id !== sessionId);
    if (sessions.sessions.length === before) return false;
    writeDocument(appId, 'sessions', sessions);

    const artifacts = readDocument(appId, 'artifacts');
    artifacts.artifacts = artifacts.artifacts.filter(artifact => artifact.sessionId !== sessionId);
    writeDocument(appId, 'artifacts', artifacts);
    const plans = readDocument(appId, 'plans');
    plans.plans = plans.plans.filter(plan => plan.featureSessionId !== sessionId);
    writeDocument(appId, 'plans', plans);
    const runs = readDocument(appId, 'runs');
    runs.runs = runs.runs.filter(run => run.featureSessionId !== sessionId);
    writeDocument(appId, 'runs', runs);

    const artifactDir = path.resolve(appDir(appId), 'artifacts', safeId(sessionId));
    const appArtifactRoot = path.resolve(appDir(appId), 'artifacts');
    if (artifactDir.startsWith(`${appArtifactRoot}${path.sep}`) && fs.existsSync(artifactDir)) fs.rmSync(artifactDir, { recursive: true, force: true });
    return true;
  }

  function getSession(appId, sessionId) {
    return withoutTargetUrl(normalizeSession(readDocument(appId, 'sessions').sessions.find(session => session.id === sessionId) || null));
  }

  function updateSession(appId, sessionId, changes) {
    const sessions = readDocument(appId, 'sessions');
    const session = sessions.sessions.find(item => item.id === sessionId);
    if (!session) throw new Error('Feature test session not found.');
    if (changes.status && !SESSION_STATUSES.has(changes.status)) throw new Error('Invalid session status.');
    if (changes.title !== undefined) {
      const title = String(changes.title).trim();
      if (!title) throw new Error('Session title is required.');
      session.title = title.slice(0, 100);
    }
    if (changes.goal !== undefined) session.goal = String(changes.goal).trim().slice(0, 2000);
    delete session.targetUrl;
    if (changes.featureId !== undefined || changes.featureName !== undefined) {
      session.featureTarget = changes.featureId
        ? { mode: 'existing', id: safeId(changes.featureId) }
        : { mode: 'new', name: String(changes.featureName || session.title).trim().slice(0, 80) };
    }
    const contextChanged = changes.title !== undefined || changes.goal !== undefined || changes.featureId !== undefined || changes.featureName !== undefined;
    const allowed = [
      'status', 'analysisStatus', 'clarificationQuestions', 'analysis', 'draftCases', 'planId', 'runIds',
      'promotedDraftCaseIds', 'artifactIds', 'conversation', 'caseRevision', 'pendingCaseInstruction', 'caseChangeHistory',
      'candidateCases', 'finalIncludedCaseIds', 'certification', 'testStrategy', 'reconnaissance',
      'initialAutoRun',
      'processClock', 'processSummary', 'executionApproval', 'sourceIntakeId',
    ];
    for (const key of allowed) if (changes[key] !== undefined) session[key] = changes[key];
    if (contextChanged && changes.analysis === undefined) {
      session.analysis = emptyAnalysis();
      session.analysisStatus = 'not_started';
      session.clarificationQuestions = [];
      session.planId = null;
    }
    session.updatedAt = now();
    writeDocument(appId, 'sessions', sessions);
    return clone(session);
  }

  function addConversation(appId, sessionId, role, input) {
    const session = getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    const message = typeof input === 'object' && input
      ? {
          id: input.id || crypto.randomUUID(),
          role,
          text: String(input.text || '').slice(0, 4000),
          kind: input.kind || 'text',
          structured: input.structured ? clone(input.structured) : undefined,
          actions: Array.isArray(input.actions) ? clone(input.actions).slice(0, 5) : undefined,
          at: input.at || now(),
        }
      : { id: crypto.randomUUID(), role, text: String(input).slice(0, 4000), kind: 'text', at: now() };
    const conversation = [...session.conversation, message].slice(-100);
    return updateSession(appId, sessionId, {
      conversation,
      ...(input?.invalidateAnalysis ? {
        analysis: emptyAnalysis(),
        analysisStatus: 'not_started',
        clarificationQuestions: [],
        planId: null,
      } : {}),
    });
  }

  function addArtifact(appId, sessionId, artifact) {
    const artifacts = readDocument(appId, 'artifacts');
    artifacts.artifacts.push(artifact);
    writeDocument(appId, 'artifacts', artifacts);
    const session = getSession(appId, sessionId);
    if (session) {
      updateSession(appId, sessionId, {
        artifactIds: [...session.artifactIds, artifact.id],
        analysisStatus: 'not_started',
        clarificationQuestions: [],
        analysis: emptyAnalysis(),
        planId: null,
      });
    } else {
      const intake = getIntake(appId, sessionId);
      if (!intake) throw new Error('Artifact owner not found.');
      updateIntake(appId, sessionId, {
        artifactIds: [...intake.artifactIds, artifact.id],
        status: 'collecting_context',
        analysis: emptyAnalysis(),
        proposedCases: [],
        selectedCaseIds: [],
        activeQuestionGapId: null,
      });
    }
    return clone(artifact);
  }

  function listArtifacts(appId, sessionId) {
    return clone(readDocument(appId, 'artifacts').artifacts.filter(artifact => artifact.sessionId === sessionId));
  }

  function removeArtifact(appId, sessionId, artifactId) {
    const session = getSession(appId, sessionId);
    const intake = session ? null : getIntake(appId, sessionId);
    if (!session && !intake) throw new Error('Artifact owner not found.');
    const artifacts = readDocument(appId, 'artifacts');
    const artifact = artifacts.artifacts.find(item => item.id === artifactId && item.sessionId === sessionId);
    if (!artifact) return null;

    artifacts.artifacts = artifacts.artifacts.filter(item => item.id !== artifact.id);
    writeDocument(appId, 'artifacts', artifacts);
    if (session) {
      updateSession(appId, sessionId, {
        artifactIds: session.artifactIds.filter(id => id !== artifact.id),
        analysisStatus: 'not_started',
        clarificationQuestions: [],
        analysis: emptyAnalysis(),
        planId: null,
      });
    } else {
      updateIntake(appId, sessionId, {
        artifactIds: intake.artifactIds.filter(id => id !== artifact.id),
        status: 'collecting_context',
        analysis: emptyAnalysis(),
        proposedCases: [],
        selectedCaseIds: [],
        activeQuestionGapId: null,
      });
    }

    const artifactRoot = path.resolve(appDir(appId), 'artifacts');
    const storageDir = path.resolve(artifactRoot, safeId(sessionId), safeId(artifact.id));
    if (storageDir.startsWith(`${artifactRoot}${path.sep}`) && fs.existsSync(storageDir)) {
      fs.rmSync(storageDir, { recursive: true, force: true });
    }
    return clone(artifact);
  }

  function setDraftCases(appId, sessionId, draftCases, analysisStatus = 'ready') {
    return updateSession(appId, sessionId, {
      draftCases: draftCases.map(normalizeDraftCase),
      analysisStatus,
      clarificationQuestions: [],
    });
  }

  function promoteDraftCases(appId, sessionId, input) {
    const session = getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    const selectedIds = new Set((input.draftCaseIds || []).map(String));
    if (!selectedIds.size) throw new Error('Select at least one draft case to promote.');
    const selected = session.draftCases.filter(draftCase => selectedIds.has(draftCase.id));
    if (!selected.length) throw new Error('No matching draft cases found.');

    const library = readDocument(appId, 'library');
    library.features ||= [];
    library.testCases ||= [];
    let featureId = input.featureId ? safeId(input.featureId) : safeId(input.featureName || session.featureTarget?.name || session.title);
    let feature = library.features.find(item => item.id === featureId);
    if (!feature) {
      feature = {
        id: featureId,
        appId,
        name: titleCase(input.featureName || session.featureTarget?.name || featureId),
        description: session.goal,
        sourceReferences: session.artifactIds.map(id => ({ type: 'session_artifact', id })),
        createdAt: now(),
        updatedAt: now(),
      };
      library.features.push(feature);
    }

    const promoted = selected.map((draftCase, index) => {
      const scenarioId = safeId(draftCase.id || draftCase.title, `scenario_${index + 1}`);
      let id = `${featureId}__${scenarioId}`;
      if (library.testCases.some(item => item.id === id)) id = `${id}_${Date.now()}_${index + 1}`;
      const alreadyPromoted = library.testCases.find(item => item.sourceSessionId === sessionId && item.sourceDraftCaseId === draftCase.id);
      if (alreadyPromoted) return alreadyPromoted;
      const testCase = {
        id,
        appId,
        type: 'ui',
        featureId,
        scenarioId: id.slice(featureId.length + 2),
        title: draftCase.title,
        objective: draftCase.objective,
        preconditions: draftCase.preconditions,
        expectedResults: draftCase.expectedResults,
        dependencies: [],
        origin: 'feature_session',
        sourceSessionId: sessionId,
        sourceDraftCaseId: draftCase.id,
        status: 'draft',
        version: 1,
        stepReadiness: 'needs_preparation',
        definitionHash: '',
        lastResult: null,
        lastRunAt: null,
        createdAt: now(),
        updatedAt: now(),
      };
      testCase.definitionHash = definitionHash(testCase);
      library.testCases.push(testCase);
      return testCase;
    });
    writeDocument(appId, 'library', library);
    const updatedSession = updateSession(appId, sessionId, {
      promotedDraftCaseIds: [...new Set([...(session.promotedDraftCaseIds || []), ...selected.map(testCase => testCase.id)])],
    });
    return clone({ feature, testCases: promoted, session: updatedSession });
  }

  function recoveryOwner(appId, ownerId) {
    const intakes = readDocument(appId, 'intakes');
    const intake = intakes.intakes.find(item => item.id === ownerId);
    if (intake?.convertedSessionId) {
      const sessions = readDocument(appId, 'sessions');
      const session = sessions.sessions.find(item => item.id === intake.convertedSessionId);
      if (session) return { kind: 'sessions', document: sessions, owner: session };
    }
    if (intake) return { kind: 'intakes', document: intakes, owner: intake };
    const sessions = readDocument(appId, 'sessions');
    const session = sessions.sessions.find(item => item.id === ownerId);
    return session ? { kind: 'sessions', document: sessions, owner: session } : null;
  }

  function addRecoveryAttempt(appId, ownerId, input = {}) {
    const resolved = recoveryOwner(appId, ownerId);
    if (!resolved) throw new Error('Test Design recovery owner not found.');
    const existing = normalizeRecoveryAttempts(resolved.owner.recoveryAttempts);
    const attemptId = String(input.attemptId || crypto.randomUUID());
    if (existing.some(attempt => attempt.attemptId === attemptId)) {
      throw new Error('Recovery attempt ID already exists.');
    }
    const sequence = existing.reduce((maximum, attempt) => Math.max(maximum, attempt.sequence), 0) + 1;
    const completedAt = input.completedAt || now();
    const attempt = normalizeRecoveryAttempt({
      ...input,
      attemptId,
      sequence,
      startedAt: input.startedAt || completedAt,
      completedAt,
    });
    resolved.owner.recoveryAttempts = [...existing, attempt];
    resolved.owner.updatedAt = now();
    writeDocument(appId, resolved.kind, resolved.document);
    return clone(attempt);
  }

  function listRecoveryAttempts(appId, ownerId) {
    const resolved = recoveryOwner(appId, ownerId);
    return normalizeRecoveryAttempts(resolved?.owner?.recoveryAttempts);
  }

  function getRecoveryAttemptLedger(appId, ownerId) {
    return projectRecoveryAttemptLedger(listRecoveryAttempts(appId, ownerId));
  }

  function addRecoveryDecisionEvaluation(appId, ownerId, input = {}) {
    const resolved = recoveryOwner(appId, ownerId);
    if (!resolved) throw new Error('Test Design recovery owner not found.');
    const existing = normalizeRecoveryDecisionEvaluations(resolved.owner.recoveryDecisionEvaluations);
    const evaluationId = String(input.evaluationId || crypto.randomUUID());
    if (existing.some(evaluation => evaluation.evaluationId === evaluationId)) {
      throw new Error('Recovery decision evaluation ID already exists.');
    }
    const sequence = existing.reduce((maximum, evaluation) => Math.max(maximum, evaluation.sequence), 0) + 1;
    const evaluation = normalizeRecoveryDecisionEvaluation({
      ...input,
      evaluationId,
      sequence,
      evaluatedAt: input.evaluatedAt || now(),
    });
    resolved.owner.recoveryDecisionEvaluations = [...existing, evaluation];
    resolved.owner.updatedAt = now();
    writeDocument(appId, resolved.kind, resolved.document);
    return clone(evaluation);
  }

  function listRecoveryDecisionEvaluations(appId, ownerId) {
    const resolved = recoveryOwner(appId, ownerId);
    return normalizeRecoveryDecisionEvaluations(resolved?.owner?.recoveryDecisionEvaluations);
  }

  function getRecoveryDecisionEvaluationProjection(appId, ownerId) {
    return projectRecoveryDecisionEvaluations(listRecoveryDecisionEvaluations(appId, ownerId));
  }

  function getRecoveryObservability(appId, ownerId = null) {
    if (ownerId) {
      const resolved = recoveryOwner(appId, ownerId);
      if (!resolved) return projectRecoveryObservability();
      return projectRecoveryObservability({
        attempts: resolved.owner.recoveryAttempts,
        decisionEvaluations: resolved.owner.recoveryDecisionEvaluations,
        telemetry: normalizePreflight(resolved.owner.preflight)?.recoveryTelemetry || [],
      });
    }

    const intakes = readDocument(appId, 'intakes').intakes;
    const sessions = readDocument(appId, 'sessions').sessions;
    const sessionIds = new Set(sessions.map(session => session.id));
    const recoveryOwners = [
      ...sessions,
      ...intakes.filter(intake => !intake.convertedSessionId || !sessionIds.has(intake.convertedSessionId)),
    ];
    return projectRecoveryObservability({
      attempts: recoveryOwners.flatMap(owner => owner.recoveryAttempts || []),
      decisionEvaluations: recoveryOwners.flatMap(owner => owner.recoveryDecisionEvaluations || []),
      telemetry: [
        ...intakes,
        ...sessions,
      ].flatMap(owner => normalizePreflight(owner.preflight)?.recoveryTelemetry || []),
    });
  }

  function recordRun(appId, input) {
    const runs = readDocument(appId, 'runs');
    const run = { id: input.id || crypto.randomUUID(), appId, ...input, createdAt: input.createdAt || now() };
    runs.runs.unshift(run);
    writeDocument(appId, 'runs', runs);
    return clone(run);
  }

  function createRun(appId, input) {
    if (!input?.id) throw new Error('Execution record requires an ID.');
    const runs = readDocument(appId, 'runs');
    if (runs.runs.some(run => run.id === input.id)) throw new Error('Execution record already exists.');
    const run = { appId, ...clone(input), createdAt: input.createdAt || now() };
    runs.runs.unshift(run);
    writeDocument(appId, 'runs', runs);
    return clone(run);
  }

  function updateRun(appId, runId, changes = {}) {
    const runs = readDocument(appId, 'runs');
    const run = runs.runs.find(item => item.id === runId);
    if (!run) throw new Error('Execution record not found.');
    const immutable = new Set(['id', 'appId', 'planId', 'featureSessionId', 'executionMode', 'autoRunClaimId']);
    for (const [key, value] of Object.entries(changes)) {
      if (!immutable.has(key) && value !== undefined) run[key] = clone(value);
    }
    writeDocument(appId, 'runs', runs);
    return clone(run);
  }

  function claimInitialAutoRun(appId, sessionId, input = {}) {
    const sessions = readDocument(appId, 'sessions');
    const session = sessions.sessions.find(item => item.id === sessionId);
    if (!session) return { claimed: false, reason: 'session_not_found', claim: null };
    if (session.initialAutoRun?.claimId) {
      return { claimed: false, reason: 'already_claimed', claim: clone(session.initialAutoRun) };
    }
    const plan = getPlan(appId, input.planId);
    if (!plan || session.planId !== plan.id || plan.featureSessionId !== session.id) {
      return { claimed: false, reason: 'plan_state_unknown', claim: null };
    }
    const currentScopeHash = testDesignPlanScopeHash(plan);
    if (!input.scopeHash
      || input.scopeHash !== currentScopeHash
      || input.scopeHash !== plan.approvedExecutionScopeHash) {
      return { claimed: false, reason: 'stale_scope', claim: null };
    }
    const certification = normalizeCertification(session.certification);
    const approval = session.executionApproval;
    const newApprovalMatches = approval?.status === 'approved'
      && approval.id === (input.approvalId || input.certificationId)
      && approval.planId === input.planId
      && Number(approval.proposalRevision) === Number(input.proposalRevision);
    const legacyCertificationMatches = certification?.status === 'completed'
      && certification.id === input.certificationId
      && certification.proposalRevision === Number(input.proposalRevision);
    if (!newApprovalMatches && !legacyCertificationMatches) {
      return { claimed: false, reason: 'approval_required', claim: null };
    }
    const claim = normalizeInitialAutoRun({
      ...input,
      status: 'claimed',
      claimedAt: now(),
    });
    session.initialAutoRun = claim;
    session.updatedAt = now();
    writeDocument(appId, 'sessions', sessions);
    return { claimed: true, reason: null, claim: clone(claim) };
  }

  function updateInitialAutoRun(appId, sessionId, claimId, changes = {}) {
    const sessions = readDocument(appId, 'sessions');
    const session = sessions.sessions.find(item => item.id === sessionId);
    if (!session?.initialAutoRun || session.initialAutoRun.claimId !== claimId) {
      throw new Error('Initial automatic execution claim is stale.');
    }
    session.initialAutoRun = normalizeInitialAutoRun({ ...session.initialAutoRun, ...changes });
    session.updatedAt = now();
    writeDocument(appId, 'sessions', sessions);
    return clone(session.initialAutoRun);
  }

  function interruptActiveAutoRuns(appId) {
    const sessions = readDocument(appId, 'sessions');
    const runs = readDocument(appId, 'runs');
    const interruptedAt = now();
    let changedSessions = false;
    let changedRuns = false;
    let interrupted = 0;
    for (const session of sessions.sessions) {
      const claim = normalizeInitialAutoRun(session.initialAutoRun);
      if (!claim || !['claimed', 'launching', 'running'].includes(claim.status)) continue;
      session.initialAutoRun = normalizeInitialAutoRun({
        ...claim,
        status: 'interrupted',
        failedAt: interruptedAt,
        error: 'Automatic execution was interrupted by a server restart. Run again explicitly after reviewing the plan.',
      });
      session.updatedAt = interruptedAt;
      const run = runs.runs.find(item => item.id === claim.runId);
      if (run && ['starting', 'running'].includes(String(run.status || '').toLowerCase())) {
        run.status = 'interrupted';
        run.completedAt = interruptedAt;
        run.error = session.initialAutoRun.error;
        changedRuns = true;
      }
      interrupted += 1;
      changedSessions = true;
    }
    if (changedSessions) writeDocument(appId, 'sessions', sessions);
    if (changedRuns) writeDocument(appId, 'runs', runs);
    return interrupted;
  }

  function listRuns(appId, filters = {}) {
    const query = String(filters.query || '').trim().toLowerCase();
    const status = String(filters.status || '').trim().toLowerCase();
    const limit = Math.min(Math.max(Number(filters.limit) || 100, 1), 500);
    const runs = readDocument(appId, 'runs').runs.filter(run => {
      const matchesStatus = !status || status === 'all' || String(run.status || '').toLowerCase() === status;
      const searchable = [
        run.planName,
        run.planId,
        ...(run.results || []).flatMap(result => [result.scenarioName, result.scenarioId, result.featureName, result.featureId]),
      ].filter(Boolean).join(' ').toLowerCase();
      return matchesStatus && (!query || searchable.includes(query));
    });
    return clone(runs.slice(0, limit));
  }

  function getRun(appId, runId) {
    return clone(readDocument(appId, 'runs').runs.find(run => run.id === runId) || null);
  }

  function recordTestCaseResult(appId, testCaseId, input) {
    const library = readDocument(appId, 'library');
    const testCase = library.testCases.find(item => item.id === testCaseId);
    if (!testCase) return null;
    const passed = ['success', 'pass', 'passed'].includes(String(input.status).toLowerCase());
    testCase.lastResult = passed ? 'passed' : 'failed';
    testCase.lastRunAt = now();
    if (passed && input.healCount > 0) testCase.status = 'review_required';
    else if (passed) testCase.status = 'verified';
    else testCase.status = 'draft';
    testCase.pendingHealedSteps = input.healCount > 0 ? input.healedSteps || null : null;
    testCase.updatedAt = now();
    writeDocument(appId, 'library', library);
    return clone(testCase);
  }

  function approveHealedSteps(appId, testCaseId) {
    const library = readDocument(appId, 'library');
    const testCase = library.testCases.find(item => item.id === testCaseId);
    if (!testCase || testCase.status !== 'review_required') throw new Error('No healed steps are awaiting review for this test case.');
    const approvedHealedSteps = testCase.pendingHealedSteps;
    testCase.status = 'verified';
    testCase.pendingHealedSteps = null;
    testCase.updatedAt = now();
    writeDocument(appId, 'library', library);
    return clone({ ...testCase, approvedHealedSteps });
  }

  function updateTestCaseReadiness(appId, testCaseId, readiness) {
    const library = readDocument(appId, 'library');
    const testCase = library.testCases.find(item => item.id === testCaseId);
    if (!testCase) return null;
    testCase.stepReadiness = readiness;
    testCase.updatedAt = now();
    writeDocument(appId, 'library', library);
    return clone(testCase);
  }

  return {
    addRecoveryAttempt,
    addRecoveryDecisionEvaluation,
    addIntakeMilestone,
    approveHealedSteps,
    approveIntake,
    addArtifact,
    addConversation,
    addIntakeConversation,
    appDir,
    beginIntakeCertification,
    createPlan,
    createRun,
    createSessionPlan,
    deleteSession,
    createSession,
    createIntake,
    convertIntake,
    deleteIntake,
    getLibrary,
    getPlan,
    getRun,
    getRecoveryAttemptLedger,
    getRecoveryDecisionEvaluationProjection,
    getRecoveryObservability,
    getSession,
    getIntake,
    getTestCase,
    claimInitialAutoRun,
    finalizeIntakeCertification,
    interruptActiveCertifications,
    interruptActiveAutoRuns,
    listArtifacts,
    listRuns,
    listRecoveryAttempts,
    listRecoveryDecisionEvaluations,
    listSessions,
    migrateApplication,
    promoteDraftCases,
    recordRun,
    recordTestCaseResult,
    removeArtifact,
    reorderPlan,
    setDraftCases,
    supersedeIntake,
    updatePlan,
    updateRun,
    updateInitialAutoRun,
    updateSession,
    updateIntake,
    updateIntakeCertification,
    updateIntakePreflight,
    validateIntakeApproval,
    assertIntakeMutable,
    updateTestCaseReadiness,
  };
}

export { CASE_STATUSES, SESSION_STATUSES, INTAKE_STATUSES, emptyAnalysis, normalizeDraftCase, safeId };
