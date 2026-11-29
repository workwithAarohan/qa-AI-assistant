import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { createIntakeCertificationService } from '../../scripts/ui-testing/certification-service.js';
import { createPostApprovalAutoRunService } from '../../scripts/ui-testing/post-approval-auto-run.js';
import { createExecutionLeaseManager } from '../../scripts/execution/execution-lease.js';
import { STEP_GROUNDING_VERSION } from '../../scripts/ui-testing/step-grounding.js';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-certification-'));
  const repository = createUiTestRepository({ root });
  const intake = repository.createIntake('testapp');
  const testCase = {
    id: 'team_invitation',
    title: 'Invite a teammate',
    objective: 'Verify a valid teammate invitation.',
    expectedResults: ['A pending invitation is visible.'],
    preconditions: [],
    dependencies: [],
    priority: 'critical',
    selected: true,
  };
  repository.updateIntake('testapp', intake.id, {
    status: 'reviewing_cases',
    title: 'Team invitations',
    goal: 'Verify valid teammate invitations create an observable pending invitation.',
    featureName: 'Team invitations',
    analysis: {
      schemaVersion: 3,
      id: 'analysis-1',
      status: 'ready',
      inputHash: 'fixture',
      analyzedAt: new Date().toISOString(),
      sourceSummaries: [],
      facts: [],
      conflicts: [],
      gaps: [],
      riskCounts: { critical: 1, high: 0, medium: 0, low: 0 },
      proposedCases: [testCase],
      proposalStatus: 'pending',
      approvedAt: null,
      error: null,
    },
    proposedCases: [testCase],
    contracts: [testCase],
    selectedCaseIds: [testCase.id],
    proposalRevision: 1,
    reconnaissance: {
      version: 1,
      status: 'ready',
      inputHash: 'fixture',
      adapterId: 'isolated-browser',
      adapterVersion: 1,
      routes: [],
      browserEvidence: [],
      mismatches: [],
      environmentStatus: 'ready',
      snapshotHash: 'browser-fixture',
      inspectedAt: new Date().toISOString(),
    },
    preflight: {
      id: 'preflight-1',
      status: 'passed',
      analysisId: 'analysis-1',
      proposalRevision: 1,
      completedCases: 1,
      totalCases: 1,
      currentCaseId: null,
      caseResults: [{ caseId: testCase.id, status: 'passed' }],
      preparedPlans: [planFor(testCase)],
      blockedIssue: null,
      completedAt: new Date().toISOString(),
    },
  });
  return { root, repository, intake: repository.getIntake('testapp', intake.id), testCase };
}

function planFor(testCase) {
  return {
    id: testCase.id,
    draftCaseId: testCase.id,
    module: 'team_invitations',
    scenario: testCase.id,
    groundingVersion: STEP_GROUNDING_VERSION,
    preparationContextHash: `context-${testCase.id}`,
    steps: [
      { action: 'navigate', value: '/team' },
      { action: 'assertText', selector: '#team-heading', value: 'Team access' },
    ],
  };
}

function approval(intake) {
  return {
    analysisId: intake.analysis.id,
    proposalRevision: intake.proposalRevision,
    caseIds: intake.selectedCaseIds,
  };
}

function createService(repository, overrides = {}) {
  return createIntakeCertificationService({
    repository,
    executionLeases: createExecutionLeaseManager(),
    preparePlans: async ({ selectedCases }) => selectedCases.map(planFor),
    executePlan: async () => ({
      result: { status: 'success', results: [], error: null },
      evidence: { screenshotPath: '/private/evidence.png', tracePath: '/private/trace.zip' },
      durationMs: 10,
    }),
    repairPlan: async ({ plan }) => ({
      plan: {
        ...plan,
        steps: plan.steps.map((step, index) => index === 1
          ? { ...step, selector: '#pending-list' }
          : step),
      },
      diff: { changes: [{ type: 'changed', index: 1 }] },
    }),
    classifyFailure: () => ({
      type: 'automation',
      decision: 'HEAL',
      confidence: 'high',
      reason: 'The selector is not present.',
    }),
    ...overrides,
  });
}

test('clean certification performs one authoritative final sweep before creating a ready Test Design', async t => {
  const { root, repository, intake } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let executions = 0;
  const service = createService(repository, {
    executePlan: async () => {
      executions++;
      return { result: { status: 'success', results: [], error: null }, evidence: {}, durationMs: 5 };
    },
  });

  const started = service.start('testapp', intake.id, approval(intake));
  assert.equal(started.status, 'preparing_plan');
  assert.equal(repository.listSessions('testapp').length, 0);
  await service.waitForIdle('testapp', intake.id);

  const completed = repository.getIntake('testapp', intake.id);
  assert.equal(executions, 1);
  assert.equal(completed.status, 'converted');
  assert.equal(completed.certification.status, 'completed');
  assert.equal(repository.listSessions('testapp').length, 1);
  const session = repository.listSessions('testapp')[0];
  assert.equal(session.certification.status, 'completed');
  assert.equal(repository.getPlan('testapp', session.planId).preparationStatus, 'ready');
  assert.ok(session.conversation.some(message => message.structured?.kind === 'certification_started'));
  assert.ok(session.conversation.some(message => message.structured?.kind === 'certification_summary'));
});

test('completed certification invokes the post-approval hook once with the canonical ready plan', async t => {
  const { root, repository, intake } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const completions = [];
  const service = createService(repository, {
    onCompleted: async value => completions.push(value),
  });

  service.start('testapp', intake.id, approval(intake));
  await service.waitForIdle('testapp', intake.id);

  assert.equal(completions.length, 1);
  assert.equal(completions[0].session.certification.status, 'completed');
  assert.equal(completions[0].plan.status, 'ready');
  assert.equal(completions[0].plan.preparationStatus, 'ready');
  assert.ok(completions[0].plan.approvedExecutionScopeHash);
});

test('post-approval handoff errors are reported instead of silently discarded', async t => {
  const { root, repository, intake } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const failures = [];
  const service = createService(repository, {
    onCompleted: async () => { throw new Error('Automatic runner unavailable.'); },
    onCompletedError: async failure => failures.push(failure),
  });

  service.start('testapp', intake.id, approval(intake));
  await service.waitForIdle('testapp', intake.id);

  assert.equal(failures.length, 1);
  assert.equal(failures[0].session.certification.status, 'completed');
  assert.match(failures[0].error.message, /Automatic runner unavailable/);
});

test('certification handoff automatically runs the approved plan and persists its result', async t => {
  const { root, repository, intake } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let launches = 0;
  const autoRun = createPostApprovalAutoRunService({
    repository,
    launchExecution: async ({ plan }) => {
      launches++;
      return {
        status: 'success',
        summary: { total: plan.items.length, passed: plan.items.length, failed: 0, skipped: 0 },
        results: plan.items.map(item => ({ scenarioId: item.scenarioId, status: 'success' })),
      };
    },
  });
  const service = createService(repository, {
    onCompleted: ({ appId, session, plan }) => autoRun.start({
      appId, sessionId: session.id, planId: plan.id, certificationId: session.certification.id,
    }),
  });

  service.start('testapp', intake.id, approval(intake));
  await service.waitForIdle('testapp', intake.id);

  const session = repository.listSessions('testapp')[0];
  assert.equal(launches, 1);
  assert.equal(session.initialAutoRun.status, 'completed');
  assert.equal(repository.getRun('testapp', session.initialAutoRun.runId).status, 'success');
  assert.equal(repository.listRuns('testapp').length, 1);
  assert.ok(session.conversation.some(message => message.text?.includes('automatically running')));
});

test('final certification blocks application drift without repairing the approved plan', async t => {
  const { root, repository, intake } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let repairCalls = 0;
  const service = createService(repository, {
    executePlan: async () => {
      const step = { action: 'assertText', selector: '#team-heading', value: 'Team access' };
      return {
        result: {
          status: 'failed',
          error: 'Text validation failed',
          results: [{ step, status: 'failed', error: 'Text validation failed' }],
        },
        evidence: {},
      };
    },
    repairPlan: async () => {
      repairCalls++;
      throw new Error('Final certification must not repair an approved plan.');
    },
    classifyFailure: () => ({
      type: 'assertion',
      decision: 'BUG_REPORT',
      confidence: 'high',
      reason: 'The approved observable behavior changed.',
    }),
  });

  service.start('testapp', intake.id, approval(intake));
  await service.waitForIdle('testapp', intake.id);
  const blocked = repository.getIntake('testapp', intake.id);
  assert.equal(blocked.status, 'certification_blocked');
  assert.equal(blocked.certification.blockedFailure.type, 'product_mismatch');
  assert.equal(repairCalls, 0);
  assert.equal(repository.listSessions('testapp').length, 0);
});

test('functional final-sweep failures remain private certification evidence', async t => {
  const first = fixture();
  t.after(() => fs.rmSync(first.root, { recursive: true, force: true }));
  const functional = createService(first.repository, {
    executePlan: async () => {
      const step = { action: 'assertText', selector: '#pending-list', value: 'Pending' };
      return {
        result: {
          status: 'failed',
          error: 'Text validation failed',
          results: [{ step, status: 'failed', error: 'Text validation failed' }],
        },
        evidence: { screenshotPath: '/private/failed.png' },
      };
    },
    classifyFailure: () => ({
      type: 'assertion',
      decision: 'BUG_REPORT',
      confidence: 'high',
      reason: 'The observable application result is incorrect.',
    }),
  });
  functional.start('testapp', first.intake.id, approval(first.intake));
  await functional.waitForIdle('testapp', first.intake.id);
  const blocked = first.repository.getIntake('testapp', first.intake.id);
  assert.equal(blocked.status, 'certification_blocked');
  assert.equal(blocked.certification.blockedFailure.type, 'product_mismatch');
  assert.equal(first.repository.listSessions('testapp').length, 0);
});

test('failed test action is not promoted to a product mismatch without an executed assertion', async t => {
  const { root, repository, intake } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = createService(repository, {
    executePlan: async () => {
      const step = { action: 'click', selector: '#send-invitation-btn' };
      return {
        result: {
          status: 'failed',
          error: 'The interaction ended in an unexpected state.',
          results: [{ step, status: 'failed', error: 'The interaction ended in an unexpected state.' }],
        },
        evidence: { screenshotPath: '/private/action-failed.png' },
      };
    },
    classifyFailure: () => ({
      type: 'FUNCTIONAL',
      decision: 'BUG_REPORT',
      confidence: 'medium',
      reason: 'The action failed, but no expected application assertion executed.',
    }),
  });

  service.start('testapp', intake.id, approval(intake));
  await service.waitForIdle('testapp', intake.id);
  const blocked = repository.getIntake('testapp', intake.id);
  assert.equal(blocked.status, 'certification_blocked');
  assert.equal(blocked.certification.blockedFailure.type, 'FUNCTIONAL');
  assert.notEqual(blocked.certification.blockedFailure.type, 'product_mismatch');
});

test('active certification is restored as interrupted after a server restart', t => {
  const { root, repository, intake } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  repository.beginIntakeCertification('testapp', intake.id, approval(intake));
  repository.updateIntakeCertification('testapp', intake.id, { status: 'running' });

  assert.equal(repository.interruptActiveCertifications('testapp'), true);
  const restored = repository.getIntake('testapp', intake.id);
  assert.equal(restored.status, 'certification_blocked');
  assert.equal(restored.certification.status, 'interrupted');
});

test('certification approval is idempotent while the final sweep is active', async t => {
  const { root, repository, intake } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let resolveExecution;
  const service = createService(repository, {
    executePlan: async () => new Promise(resolve => {
      resolveExecution = () => resolve({
        result: { status: 'success', results: [], error: null },
        evidence: {},
      });
    }),
  });

  const first = service.start('testapp', intake.id, approval(intake));
  const duplicate = service.start('testapp', intake.id, approval(intake));
  assert.equal(first.certification.id, duplicate.certification.id);
  await new Promise(resolve => setTimeout(resolve, 0));
  resolveExecution();
  await service.waitForIdle('testapp', intake.id);
  assert.equal(repository.listSessions('testapp').length, 1);
});
