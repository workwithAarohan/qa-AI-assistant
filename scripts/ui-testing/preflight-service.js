import crypto from 'crypto';
import { failureFingerprint } from './recovery-attempt-ledger.js';
import { createPreflightExecutionRecoveryCapabilities } from './recovery-capability.js';
import { createRecoveryCoordinator } from './recovery-coordinator.js';
import { evaluateRecoveryDecision } from './recovery-decision-evaluation.js';
import {
  RECOVERY_EVALUATION_STATUS,
  evaluateRecoveryResult,
} from './recovery-evaluation.js';
import { RECOVERY_BUDGETS } from './recovery-policy.js';

function now() {
  return new Date().toISOString();
}

function passed(result) {
  return ['success', 'pass', 'passed'].includes(String(result?.status || '').toLowerCase());
}

function failedStep(result) {
  const row = (result?.results || []).find(item => item.status === 'failed') || null;
  return { row, index: row ? (result.results || []).indexOf(row) : -1 };
}

const APPLICATION_ASSERTION_ACTIONS = new Set([
  'assert',
  'asserttext',
  'expect',
  'expecturl',
  'verify',
  'verifyurl',
]);

function issueTypeForFailure(classification, step, { recoveryAttempted = false, error = '' } = {}) {
  const type = String(classification?.type || '').toUpperCase();
  const decision = String(classification?.decision || '').toUpperCase();
  const action = String(step?.action || '').toLowerCase();
  if (/invalid action|unknown action|missing (?:action|selector|value)|empty value|could not prepare valid steps|generated plan.*does not assert|selector .*not present in the target page/i.test(String(error))) {
    return 'preparation_error';
  }
  if (decision === 'RETRY' || ['NETWORK', 'ENVIRONMENT', 'ENVIRONMENT_ERROR'].includes(type)) {
    return 'environment_error';
  }
  if (decision === 'BUG_REPORT' && APPLICATION_ASSERTION_ACTIONS.has(action)) {
    return 'functional_defect';
  }
  if (decision === 'HEAL' || type === 'AUTOMATION' || (recoveryAttempted && !type && !decision)) {
    return 'automation_unresolved';
  }
  return 'unknown';
}

function planHash(plan, { intake = null, testCase = null } = {}) {
  return crypto.createHash('sha256').update(JSON.stringify({
    draftCaseId: plan.draftCaseId || plan.scenario,
    groundingVersion: plan.groundingVersion,
    preparationContextHash: plan.preparationContextHash,
    steps: plan.steps,
    sourceInputHash: intake?.analysis?.inputHash || null,
    browserSnapshotHash: intake?.reconnaissance?.snapshotHash || null,
    adapterVersion: intake?.reconnaissance?.adapterVersion || null,
    proposalRevision: intake?.proposalRevision || null,
    testDataRows: testCase?.testDataRows || [],
  })).digest('hex');
}

export function createIntakePreflightService({
  repository,
  preparePlans,
  executePlan,
  repairPlan,
  classifyFailure,
  adapterRegistry,
  getApplication,
  executionLeases = null,
  onEvent = () => {},
  maxRepairs = RECOVERY_BUDGETS.preflight.automationRepairs,
  recoveryCoordinator = null,
} = {}) {
  if (!repository) throw new Error('A preflight repository is required.');
  if (typeof preparePlans !== 'function') throw new Error('Preflight plan preparation is required.');
  if (typeof executePlan !== 'function') throw new Error('Preflight execution is required.');
  if (typeof repairPlan !== 'function') throw new Error('Preflight repair is required.');
  if (typeof classifyFailure !== 'function') throw new Error('Preflight failure classification is required.');
  if (!adapterRegistry || typeof getApplication !== 'function') {
    throw new Error('Preflight requires application test-environment adapters.');
  }

  const jobs = new Map();
  const coordinator = recoveryCoordinator || createRecoveryCoordinator({
    repository,
    capabilities: createPreflightExecutionRecoveryCapabilities(),
  });

  function recordRecoveryAttempt(appId, intakeId, attempt) {
    if (typeof repository.addRecoveryAttempt !== 'function') return null;
    try {
      return repository.addRecoveryAttempt(appId, intakeId, attempt);
    } catch {
      return null;
    }
  }

  function recordRecoveryDecisionEvaluation(appId, intakeId, evaluation) {
    if (typeof repository.addRecoveryDecisionEvaluation !== 'function') return null;
    try {
      return repository.addRecoveryDecisionEvaluation(appId, intakeId, evaluation);
    } catch {
      return null;
    }
  }

  function attemptObservation({ execution, row, index, intake, plan }) {
    return {
      error: execution?.result?.error || row?.error || null,
      failedStep: row?.step || null,
      failedIndex: index,
      url: execution?.liveUrl || null,
      preflightId: intake?.preflight?.id || null,
      planHash: plan?.planHash || null,
    };
  }

  function attemptEvidence(execution, intake, plan) {
    return {
      screenshotPath: execution?.evidence?.screenshotPath || null,
      tracePath: execution?.evidence?.tracePath || null,
      liveUrl: execution?.liveUrl || null,
      planHash: plan?.planHash || null,
      browserSnapshotHash: intake?.reconnaissance?.snapshotHash || null,
    };
  }

  function jobKey(appId, intakeId) {
    return `${appId}:${intakeId}`;
  }

  function emit(appId, intakeId, type, data = {}) {
    onEvent({ appId, intakeId, type, data });
  }

  function recordRecoveryTelemetry(appId, intakeId, telemetry) {
    const intake = repository.getIntake(appId, intakeId);
    const recoveryTelemetry = [
      ...(intake?.preflight?.recoveryTelemetry || []),
      { ...telemetry, at: now() },
    ].slice(-50);
    repository.updateIntakePreflight(appId, intakeId, { recoveryTelemetry });
    emit(appId, intakeId, 'recovery_telemetry', recoveryTelemetry.at(-1));
  }

  function update(appId, intakeId, changes, activity = null) {
    const intake = repository.updateIntakePreflight(appId, intakeId, {
      ...changes,
      ...(activity ? { activity: { ...activity, at: now() } } : {}),
    });
    emit(appId, intakeId, 'state', intake);
    if (activity) emit(appId, intakeId, 'activity', {
      preflightId: intake.preflight.id,
      ...intake.preflight.activity,
      completedCases: intake.preflight.completedCases,
      totalCases: intake.preflight.totalCases,
      preparedCases: intake.preflight.preparedPlans.length,
      preparationProgress: intake.preflight.preparationProgress,
      completedPreparations: intake.preflight.preparationProgress?.completedPreparations,
    });
    return intake;
  }

  function block(appId, intakeId, issue, message) {
    const intake = update(appId, intakeId, {
      status: 'blocked',
      currentCaseId: issue?.caseId || null,
      blockedIssue: issue,
    }, { phase: 'preflight_blocked', message });
    repository.addIntakeMilestone(appId, intakeId, message, {
      kind: 'preflight',
      issue,
    });
    return intake;
  }

  async function withEnvironment(adapter, testCase, operation) {
    await adapter.reset({ caseContract: testCase });
    await adapter.seed({
      caseContract: testCase,
      fixtures: testCase.preconditions || [],
      testDataRows: testCase.testDataRows || [],
    });
    try {
      return await operation();
    } finally {
      await adapter.cleanup({ caseContract: testCase });
    }
  }

  function recoveryFailure({ appId, intakeId, testCase, execution, row, index, classification, plan }) {
    const intake = repository.getIntake(appId, intakeId);
    return {
      phase: 'preflight',
      caseId: testCase.id,
      stepId: row?.step?.id || (index >= 0 ? String(index) : null),
      observation: attemptObservation({ execution, row, index, intake, plan }),
      classification,
    };
  }

  function proposedAutomationRecovery(appId, intakeId, failure, row) {
    const failureId = failureFingerprint(failure);
    const previous = repository.listRecoveryAttempts(appId, intakeId)
      .findLast(attempt => attempt.mechanism === 'automation_repair'
        && attempt.failureFingerprint === failureId
        && attempt.action
        && !['success', 'pass', 'passed'].includes(String(attempt.result?.status || '').toLowerCase()));
    return {
      mechanism: 'automation_repair',
      action: previous?.action || {
        type: 'automation_repair',
        strategy: 'existing_preflight_repair_loop',
        originalStep: row?.step || null,
      },
    };
  }

  function proposedNetworkRetry() {
    return {
      mechanism: 'preflight_retry',
      action: { type: 'retry_preflight' },
    };
  }

  async function runAutomationRepairLoop({
    appId,
    intakeId,
    adapter,
    testCase,
    initialPlan,
    initialExecution,
    initialRow,
    initialIndex,
    initialClassification,
    parentAttemptId,
    tracker,
  }) {
    let plan = initialPlan;
    let execution = initialExecution;
    let row = initialRow;
    let index = initialIndex;
    let classification = initialClassification;
    let previousAttemptId = parentAttemptId;

    for (let repairAttempt = 1; repairAttempt <= maxRepairs; repairAttempt += 1) {
      tracker.attemptCount = repairAttempt;
      const attemptId = crypto.randomUUID();
      const startedAt = now();
      const originalStep = row?.step || null;
      const observedClassification = classification;
      const intake = repository.getIntake(appId, intakeId);
      const observation = attemptObservation({ execution, row, index, intake, plan });
      update(appId, intakeId, {
        status: 'repairing',
        currentCaseId: testCase.id,
      }, {
        phase: 'repairing_preflight',
        message: `Refining provisional automation for ${testCase.title} (${repairAttempt} of ${maxRepairs}).`,
      });
      let repaired = null;
      try {
        repaired = await repairPlan({
          appId,
          intakeId,
          testCase,
          plan,
          execution,
          failedStepResult: row,
          failedIndex: index,
          classification,
          repairAttempt,
          preflight: true,
        });
        tracker.llmUsed ||= repaired?.llmUsed === true;
        plan = repaired.plan;
        execution = await withEnvironment(adapter, testCase, () => executePlan({
          appId,
          intakeId,
          testCase,
          plan,
          preflight: true,
          attempt: repairAttempt,
          repaired: true,
        }));
        tracker.latestExecution = execution;
      } catch (error) {
        tracker.error = error.message;
        recordRecoveryAttempt(appId, intakeId, {
          attemptId,
          caseId: testCase.id,
          stepId: originalStep?.id || (index >= 0 ? String(index) : null),
          phase: 'preflight',
          mechanism: 'automation_repair',
          startedAt,
          observation,
          classification: observedClassification,
          decision: observedClassification.decision,
          action: {
            type: 'automation_repair',
            repairAttempt,
            originalStep,
            repairedStep: repaired?.plan?.steps?.[index] || null,
            diff: repaired?.diff || null,
          },
          result: { status: 'failed', error: error.message },
          evidence: attemptEvidence(null, intake, plan),
          parentAttemptId: previousAttemptId,
        });
        throw error;
      }
      recordRecoveryAttempt(appId, intakeId, {
        attemptId,
        caseId: testCase.id,
        stepId: originalStep?.id || (index >= 0 ? String(index) : null),
        phase: 'preflight',
        mechanism: 'automation_repair',
        startedAt,
        observation,
        classification: observedClassification,
        decision: observedClassification.decision,
        action: {
          type: 'automation_repair',
          repairAttempt,
          originalStep,
          repairedStep: plan.steps?.[index] || null,
          diff: repaired.diff,
        },
        result: {
          status: passed(execution.result) ? 'success' : 'failed',
          error: execution.result?.error || null,
        },
        evidence: attemptEvidence(execution, intake, plan),
        parentAttemptId: previousAttemptId,
      });
      previousAttemptId = attemptId;
      if (passed(execution.result)) {
        return {
          status: 'passed',
          plan,
          execution,
          repaired: true,
          internalAttemptCount: repairAttempt,
          llmUsed: tracker.llmUsed,
          repair: {
            attempts: repairAttempt,
            diff: repaired.diff,
            originalStep,
            repairedStep: plan.steps?.[index] || null,
          },
        };
      }
      ({ row, index } = failedStep(execution.result));
      classification = classifyFailure(row?.step, execution.result?.error, execution.result?.results || [], {
        unverifiedPlan: true,
        liveDom: execution.liveDom,
      });
      tracker.currentFailure = recoveryFailure({
        appId,
        intakeId,
        testCase,
        execution,
        row,
        index,
        classification,
        plan,
      });
      if (classification.decision !== 'HEAL') break;
    }

    const issueType = issueTypeForFailure(classification, row?.step, {
      recoveryAttempted: true,
      error: execution.result?.error || row?.error || tracker.error || '',
    });
    return {
      status: issueType === 'functional_defect' ? 'excluded' : 'blocked',
      internalAttemptCount: tracker.attemptCount,
      llmUsed: tracker.llmUsed,
      finalFailure: tracker.currentFailure,
      issue: {
        id: crypto.randomUUID(),
        caseId: testCase.id,
        caseTitle: testCase.title,
        type: issueType,
        status: 'unresolved',
        attempts: maxRepairs,
        availableActions: ['review_manually'],
        classification,
        failedStep: row?.step || null,
        failedIndex: index,
        error: execution.result?.error || row?.error || 'Provisional automation could not be made reliable.',
        evidence: execution.evidence || null,
      },
    };
  }

  function evaluatedRecoveryOutcome(testCase, outcome, evaluation, tracker, coordinatorResult) {
    if (evaluation?.status === RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED
      && outcome?.status === 'passed') {
      return { ...outcome, recoveryEvaluation: evaluation };
    }
    const type = {
      [RECOVERY_EVALUATION_STATUS.FUNCTIONAL_DEFECT]: 'functional_defect',
      [RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED]: 'environment_error',
      [RECOVERY_EVALUATION_STATUS.AUTOMATION_UNRESOLVED]: 'automation_unresolved',
      [RECOVERY_EVALUATION_STATUS.RECOVERY_FAILED]: 'automation_unresolved',
      [RECOVERY_EVALUATION_STATUS.AWAITING_REVIEW]: 'unknown',
      [RECOVERY_EVALUATION_STATUS.OPERATION_SUCCEEDED]: 'unknown',
    }[evaluation?.status] || 'automation_unresolved';
    const source = outcome?.issue || {};
    return {
      status: type === 'functional_defect' ? 'excluded' : 'blocked',
      issue: {
        id: source.id || crypto.randomUUID(),
        caseId: testCase.id,
        caseTitle: testCase.title,
        type,
        status: 'unresolved',
        attempts: tracker.attemptCount,
        availableActions: ['review_manually'],
        classification: evaluation?.classification || source.classification || null,
        failedStep: source.failedStep || tracker.currentFailure?.observation?.failedStep || null,
        failedIndex: source.failedIndex ?? tracker.currentFailure?.observation?.failedIndex ?? -1,
        error: source.error
          || coordinatorResult?.result?.error
          || tracker.error
          || 'Automatic preflight recovery requires QA review.',
        evidence: source.evidence || tracker.latestExecution?.evidence || null,
        recoveryEvaluation: evaluation || null,
        recoveryPolicy: coordinatorResult?.policy || null,
      },
    };
  }

  async function coordinateAutomationRepair(args) {
    const {
      appId,
      intakeId,
      testCase,
      initialPlan,
      initialExecution,
      initialRow,
      initialIndex,
      initialClassification,
    } = args;
    const tracker = {
      attemptCount: 0,
      llmUsed: false,
      latestExecution: initialExecution,
      currentFailure: null,
      error: null,
    };
    const initialFailure = recoveryFailure({
      appId,
      intakeId,
      testCase,
      execution: initialExecution,
      row: initialRow,
      index: initialIndex,
      classification: initialClassification,
      plan: initialPlan,
    });
    tracker.currentFailure = initialFailure;
    const proposedRecovery = proposedAutomationRecovery(appId, intakeId, initialFailure, initialRow);
    let mechanismOutcome = null;
    const runExistingMechanism = async () => {
      mechanismOutcome = await runAutomationRepairLoop({ ...args, tracker });
      return mechanismOutcome;
    };
    const startedAt = Date.now();
    const priorAttemptHistory = repository.listRecoveryAttempts(appId, intakeId);
    const priorAttemptIds = new Set(priorAttemptHistory.map(attempt => attempt.attemptId));
    let coordinated;
    try {
      coordinated = await coordinator.coordinateRecovery({
        appId,
        ownerId: intakeId,
        phase: 'preflight',
        caseId: testCase.id,
        failure: initialFailure,
        proposedRecovery,
        availableRecoveryMechanisms: ['automation_repair'],
        context: {
          runAutomationRepair: async () => {
            const outcome = await runExistingMechanism();
            return {
              status: outcome.status === 'passed' ? 'success' : 'failed',
              error: outcome.issue?.error || null,
              outcome,
            };
          },
        },
      });
    } catch (error) {
      const outcome = mechanismOutcome || (tracker.attemptCount === 0
        ? await runExistingMechanism()
        : {
            status: 'blocked',
            issue: {
              id: crypto.randomUUID(),
              caseId: testCase.id,
              caseTitle: testCase.title,
              type: 'automation_unresolved',
              status: 'unresolved',
              attempts: tracker.attemptCount,
              availableActions: ['review_manually'],
              classification: tracker.currentFailure?.classification || initialClassification,
              failedStep: tracker.currentFailure?.observation?.failedStep || initialRow?.step || null,
              failedIndex: tracker.currentFailure?.observation?.failedIndex ?? initialIndex,
              error: tracker.error || error.message,
              evidence: tracker.latestExecution?.evidence || null,
            },
          });
      recordRecoveryTelemetry(appId, intakeId, {
        coordinatorInvoked: true,
        policyDecision: null,
        mechanism: 'automation_repair',
        llmUsed: tracker.llmUsed,
        mechanismResult: outcome.status,
        evaluationResult: null,
        durationMs: Date.now() - startedAt,
        attemptCount: tracker.attemptCount,
        fallback: true,
        fallbackReason: tracker.attemptCount === 0
          ? error.message
          : `Coordinator failed after mechanism dispatch: ${error.message}`,
        caseId: testCase.id,
      });
      return outcome;
    }

    if (['unsupported_decision', 'mechanism_unavailable', 'mechanism_boundary'].includes(coordinated.status)) {
      const outcome = await runExistingMechanism();
      recordRecoveryTelemetry(appId, intakeId, {
        coordinatorInvoked: true,
        policyDecision: coordinated.decision || null,
        mechanism: 'automation_repair',
        llmUsed: tracker.llmUsed,
        mechanismResult: outcome.status,
        evaluationResult: null,
        durationMs: Date.now() - startedAt,
        attemptCount: tracker.attemptCount,
        fallback: true,
        fallbackReason: coordinated.status,
        caseId: testCase.id,
      });
      return outcome;
    }

    const outcome = coordinated.result?.outcome || null;
    const currentAttemptHistory = repository.listRecoveryAttempts(appId, intakeId);
    const decisionAttempts = currentAttemptHistory.filter(attempt => !priorAttemptIds.has(attempt.attemptId));
    const attempt = coordinated.attemptId
      ? currentAttemptHistory
        .find(candidate => candidate.attemptId === coordinated.attemptId)
      : null;
    const evaluation = attempt ? evaluateRecoveryResult({
      recoveryAttempt: attempt,
      mechanismResult: coordinated.result,
      validationEvidence: {
        groundingValidated: true,
        preflight: outcome?.status === 'passed' ? { status: 'passed' } : null,
        execution: outcome?.execution || tracker.latestExecution,
        expectedOutcomeObserved: outcome?.status === 'passed',
        currentFailure: outcome?.finalFailure || tracker.currentFailure,
        recoveryExhausted: tracker.attemptCount >= maxRepairs,
      },
    }) : null;
    const decisionEvaluation = evaluateRecoveryDecision({
      coordinatorDecision: { ...coordinated, caseId: testCase.id },
      recoveryOutcome: evaluation,
      attemptHistory: priorAttemptHistory,
      decisionAttempts,
      attempt,
      efficiency: {
        attemptCount: tracker.attemptCount,
        durationMs: Date.now() - startedAt,
        llmUsed: tracker.llmUsed,
      },
    });
    const storedDecisionEvaluation = recordRecoveryDecisionEvaluation(
      appId,
      intakeId,
      decisionEvaluation,
    );
    recordRecoveryTelemetry(appId, intakeId, {
      coordinatorInvoked: true,
      policyDecision: coordinated.decision || null,
      mechanism: coordinated.mechanism || 'automation_repair',
      llmUsed: tracker.llmUsed,
      mechanismResult: coordinated.status,
      evaluationResult: evaluation?.status || null,
      durationMs: Date.now() - startedAt,
      attemptCount: tracker.attemptCount,
      fallback: false,
      caseId: testCase.id,
      attemptId: attempt?.attemptId || null,
      failureFingerprint: decisionEvaluation.evidence.failureFingerprint,
      actionFingerprint: decisionEvaluation.evidence.actionFingerprint,
      decisionEvaluationId: storedDecisionEvaluation?.evaluationId || null,
    });
    return evaluatedRecoveryOutcome(testCase, outcome, evaluation, tracker, coordinated);
  }

  function networkBlockedOutcome({ testCase, tracker, coordinated = null, evaluation = null }) {
    const failure = tracker.currentFailure || null;
    return {
      status: 'blocked',
      issue: {
        id: crypto.randomUUID(),
        caseId: testCase.id,
        caseTitle: testCase.title,
        type: 'environment_error',
        status: 'unresolved',
        attempts: Math.max(
          tracker.attemptCount,
          coordinated?.policy?.matchingAttemptIds?.length || 0,
          1,
        ),
        availableActions: ['review_manually'],
        classification: failure?.classification || null,
        failedStep: failure?.observation?.failedStep || null,
        failedIndex: failure?.observation?.failedIndex ?? -1,
        error: failure?.observation?.error
          || coordinated?.result?.error
          || tracker.error
          || 'The environment retry failed.',
        evidence: tracker.latestExecution?.evidence || null,
        recoveryEvaluation: evaluation,
        recoveryPolicy: coordinated?.policy || null,
      },
    };
  }

  async function runNetworkRetryOperation({
    appId,
    intakeId,
    adapter,
    testCase,
    plan,
    initialExecution,
    initialRow,
    initialIndex,
    initialClassification,
    parentAttemptId,
    tracker,
  }) {
    const attemptId = crypto.randomUUID();
    const startedAt = now();
    const intake = repository.getIntake(appId, intakeId);
    const observation = attemptObservation({
      execution: initialExecution,
      row: initialRow,
      index: initialIndex,
      intake,
      plan,
    });
    tracker.attemptCount = 1;
    tracker.currentFailure = recoveryFailure({
      appId,
      intakeId,
      testCase,
      execution: initialExecution,
      row: initialRow,
      index: initialIndex,
      classification: initialClassification,
      plan,
    });

    let execution = null;
    try {
      execution = await withEnvironment(adapter, testCase, () => executePlan({
        appId,
        intakeId,
        testCase,
        plan,
        preflight: true,
        attempt: RECOVERY_BUDGETS.preflight.networkRetries,
        networkRetry: true,
      }));
      tracker.latestExecution = execution;
    } catch (error) {
      tracker.error = error.message;
      tracker.currentFailure = {
        ...tracker.currentFailure,
        observation: { ...tracker.currentFailure.observation, error: error.message },
      };
      recordRecoveryAttempt(appId, intakeId, {
        attemptId,
        caseId: testCase.id,
        stepId: initialRow?.step?.id || (initialIndex >= 0 ? String(initialIndex) : null),
        phase: 'preflight',
        mechanism: 'preflight_retry',
        startedAt,
        observation,
        classification: initialClassification,
        decision: initialClassification.decision,
        action: { type: 'retry_preflight' },
        result: { status: 'failed', error: error.message },
        evidence: attemptEvidence(null, intake, plan),
        parentAttemptId,
      });
      return {
        ...networkBlockedOutcome({ testCase, tracker }),
        attemptId,
      };
    }

    const retryPassed = passed(execution.result);
    let retryRow = null;
    let retryIndex = -1;
    let retryClassification = initialClassification;
    if (!retryPassed) {
      ({ row: retryRow, index: retryIndex } = failedStep(execution.result));
      retryClassification = classifyFailure(
        retryRow?.step,
        execution.result?.error,
        execution.result?.results || [],
        { unverifiedPlan: true, liveDom: execution.liveDom },
      );
      tracker.currentFailure = recoveryFailure({
        appId,
        intakeId,
        testCase,
        execution,
        row: retryRow,
        index: retryIndex,
        classification: retryClassification,
        plan,
      });
    } else {
      tracker.currentFailure = null;
    }
    recordRecoveryAttempt(appId, intakeId, {
      attemptId,
      caseId: testCase.id,
      stepId: initialRow?.step?.id || (initialIndex >= 0 ? String(initialIndex) : null),
      phase: 'preflight',
      mechanism: 'preflight_retry',
      startedAt,
      observation,
      classification: initialClassification,
      decision: initialClassification.decision,
      action: { type: 'retry_preflight' },
      result: {
        status: retryPassed ? 'success' : 'failed',
        error: execution.result?.error || null,
      },
      evidence: attemptEvidence(execution, intake, plan),
      parentAttemptId,
    });
    if (retryPassed) {
      return { status: 'passed', plan, execution, repaired: false, attemptId };
    }
    return {
      ...networkBlockedOutcome({ testCase, tracker }),
      attemptId,
    };
  }

  async function coordinateNetworkRetry(args) {
    const {
      appId,
      intakeId,
      testCase,
      initialPlan,
      initialExecution,
      initialRow,
      initialIndex,
      initialClassification,
    } = args;
    const tracker = {
      attemptCount: 0,
      llmUsed: false,
      latestExecution: initialExecution,
      currentFailure: null,
      error: null,
    };
    const initialFailure = recoveryFailure({
      appId,
      intakeId,
      testCase,
      execution: initialExecution,
      row: initialRow,
      index: initialIndex,
      classification: initialClassification,
      plan: initialPlan,
    });
    tracker.currentFailure = initialFailure;
    const proposedRecovery = proposedNetworkRetry();
    const failureId = failureFingerprint(initialFailure);
    const priorAttemptHistory = repository.listRecoveryAttempts(appId, intakeId);
    const priorAttemptIds = new Set(priorAttemptHistory.map(attempt => attempt.attemptId));
    const usedAttempts = priorAttemptHistory.filter(attempt =>
      attempt.mechanism === 'preflight_retry' && attempt.failureFingerprint === failureId
    ).length;
    let mechanismOutcome = null;
    let mechanismPromise = null;
    const runExistingMechanism = () => {
      if (mechanismPromise) return mechanismPromise;
      mechanismPromise = runNetworkRetryOperation({ ...args, plan: initialPlan, tracker })
        .then(result => {
          mechanismOutcome = result;
          return result;
        });
      return mechanismPromise;
    };
    const startedAt = Date.now();
    let coordinated;
    try {
      coordinated = await coordinator.coordinateRecovery({
        appId,
        ownerId: intakeId,
        phase: 'preflight',
        caseId: testCase.id,
        failure: initialFailure,
        proposedRecovery,
        availableRecoveryMechanisms: ['preflight_retry'],
        budget: {
          usedAttempts,
          maxAttempts: RECOVERY_BUDGETS.preflight.networkRetries,
        },
        context: { runNetworkRetry: runExistingMechanism },
      });
    } catch (error) {
      if (!mechanismPromise) await runExistingMechanism();
      coordinated = {
        decision: 'RETRY',
        policy: null,
        mechanism: 'preflight_retry',
        executed: tracker.attemptCount > 0,
        result: mechanismOutcome || { status: 'failed', error: error.message },
        attemptId: mechanismOutcome?.attemptId || null,
        status: mechanismOutcome?.status === 'passed' ? 'recovered' : 'recovery_failed',
        fallback: true,
        fallbackReason: tracker.attemptCount > 0
          ? `Coordinator failed after mechanism dispatch: ${error.message}`
          : error.message,
      };
    }

    if (['unsupported_decision', 'mechanism_unavailable', 'mechanism_boundary'].includes(coordinated.status)) {
      mechanismOutcome = await runExistingMechanism();
      coordinated = {
        ...coordinated,
        decision: coordinated.decision || 'RETRY',
        executed: true,
        result: mechanismOutcome,
        attemptId: mechanismOutcome.attemptId,
        status: mechanismOutcome.status === 'passed' ? 'recovered' : 'recovery_failed',
        fallback: true,
        fallbackReason: coordinated.status,
      };
    }

    const currentAttemptHistory = repository.listRecoveryAttempts(appId, intakeId);
    const decisionAttempts = currentAttemptHistory.filter(attempt => !priorAttemptIds.has(attempt.attemptId));
    const attempt = coordinated.attemptId
      ? currentAttemptHistory.find(candidate => candidate.attemptId === coordinated.attemptId) || null
      : null;
    const outcome = mechanismOutcome || coordinated.result || null;
    const evaluation = attempt ? evaluateRecoveryResult({
      recoveryAttempt: attempt,
      mechanismResult: coordinated.result,
      validationEvidence: {
        groundingValidated: true,
        preflight: outcome?.status === 'passed' ? { status: 'passed' } : null,
        execution: outcome?.execution || tracker.latestExecution,
        expectedOutcomeObserved: outcome?.status === 'passed',
        currentFailure: tracker.currentFailure,
        recoveryExhausted: tracker.attemptCount >= RECOVERY_BUDGETS.preflight.networkRetries,
      },
    }) : {
      status: RECOVERY_EVALUATION_STATUS.ENVIRONMENT_UNRESOLVED,
      recovered: false,
      validated: false,
      runnable: false,
      classification: initialClassification,
      reason: 'network_retry_was_stopped_by_policy',
    };
    const decisionEvaluation = evaluateRecoveryDecision({
      coordinatorDecision: { ...coordinated, caseId: testCase.id },
      recoveryOutcome: evaluation,
      attemptHistory: priorAttemptHistory,
      decisionAttempts,
      attempt,
      efficiency: {
        attemptCount: tracker.attemptCount,
        durationMs: Date.now() - startedAt,
        llmUsed: false,
      },
    });
    const storedDecisionEvaluation = recordRecoveryDecisionEvaluation(
      appId,
      intakeId,
      decisionEvaluation,
    );
    recordRecoveryTelemetry(appId, intakeId, {
      coordinatorInvoked: true,
      policyDecision: coordinated.decision || null,
      mechanism: 'preflight_retry',
      llmUsed: false,
      mechanismResult: coordinated.status,
      evaluationResult: evaluation.status,
      durationMs: Date.now() - startedAt,
      attemptCount: tracker.attemptCount,
      fallback: coordinated.fallback === true,
      fallbackReason: coordinated.fallbackReason || null,
      caseId: testCase.id,
      attemptId: attempt?.attemptId || null,
      failureFingerprint: decisionEvaluation.evidence.failureFingerprint,
      actionFingerprint: decisionEvaluation.evidence.actionFingerprint,
      decisionEvaluationId: storedDecisionEvaluation?.evaluationId || null,
    });
    if (evaluation.status === RECOVERY_EVALUATION_STATUS.RECOVERED_AND_VALIDATED
      && outcome?.status === 'passed') {
      return { ...outcome, recoveryEvaluation: evaluation };
    }
    return networkBlockedOutcome({ testCase, tracker, coordinated, evaluation });
  }

  async function executeCase(appId, intakeId, adapter, testCase, initialPlan, {
    parentAttemptId = null,
    useRecoveryCoordinator = true,
  } = {}) {
    let plan = initialPlan;
    let execution = await withEnvironment(adapter, testCase, () => executePlan({
      appId,
      intakeId,
      testCase,
      plan,
      preflight: true,
      attempt: 0,
    }));
    if (passed(execution.result)) return { status: 'passed', plan, execution, repaired: false };

    let { row, index } = failedStep(execution.result);
    let classification = classifyFailure(row?.step, execution.result?.error, execution.result?.results || [], {
      unverifiedPlan: true,
      liveDom: execution.liveDom,
    });
    const executionError = execution.result?.error || row?.error || '';
    const initialIssueType = issueTypeForFailure(classification, row?.step, { error: executionError });
    if (initialIssueType === 'preparation_error') {
      return {
        status: 'blocked',
        issue: {
          id: crypto.randomUUID(),
          caseId: testCase.id,
          caseTitle: testCase.title,
          type: initialIssueType,
          status: 'unresolved',
          attempts: 1,
          availableActions: ['review_manually'],
          classification,
          failedStep: row?.step || null,
          failedIndex: index,
          error: executionError,
          evidence: execution.evidence || null,
        },
      };
    }
    if (classification.decision === 'RETRY') {
      const retryArgs = {
        appId,
        intakeId,
        adapter,
        testCase,
        initialPlan: plan,
        initialExecution: execution,
        initialRow: row,
        initialIndex: index,
        initialClassification: classification,
        parentAttemptId,
      };
      if (useRecoveryCoordinator) return coordinateNetworkRetry(retryArgs);
      return runNetworkRetryOperation({
        ...retryArgs,
        plan,
        tracker: {
          attemptCount: 0,
          llmUsed: false,
          latestExecution: execution,
          currentFailure: null,
          error: null,
        },
      });
    }

    if (classification.decision !== 'HEAL') {
      const issueType = issueTypeForFailure(classification, row?.step, { error: executionError });
      return {
        status: issueType === 'functional_defect' ? 'excluded' : 'blocked',
        issue: {
          id: crypto.randomUUID(),
          caseId: testCase.id,
          caseTitle: testCase.title,
          type: issueType,
          status: 'unresolved',
          attempts: 1,
          availableActions: ['review_manually'],
          classification,
          failedStep: row?.step || null,
          failedIndex: index,
          error: execution.result?.error || row?.error || 'The application did not satisfy the test contract.',
          evidence: execution.evidence || null,
        },
      };
    }

    const repairArgs = {
      appId,
      intakeId,
      adapter,
      testCase,
      initialPlan: plan,
      initialExecution: execution,
      initialRow: row,
      initialIndex: index,
      initialClassification: classification,
      parentAttemptId,
    };
    if (useRecoveryCoordinator) return coordinateAutomationRepair(repairArgs);
    return runAutomationRepairLoop({
      ...repairArgs,
      tracker: {
        attemptCount: 0,
        llmUsed: false,
        latestExecution: execution,
        currentFailure: recoveryFailure({
          appId,
          intakeId,
          testCase,
          execution,
          row,
          index,
          classification,
          plan,
        }),
        error: null,
      },
    });
  }

  function preparationIssue(testCase, error, previousIssue = null, correctionAttempt = false) {
    const selectorIssue = /selector|element not found|locator|visible/i.test(String(error?.message || error));
    const attempts = Number(previousIssue?.attempts || 0) + (correctionAttempt ? 1 : 0);
    const correctionAvailable = attempts < maxRepairs;
    return {
      id: previousIssue?.id || crypto.randomUUID(),
      caseId: testCase.id,
      caseTitle: testCase.title,
      type: selectorIssue
        ? correctionAvailable ? 'selector_issue' : 'automation_unresolved'
        : 'preparation_error',
      status: 'unresolved',
      attempts,
      maxAttempts: maxRepairs,
      failedStep: null,
      failedIndex: -1,
      error: String(error?.message || error || 'Browser steps could not be compiled.'),
      evidence: null,
      availableActions: correctionAvailable
        ? [...(selectorIssue ? ['auto_fix'] : []), 'retry_case', 'review_manually']
        : ['review_manually'],
      recoveryAuthority: correctionAvailable ? 'automatic' : 'human_review',
      recoveryMechanism: correctionAvailable ? 'targeted_auto_fix' : null,
      decision: null,
    };
  }

  function dependentCaseIds(cases, rootCaseId) {
    const selected = new Set([String(rootCaseId)]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const testCase of cases) {
        if (selected.has(testCase.id)) continue;
        if ((testCase.dependencies || []).some(dependencyId => selected.has(String(dependencyId)))) {
          selected.add(testCase.id);
          changed = true;
        }
      }
    }
    return selected;
  }

  async function run(appId, intakeId, runtime = {}) {
    const owner = `preflight:${intakeId}`;
    const release = executionLeases ? await executionLeases.acquire(appId, owner) : () => {};
    try {
      let intake = repository.getIntake(appId, intakeId);
      const app = getApplication(appId);
      const adapter = adapterRegistry.resolve(app);
      if (!adapter) {
        return block(appId, intakeId, {
          type: 'environment_error',
          error: 'No reset adapter is configured for this application.',
        }, 'I can’t run this check until the application has a configured clean-start test environment.');
      }
      await adapter.healthCheck();
      const allSelectedCases = intake.proposedCases.filter(testCase => intake.selectedCaseIds.includes(testCase.id));
      const targetIds = runtime.targetCaseId
        ? dependentCaseIds(allSelectedCases, runtime.targetCaseId)
        : new Set(allSelectedCases.map(testCase => testCase.id));
      const selectedCases = allSelectedCases.filter(testCase => targetIds.has(testCase.id));
      if (!selectedCases.length) {
        return block(appId, intakeId, {
          type: 'preparation_error',
          error: 'No current test case matches this preflight request.',
        }, 'I couldn’t find the selected test case to check. Refresh the proposal and try again.');
      }
      const preserve = !!runtime.targetCaseId;
      const preservedResults = preserve
        ? (intake.preflight?.caseResults || []).filter(result => !targetIds.has(String(result.caseId)))
        : [];
      const preservedPlans = preserve
        ? (intake.preflight?.preparedPlans || []).filter(plan => !targetIds.has(String(plan.draftCaseId || plan.scenario)))
        : [];
      const preservedCorrections = preserve
        ? (intake.preflight?.selectorCorrections || []).filter(item => !targetIds.has(String(item.caseId)))
        : [];
      const preservedIssues = preserve
        ? (intake.preflight?.caseIssues || []).filter(issue => !targetIds.has(String(issue.caseId)))
        : [];
      const previousIssues = new Map((intake.preflight?.caseIssues || []).map(issue => [String(issue.caseId), issue]));
      update(appId, intakeId, {
        status: 'preparing',
        completedCases: preservedResults.filter(result => result.status === 'passed').length,
        totalCases: allSelectedCases.length,
        currentCaseId: null,
        blockedIssue: null,
        caseResults: preservedResults,
        preparedPlans: preservedPlans,
        preparationProgress: {
          completedCases: preservedPlans.length,
          totalCases: allSelectedCases.length,
          currentCaseId: null,
        },
        executionProgress: {
          completedCases: preservedResults.filter(result => result.status === 'passed').length,
          totalCases: allSelectedCases.length,
          currentCaseId: null,
        },
        selectorCorrections: preservedCorrections,
        caseIssues: preservedIssues,
      }, { phase: 'preparing_preflight', message: `Compiling ${selectedCases.length} test contract${selectedCases.length === 1 ? '' : 's'}.` });

      const hashedPlans = [...preservedPlans];
      const caseIssues = [...preservedIssues];
      const preparationResults = [...preservedResults];
      const caseResults = [...preparationResults];
      const selectorCorrections = [...preservedCorrections];
      const excludedDefects = preserve
        ? (intake.preflight?.excludedDefects || []).filter(item => !targetIds.has(String(item.caseId)))
        : [];
      const preparedOutcomes = new Map();
      const preparationWaiters = new Map();
      let nextPreparationIndex = 0;
      let preparationFinished = 0;
      let executionStarted = false;
      const activePreparations = new Set();
      const publishPrepared = (index, outcome) => {
        preparedOutcomes.set(index, outcome);
        preparationWaiters.get(index)?.(outcome);
        preparationWaiters.delete(index);
      };
      const waitForPrepared = index => preparedOutcomes.has(index)
        ? Promise.resolve(preparedOutcomes.get(index))
        : new Promise(resolve => preparationWaiters.set(index, resolve));
      const prepareWorker = async () => {
        while (nextPreparationIndex < selectedCases.length) {
          const index = nextPreparationIndex++;
          const testCase = selectedCases[index];
          activePreparations.add(testCase.id);
          update(appId, intakeId, {
            status: executionStarted ? 'running' : 'preparing',
            caseResults,
            preparedPlans: hashedPlans,
            preparationProgress: {
              completedCases: hashedPlans.length,
              totalCases: allSelectedCases.length,
              currentCaseId: [...activePreparations][0] || null,
              completedPreparations: preparationFinished,
            },
            caseIssues,
          }, {
            phase: 'preparing_preflight',
            message: `Preparing ${testCase.title} (${index + 1} of ${selectedCases.length}); preflight will start as soon as a case is ready.`,
          });
          let outcome;
          try {
            const prepared = await preparePlans({
              appId,
              intake,
              selectedCases: [testCase],
              context: runtime.context || '',
              runtime: {
                ...runtime,
                validationFeedback: runtime.validationFeedback
                  || (preserve ? previousIssues.get(testCase.id)?.error : '')
                  || '',
                onProgress: () => {},
              },
            });
            const plan = prepared.find(candidate => String(candidate.draftCaseId || candidate.scenario) === testCase.id)
              || prepared[0];
            if (!plan) throw new Error('No browser plan was returned for this case.');
            outcome = { plan: { ...plan, planHash: planHash(plan, { intake, testCase }) } };
            hashedPlans.push(outcome.plan);
          } catch (error) {
            const issue = preparationIssue(testCase, error, previousIssues.get(testCase.id), preserve);
            outcome = { issue };
          }
          activePreparations.delete(testCase.id);
          preparationFinished += 1;
          update(appId, intakeId, {
            status: executionStarted ? 'running' : 'preparing',
            caseResults,
            preparedPlans: hashedPlans,
            preparationProgress: {
              completedCases: hashedPlans.length,
              totalCases: allSelectedCases.length,
              currentCaseId: [...activePreparations][0] || null,
              completedPreparations: preparationFinished,
            },
            caseIssues,
          });
          publishPrepared(index, outcome);
        }
      };
      const preparationWorkers = Array.from(
        { length: Math.min(2, selectedCases.length) },
        () => prepareWorker(),
      );
      const plansToRun = [];
      let executedCases = 0;
      for (let index = 0; index < selectedCases.length; index += 1) {
        intake = repository.getIntake(appId, intakeId);
        const testCase = selectedCases[index];
        const preparedOutcome = await waitForPrepared(index);
        if (!preparedOutcome?.plan) {
          const issue = preparedOutcome.issue;
          caseIssues.push(issue);
          const result = {
            caseId: testCase.id,
            title: testCase.title,
            status: 'failed',
            repaired: false,
            issue,
            planHash: null,
          };
          preparationResults.push(result);
          caseResults.push(result);
          update(appId, intakeId, {
            status: executionStarted ? 'running' : 'preparing',
            caseResults,
            caseIssues,
            preparationProgress: {
              completedCases: hashedPlans.length,
              totalCases: allSelectedCases.length,
              currentCaseId: [...activePreparations][0] || null,
              completedPreparations: preparationFinished,
            },
          });
          continue;
        }
        const plan = preparedOutcome.plan;
        plansToRun.push(plan);
        const caseId = String(plan.draftCaseId || plan.scenario);
        if (!testCase) {
          const issue = {
            id: crypto.randomUUID(),
            caseId,
            caseTitle: caseId,
            type: 'preparation_error',
            status: 'unresolved',
            attempts: 1,
            availableActions: ['review_manually'],
            error: 'A compiled plan no longer matches the current proposal.',
          };
          caseIssues.push(issue);
          continue;
        }
        if (!executionStarted) {
          executionStarted = true;
          update(appId, intakeId, {
            status: 'running',
            completedCases: 0,
            preparedPlans: hashedPlans,
            preparationProgress: {
              completedCases: hashedPlans.length,
              totalCases: allSelectedCases.length,
              currentCaseId: [...activePreparations][0] || null,
              completedPreparations: preparationFinished,
            },
            executionProgress: {
              completedCases: executedCases,
              totalCases: allSelectedCases.length,
              currentCaseId: null,
            },
            caseResults,
            caseIssues,
          }, { phase: 'running_preflight', message: 'I’m checking each ready case from a clean application state while the remaining browser steps are prepared.' });
        }
        update(appId, intakeId, {
          status: 'running',
          completedCases: caseResults.filter(result => result.status === 'passed').length,
          currentCaseId: caseId,
          executionProgress: {
            completedCases: executedCases,
            totalCases: allSelectedCases.length,
            currentCaseId: caseId,
          },
          caseResults,
          caseIssues,
        }, { phase: 'running_preflight', message: `Checking ${index + 1} of ${plansToRun.length}: ${testCase.title}` });
        let outcome;
        try {
          outcome = await executeCase(appId, intakeId, adapter, testCase, plan, {
            parentAttemptId: runtime.recoveryAttempt?.attemptId || null,
            useRecoveryCoordinator: !runtime.recoveryAttempt,
          });
        } catch (error) {
          outcome = {
            status: 'blocked',
            issue: {
              id: crypto.randomUUID(),
              caseId,
              caseTitle: testCase.title,
              type: 'environment_error',
              status: 'unresolved',
              attempts: Number(previousIssues.get(caseId)?.attempts || 0) + 1,
              failedStep: null,
              failedIndex: -1,
              error: error.message,
              evidence: null,
              availableActions: ['review_manually'],
            },
          };
        }
        const existingResultIndex = caseResults.findIndex(result => String(result.caseId) === caseId);
        if (existingResultIndex >= 0) caseResults.splice(existingResultIndex, 1);
        if (outcome.status === 'blocked') {
          caseIssues.push(outcome.issue);
          caseResults.push({
            caseId,
            title: testCase.title,
            status: 'failed',
            repaired: false,
            issue: outcome.issue,
            planHash: plan.planHash,
          });
          executedCases += 1;
          update(appId, intakeId, {
            status: 'running',
            completedCases: executedCases,
            currentCaseId: caseId,
            executionProgress: {
              completedCases: executedCases,
              totalCases: allSelectedCases.length,
              currentCaseId: caseId,
            },
            caseResults,
            caseIssues,
          });
          continue;
        }
        if (outcome.status === 'excluded') {
          excludedDefects.push(outcome.issue);
          caseIssues.push(outcome.issue);
          caseResults.push({
            caseId,
            title: testCase.title,
            status: 'failed',
            repaired: false,
            issue: outcome.issue,
            planHash: plan.planHash,
          });
          update(appId, intakeId, {
            status: 'running',
            completedCases: ++executedCases,
            currentCaseId: caseId,
            executionProgress: {
              completedCases: executedCases,
              totalCases: allSelectedCases.length,
              currentCaseId: caseId,
            },
            caseResults,
            selectorCorrections,
            excludedDefects,
            caseIssues,
          });
          continue;
        }
        const planIndex = hashedPlans.findIndex(candidate => String(candidate.draftCaseId || candidate.scenario) === caseId);
        hashedPlans[planIndex] = {
          ...outcome.plan,
          planHash: planHash(outcome.plan, { intake, testCase }),
        };
        caseResults.push({
          caseId,
          title: testCase.title,
          status: 'passed',
          repaired: outcome.repaired,
          durationMs: outcome.execution.durationMs || null,
          evidence: outcome.execution.evidence || null,
          planHash: hashedPlans[planIndex].planHash,
        });
        executedCases += 1;
        if (outcome.repaired) {
          selectorCorrections.push({
            caseId,
            caseTitle: testCase.title,
            attempts: outcome.repair?.attempts || 1,
            originalStep: outcome.repair?.originalStep || null,
            repairedStep: outcome.repair?.repairedStep || null,
            diff: outcome.repair?.diff || null,
          });
        }
        update(appId, intakeId, {
          status: 'running',
          preparedPlans: hashedPlans,
          completedCases: executedCases,
          currentCaseId: caseId,
          executionProgress: {
            completedCases: executedCases,
            totalCases: allSelectedCases.length,
            currentCaseId: caseId,
          },
          caseResults,
          selectorCorrections,
          excludedDefects,
          caseIssues,
        });
      }
      await Promise.all(preparationWorkers);

      const includedCaseIds = caseResults
        .filter(result => result.status === 'passed')
        .map(result => result.caseId);
      const unresolvedIssues = caseIssues.filter(issue => issue.status !== 'resolved');
      if (unresolvedIssues.length) {
        const needsReview = update(appId, intakeId, {
          status: 'needs_review',
          preparedPlans: hashedPlans,
          completedCases: includedCaseIds.length,
          currentCaseId: null,
          executionProgress: {
            completedCases: plansToRun.length,
            totalCases: allSelectedCases.length,
            currentCaseId: null,
          },
          caseResults,
          selectorCorrections,
          excludedDefects,
          caseIssues,
          blockedIssue: unresolvedIssues[0],
        }, {
          phase: 'preflight_needs_review',
          message: `${unresolvedIssues.length} test case${unresolvedIssues.length === 1 ? '' : 's'} need QA review. Passed cases were preserved.`,
          suppressSemanticCommentary: !!runtime.recoveryAttempt,
        });
        repository.addIntakeMilestone(appId, intakeId, 'Some cases need attention. Cases that passed are saved, and only the unresolved cases are shown for review.', {
          kind: 'preflight',
          passedCases: includedCaseIds.length,
          caseIssues: unresolvedIssues,
        });
        return needsReview;
      }
      const completed = update(appId, intakeId, {
        status: 'passed',
        preparedPlans: hashedPlans,
        completedCases: hashedPlans.length,
        currentCaseId: null,
        executionProgress: {
          completedCases: plansToRun.length,
          totalCases: allSelectedCases.length,
          currentCaseId: null,
        },
        caseResults,
        selectorCorrections,
        excludedDefects,
        caseIssues,
        blockedIssue: null,
        completedAt: now(),
      }, { phase: 'preflight_passed', message: 'The clean-start application check is complete. Review any automation corrections or possible product issues before creating the Test Design.' });
      repository.addIntakeMilestone(appId, intakeId, 'The clean-start application check is complete. Review any automation corrections or possible product issues before creating the Test Design.', {
        kind: 'validation_summary',
        passedCases: includedCaseIds.length,
        correctedCases: selectorCorrections.length,
        excludedCases: excludedDefects.length,
        selectorCorrections,
        excludedDefects,
      });
      return completed;
    } catch (error) {
      return block(appId, intakeId, {
        type: /prepare|step|selector|assertText|action/i.test(error.message)
          ? 'preparation_error'
          : 'environment_error',
        error: error.message,
      }, `I couldn’t check the cases against the application: ${error.message}`);
    } finally {
      if (runtime.recoveryAttempt) {
        const latest = repository.getIntake(appId, intakeId);
        const caseId = runtime.recoveryAttempt.caseId || null;
        const caseResult = caseId
          ? latest?.preflight?.caseResults?.find(result => String(result.caseId) === String(caseId))
          : null;
        const issue = caseId
          ? latest?.preflight?.caseIssues?.find(candidate => String(candidate.caseId) === String(caseId) && candidate.status !== 'resolved')
          : latest?.preflight?.blockedIssue;
        const success = caseId
          ? caseResult?.status === 'passed'
          : latest?.preflight?.status === 'passed';
        recordRecoveryAttempt(appId, intakeId, {
          ...runtime.recoveryAttempt,
          classification: runtime.recoveryAttempt.classification || issue?.classification || (issue?.type ? { type: issue.type } : null),
          result: {
            status: success ? 'success' : 'failed',
            error: success ? null : issue?.error || latest?.preflight?.blockedIssue?.error || null,
          },
          evidence: {
            screenshotPath: caseResult?.evidence?.screenshotPath || issue?.evidence?.screenshotPath || null,
            tracePath: caseResult?.evidence?.tracePath || issue?.evidence?.tracePath || null,
            planHash: caseResult?.planHash || null,
            browserSnapshotHash: latest?.reconnaissance?.snapshotHash || null,
          },
        });
      }
      release();
    }
  }

  function launch(appId, intakeId, runtime = {}) {
    const key = jobKey(appId, intakeId);
    if (jobs.has(key)) return jobs.get(key);
    const job = Promise.resolve()
      .then(() => run(appId, intakeId, runtime))
      .then(state => runAutomaticTargetedRecovery(appId, intakeId, state, runtime))
      .finally(() => jobs.delete(key));
    jobs.set(key, job);
    return job;
  }

  function start(appId, intakeId, input = {}, runtime = {}) {
    const intake = repository.assertIntakeMutable(appId, intakeId);
    if (input.analysisId && input.analysisId !== intake.analysis?.id) {
      throw new Error('The source analysis changed before preflight started.');
    }
    if (input.proposalRevision !== undefined
      && Number(input.proposalRevision) !== intake.proposalRevision) {
      throw new Error('The proposed cases changed before preflight started.');
    }
    if (intake.reconnaissance?.status !== 'ready') {
      throw new Error('Open and inspect the documented application page before checking the test cases.');
    }
    const selectedCases = intake.proposedCases.filter(testCase => intake.selectedCaseIds.includes(testCase.id));
    if (!selectedCases.length) throw new Error('Select at least one proposed test case.');
    for (const testCase of selectedCases) {
      if (testCase.feasibility !== 'ready'
        || !testCase.route
        || !testCase.requirementEvidenceIds?.length
        || !testCase.browserEvidenceIds?.length
        || !testCase.expectedResults?.length) {
        throw new Error(`Test contract "${testCase.title}" is missing grounded route, evidence, or expected outcomes.`);
      }
    }
    repository.updateIntake(appId, intakeId, {
      status: 'preflighting',
      preflight: {
        id: crypto.randomUUID(),
        status: 'queued',
        analysisId: intake.analysis.id,
        proposalRevision: intake.proposalRevision,
        completedCases: 0,
        totalCases: selectedCases.length,
        currentCaseId: null,
        caseResults: [],
        preparedPlans: [],
        selectorCorrections: [],
        excludedDefects: [],
        caseIssues: [],
        recoveryTelemetry: [],
        blockedIssue: null,
        activity: { phase: 'queued', message: 'The clean-start application check is queued.', at: now() },
        startedAt: now(),
        updatedAt: now(),
        completedAt: null,
      },
    });
    launch(appId, intakeId, runtime);
    return repository.getIntake(appId, intakeId);
  }

  async function compileSelectedCases(appId, intakeId, runtime = {}) {
    const intake = repository.getIntake(appId, intakeId);
    const selectedCases = intake.proposedCases.filter(testCase => intake.selectedCaseIds.includes(testCase.id));
    const preparedByIndex = new Array(selectedCases.length);
    const resultsByIndex = new Array(selectedCases.length);
    const issuesByIndex = new Array(selectedCases.length);
    const activeCases = new Set();
    let nextIndex = 0;
    let completedPreparations = 0;
    update(appId, intakeId, {
      status: 'preparing',
      completedCases: 0,
      currentCaseId: null,
      preparedPlans: [],
      caseResults: [],
      caseIssues: [],
      preparationProgress: { completedCases: 0, completedPreparations: 0, totalCases: selectedCases.length, currentCaseId: null },
      executionProgress: { completedCases: 0, totalCases: selectedCases.length, currentCaseId: null },
    }, { phase: 'preparing_steps', label: 'Compiling browser steps', message: `Compiling browser steps for ${selectedCases.length} selected cases. No application run starts in this stage.` });

    const prepareWorker = async () => {
      while (nextIndex < selectedCases.length) {
        const index = nextIndex++;
        const testCase = selectedCases[index];
        activeCases.add(testCase.id);
      update(appId, intakeId, {
        currentCaseId: [...activeCases][0] || testCase.id,
        preparationProgress: {
          completedCases: completedPreparations,
          completedPreparations,
          totalCases: selectedCases.length,
          currentCaseId: [...activeCases][0] || testCase.id,
        },
      }, {
        phase: 'preparing_steps',
        label: `Preparing test ${index + 1} of ${selectedCases.length}`,
        message: `Compiling and validating browser steps for ${testCase.title}.`,
      });
      try {
        const plans = await preparePlans({
          appId,
          intake,
          selectedCases: [testCase],
          context: runtime.context || '',
          runtime: { ...runtime, onProgress: () => {} },
        });
        const plan = plans.find(candidate => String(candidate.draftCaseId || candidate.scenario) === testCase.id) || plans[0];
        if (!plan) throw new Error('No validated browser-step plan was returned for this case.');
        const groundedPlan = { ...plan, planHash: planHash(plan, { intake, testCase }) };
        preparedByIndex[index] = groundedPlan;
        resultsByIndex[index] = { caseId: testCase.id, title: testCase.title, status: 'prepared', planHash: groundedPlan.planHash };
      } catch (error) {
        const issue = preparationIssue(testCase, error);
        issuesByIndex[index] = issue;
        resultsByIndex[index] = { caseId: testCase.id, title: testCase.title, status: 'failed', issue, planHash: null };
      }
      activeCases.delete(testCase.id);
      completedPreparations += 1;
      const preparedPlans = preparedByIndex.filter(Boolean);
      const caseResults = resultsByIndex.filter(Boolean);
      const caseIssues = issuesByIndex.filter(Boolean);
      update(appId, intakeId, {
        completedCases: preparedPlans.length,
        currentCaseId: [...activeCases][0] || null,
        preparedPlans,
        caseResults,
        caseIssues,
        blockedIssue: caseIssues[0] || null,
        preparationProgress: {
          completedCases: preparedPlans.length,
          completedPreparations,
          totalCases: selectedCases.length,
          currentCaseId: [...activeCases][0] || null,
        },
      });
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, selectedCases.length) }, () => prepareWorker()));
    const preparedPlans = preparedByIndex.filter(Boolean);
    const caseResults = resultsByIndex.filter(Boolean);
    const caseIssues = issuesByIndex.filter(Boolean);
    const hasIssues = caseIssues.length > 0;
    const completed = update(appId, intakeId, {
      status: hasIssues ? 'needs_review' : 'prepared',
      completedCases: preparedPlans.length,
      currentCaseId: null,
      preparedPlans,
      caseResults,
      caseIssues,
      blockedIssue: caseIssues[0] || null,
      preparationProgress: {
        completedCases: preparedPlans.length,
        completedPreparations: selectedCases.length,
        totalCases: selectedCases.length,
        currentCaseId: null,
      },
      executionProgress: { completedCases: 0, totalCases: selectedCases.length, currentCaseId: null },
      completedAt: now(),
      }, hasIssues
      ? { phase: 'preparation_needs_review', label: 'Some cases need attention', message: `${caseIssues.length} case${caseIssues.length === 1 ? '' : 's'} need edits because I couldn’t match every step to a page control or expected result. The other ${preparedPlans.length} prepared case${preparedPlans.length === 1 ? '' : 's'} are kept.` }
      : { phase: 'steps_prepared', label: 'Tests are ready', message: `The browser actions and expected results are ready for all ${preparedPlans.length} selected cases. I’m creating the Test Design and starting the approved application run.` });
    repository.addIntakeMilestone(appId, intakeId, hasIssues
      ? 'Browser-step compilation finished with cases needing review; no application tests were run.'
      : 'Browser-step compilation finished; I’m creating the approved Test Design and handing the cases to the application runner.', {
      kind: 'step_preparation',
      preparedCases: preparedPlans.length,
      needsReview: caseIssues.map(issue => issue.caseId),
    });
    if (!hasIssues && typeof runtime.onPrepared === 'function') {
      try {
        await runtime.onPrepared(completed);
      } catch (error) {
        const message = `Browser steps are ready, but I could not start the approved application checks: ${error.message}`;
        repository.addIntakeMilestone(appId, intakeId, message, { kind: 'automatic_certification_handoff_error' });
        update(appId, intakeId, { status: 'preparation_complete' }, {
          phase: 'prepared',
          label: 'Tests ready, approval handoff needs attention',
          message,
        });
      }
    }
    return completed;
  }

  async function retryCompiledCase(appId, intakeId, input, runtime) {
    const intake = repository.getIntake(appId, intakeId);
    const testCase = intake.proposedCases.find(candidate => candidate.id === input.caseId);
    const previousIssue = intake.preflight.caseIssues.find(candidate => candidate.caseId === input.caseId);
    update(appId, intakeId, {
      status: 'preparing',
      currentCaseId: testCase.id,
    }, { phase: 'preparing_steps', label: `Retrying ${testCase.title}`, message: `Correcting generated browser steps for ${testCase.title} using the documented outcomes and target page.` });
    let plan = null;
    let issue = null;
    try {
      const plans = await preparePlans({
        appId,
        intake,
        selectedCases: [testCase],
        context: runtime.context || '',
        runtime: { ...runtime, validationFeedback: previousIssue.error, onProgress: () => {} },
      });
      const prepared = plans.find(candidate => String(candidate.draftCaseId || candidate.scenario) === testCase.id) || plans[0];
      if (!prepared) throw new Error('No validated browser-step plan was returned for this case.');
      plan = { ...prepared, planHash: planHash(prepared, { intake, testCase }) };
    } catch (error) {
      issue = preparationIssue(testCase, error, previousIssue, true);
    }
    const current = repository.getIntake(appId, intakeId);
    if (current.preflight?.id !== input.preflightId
      || current.analysis?.id !== input.analysisId
      || current.proposalRevision !== Number(input.proposalRevision)) return current;
    const preparedPlans = current.preflight.preparedPlans.filter(candidate =>
      String(candidate.draftCaseId || candidate.scenario) !== testCase.id);
    if (plan) preparedPlans.push(plan);
    const caseResults = current.preflight.caseResults.filter(candidate => candidate.caseId !== testCase.id);
    caseResults.push(plan
      ? { caseId: testCase.id, title: testCase.title, status: 'prepared', planHash: plan.planHash }
      : { caseId: testCase.id, title: testCase.title, status: 'failed', issue, planHash: null });
    const caseIssues = current.preflight.caseIssues.filter(candidate => candidate.caseId !== testCase.id);
    if (issue) caseIssues.push(issue);
    return update(appId, intakeId, {
      status: caseIssues.length ? 'needs_review' : 'prepared',
      currentCaseId: null,
      completedCases: preparedPlans.length,
      preparedPlans,
      caseResults,
      caseIssues,
      blockedIssue: caseIssues[0] || null,
      preparationProgress: {
        completedCases: preparedPlans.length,
        completedPreparations: current.preflight.totalCases,
        totalCases: current.preflight.totalCases,
        currentCaseId: null,
      },
      completedAt: now(),
    }, issue
      ? { phase: 'preparation_needs_review', label: 'One case still needs attention', message: `${testCase.title} still has a step that does not match the application page. Other prepared cases are kept.` }
      : { phase: 'steps_prepared', label: 'Browser steps ready', message: `${testCase.title} now has validated browser steps. Other prepared cases were preserved.` });
  }

  function prepare(appId, intakeId, input = {}, runtime = {}) {
    const intake = repository.assertIntakeMutable(appId, intakeId);
    if (input.analysisId && input.analysisId !== intake.analysis?.id) throw new Error('The source analysis changed before step preparation started.');
    if (input.proposalRevision !== undefined && Number(input.proposalRevision) !== intake.proposalRevision) {
      throw new Error('The proposed cases changed before step preparation started.');
    }
    if (intake.reconnaissance?.status !== 'ready') throw new Error('Browser reconnaissance must pass before step preparation.');
    const selectedCases = intake.proposedCases.filter(testCase => intake.selectedCaseIds.includes(testCase.id));
    if (!selectedCases.length) throw new Error('Select at least one proposed test case.');
    for (const testCase of selectedCases) {
      if (testCase.feasibility !== 'ready' || !testCase.route || !testCase.requirementEvidenceIds?.length
        || !testCase.browserEvidenceIds?.length || !testCase.expectedResults?.length) {
        throw new Error(`Test contract "${testCase.title}" is missing grounded route, evidence, or expected outcomes.`);
      }
    }
    repository.updateIntake(appId, intakeId, {
      status: 'preflighting',
      preflight: {
        id: crypto.randomUUID(),
        mode: 'compile_only',
        status: 'queued',
        analysisId: intake.analysis.id,
        proposalRevision: intake.proposalRevision,
        completedCases: 0,
        totalCases: selectedCases.length,
        currentCaseId: null,
        caseResults: [],
        preparedPlans: [],
        selectorCorrections: [],
        excludedDefects: [],
        caseIssues: [],
        recoveryTelemetry: [],
        blockedIssue: null,
        activity: { phase: 'queued', label: 'Compiling browser steps', message: 'Browser-step compilation is queued. No application run starts in this stage.', at: now() },
        startedAt: now(),
        updatedAt: now(),
        completedAt: null,
      },
    });
    const key = jobKey(appId, intakeId);
    if (!jobs.has(key)) {
      const job = Promise.resolve().then(() => compileSelectedCases(appId, intakeId, runtime)).finally(() => jobs.delete(key));
      jobs.set(key, job);
    }
    return repository.getIntake(appId, intakeId);
  }

  function retry(appId, intakeId, input = {}, runtime = {}) {
    const intake = repository.getIntake(appId, intakeId);
    if (!intake?.preflight || !['blocked', 'needs_review'].includes(intake.preflight.status)) {
      throw new Error('The clean-start application check is not waiting for a retry.');
    }
    return start(appId, intakeId, {
      analysisId: input.analysisId || intake.analysis.id,
      proposalRevision: input.proposalRevision ?? intake.proposalRevision,
    }, {
      ...runtime,
      recoveryAttempt: {
        attemptId: crypto.randomUUID(),
        phase: 'preflight',
        mechanism: 'preflight_retry',
        startedAt: now(),
        observation: {
          error: intake.preflight.blockedIssue?.error || null,
          failedStep: intake.preflight.blockedIssue?.failedStep || null,
          failedIndex: intake.preflight.blockedIssue?.failedIndex ?? null,
          preflightId: intake.preflight.id,
        },
        classification: intake.preflight.blockedIssue?.classification || (intake.preflight.blockedIssue?.type
          ? { type: intake.preflight.blockedIssue.type }
          : null),
        decision: 'retry',
        action: { type: 'retry_preflight' },
      },
    });
  }

  function targetedRecoveryFailure(intake, issue) {
    return {
      phase: 'preflight',
      caseId: String(issue.caseId),
      stepId: issue.failedStep?.id || (Number(issue.failedIndex) >= 0 ? String(issue.failedIndex) : null),
      observation: {
        error: issue.error || null,
        failedStep: issue.failedStep || null,
        failedIndex: issue.failedIndex ?? null,
        preflightId: intake.preflight.id,
        planHash: intake.preflight.preparedPlans
          .find(plan => String(plan.draftCaseId || plan.scenario) === String(issue.caseId))?.planHash || null,
      },
      classification: issue.classification || (issue.type ? { type: issue.type } : null),
    };
  }

  function targetedRecoveryAttempt(intake, issue, runtime = {}) {
    return {
      attemptId: crypto.randomUUID(),
      caseId: String(issue.caseId),
      phase: 'preflight',
      mechanism: 'targeted_auto_fix',
      startedAt: now(),
      observation: targetedRecoveryFailure(intake, issue).observation,
      classification: issue.classification || (issue.type ? { type: issue.type } : null),
      decision: 'repair',
      action: { type: 'targeted_auto_fix' },
      parentAttemptId: runtime.parentAttemptId || null,
    };
  }

  function targetedMechanismResult(state, caseId, attemptId) {
    const caseResult = state?.preflight?.caseResults
      ?.find(result => String(result.caseId) === String(caseId));
    const issue = state?.preflight?.caseIssues
      ?.find(candidate => String(candidate.caseId) === String(caseId) && candidate.status !== 'resolved');
    return {
      status: caseResult?.status === 'passed' ? 'success' : 'failed',
      error: caseResult?.status === 'passed' ? null : issue?.error || state?.preflight?.blockedIssue?.error || null,
      attemptId,
    };
  }

  function targetedValidationEvidence(intake, caseId, issue) {
    const caseResult = intake?.preflight?.caseResults
      ?.find(result => String(result.caseId) === String(caseId));
    const preparedPlan = intake?.preflight?.preparedPlans
      ?.find(plan => String(plan.draftCaseId || plan.scenario) === String(caseId));
    const currentFailure = issue ? targetedRecoveryFailure(intake, issue) : null;
    const execution = issue?.failedStep ? {
      status: 'failed',
      error: issue.error || null,
      results: [{
        status: 'failed',
        step: issue.failedStep,
        error: issue.error || null,
      }],
    } : null;
    return {
      groundingValidated: !!preparedPlan && intake?.reconnaissance?.status === 'ready',
      preflight: caseResult?.status === 'passed' ? { status: 'passed' } : null,
      execution,
      expectedOutcomeObserved: caseResult?.status === 'passed',
      currentFailure,
      recoveryExhausted: Number(issue?.attempts || 0) >= maxRepairs,
    };
  }

  function attachTargetedRecoveryDecision(appId, intakeId, caseId, coordinated, evaluation, decisionEvaluationId) {
    const intake = repository.getIntake(appId, intakeId);
    const recoveryStopped = ['STOP_REDUNDANT', 'STOP_EXHAUSTED', 'ESCALATE', 'NO_ACTION']
      .includes(String(coordinated.decision || ''));
    const recoveryNeedsReview = recoveryStopped || (evaluation && evaluation.recovered !== true);
    const caseIssues = (intake.preflight?.caseIssues || []).map(issue =>
      String(issue.caseId) === String(caseId) && issue.status !== 'resolved'
        ? {
            ...issue,
            availableActions: recoveryNeedsReview
              ? (issue.availableActions || []).filter(action => !['auto_fix', 'retry_case'].includes(action))
              : issue.availableActions,
            recoveryAuthority: recoveryNeedsReview ? 'human_review' : issue.recoveryAuthority,
            recoveryPolicy: coordinated.policy || null,
            recoveryEvaluation: evaluation || issue.recoveryEvaluation || null,
            recoveryDecisionEvaluationId: decisionEvaluationId || null,
          }
        : issue
    );
    const blockedIssue = caseIssues.find(issue => issue.id === intake.preflight?.blockedIssue?.id)
      || caseIssues.find(issue => issue.status !== 'resolved')
      || null;
    if (!caseIssues.some(issue => String(issue.caseId) === String(caseId))) return intake;
    return update(appId, intakeId, { caseIssues, blockedIssue });
  }

  async function coordinateTargetedAutoFix(appId, intakeId, input, issue, runtime = {}) {
    const initialIntake = repository.getIntake(appId, intakeId);
    const caseId = String(issue.caseId);
    const failure = targetedRecoveryFailure(initialIntake, issue);
    const proposedRecovery = {
      mechanism: 'targeted_auto_fix',
      action: { type: 'targeted_auto_fix' },
    };
    const priorAttemptHistory = repository.listRecoveryAttempts(appId, intakeId);
    const priorAttemptIds = new Set(priorAttemptHistory.map(attempt => attempt.attemptId));
    const startedAt = Date.now();
    let dispatchCount = 0;
    let mechanismResult = null;
    let mechanismPromise = null;

    const runExistingMechanism = () => {
      if (mechanismPromise) return mechanismPromise;
      dispatchCount = 1;
      mechanismPromise = (async () => {
        const recoveryAttempt = targetedRecoveryAttempt(initialIntake, issue, runtime);
        const state = await run(appId, intakeId, {
          ...runtime,
          targetCaseId: caseId,
          recoveryAttempt,
        });
        mechanismResult = targetedMechanismResult(state, caseId, recoveryAttempt.attemptId);
        return mechanismResult;
      })();
      return mechanismPromise;
    };

    let coordinated;
    try {
      coordinated = await coordinator.coordinateRecovery({
        appId,
        ownerId: intakeId,
        phase: 'preflight',
        caseId,
        failure,
        proposedRecovery,
        availableRecoveryMechanisms: ['targeted_auto_fix'],
        budget: {
          usedAttempts: Number(issue.attempts || 0),
          maxAttempts: maxRepairs,
        },
        caseState: {
          caseId,
          issue,
          preflightId: initialIntake.preflight.id,
        },
        context: {
          automatic: runtime.automatic === true,
          userRequested: runtime.automatic !== true,
          runTargetedAutoFix: runExistingMechanism,
        },
      });
    } catch (error) {
      if (dispatchCount === 0) {
        mechanismResult = await runExistingMechanism();
      }
      coordinated = {
        decision: 'REPAIR',
        policy: null,
        mechanism: 'targeted_auto_fix',
        executed: dispatchCount > 0,
        result: mechanismResult || { status: 'failed', error: error.message },
        attemptId: mechanismResult?.attemptId || null,
        status: mechanismResult?.status === 'success' ? 'recovered' : 'recovery_failed',
        fallback: true,
        fallbackReason: dispatchCount === 1
          ? error.message
          : `Coordinator failed after mechanism dispatch: ${error.message}`,
      };
    }

    if (['unsupported_decision', 'mechanism_unavailable', 'mechanism_boundary'].includes(coordinated.status)) {
      mechanismResult = await runExistingMechanism();
      coordinated = {
        ...coordinated,
        decision: coordinated.decision || 'REPAIR',
        executed: true,
        result: mechanismResult,
        attemptId: mechanismResult.attemptId,
        status: mechanismResult.status === 'success' ? 'recovered' : 'recovery_failed',
        fallback: true,
        fallbackReason: coordinated.status,
      };
    }

    const currentAttemptHistory = repository.listRecoveryAttempts(appId, intakeId);
    const decisionAttempts = currentAttemptHistory.filter(attempt => !priorAttemptIds.has(attempt.attemptId));
    const attempt = coordinated.attemptId
      ? currentAttemptHistory.find(candidate => candidate.attemptId === coordinated.attemptId) || null
      : decisionAttempts.findLast(candidate => candidate.mechanism === 'targeted_auto_fix') || null;
    const latest = repository.getIntake(appId, intakeId);
    const currentIssue = latest.preflight?.caseIssues
      ?.find(candidate => String(candidate.caseId) === caseId && candidate.status !== 'resolved') || null;
    const evaluation = attempt ? evaluateRecoveryResult({
      recoveryAttempt: attempt,
      mechanismResult: coordinated.result,
      validationEvidence: targetedValidationEvidence(latest, caseId, currentIssue),
    }) : null;
    const decisionEvaluation = evaluateRecoveryDecision({
      coordinatorDecision: { ...coordinated, caseId },
      recoveryOutcome: evaluation,
      attemptHistory: priorAttemptHistory,
      decisionAttempts,
      attempt,
      efficiency: {
        attemptCount: decisionAttempts.length,
        durationMs: Date.now() - startedAt,
        llmUsed: null,
      },
    });
    const storedDecisionEvaluation = recordRecoveryDecisionEvaluation(appId, intakeId, decisionEvaluation);
    recordRecoveryTelemetry(appId, intakeId, {
      coordinatorInvoked: true,
      policyDecision: coordinated.decision || null,
      mechanism: coordinated.mechanism || 'targeted_auto_fix',
      llmUsed: null,
      mechanismResult: coordinated.status,
      evaluationResult: evaluation?.status || null,
      durationMs: Date.now() - startedAt,
      attemptCount: decisionAttempts.length,
      fallback: coordinated.fallback === true,
      fallbackReason: coordinated.fallbackReason || null,
      caseId,
      attemptId: attempt?.attemptId || null,
      failureFingerprint: decisionEvaluation.evidence.failureFingerprint,
      actionFingerprint: decisionEvaluation.evidence.actionFingerprint,
      decisionEvaluationId: storedDecisionEvaluation?.evaluationId || null,
    });
    attachTargetedRecoveryDecision(
      appId,
      intakeId,
      caseId,
      coordinated,
      evaluation,
      storedDecisionEvaluation?.evaluationId || null,
    );
    return repository.getIntake(appId, intakeId);
  }

  async function runAutomaticTargetedRecovery(appId, intakeId, state, runtime = {}) {
    if (runtime.recoveryAttempt || runtime.skipAutomaticTargetedRecovery === true) return state;
    let current = state;
    const eligibleCaseIds = (state?.preflight?.caseIssues || [])
      .filter(issue => issue.status !== 'resolved'
        && issue.recoveryAuthority === 'automatic'
        && issue.recoveryMechanism === 'targeted_auto_fix')
      .map(issue => String(issue.caseId));
    for (const caseId of eligibleCaseIds) {
      const issue = current?.preflight?.caseIssues?.find(candidate =>
        String(candidate.caseId) === caseId && candidate.status !== 'resolved'
      );
      if (!issue || issue.recoveryAuthority !== 'automatic') continue;
      emit(appId, intakeId, 'activity', {
        preflightId: current.preflight.id,
        phase: 'repairing_preflight',
        message: `Checking a bounded automation correction for ${issue.caseTitle || caseId}.`,
        semanticMoment: 'recovery_started',
        caseId,
        caseTitle: issue.caseTitle || caseId,
        error: issue.error || null,
        classification: issue.classification || { type: issue.type },
        recoveryMechanism: 'targeted_auto_fix',
        attemptCount: Number(issue.attempts || 0),
        completedCases: current.preflight.completedCases,
        totalCases: current.preflight.totalCases,
        at: now(),
      });
      current = await coordinateTargetedAutoFix(appId, intakeId, {
        analysisId: current.analysis.id,
        proposalRevision: current.proposalRevision,
        preflightId: current.preflight.id,
        caseId,
      }, issue, { ...runtime, automatic: true });
      const remaining = current.preflight?.caseIssues?.find(candidate =>
        String(candidate.caseId) === caseId && candidate.status !== 'resolved'
      );
      const latestTelemetry = current.preflight?.recoveryTelemetry?.findLast(item =>
        String(item.caseId) === caseId && item.mechanism === 'targeted_auto_fix'
      );
      emit(appId, intakeId, 'activity', {
        preflightId: current.preflight?.id,
        phase: 'recovery_completed',
        message: remaining
          ? `${remaining.caseTitle || caseId} still needs QA review after bounded automatic recovery.`
          : `${issue.caseTitle || caseId} passed after the automatic correction was validated.`,
        semanticMoment: 'recovery_result',
        commentaryMode: remaining ? 'deterministic' : 'semantic',
        caseId,
        caseTitle: remaining?.caseTitle || issue.caseTitle || caseId,
        error: remaining?.error || null,
        classification: remaining?.classification || issue.classification || { type: issue.type },
        recoveryDecision: latestTelemetry?.policyDecision || null,
        recoveryMechanism: 'targeted_auto_fix',
        recoveryResult: latestTelemetry?.evaluationResult || (remaining ? 'AUTOMATION_UNRESOLVED' : 'RECOVERED_AND_VALIDATED'),
        attemptCount: latestTelemetry?.attemptCount ?? Number(remaining?.attempts || 1),
        recoveryPolicy: remaining?.recoveryPolicy || null,
        recoveryEvaluation: remaining?.recoveryEvaluation || null,
        completedCases: current.preflight?.completedCases,
        totalCases: current.preflight?.totalCases,
        at: now(),
      });
      if (remaining) {
        emit(appId, intakeId, 'activity', {
          preflightId: current.preflight?.id,
          phase: 'preflight_needs_review',
          message: `${remaining.caseTitle || caseId} needs QA review because bounded automatic recovery did not resolve the issue.`,
          semanticMoment: 'escalation',
          caseId,
          caseTitle: remaining.caseTitle || issue.caseTitle || caseId,
          error: remaining.error || null,
          classification: remaining.classification || issue.classification || { type: issue.type },
          recoveryDecision: latestTelemetry?.policyDecision || null,
          recoveryMechanism: 'targeted_auto_fix',
          recoveryResult: latestTelemetry?.evaluationResult || 'AUTOMATION_UNRESOLVED',
          attemptCount: latestTelemetry?.attemptCount ?? Number(remaining.attempts || 1),
          recoveryPolicy: remaining.recoveryPolicy || null,
          recoveryEvaluation: remaining.recoveryEvaluation || null,
          completedCases: current.preflight?.completedCases,
          totalCases: current.preflight?.totalCases,
          at: now(),
        });
      }
    }
    return current;
  }

  function retryCase(appId, intakeId, input = {}, runtime = {}) {
    const intake = repository.getIntake(appId, intakeId);
    if (!intake?.preflight || !['blocked', 'needs_review'].includes(intake.preflight.status)) {
      throw new Error('This case is not waiting for a targeted retry.');
    }
    if (input.preflightId !== intake.preflight.id) throw new Error('This preflight result is stale.');
    if (input.analysisId !== intake.analysis?.id) throw new Error('The source analysis changed before retry.');
    if (Number(input.proposalRevision) !== intake.proposalRevision) throw new Error('The proposed cases changed before retry.');
    const caseId = String(input.caseId || '');
    const issue = intake.preflight.caseIssues.find(candidate => String(candidate.caseId) === caseId
      && candidate.status !== 'resolved');
    if (!issue) throw new Error('This test case no longer has an unresolved preflight issue.');
    if (['automation_unresolved', 'functional_defect', 'unknown'].includes(issue.type)) {
      throw new Error('This test case requires a QA decision and cannot be retried as an automation correction.');
    }
    if (!intake.selectedCaseIds.includes(caseId)) throw new Error('This test case is no longer selected.');
    if (intake.preflight.mode === 'compile_only') {
      if (!['preparation_error', 'selector_issue'].includes(issue.type)
        || (!issue.availableActions?.some(action => ['auto_fix', 'retry_case'].includes(action))
          && Number(issue.attempts || 0) >= maxRepairs)) {
        throw new Error('This preparation issue has no safe automatic retry available.');
      }
      const key = jobKey(appId, intakeId);
      if (!jobs.has(key)) {
        const job = Promise.resolve()
          .then(() => retryCompiledCase(appId, intakeId, input, runtime))
          .finally(() => jobs.delete(key));
        jobs.set(key, job);
      }
      return repository.getIntake(appId, intakeId);
    }
    if (runtime.coordinatorDispatch === true) {
      launch(appId, intakeId, {
        ...runtime,
        targetCaseId: caseId,
        recoveryAttempt: targetedRecoveryAttempt(intake, issue, runtime),
      });
      return repository.getIntake(appId, intakeId);
    }
    const key = jobKey(appId, intakeId);
    if (!jobs.has(key)) {
      const job = Promise.resolve()
        .then(() => coordinateTargetedAutoFix(appId, intakeId, input, issue, runtime))
        .finally(() => jobs.delete(key));
      jobs.set(key, job);
    }
    return repository.getIntake(appId, intakeId);
  }

  function isRunning(appId, intakeId) {
    return jobs.has(jobKey(appId, intakeId));
  }

  async function waitForIdle(appId, intakeId) {
    return jobs.get(jobKey(appId, intakeId)) || repository.getIntake(appId, intakeId);
  }

  return { isRunning, prepare, retry, retryCase, start, waitForIdle };
}
