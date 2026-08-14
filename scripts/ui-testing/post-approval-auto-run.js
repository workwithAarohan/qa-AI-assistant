import crypto from 'node:crypto';
import { projectTestDesignReadModel } from './test-design-read-model.js';
import { testDesignPlanScopeHash } from './execution-scope.js';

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

  async function start({ appId, sessionId, planId, certificationId } = {}) {
    telemetry('auto_run_initiated', { appId, sessionId, planId, certificationId });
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
    const certification = session.certification;
    if (!certification
      || certification.status !== 'completed'
      || certification.id !== certificationId
      || plan.certification?.id !== certification.id
      || plan.certification?.proposalRevision !== certification.proposalRevision
      || certification.pendingRepair
      || certification.blockedFailure) {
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
      || !readModel.readiness.certificationComplete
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
    const claim = repository.claimInitialAutoRun(appId, sessionId, {
      claimId,
      runId,
      planId,
      certificationId,
      proposalRevision: certification.proposalRevision,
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
