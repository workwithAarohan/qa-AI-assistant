import crypto from 'crypto';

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
  maxRepairs = 3,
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

  async function executeCase(appId, intakeId, adapter, testCase, initialPlan) {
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
      execution = await withEnvironment(adapter, testCase, () => executePlan({
        appId,
        intakeId,
        testCase,
        plan,
        preflight: true,
        attempt: 1,
        networkRetry: true,
      }));
      if (passed(execution.result)) return { status: 'passed', plan, execution, repaired: false };
      ({ row, index } = failedStep(execution.result));
      classification = classifyFailure(row?.step, execution.result?.error, execution.result?.results || [], {
        unverifiedPlan: true,
        liveDom: execution.liveDom,
      });
      return {
        status: 'blocked',
        issue: {
          caseId: testCase.id,
          caseTitle: testCase.title,
          type: 'environment_error',
          classification,
          failedStep: row?.step || null,
          failedIndex: index,
          error: execution.result?.error || row?.error || 'The environment retry failed.',
          evidence: execution.evidence || null,
        },
      };
    }

    if (classification.decision !== 'HEAL') {
      return {
        status: 'excluded',
        issue: {
          caseId: testCase.id,
          caseTitle: testCase.title,
          type: classification.decision === 'BUG_REPORT' ? 'possible_defect' : 'unknown',
          classification,
          failedStep: row?.step || null,
          failedIndex: index,
          error: execution.result?.error || row?.error || 'The application did not satisfy the test contract.',
          evidence: execution.evidence || null,
        },
      };
    }

    for (let repairAttempt = 1; repairAttempt <= maxRepairs; repairAttempt += 1) {
      const originalStep = row?.step || null;
      update(appId, intakeId, {
        status: 'repairing',
        currentCaseId: testCase.id,
      }, {
        phase: 'repairing_preflight',
        message: `Refining provisional automation for ${testCase.title} (${repairAttempt} of ${maxRepairs}).`,
      });
      const repaired = await repairPlan({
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

    return {
      status: 'excluded',
      issue: {
        caseId: testCase.id,
        caseTitle: testCase.title,
        type: 'possible_defect',
        classification,
        failedStep: row?.step || null,
        failedIndex: index,
        error: execution.result?.error || row?.error || 'Provisional automation could not be made reliable.',
        evidence: execution.evidence || null,
      },
    };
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
      const selectedCases = intake.proposedCases.filter(testCase => intake.selectedCaseIds.includes(testCase.id));
      update(appId, intakeId, {
        status: 'preparing',
        completedCases: 0,
        totalCases: selectedCases.length,
        currentCaseId: null,
        blockedIssue: null,
      }, { phase: 'preparing_preflight', message: `Compiling 0 of ${selectedCases.length} test contracts.` });
      const preparedPlans = await preparePlans({
        appId,
        intake,
        selectedCases,
        context: runtime.context || '',
        runtime: {
          ...runtime,
          onProgress: progress => {
            update(appId, intakeId, {
              status: 'preparing',
              completedCases: progress.status === 'ready' ? progress.index + 1 : progress.index,
              currentCaseId: progress.testCase?.id || null,
            }, {
              phase: 'preparing_preflight',
              message: `${progress.status === 'ready' ? 'Compiled' : 'Compiling'} ${progress.index + 1} of ${progress.total}: ${progress.testCase?.title || 'Test case'}`,
            });
          },
        },
      });
      const hashedPlans = preparedPlans.map(plan => {
        const caseId = String(plan.draftCaseId || plan.scenario);
        const testCase = selectedCases.find(candidate => candidate.id === caseId);
        return { ...plan, planHash: planHash(plan, { intake, testCase }) };
      });
      update(appId, intakeId, {
        status: 'running',
        preparedPlans: hashedPlans,
        completedCases: 0,
        currentCaseId: null,
        caseResults: [],
      }, { phase: 'running_preflight', message: `Running ${hashedPlans.length} tests in the reset sandbox.` });

      const caseResults = [];
      const selectorCorrections = [];
      const excludedDefects = [];
      for (let index = 0; index < hashedPlans.length; index += 1) {
        intake = repository.getIntake(appId, intakeId);
        const plan = hashedPlans[index];
        const caseId = String(plan.draftCaseId || plan.scenario);
        const testCase = selectedCases.find(candidate => candidate.id === caseId);
        if (!testCase) {
          return block(appId, intakeId, {
            caseId,
            type: 'preparation_error',
            error: 'A compiled plan no longer matches the current proposal.',
          }, 'Sandbox preflight stopped because the proposal changed.');
        }
        update(appId, intakeId, {
          status: 'running',
          completedCases: index,
          currentCaseId: caseId,
          caseResults,
        }, { phase: 'running_preflight', message: `Checking ${index + 1} of ${hashedPlans.length}: ${testCase.title}` });
        const outcome = await executeCase(appId, intakeId, adapter, testCase, plan);
        if (outcome.status === 'blocked') {
          return block(appId, intakeId, outcome.issue, `${testCase.title} could not pass sandbox preflight.`);
        }
        if (outcome.status === 'excluded') {
          excludedDefects.push(outcome.issue);
          caseResults.push({
            caseId,
            title: testCase.title,
            status: 'excluded',
            repaired: false,
            defect: outcome.issue,
            planHash: plan.planHash,
          });
          update(appId, intakeId, {
            status: 'running',
            completedCases: index + 1,
            currentCaseId: caseId,
            caseResults,
            selectorCorrections,
            excludedDefects,
          });
          continue;
        }
        hashedPlans[index] = {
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
          planHash: hashedPlans[index].planHash,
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
        });
      }

      const includedCaseIds = caseResults
        .filter(result => result.status === 'passed')
        .map(result => result.caseId);
      repository.updateIntake(appId, intakeId, {
        selectedCaseIds: includedCaseIds,
      }, { allowTerminal: true });
      const completed = update(appId, intakeId, {
        status: 'passed',
        preparedPlans: hashedPlans,
        completedCases: hashedPlans.length,
        currentCaseId: null,
        caseResults,
        selectorCorrections,
        excludedDefects,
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
    if (!intake?.preflight || intake.preflight.status !== 'blocked') {
      throw new Error('Sandbox preflight is not waiting for a retry.');
    }
    return start(appId, intakeId, {
      analysisId: input.analysisId || intake.analysis.id,
      proposalRevision: input.proposalRevision ?? intake.proposalRevision,
    }, runtime);
  }

  function isRunning(appId, intakeId) {
    return jobs.has(jobKey(appId, intakeId));
  }

  async function waitForIdle(appId, intakeId) {
    return jobs.get(jobKey(appId, intakeId)) || repository.getIntake(appId, intakeId);
  }

  return { isRunning, retry, start, waitForIdle };
}
