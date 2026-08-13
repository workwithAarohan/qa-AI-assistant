import crypto from 'crypto';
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

function issueTypeForFailure(classification, step, { recoveryAttempted = false } = {}) {
  const type = String(classification?.type || '').toUpperCase();
  const decision = String(classification?.decision || '').toUpperCase();
  const action = String(step?.action || '').toLowerCase();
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

  function recordRecoveryAttempt(appId, intakeId, attempt) {
    if (typeof repository.addRecoveryAttempt !== 'function') return null;
    try {
      return repository.addRecoveryAttempt(appId, intakeId, attempt);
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

  async function executeCase(appId, intakeId, adapter, testCase, initialPlan, { parentAttemptId = null } = {}) {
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
    if (classification.decision === 'RETRY') {
      const attemptId = crypto.randomUUID();
      const startedAt = now();
      const intake = repository.getIntake(appId, intakeId);
      const observation = attemptObservation({ execution, row, index, intake, plan });
      try {
        execution = await withEnvironment(adapter, testCase, () => executePlan({
          appId,
          intakeId,
          testCase,
          plan,
          preflight: true,
          attempt: 1,
          networkRetry: true,
        }));
      } catch (error) {
        recordRecoveryAttempt(appId, intakeId, {
          attemptId,
          caseId: testCase.id,
          stepId: row?.step?.id || (index >= 0 ? String(index) : null),
          phase: 'preflight',
          mechanism: 'preflight_retry',
          startedAt,
          observation,
          classification,
          decision: classification.decision,
          action: { type: 'retry_preflight' },
          result: { status: 'failed', error: error.message },
          evidence: attemptEvidence(null, intake, plan),
          parentAttemptId,
        });
        throw error;
      }
      recordRecoveryAttempt(appId, intakeId, {
        attemptId,
        caseId: testCase.id,
        stepId: row?.step?.id || (index >= 0 ? String(index) : null),
        phase: 'preflight',
        mechanism: 'preflight_retry',
        startedAt,
        observation,
        classification,
        decision: classification.decision,
        action: { type: 'retry_preflight' },
        result: {
          status: passed(execution.result) ? 'success' : 'failed',
          error: execution.result?.error || null,
        },
        evidence: attemptEvidence(execution, intake, plan),
        parentAttemptId,
      });
      if (passed(execution.result)) return { status: 'passed', plan, execution, repaired: false };
      ({ row, index } = failedStep(execution.result));
      classification = classifyFailure(row?.step, execution.result?.error, execution.result?.results || [], {
        unverifiedPlan: true,
        liveDom: execution.liveDom,
      });
      return {
        status: 'blocked',
        issue: {
          id: crypto.randomUUID(),
          caseId: testCase.id,
          caseTitle: testCase.title,
          type: 'environment_error',
          status: 'unresolved',
          attempts: 1,
          availableActions: ['review_manually'],
          classification,
          failedStep: row?.step || null,
          failedIndex: index,
          error: execution.result?.error || row?.error || 'The environment retry failed.',
          evidence: execution.evidence || null,
        },
      };
    }

    if (classification.decision !== 'HEAL') {
      const issueType = issueTypeForFailure(classification, row?.step);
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

    let previousAttemptId = parentAttemptId;
    for (let repairAttempt = 1; repairAttempt <= maxRepairs; repairAttempt += 1) {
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
      } catch (error) {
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
      if (classification.decision !== 'HEAL') break;
    }

    const issueType = issueTypeForFailure(classification, row?.step, { recoveryAttempted: true });
    return {
      status: issueType === 'functional_defect' ? 'excluded' : 'blocked',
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

  function preparationIssue(testCase, error, previousIssue = null, correctionAttempt = false) {
    const selectorIssue = /selector|element not found|locator|visible/i.test(String(error?.message || error));
    const attempts = Number(previousIssue?.attempts || 0) + (correctionAttempt ? 1 : 0);
    const correctionAvailable = selectorIssue && attempts < maxRepairs;
    return {
      id: previousIssue?.id || crypto.randomUUID(),
      caseId: testCase.id,
      caseTitle: testCase.title,
      type: correctionAvailable
        ? 'selector_issue'
        : selectorIssue ? 'automation_unresolved' : 'preparation_error',
      status: 'unresolved',
      attempts,
      failedStep: null,
      failedIndex: -1,
      error: String(error?.message || error || 'Browser steps could not be compiled.'),
      evidence: null,
      availableActions: correctionAvailable
        ? ['auto_fix', 'review_manually']
        : ['review_manually'],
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
        }, 'Sandbox preflight is unavailable until the application reset adapter is configured.');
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
        }, 'Sandbox preflight could not find a current test case to validate.');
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
        selectorCorrections: preservedCorrections,
        caseIssues: preservedIssues,
      }, { phase: 'preparing_preflight', message: `Compiling ${selectedCases.length} test contract${selectedCases.length === 1 ? '' : 's'}.` });

      const hashedPlans = [...preservedPlans];
      const caseIssues = [...preservedIssues];
      const preparationResults = [...preservedResults];
      for (let index = 0; index < selectedCases.length; index += 1) {
        const testCase = selectedCases[index];
        update(appId, intakeId, {
          status: 'preparing',
          currentCaseId: testCase.id,
          caseResults: preparationResults,
          preparedPlans: hashedPlans,
          caseIssues,
        }, {
          phase: 'preparing_preflight',
          message: `Compiling ${testCase.title} (${index + 1} of ${selectedCases.length}).`,
        });
        try {
          const prepared = await preparePlans({
            appId,
            intake,
            selectedCases: [testCase],
            context: runtime.context || '',
            runtime: { ...runtime, onProgress: () => {} },
          });
          const plan = prepared.find(candidate => String(candidate.draftCaseId || candidate.scenario) === testCase.id)
            || prepared[0];
          if (!plan) throw new Error('No browser plan was returned for this case.');
          hashedPlans.push({ ...plan, planHash: planHash(plan, { intake, testCase }) });
        } catch (error) {
          const issue = preparationIssue(testCase, error, previousIssues.get(testCase.id), preserve);
          caseIssues.push(issue);
          preparationResults.push({
            caseId: testCase.id,
            title: testCase.title,
            status: 'failed',
            repaired: false,
            issue,
            planHash: null,
          });
        }
      }
      update(appId, intakeId, {
        status: 'running',
        preparedPlans: hashedPlans,
        completedCases: preservedResults.filter(result => result.status === 'passed').length,
        currentCaseId: null,
        caseResults: preparationResults,
        caseIssues,
      }, { phase: 'running_preflight', message: `Running ${hashedPlans.length - preservedPlans.length} prepared test${hashedPlans.length - preservedPlans.length === 1 ? '' : 's'} in the reset sandbox.` });

      const caseResults = [...preparationResults];
      const selectorCorrections = [...preservedCorrections];
      const excludedDefects = preserve
        ? (intake.preflight?.excludedDefects || []).filter(item => !targetIds.has(String(item.caseId)))
        : [];
      const plansToRun = hashedPlans.filter(plan => targetIds.has(String(plan.draftCaseId || plan.scenario)));
      for (let index = 0; index < plansToRun.length; index += 1) {
        intake = repository.getIntake(appId, intakeId);
        const plan = plansToRun[index];
        const caseId = String(plan.draftCaseId || plan.scenario);
        const testCase = selectedCases.find(candidate => candidate.id === caseId);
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
        update(appId, intakeId, {
          status: 'running',
          completedCases: caseResults.filter(result => result.status === 'passed').length,
          currentCaseId: caseId,
          caseResults,
          caseIssues,
        }, { phase: 'running_preflight', message: `Checking ${index + 1} of ${plansToRun.length}: ${testCase.title}` });
        let outcome;
        try {
          outcome = await executeCase(appId, intakeId, adapter, testCase, plan, {
            parentAttemptId: runtime.recoveryAttempt?.attemptId || null,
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
            completedCases: index + 1,
            currentCaseId: caseId,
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
          completedCases: index + 1,
          currentCaseId: caseId,
          caseResults,
          selectorCorrections,
          excludedDefects,
          caseIssues,
        });
      }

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
          caseResults,
          selectorCorrections,
          excludedDefects,
          caseIssues,
          blockedIssue: unresolvedIssues[0],
        }, {
          phase: 'preflight_needs_review',
          message: `${unresolvedIssues.length} test case${unresolvedIssues.length === 1 ? '' : 's'} need QA review. Passed cases were preserved.`,
        });
        repository.addIntakeMilestone(appId, intakeId, 'Sandbox validation preserved passed cases and identified targeted issues for QA review.', {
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
        caseResults,
        selectorCorrections,
        excludedDefects,
        caseIssues,
        blockedIssue: null,
        completedAt: now(),
      }, { phase: 'preflight_passed', message: 'Validation complete. Review corrections and possible defects before creating the test plan.' });
      repository.addIntakeMilestone(appId, intakeId, 'Validation complete. Review the selector corrections and possible defects before creating the test plan.', {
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
      }, `Sandbox preflight could not continue: ${error.message}`);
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
      throw new Error('Browser reconnaissance must pass before sandbox preflight.');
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
        blockedIssue: null,
        activity: { phase: 'queued', message: 'Sandbox preflight is queued.', at: now() },
        startedAt: now(),
        updatedAt: now(),
        completedAt: null,
      },
    });
    launch(appId, intakeId, runtime);
    return repository.getIntake(appId, intakeId);
  }

  function retry(appId, intakeId, input = {}, runtime = {}) {
    const intake = repository.getIntake(appId, intakeId);
    if (!intake?.preflight || !['blocked', 'needs_review'].includes(intake.preflight.status)) {
      throw new Error('Sandbox preflight is not waiting for a retry.');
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

  function retryCase(appId, intakeId, input = {}, runtime = {}) {
    const intake = repository.getIntake(appId, intakeId);
    if (!intake?.preflight || !['blocked', 'needs_review'].includes(intake.preflight.status)) {
      throw new Error('Sandbox preflight is not waiting for a targeted retry.');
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
    launch(appId, intakeId, {
      ...runtime,
      targetCaseId: caseId,
      recoveryAttempt: {
        attemptId: crypto.randomUUID(),
        caseId,
        phase: 'preflight',
        mechanism: 'targeted_auto_fix',
        startedAt: now(),
        observation: {
          error: issue.error || null,
          failedStep: issue.failedStep || null,
          failedIndex: issue.failedIndex ?? null,
          preflightId: intake.preflight.id,
        },
        classification: issue.classification || (issue.type ? { type: issue.type } : null),
        decision: 'repair',
        action: { type: 'targeted_auto_fix' },
      },
    });
    return repository.getIntake(appId, intakeId);
  }

  function isRunning(appId, intakeId) {
    return jobs.has(jobKey(appId, intakeId));
  }

  async function waitForIdle(appId, intakeId) {
    return jobs.get(jobKey(appId, intakeId)) || repository.getIntake(appId, intakeId);
  }

  return { isRunning, retry, retryCase, start, waitForIdle };
}
