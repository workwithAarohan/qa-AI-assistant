import crypto from 'node:crypto';
import { projectTestDesignReadModel } from './test-design-read-model.js';
import { testDesignPlanScopeHash } from './execution-scope.js';
import { buildTestDesignProcessSummary } from './test-design-process-summary.js';

export const AUTO_RUN_MODE = 'automatic_after_approval';

function isoNow() {
  return new Date().toISOString();
}

function completedStatus(status) {
  return ['success', 'passed', 'pass', 'failed', 'failure', 'error'].includes(String(status || '').toLowerCase());
}

export function createPostApprovalAutoRunService({
  repository,
  launchExecution,
  isExecutionActive = () => false,
  projectReadModel = projectTestDesignReadModel,
  createId = () => crypto.randomUUID(),
  now = isoNow,
  onTelemetry = () => {},
  onStarted = () => {},
} = {}) {
  if (!repository) throw new Error('Post-approval auto-run requires a repository.');
  if (typeof launchExecution !== 'function') throw new Error('Post-approval auto-run requires an execution launcher.');
  if (typeof projectReadModel !== 'function') throw new Error('Post-approval auto-run requires the Test Design read model.');

  function telemetry(event, data = {}) {
    try {
      onTelemetry({ event, at: now(), ...data });
    } catch {
      // Telemetry is not authoritative for execution.
    }
  }

  function appendConversationOnce(appId, sessionId, id, text, structured = {}) {
    const current = repository.getSession(appId, sessionId);
    if (!current || current.conversation?.some(message => message.id === id)) return;
    repository.addConversation(appId, sessionId, 'agent', {
      id,
      kind: 'process_milestone',
      text,
      structured: { ...structured, automatic: true },
    });
  }

  function outcomeCounts(run) {
    const results = Array.isArray(run?.results) ? run.results : [];
    const summary = run?.summary || {};
    const resultCounts = {
      passed: results.filter(item => ['passed', 'pass', 'success'].includes(String(item.status).toLowerCase())).length,
      failed: results.filter(item => ['failed', 'failure', 'error'].includes(String(item.status).toLowerCase())).length,
      skipped: results.filter(item => String(item.status).toLowerCase() === 'skipped').length,
    };
    return {
      total: Number(summary.total ?? run?.total ?? results.length) || 0,
      passed: results.length ? resultCounts.passed : Number(summary.passed) || 0,
      failed: results.length ? resultCounts.failed : Number(summary.failed) || 0,
      skipped: results.length ? resultCounts.skipped : Number(summary.skipped) || 0,
    };
  }

  function refreshProcessSummary(appId, sessionId, run) {
    const session = repository.getSession(appId, sessionId);
    const intake = session?.sourceIntakeId ? repository.getIntake(appId, session.sourceIntakeId) : null;
    if (!session || !intake) return;
    const processSummary = buildTestDesignProcessSummary(intake, {
      run,
      conversation: session.conversation || [],
    });
    const messageId = `process-summary:${intake.id}`;
    const message = {
      id: messageId,
      role: 'agent',
      kind: 'process_summary',
      text: processSummary.overview,
      structured: { summary: processSummary },
      at: processSummary.generatedAt,
    };
    repository.updateSession(appId, sessionId, {
      processSummary,
      conversation: [...(session.conversation || []).filter(item => item.id !== messageId), message],
    });
  }

  async function start({ appId, sessionId, planId, approvalId, certificationId } = {}) {
    const approvalIdentity = approvalId || certificationId;
    telemetry('auto_run_initiated', { appId, sessionId, planId, approvalId: approvalIdentity });
    const session = repository.getSession(appId, sessionId);
    const plan = repository.getPlan(appId, planId);
    if (!session || !plan || session.planId !== plan.id || plan.featureSessionId !== session.id) {
      telemetry('readiness_blocker_prevented_execution', { appId, sessionId, planId, reason: 'plan_state_unknown' });
      return { started: false, reason: 'plan_state_unknown' };
    }
    if (session.initialAutoRun?.claimId) {
      telemetry('duplicate_approval_ignored', {
        appId, sessionId, planId, claimId: session.initialAutoRun.claimId,
      });
      return { started: false, reason: 'already_claimed', claim: session.initialAutoRun };
    }
    const approval = session.executionApproval;
    const certification = session.certification;
    const currentApproval = approval?.status === 'approved'
      && approval.id === approvalIdentity
      && approval.planId === plan.id
      && Number(approval.proposalRevision) === Number(session.caseRevision);
    const legacyCertification = certification?.status === 'completed'
      && certification.id === certificationId
      && plan.certification?.id === certification.id
      && plan.certification?.proposalRevision === certification.proposalRevision
      && !certification.pendingRepair
      && !certification.blockedFailure;
    if (!currentApproval && !legacyCertification) {
      telemetry('readiness_blocker_prevented_execution', { appId, sessionId, planId, reason: 'approval_required' });
      return { started: false, reason: 'approval_required' };
    }

    const scopeHash = testDesignPlanScopeHash(plan);
    if (!scopeHash || scopeHash !== plan.approvedExecutionScopeHash) {
      telemetry('readiness_blocker_prevented_execution', { appId, sessionId, planId, reason: 'stale_scope' });
      return { started: false, reason: 'stale_scope' };
    }
    const readModel = projectReadModel({ session, plan });
    if (!readModel.readiness.allowedToExecute
      || readModel.readiness.executionActive
      || readModel.blockers.length) {
      telemetry('readiness_blocker_prevented_execution', {
        appId,
        sessionId,
        planId,
        reason: readModel.blockers[0]?.code || 'not_executable',
      });
      return { started: false, reason: readModel.blockers[0]?.code || 'not_executable', readModel };
    }
    if (await isExecutionActive(appId)) {
      telemetry('duplicate_execution_prevented', { appId, sessionId, planId, reason: 'execution_active' });
      return { started: false, reason: 'execution_active' };
    }

    const claimId = createId();
    const runId = createId();
    const proposalRevision = approval?.proposalRevision ?? certification?.proposalRevision ?? session.caseRevision;
    const claim = repository.claimInitialAutoRun(appId, sessionId, {
      claimId,
      runId,
      planId,
      certificationId,
      approvalId: approvalIdentity,
      proposalRevision,
      scopeHash,
      mode: AUTO_RUN_MODE,
    });
    if (!claim.claimed) {
      telemetry('auto_run_claim_failed', { appId, sessionId, planId, reason: claim.reason });
      return { started: false, reason: claim.reason, claim: claim.claim || null };
    }
    telemetry('auto_run_claim_succeeded', { appId, sessionId, planId, runId, claimId });

    try {
      repository.createRun(appId, {
        id: runId,
        planId,
        planName: plan.name,
        planSource: plan.source,
        planSnapshot: {
          id: plan.id,
          name: plan.name,
          source: plan.source,
          containsDrafts: plan.containsDrafts,
          items: plan.items,
        },
        featureSessionId: session.id,
        status: 'starting',
        executionMode: AUTO_RUN_MODE,
        autoRunClaimId: claimId,
        startedAt: now(),
        summary: null,
        results: [],
      });
      repository.updateInitialAutoRun(appId, sessionId, claimId, {
        status: 'launching',
        launchedAt: now(),
      });
      repository.updateRun(appId, runId, { status: 'running' });
      repository.updateInitialAutoRun(appId, sessionId, claimId, { status: 'running' });
      appendConversationOnce(appId, sessionId, `auto-run:${claimId}:started`,
        `I’m automatically running the ${plan.items.length} approved test${plan.items.length === 1 ? '' : 's'} in the application now. I’ll share the results here.`,
        { phase: 'running', planId, runId, total: plan.items.length });
      try {
        onStarted({ appId, sessionId, planId, runId, claimId });
      } catch {
        // Live notification must not interrupt the approved execution.
      }
      const result = await launchExecution({
        appId,
        session: repository.getSession(appId, sessionId),
        plan: repository.getPlan(appId, planId),
        runId,
        executionMode: AUTO_RUN_MODE,
      });
      if (!result || !completedStatus(result.status)) {
        throw new Error('The execution launcher returned an invalid terminal result.');
      }
      const completedAt = result.completedAt || now();
      const storedRun = repository.updateRun(appId, runId, {
        ...result,
        id: runId,
        planId,
        featureSessionId: session.id,
        executionMode: AUTO_RUN_MODE,
        autoRunClaimId: claimId,
        completedAt,
      });
      repository.updatePlan(appId, planId, { status: 'completed' });
      const currentSession = repository.getSession(appId, sessionId);
      repository.updateSession(appId, sessionId, {
        runIds: [...new Set([...(currentSession.runIds || []), runId])],
      });
      repository.updateInitialAutoRun(appId, sessionId, claimId, {
        status: 'completed',
        completedAt,
        resultStatus: storedRun.status,
      });
      const counts = outcomeCounts(storedRun);
      const clean = ['success', 'pass', 'passed'].includes(String(storedRun.status || '').toLowerCase()) && counts.failed === 0;
      const outcome = clean
        ? `${counts.passed} passed${counts.skipped ? `, ${counts.skipped} skipped` : ''}`
        : `${counts.passed} passed, ${counts.failed} failed${counts.skipped ? `, ${counts.skipped} skipped` : ''}`;
      appendConversationOnce(appId, sessionId, `auto-run:${claimId}:completed`,
        clean
          ? `The automatic run in the application completed successfully: ${outcome}. Open Run to review the results; the Test Design is ready for the next step.`
          : `The automatic run in the application has finished and needs review: ${outcome}. Open Run to inspect the results before promoting any cases.`,
        { phase: 'completed', planId, runId, status: storedRun.status, ...counts });
      refreshProcessSummary(appId, sessionId, storedRun);
      telemetry('auto_run_launch_succeeded', { appId, sessionId, planId, runId, status: storedRun.status });
      return { started: true, run: storedRun, claim: repository.getSession(appId, sessionId).initialAutoRun };
    } catch (error) {
      const failedAt = now();
      repository.updateRun(appId, runId, {
        status: 'launch_failed',
        completedAt: failedAt,
        error: error.message,
      });
      repository.updateInitialAutoRun(appId, sessionId, claimId, {
        status: 'launch_failed',
        failedAt,
        error: error.message,
      });
      appendConversationOnce(appId, sessionId, `auto-run:${claimId}:failed`,
        `The approved tests could not be run automatically in the application. ${error.message || 'The runner could not start.'} Review the execution issue before retrying.`,
        { phase: 'launch_failed', planId, runId, error: error.message || 'Execution could not start.' });
      telemetry('auto_run_launch_failed', { appId, sessionId, planId, runId, error: error.message });
      return {
        started: false,
        reason: 'launch_failed',
        error: error.message,
        claim: repository.getSession(appId, sessionId).initialAutoRun,
      };
    }
  }

  return Object.freeze({ start });
}
