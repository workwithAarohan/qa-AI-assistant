import crypto from 'crypto';
import { RECOVERY_BUDGETS } from './recovery-policy.js';

function now() {
  return new Date().toISOString();
}

function clone(value) {
  return structuredClone(value);
}

function failedStep(result) {
  const row = (result?.results || []).find(item => item.status === 'failed') || null;
  return {
    row,
    index: row ? (result.results || []).indexOf(row) : -1,
  };
}

function passed(result) {
  return ['success', 'pass', 'passed'].includes(String(result?.status || '').toLowerCase());
}

function isApplicationAssertion(step) {
  return ['assert', 'asserttext', 'expect', 'expecturl', 'verify', 'verifyurl']
    .includes(String(step?.action || '').toLowerCase());
}

export function createIntakeCertificationService({
  repository,
  preparePlans,
  executePlan,
  repairPlan,
  classifyFailure,
  adapterRegistry = null,
  getApplication = null,
  executionLeases = null,
  onEvent = () => {},
  onCompleted = () => {},
  onCompletedError = () => {},
  maxCycles = RECOVERY_BUDGETS.certification.cycles,
  maxRepairs = RECOVERY_BUDGETS.certification.automationRepairs,
} = {}) {
  if (!repository) throw new Error('Certification repository is required.');
  if (typeof preparePlans !== 'function') throw new Error('Certification plan preparation is required.');
  if (typeof executePlan !== 'function') throw new Error('Certification execution is required.');
  if (typeof repairPlan !== 'function') throw new Error('Certification repair is required.');
  if (typeof classifyFailure !== 'function') throw new Error('Certification failure classification is required.');

  const jobs = new Map();

  function key(appId, intakeId) {
    return `${appId}:${intakeId}`;
  }

  function emit(appId, intakeId, type, data = {}) {
    onEvent({ appId, intakeId, type, data });
  }

  function state(appId, intakeId, changes, activity = null) {
    const next = repository.updateIntakeCertification(appId, intakeId, {
      ...changes,
      ...(activity ? { activity: { ...activity, at: now() } } : {}),
    });
    emit(appId, intakeId, 'state', next);
    if (activity) emit(appId, intakeId, 'activity', {
      certificationId: next.certification.id,
      ...next.certification.activity,
      completedCases: next.certification.completedCases,
      totalCases: next.certification.totalCases,
      cycle: next.certification.cycle,
      maxCycles: next.certification.maxCycles,
    });
    return next;
  }

  function milestone(appId, intakeId, text, structured = null) {
    const intake = repository.addIntakeMilestone(appId, intakeId, text, structured);
    emit(appId, intakeId, 'state', intake);
    return intake;
  }

  async function executeWithEnvironment(appId, testCase, input) {
    if (!adapterRegistry || typeof getApplication !== 'function') return executePlan(input);
    const adapter = adapterRegistry.resolve(getApplication(appId));
    if (!adapter) throw new Error('No reset adapter is configured for this application.');
    await adapter.reset({ caseContract: testCase });
    await adapter.seed({
      caseContract: testCase,
      fixtures: testCase.preconditions || [],
      testDataRows: testCase.testDataRows || [],
    });
    try {
      return await executePlan(input);
    } finally {
      await adapter.cleanup({ caseContract: testCase });
    }
  }

  function block(appId, intakeId, failure, message) {
    const intake = state(appId, intakeId, {
      status: 'blocked',
      currentCaseId: failure?.caseId || null,
      blockedFailure: failure,
      pendingRepair: null,
    }, { phase: 'blocked', message });
    milestone(appId, intakeId, message, {
      certificationId: intake.certification.id,
      failure,
    });
    emit(appId, intakeId, 'result', {
      status: 'blocked',
      certificationId: intake.certification.id,
      failure,
      message,
    });
    return intake;
  }

  async function prepare(appId, intakeId, selectedCases, runtime = {}) {
    let intake = state(appId, intakeId, {
      status: 'preparing',
      completedCases: 0,
      currentCaseId: null,
      totalCases: selectedCases.length,
    }, { phase: 'preparing', message: `Preparing 0 of ${selectedCases.length} tests.` });
    const preparedPlans = await preparePlans({
      appId,
      intake,
      selectedCases,
      context: runtime.context || '',
      runtime: {
        ...runtime,
        onProgress: progress => {
          const completed = Number.isFinite(Number(progress.completedCount))
            ? Number(progress.completedCount)
            : progress.status === 'ready'
              ? Number(progress.index) + 1
              : Number(progress.index);
          state(appId, intakeId, {
            status: 'preparing',
            completedCases: completed,
            currentCaseId: progress.testCase?.id || null,
          }, {
            phase: 'preparing',
            message: `${progress.status === 'ready' ? 'Prepared' : 'Preparing'} ${Math.min(completed + (progress.status === 'ready' ? 0 : 1), progress.total)} of ${progress.total}: ${progress.testCase?.title || 'Test case'}`,
          });
          runtime.onProgress?.(progress);
        },
      },
    });
    intake = state(appId, intakeId, {
      status: 'running',
      preparedPlans,
      completedCases: 0,
      currentCaseId: null,
    }, { phase: 'prepared', message: `${preparedPlans.length} tests are prepared for certification.` });
    milestone(appId, intakeId, `Prepared ${preparedPlans.length} test${preparedPlans.length === 1 ? '' : 's'} with validated browser steps.`);
    return intake.certification.preparedPlans;
  }

  async function executeWithRepair(appId, intakeId, testCase, plan, cycle, finalSweep) {
    let currentPlan = plan;
    let execution = await executeWithEnvironment(appId, testCase, {
      appId, intakeId, testCase, plan: currentPlan, cycle, finalSweep, attempt: 0,
    });
    if (passed(execution.result)) return { status: 'passed', plan: currentPlan, execution, repair: null };

    let { row, index } = failedStep(execution.result);
    let classification = classifyFailure(row?.step, execution.result?.error, execution.result?.results || [], {
      unverifiedPlan: true,
      liveDom: execution.liveDom,
    });

    if (classification.decision === 'RETRY') {
      execution = await executeWithEnvironment(appId, testCase, {
        appId, intakeId, testCase, plan: currentPlan, cycle, finalSweep, attempt: 1, networkRetry: true,
      });
      if (passed(execution.result)) return { status: 'passed', plan: currentPlan, execution, repair: null };
      ({ row, index } = failedStep(execution.result));
      classification = classifyFailure(row?.step, execution.result?.error, execution.result?.results || [], {
        unverifiedPlan: true,
        liveDom: execution.liveDom,
      });
      return {
        status: 'blocked',
        failure: {
          caseId: testCase.id,
          caseTitle: testCase.title,
          type: 'environment',
          classification,
          failedStep: row?.step || null,
          failedIndex: index,
          error: execution.result?.error || 'The application environment was unavailable.',
          evidence: execution.evidence || null,
        },
      };
    }

    if (finalSweep) {
      const applicationMismatch = classification.decision === 'BUG_REPORT'
        && isApplicationAssertion(row?.step);
      return {
        status: 'blocked',
        failure: {
          caseId: testCase.id,
          caseTitle: testCase.title,
          type: applicationMismatch ? 'product_mismatch' : classification.type || 'unknown',
          classification,
          failedStep: row?.step || null,
          failedIndex: index,
          error: execution.result?.error || row?.error || 'The application changed after the clean-start check.',
          evidence: execution.evidence || null,
        },
      };
    }

    if (classification.decision !== 'HEAL') {
      return {
        status: 'blocked',
        failure: {
          caseId: testCase.id,
          caseTitle: testCase.title,
          type: classification.type || 'unknown',
          classification,
          failedStep: row?.step || null,
          failedIndex: index,
          error: execution.result?.error || row?.error || 'Certification failed.',
          evidence: execution.evidence || null,
        },
      };
    }

    const originalPlan = clone(currentPlan);
    for (let repairAttempt = 1; repairAttempt <= maxRepairs; repairAttempt++) {
      state(appId, intakeId, {
        status: 'repairing',
        currentCaseId: testCase.id,
      }, {
        phase: 'repairing',
        message: `Repairing automation for ${testCase.title} (${repairAttempt} of ${maxRepairs}).`,
      });
      const repaired = await repairPlan({
        appId,
        intakeId,
        testCase,
        plan: currentPlan,
        execution,
        failedStepResult: row,
        failedIndex: index,
        classification,
        repairAttempt,
      });
      currentPlan = repaired.plan;
      execution = await executeWithEnvironment(appId, testCase, {
        appId,
        intakeId,
        testCase,
        plan: currentPlan,
        cycle,
        finalSweep,
        attempt: repairAttempt,
        repaired: true,
      });
      if (passed(execution.result)) {
        return {
          status: 'repaired',
          plan: currentPlan,
          execution,
          repair: {
            id: crypto.randomUUID(),
            caseId: testCase.id,
            caseTitle: testCase.title,
            attempts: repairAttempt,
            originalPlan,
            repairedPlan: currentPlan,
            failedStep: row?.step || null,
            repairedStep: currentPlan.steps?.[index] || null,
            failedIndex: index,
            error: row?.error || execution.result?.error || null,
            classification,
            diff: repaired.diff,
            evidence: execution.evidence || null,
            createdAt: now(),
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
      status: 'blocked',
      failure: {
        caseId: testCase.id,
        caseTitle: testCase.title,
        type: classification.type || 'automation',
        classification,
        failedStep: row?.step || null,
        failedIndex: index,
        error: execution.result?.error || row?.error || 'Automation repair did not produce a stable pass.',
        evidence: execution.evidence || null,
      },
    };
  }

  async function runCycle(appId, intakeId, { finalSweep = false } = {}) {
    let intake = repository.getIntake(appId, intakeId);
    const certification = intake.certification;
    if (certification.cycle >= certification.maxCycles) {
      return block(appId, intakeId, {
        type: 'cycle_limit',
        error: `Certification reached the ${certification.maxCycles}-cycle limit.`,
      }, 'Certification stopped after three cycles. Review the unstable tests before retrying.');
    }
    const cycle = certification.cycle + 1;
    const plans = certification.preparedPlans;
    const byCase = new Map(intake.proposedCases.map(testCase => [testCase.id, testCase]));
    const caseResults = [];
    state(appId, intakeId, {
      status: finalSweep ? 'final_sweep' : 'running',
      cycle,
      completedCases: 0,
      currentCaseId: null,
      caseResults,
      blockedFailure: null,
    }, {
      phase: finalSweep ? 'final_sweep' : 'running',
      message: finalSweep
        ? `Running final verification for ${plans.length} tests.`
        : `Running certification cycle ${cycle} for ${plans.length} tests.`,
    });

    for (let index = 0; index < plans.length; index++) {
      const plan = plans[index];
      const caseId = String(plan.draftCaseId || plan.scenario);
      const testCase = byCase.get(caseId);
      if (!testCase) {
        return block(appId, intakeId, {
          caseId,
          type: 'stale_case',
          error: 'A prepared test no longer matches the approved proposal.',
        }, 'Certification stopped because the approved proposal changed.');
      }
      state(appId, intakeId, {
        status: finalSweep ? 'final_sweep' : 'running',
        currentCaseId: caseId,
        completedCases: index,
      }, {
        phase: finalSweep ? 'final_sweep' : 'running',
        message: `Running ${index + 1} of ${plans.length}: ${testCase.title}`,
      });
      const outcome = await executeWithRepair(appId, intakeId, testCase, plan, cycle, finalSweep);
      if (outcome.status === 'blocked') {
        return block(appId, intakeId, outcome.failure, `${testCase.title} needs QA review before certification can continue.`);
      }
      caseResults.push({
        caseId,
        title: testCase.title,
        status: 'passed',
        repaired: outcome.status === 'repaired',
        durationMs: outcome.execution.durationMs || null,
        evidence: outcome.execution.evidence || null,
      });
      if (outcome.status === 'repaired') {
        const current = repository.getIntake(appId, intakeId);
        state(appId, intakeId, {
          status: 'awaiting_repair_review',
          completedCases: index + 1,
          currentCaseId: caseId,
          caseResults,
          pendingRepair: outcome.repair,
          preparedPlans: current.certification.preparedPlans.map(item =>
            String(item.draftCaseId || item.scenario) === caseId ? outcome.plan : item
          ),
        }, {
          phase: 'awaiting_repair_review',
          message: `${testCase.title} passed with repaired automation. QA approval is required.`,
        });
        milestone(appId, intakeId, `${testCase.title} passed after an automation repair. Review the exact step change to continue.`, {
          repairId: outcome.repair.id,
          caseId,
        });
        return repository.getIntake(appId, intakeId);
      }
      state(appId, intakeId, {
        status: finalSweep ? 'final_sweep' : 'running',
        completedCases: index + 1,
        currentCaseId: caseId,
        caseResults,
      });
    }

    if (!finalSweep) {
      milestone(appId, intakeId, `Certification cycle ${cycle} passed. AEGIS is running one final clean sweep.`);
      return runCycle(appId, intakeId, { finalSweep: true });
    }

    intake = state(appId, intakeId, {
      status: 'converting',
      currentCaseId: null,
      completedCases: plans.length,
      caseResults,
      completedAt: now(),
    }, { phase: 'converting', message: 'All tests passed. Creating the ready Test Design.' });
    milestone(
      appId,
      intakeId,
      `All ${plans.length} approved test${plans.length === 1 ? '' : 's'} passed the final verification. I am creating the ready Test Design and its reviewed execution plan now.`,
      {
        kind: 'certification_summary',
        certificationId: intake.certification.id,
        passedCases: plans.length,
        cycle,
      },
    );
    const converted = repository.finalizeIntakeCertification(appId, intakeId, {
      certificationId: intake.certification.id,
      proposalRevision: intake.proposalRevision,
    });
    const finalIntake = repository.getIntake(appId, intakeId);
    emit(appId, intakeId, 'state', finalIntake);
    emit(appId, intakeId, 'result', {
      status: 'completed',
      certificationId: finalIntake.certification.id,
      session: converted,
      plan: converted.preparedPlan,
    });
    return finalIntake;
  }

  async function runJob(appId, intakeId, options = {}) {
    const owner = `certification:${intakeId}`;
    const release = executionLeases ? await executionLeases.acquire(appId, owner) : () => {};
    try {
      let intake = repository.getIntake(appId, intakeId);
      if (adapterRegistry && typeof getApplication === 'function') {
        const adapter = adapterRegistry.resolve(getApplication(appId));
        if (!adapter) throw new Error('No reset adapter is configured for this application.');
        await adapter.healthCheck();
      }
      let plans = intake.certification?.preparedPlans || [];
      if (!plans.length) {
        const selectedCases = intake.proposedCases.filter(testCase => intake.selectedCaseIds.includes(testCase.id));
        plans = await prepare(appId, intakeId, selectedCases, options.runtime || {});
      }
      return await runCycle(appId, intakeId, { finalSweep: !!options.finalSweep });
    } catch (error) {
      return block(appId, intakeId, {
        type: 'preparation',
        error: error.message,
      }, `Certification could not continue: ${error.message}`);
    } finally {
      release();
    }
  }

  function launch(appId, intakeId, options = {}) {
    const jobKey = key(appId, intakeId);
    if (jobs.has(jobKey)) return jobs.get(jobKey);
    const job = Promise.resolve()
      .then(() => runJob(appId, intakeId, options))
      .then(async result => {
        const intake = repository.getIntake(appId, intakeId);
        if (intake?.status === 'converted'
          && intake.convertedSessionId
          && intake.certification?.status === 'completed') {
          const session = repository.getSession(appId, intake.convertedSessionId);
          const plan = session?.planId ? repository.getPlan(appId, session.planId) : null;
          if (session && plan) {
            try {
              await onCompleted({ appId, intake, session, plan });
            } catch (error) {
              try {
                await onCompletedError({ appId, intake, session, plan, error });
              } catch {
                // Conversion remains authoritative if reporting the handoff failure also fails.
              }
            }
          }
        }
        return result;
      })
      .finally(() => jobs.delete(jobKey));
    jobs.set(jobKey, job);
    return job;
  }

  function start(appId, intakeId, input = {}, runtime = {}) {
    const approval = repository.beginIntakeCertification(appId, intakeId, input);
    if (approval.converted) return approval.intake;
    const certificationId = approval.intake.certification?.id;
    const hasApprovalMilestone = approval.intake.conversation.some(message =>
      message.structured?.kind === 'certification_started'
      && message.structured?.certificationId === certificationId
    );
    if (!hasApprovalMilestone) {
      milestone(
        appId,
        intakeId,
        `I’m checking your ${approval.selectedCases.length} approved test case${approval.selectedCases.length === 1 ? '' : 's'} from a clean application state. If a case needs attention, I’ll show you that case and keep the others.`,
        {
          kind: 'certification_started',
          certificationId,
          selectedCaseIds: approval.selectedCases.map(testCase => testCase.id),
        },
      );
    }
    if (!['awaiting_repair_review', 'certification_blocked'].includes(approval.intake.status)) {
      launch(appId, intakeId, { runtime, finalSweep: true });
    }
    return repository.getIntake(appId, intakeId);
  }

  function reviewRepair(appId, intakeId, input = {}) {
    const intake = repository.getIntake(appId, intakeId);
    const certification = intake?.certification;
    if (!certification || certification.status !== 'awaiting_repair_review' || !certification.pendingRepair) {
      throw new Error('No repaired automation is awaiting review.');
    }
    if (input.certificationId !== certification.id) throw new Error('This repair review is stale.');
    if (Number(input.proposalRevision) !== certification.proposalRevision) throw new Error('The proposed cases changed after certification started.');
    if (input.repairId !== certification.pendingRepair.id) throw new Error('This repaired step is no longer current.');
    if (!['approve', 'reject'].includes(input.decision)) throw new Error('Repair review must approve or reject the change.');
    if (input.decision === 'reject') {
      repository.updateIntakeCertification(appId, intakeId, {
        certificationId: certification.id,
        proposalRevision: certification.proposalRevision,
        preparedPlans: certification.preparedPlans.map(plan =>
          String(plan.draftCaseId || plan.scenario) === certification.pendingRepair.caseId
            ? certification.pendingRepair.originalPlan
            : plan
        ),
      });
      return block(appId, intakeId, {
        caseId: certification.pendingRepair.caseId,
        caseTitle: certification.pendingRepair.caseTitle,
        type: 'repair_rejected',
        error: 'QA rejected the generated automation repair.',
        repair: certification.pendingRepair,
      }, 'The automation repair was rejected. Edit the case or retry after correcting the test context.');
    }
    const repair = { ...certification.pendingRepair, approvedAt: now() };
    repository.updateIntakeCertification(appId, intakeId, {
      certificationId: certification.id,
      proposalRevision: certification.proposalRevision,
      status: 'queued',
      pendingRepair: null,
      blockedFailure: null,
      approvedRepairs: [...certification.approvedRepairs, repair],
      activity: { phase: 'queued', message: 'Repair approved. Final verification is queued.', at: now() },
    });
    milestone(appId, intakeId, `${repair.caseTitle} automation repair was approved. AEGIS will verify the complete suite again.`);
    launch(appId, intakeId, { finalSweep: true });
    return repository.getIntake(appId, intakeId);
  }

  function retry(appId, intakeId, input = {}) {
    const intake = repository.getIntake(appId, intakeId);
    const certification = intake?.certification;
    if (!certification || !['blocked', 'interrupted'].includes(certification.status)) {
      throw new Error('Certification is not waiting for a retry.');
    }
    if (input.certificationId !== certification.id) throw new Error('This certification retry is stale.');
    if (Number(input.proposalRevision) !== certification.proposalRevision) throw new Error('The proposed cases changed after certification started.');
    repository.updateIntakeCertification(appId, intakeId, {
      certificationId: certification.id,
      proposalRevision: certification.proposalRevision,
      status: 'queued',
      blockedFailure: null,
      pendingRepair: null,
      activity: { phase: 'queued', message: 'Certification retry is queued.', at: now() },
    });
    launch(appId, intakeId, { finalSweep: certification.cycle > 0 });
    return repository.getIntake(appId, intakeId);
  }

  function resume(appId, intakeId, input = {}) {
    return retry(appId, intakeId, input);
  }

  function isRunning(appId, intakeId) {
    return jobs.has(key(appId, intakeId));
  }

  async function waitForIdle(appId, intakeId) {
    return jobs.get(key(appId, intakeId)) || repository.getIntake(appId, intakeId);
  }

  return {
    isRunning,
    resume,
    retry,
    reviewRepair,
    start,
    waitForIdle,
  };
}
