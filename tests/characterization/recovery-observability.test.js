import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  RECOVERY_COMPARISON_MIN_SAMPLE,
  projectRecoveryObservability,
} from '../../scripts/ui-testing/recovery-observability.js';
import { RECOVERY_DECISION_QUALITY } from '../../scripts/ui-testing/recovery-decision-evaluation.js';
import { RECOVERY_EVALUATION_STATUS } from '../../scripts/ui-testing/recovery-evaluation.js';
import {
  createUiTestRepository,
  projectCandidateCaseState,
} from '../../scripts/ui-testing/repository.js';

function attempt({
  id = 'attempt-1',
  sequence = 1,
  caseId = 'case-1',
  mechanism = 'automation_repair',
  failureId = 'failure-1',
  actionId = 'action-1',
  classification = 'AUTOMATION',
  status = 'success',
  from = '#old-selector',
  to = '#new-selector',
} = {}) {
  return {
    attemptId: id,
    sequence,
    caseId,
    stepId: 'step-1',
    phase: 'preflight',
    mechanism,
    observation: {
      error: `${from} was not found`,
      failedStep: { action: 'click', selector: from },
      failedIndex: 1,
    },
    classification: { type: classification, decision: classification === 'NETWORK' ? 'RETRY' : 'HEAL' },
    decision: classification === 'NETWORK' ? 'RETRY' : 'HEAL',
    action: {
      type: mechanism,
      originalStep: { action: 'click', selector: from },
      repairedStep: { action: 'click', selector: to },
    },
    result: { status },
    failureFingerprint: failureId,
    actionFingerprint: actionId,
  };
}

function evaluation({
  id = 'evaluation-1',
  sequence = 1,
  caseId = 'case-1',
  mechanism = 'automation_repair',
  attemptIds = ['attempt-1'],
  decision = 'REPAIR',
  status = RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED,
  effective = true,
  quality = RECOVERY_DECISION_QUALITY.CORRECT,
  llmUsed = true,
  attemptCount = attemptIds.length,
  failureId = 'failure-1',
  actionId = 'action-1',
  classification = 'AUTOMATION',
  intervention = 'autonomous',
} = {}) {
  return {
    evaluationId: id,
    sequence,
    evaluatedAt: `2026-08-14T10:${String(sequence).padStart(2, '0')}:00.000Z`,
    caseId,
    attemptId: attemptIds.at(-1) || null,
    relatedAttemptIds: attemptIds,
    decision,
    mechanism,
    quality,
    rationale: 'fixture',
    outcome: {
      status,
      recovered: effective === true,
      validated: effective === true,
      effective,
      failureTransition: effective === true ? 'RESOLVED' : 'SAME_FAILURE',
      nextState: effective === true ? 'READY' : 'REVIEW_AUTOMATION',
    },
    flags: {
      redundant: quality === RECOVERY_DECISION_QUALITY.REDUNDANT,
      redundancyPrevented: decision === 'STOP_REDUNDANT',
    },
    efficiency: {
      attemptCount,
      durationMs: 25 * Math.max(attemptCount, 1),
      llmUsed,
      llmCallCount: llmUsed === true ? attemptCount : llmUsed === false ? 0 : null,
      mechanismCount: attemptIds.length ? 1 : 0,
      retryCount: Math.max(0, attemptCount - 1),
      changedStepCount: attemptCount,
    },
    intervention: {
      type: intervention,
      requiresHumanReview: ['escalated', 'blocked', 'approval_required'].includes(intervention),
    },
    evidence: {
      failureFingerprint: failureId,
      actionFingerprint: actionId,
      evaluationStatus: status,
      evidenceLevel: effective === true ? 'EXPECTED_OUTCOME' : 'EXECUTION',
      classification: { type: classification },
      policyReason: 'fixture',
      priorMatchingAttemptIds: [],
      observedAttemptCount: attemptCount,
    },
  };
}

function telemetry(record) {
  return {
    coordinatorInvoked: true,
    policyDecision: record.decision,
    mechanism: record.mechanism,
    llmUsed: record.efficiency.llmUsed,
    mechanismResult: record.outcome.effective === true ? 'recovered' : 'recovery_failed',
    evaluationResult: record.outcome.status,
    durationMs: record.efficiency.durationMs,
    attemptCount: record.efficiency.attemptCount,
    caseId: record.caseId,
    attemptId: record.attemptId,
    failureFingerprint: record.evidence.failureFingerprint,
    actionFingerprint: record.evidence.actionFingerprint,
    decisionEvaluationId: record.evaluationId,
  };
}

test('empty recovery history produces zero factual metrics and insufficient comparison data', () => {
  const projection = projectRecoveryObservability();
  assert.equal(projection.overall.totalDecisions, 0);
  assert.equal(projection.overall.totalMechanismDispatches, 0);
  assert.equal(projection.overall.recoverySuccessRate, null);
  assert.equal(projection.comparison.status, 'INSUFFICIENT_DATA');
  assert.equal(projection.dataQuality.insufficientSampleSize, true);
  assert.deepEqual(projection.failurePatterns, []);
});

test('one successful automation repair is counted as an LLM-assisted dispatch', () => {
  const sourceAttempt = attempt();
  const sourceEvaluation = evaluation();
  const projection = projectRecoveryObservability({
    attempts: [sourceAttempt],
    decisionEvaluations: [sourceEvaluation],
    telemetry: [telemetry(sourceEvaluation)],
  });
  assert.equal(projection.overall.totalDecisions, 1);
  assert.equal(projection.overall.totalMechanismDispatches, 1);
  assert.equal(projection.overall.successfulRecoveries, 1);
  assert.equal(projection.byMechanism.automation_repair.recoverySuccessRate, 1);
  assert.deepEqual(projection.byLlmUsage, { used: 1, notUsed: 0, unknown: 0 });
  assert.equal(projection.decisionQuality.CORRECT, 1);
});

test('one successful targeted Auto Fix is counted independently with unknown LLM usage', () => {
  const sourceAttempt = attempt({
    mechanism: 'targeted_auto_fix',
    classification: 'PREPARATION_ERROR',
  });
  const sourceEvaluation = evaluation({
    mechanism: 'targeted_auto_fix',
    classification: 'PREPARATION_ERROR',
    llmUsed: null,
  });
  const projection = projectRecoveryObservability({
    attempts: [sourceAttempt],
    decisionEvaluations: [sourceEvaluation],
    telemetry: [telemetry(sourceEvaluation)],
  });
  assert.equal(projection.byMechanism.targeted_auto_fix.totalDecisions, 1);
  assert.equal(projection.byMechanism.targeted_auto_fix.successfulRecoveries, 1);
  assert.equal(projection.byFailureCategory.preparation, 1);
  assert.equal(projection.byLlmUsage.unknown, 1);
  assert.equal(projection.dataQuality.unknownLlmUsage, 1);
});

test('one successful preflight network retry is counted as deterministic recovery', () => {
  const sourceAttempt = attempt({
    mechanism: 'preflight_retry',
    classification: 'NETWORK',
  });
  const sourceEvaluation = evaluation({
    mechanism: 'preflight_retry',
    decision: 'RETRY',
    classification: 'NETWORK',
    llmUsed: false,
  });
  const projection = projectRecoveryObservability({
    attempts: [sourceAttempt],
    decisionEvaluations: [sourceEvaluation],
    telemetry: [telemetry(sourceEvaluation)],
  });
  assert.equal(projection.byMechanism.preflight_retry.totalDecisions, 1);
  assert.equal(projection.byMechanism.preflight_retry.successfulRecoveries, 1);
  assert.equal(projection.byMechanism.preflight_retry.recoverySuccessRate, 1);
  assert.equal(projection.byFailureCategory.environment, 1);
  assert.deepEqual(projection.byLlmUsage, { used: 0, notUsed: 1, unknown: 0 });
});

test('multiple attempts retain attempt and fingerprint evidence without counting extra decisions', () => {
  const attempts = [
    attempt({ id: 'attempt-1', status: 'failed', actionId: 'action-a', to: '#selector-b' }),
    attempt({ id: 'attempt-2', sequence: 2, status: 'success', actionId: 'action-b', from: '#selector-b', to: '#selector-c' }),
  ];
  const sourceEvaluation = evaluation({
    attemptIds: attempts.map(record => record.attemptId),
    attemptCount: 2,
    quality: RECOVERY_DECISION_QUALITY.EFFECTIVE_BUT_COSTLY,
  });
  const projection = projectRecoveryObservability({
    attempts,
    decisionEvaluations: [sourceEvaluation],
    telemetry: [telemetry(sourceEvaluation)],
  });
  assert.equal(projection.overall.totalDecisions, 1);
  assert.equal(projection.attemptAnalysis.totalAttempts, 2);
  assert.equal(projection.attemptAnalysis.successfulAfterMultipleAttempts, 1);
  assert.equal(projection.attemptAnalysis.repeatedFailureFingerprints[0].count, 2);
  assert.equal(projection.decisionQuality.EFFECTIVE_BUT_COSTLY, 1);
});

test('redundant decisions and escalations are observable without mechanism dispatches', () => {
  const redundant = evaluation({
    id: 'evaluation-redundant',
    attemptIds: [],
    decision: 'STOP_REDUNDANT',
    status: RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED,
    effective: false,
    quality: RECOVERY_DECISION_QUALITY.CORRECT,
    attemptCount: 0,
    llmUsed: false,
    intervention: 'blocked',
  });
  const escalated = evaluation({
    id: 'evaluation-escalated',
    sequence: 2,
    mechanism: 'targeted_auto_fix',
    attemptIds: [],
    decision: 'ESCALATE',
    status: RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT,
    effective: null,
    attemptCount: 0,
    llmUsed: null,
    classification: 'FUNCTIONAL',
    intervention: 'escalated',
    failureId: 'failure-functional',
    actionId: null,
  });
  const projection = projectRecoveryObservability({ decisionEvaluations: [redundant, escalated] });
  assert.equal(projection.overall.totalDecisions, 2);
  assert.equal(projection.overall.totalMechanismDispatches, 0);
  assert.equal(projection.overall.redundantDecisions, 1);
  assert.equal(projection.overall.escalations, 1);
  assert.equal(projection.byFailureCategory.application, 1);
  assert.equal(projection.byOutcome.FUNCTIONAL_DEFECT, 1);
});

test('recurring fingerprints and actions expose descriptive experience candidates only', () => {
  const attempts = [
    attempt({ id: 'failed-1', status: 'failed', classification: 'SELECTOR_ISSUE' }),
    attempt({ id: 'failed-2', sequence: 2, status: 'failed', classification: 'PREPARATION_ERROR' }),
  ];
  const evaluations = [
    evaluation({
      id: 'evaluation-1',
      attemptIds: ['failed-1'],
      effective: false,
      status: RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED,
      quality: RECOVERY_DECISION_QUALITY.INEFFECTIVE,
      llmUsed: false,
      classification: 'SELECTOR_ISSUE',
    }),
    evaluation({
      id: 'evaluation-2',
      sequence: 2,
      attemptIds: ['failed-2'],
      effective: false,
      status: RECOVERY_EVALUATION_STATUS.RECOVERY_FAILED,
      quality: RECOVERY_DECISION_QUALITY.REDUNDANT,
      llmUsed: false,
      classification: 'PREPARATION_ERROR',
    }),
  ];
  const projection = projectRecoveryObservability({ attempts, decisionEvaluations: evaluations });
  assert.equal(projection.attemptAnalysis.repeatedFailureFingerprints[0].count, 2);
  assert.equal(projection.attemptAnalysis.repeatedActionFingerprints[0].count, 2);
  assert.deepEqual(projection.attemptAnalysis.sameActionAcrossFailureTypes[0].failureCategories, [
    'preparation',
    'selector',
  ]);
  assert.equal(projection.experienceCandidates.consistentlyUnproductiveActions[0].occurrences, 2);
  assert.equal(projection.experienceCandidates.recurringSelectorTransformations[0].count, 2);
});

test('cross-mechanism comparison reports factual metrics only after every integrated sample reaches the threshold', () => {
  const attempts = [];
  const evaluations = [];
  const telemetryRows = [];
  for (const mechanism of ['preflight_retry', 'automation_repair', 'targeted_auto_fix']) {
    for (let index = 0; index < RECOVERY_COMPARISON_MIN_SAMPLE; index += 1) {
      const suffix = `${mechanism}-${index}`;
      const sourceAttempt = attempt({
        id: `attempt-${suffix}`,
        sequence: attempts.length + 1,
        caseId: `case-${suffix}`,
        mechanism,
        failureId: `failure-${suffix}`,
        actionId: `action-${suffix}`,
        classification: mechanism === 'preflight_retry'
          ? 'NETWORK'
          : mechanism === 'automation_repair' ? 'AUTOMATION' : 'PREPARATION_ERROR',
      });
      const sourceEvaluation = evaluation({
        id: `evaluation-${suffix}`,
        sequence: evaluations.length + 1,
        caseId: sourceAttempt.caseId,
        mechanism,
        attemptIds: [sourceAttempt.attemptId],
        failureId: sourceAttempt.failureFingerprint,
        actionId: sourceAttempt.actionFingerprint,
        classification: sourceAttempt.classification.type,
        llmUsed: mechanism === 'automation_repair',
      });
      attempts.push(sourceAttempt);
      evaluations.push(sourceEvaluation);
      telemetryRows.push(telemetry(sourceEvaluation));
    }
  }
  const projection = projectRecoveryObservability({
    attempts,
    decisionEvaluations: evaluations,
    telemetry: telemetryRows,
  });
  assert.equal(projection.comparison.status, 'AVAILABLE');
  assert.equal(projection.byMechanism.automation_repair.totalDecisions, RECOVERY_COMPARISON_MIN_SAMPLE);
  assert.equal(projection.byMechanism.targeted_auto_fix.totalDecisions, RECOVERY_COMPARISON_MIN_SAMPLE);
  assert.equal(projection.byMechanism.preflight_retry.totalDecisions, RECOVERY_COMPARISON_MIN_SAMPLE);
  assert.equal(projection.byMechanism.automation_repair.recoverySuccessRate, 1);
  assert.equal(projection.byMechanism.targeted_auto_fix.recoverySuccessRate, 1);
  assert.equal(projection.byMechanism.preflight_retry.recoverySuccessRate, 1);
  assert.equal(projection.dataQuality.insufficientSampleSize, false);
});

test('incomplete historical rows are retained as data-quality findings instead of throwing', () => {
  const projection = projectRecoveryObservability({
    attempts: [{ mechanism: 'automation_repair' }],
    decisionEvaluations: [{ mechanism: 'automation_repair' }],
    telemetry: [{ mechanism: 'automation_repair', attemptId: 'missing-attempt' }],
  });
  assert.equal(projection.overall.totalDecisions, 0);
  assert.equal(projection.dataQuality.missingAttemptIds, 1);
  assert.equal(projection.dataQuality.missingEvaluationIds, 1);
  assert.equal(projection.dataQuality.incompleteHistoricalRecords.length, 2);
  assert.equal(projection.dataQuality.missingEvaluation.telemetryRecords, 1);
  assert.equal(projection.dataQuality.complete, false);
});

test('repository exposes owner-scoped observability without adding persistence', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-recovery-observability-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repository = createUiTestRepository({ root });
  const intake = repository.createIntake('testapp');
  const storedAttempt = repository.addRecoveryAttempt('testapp', intake.id, attempt());
  const sourceEvaluation = evaluation({ attemptIds: [storedAttempt.attemptId] });
  const storedEvaluation = repository.addRecoveryDecisionEvaluation('testapp', intake.id, sourceEvaluation);
  repository.updateIntakePreflight('testapp', intake.id, {
    id: 'preflight-1',
    status: 'complete',
    recoveryTelemetry: [telemetry(storedEvaluation)],
  });

  const projection = repository.getRecoveryObservability('testapp', intake.id);
  assert.equal(projection.overall.totalDecisions, 1);
  assert.equal(projection.overall.totalMechanismDispatches, 1);
  assert.equal(projection.attemptAnalysis.totalAttempts, 1);
});

test('repository aggregates all integrated paths across an application', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-recovery-observability-app-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repository = createUiTestRepository({ root });
  for (const [index, mechanism] of ['preflight_retry', 'automation_repair', 'targeted_auto_fix'].entries()) {
    const intake = repository.createIntake('testapp');
    const sourceAttempt = repository.addRecoveryAttempt('testapp', intake.id, attempt({
      id: `attempt-${index + 1}`,
      mechanism,
      failureId: `failure-${index + 1}`,
      actionId: `action-${index + 1}`,
      classification: mechanism === 'preflight_retry'
        ? 'NETWORK'
        : mechanism === 'automation_repair' ? 'AUTOMATION' : 'PREPARATION_ERROR',
    }));
    const sourceEvaluation = repository.addRecoveryDecisionEvaluation('testapp', intake.id, evaluation({
      id: `evaluation-${index + 1}`,
      mechanism,
      attemptIds: [sourceAttempt.attemptId],
      failureId: sourceAttempt.failureFingerprint,
      actionId: sourceAttempt.actionFingerprint,
      classification: sourceAttempt.classification.type,
      llmUsed: mechanism === 'automation_repair',
    }));
    repository.updateIntakePreflight('testapp', intake.id, {
      id: `preflight-${index + 1}`,
      status: 'complete',
      recoveryTelemetry: [telemetry(sourceEvaluation)],
    });
  }

  const projection = repository.getRecoveryObservability('testapp');
  assert.equal(projection.overall.totalDecisions, 3);
  assert.equal(projection.byMechanism.preflight_retry.totalDecisions, 1);
  assert.equal(projection.byMechanism.automation_repair.totalDecisions, 1);
  assert.equal(projection.byMechanism.targeted_auto_fix.totalDecisions, 1);
});

test('observability is pure and does not alter recovery or candidate state', () => {
  const input = {
    attempts: [attempt()],
    decisionEvaluations: [evaluation()],
  };
  const snapshot = structuredClone(input);
  const first = projectRecoveryObservability(input);
  const second = projectRecoveryObservability(input);
  assert.deepEqual(first, second);
  assert.deepEqual(input, snapshot);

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
  projectRecoveryObservability(input);
  const after = projectCandidateCaseState(records);
  assert.deepEqual(after, before);
  assert.deepEqual(after.counts, {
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
});

test('observability source has no execution, coordinator, policy, or LLM dependency', () => {
  const source = fs.readFileSync(
    new URL('../../scripts/ui-testing/recovery-observability.js', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(source, /coordinateRecovery|decideRecoveryPolicy|generateContent|agent\.js|executePlan/);
});
