import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { ingestArtifact, MAX_SESSION_FILES, MAX_UPLOAD_BYTES, sanitizeUploadName, validateUpload } from '../../scripts/ui-testing/artifact-service.js';
import { validatePlan } from '../../scripts/validator.js';
import { createFeatureSessionService } from '../../scripts/ui-testing/feature-session-service.js';
import { createPostApprovalAutoRunService } from '../../scripts/ui-testing/post-approval-auto-run.js';
import { buildSourceAnalysis, parseCsv, summarizeArtifact } from '../../scripts/ui-testing/artifact-analysis.js';
import { applyCaseOperation, applyCaseUndo, createCaseModificationService } from '../../scripts/ui-testing/case-modification-service.js';
import { resolveApplicationUrl } from '../../shared/app-url.js';
import { canonicalUiAction, normalizeGeneratedUiAction } from '../../shared/ui-actions.js';
import { buildTestDesignProcessSummary } from '../../scripts/ui-testing/test-design-process-summary.js';
import {
  STEP_GROUNDING_VERSION,
  buildReadOnlyGroundedPlan,
  extractDocumentedSelectors,
  normalizeGroundedPlanState,
  preparationContextHash,
  resolveScenarioUrl,
  validatePlanGrounding,
} from '../../scripts/ui-testing/step-grounding.js';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-ui-testing-'));
  const repository = createUiTestRepository({ root });
  const app = { id: 'testapp', baseUrl: 'http://localhost:4000', docsDir: './docs' };
  const docs = [{
    name: 'login',
    path: 'login.md',
    content: '## Description\nAuthentication\n\n## Test Scenarios\n- valid_login: Login succeeds\n- invalid_login: Login fails\n',
  }];
  return { root, repository, app, docs };
}

function stageIntakeProposal(repository, appId, intakeId, cases = [{
  id: 'successful_invitation',
  title: 'Successful invitation',
  objective: 'Verify a valid invitation is accepted.',
  expectedResults: ['The invitation appears in the pending member list.'],
  preconditions: [],
  dependencies: [],
  priority: 'critical',
  selected: true,
}]) {
  const analysis = {
    schemaVersion: 3,
    id: 'analysis-1',
    status: 'ready',
    inputHash: 'fixture',
    analyzedAt: new Date().toISOString(),
    sourceSummaries: [],
    facts: [],
    conflicts: [],
    gaps: [],
    riskCounts: { critical: cases.length, high: 0, medium: 0, low: 0 },
    proposedCases: cases,
    proposalStatus: 'pending',
    approvedAt: null,
    error: null,
  };
  return repository.updateIntake(appId, intakeId, {
    status: 'reviewing_cases',
    analysis,
    proposedCases: cases,
    selectedCaseIds: cases.map(testCase => testCase.id),
    proposalRevision: 1,
  });
}

function preparedIntakePlans(cases = [{
  id: 'successful_invitation',
  title: 'Successful invitation',
}]) {
  return cases.map(testCase => ({
    id: testCase.id,
    draftCaseId: testCase.id,
    module: 'team_invitations',
    scenario: testCase.id,
    definitionHash: `hash-${testCase.id}`,
    groundingVersion: STEP_GROUNDING_VERSION,
    preparationContextHash: `context-${testCase.id}`,
    steps: [
      { action: 'navigate', value: '/team' },
      { action: 'assertText', selector: '#team-heading', value: 'Team access' },
    ],
  }));
}

test('UI library migration is idempotent and cached steps do not imply verification', t => {
  const { root, repository, app, docs } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cached = (_appId, _module, scenarioId) => scenarioId === 'valid_login' ? { steps: [{ action: 'navigate', value: '/testapp' }] } : null;

  repository.migrateApplication(app, docs, cached);
  repository.migrateApplication(app, docs, cached);
  const library = repository.getLibrary(app.id);

  assert.equal(library.features.length, 1);
  assert.equal(library.testCases.length, 2);
  assert.equal(library.testCases.find(item => item.scenarioId === 'valid_login').stepReadiness, 'ready');
  assert.ok(library.testCases.every(item => item.type === 'ui'));
  assert.ok(library.testCases.every(item => item.status === 'draft'));
});

test('library plans contain exactly selected cases plus declared dependencies', t => {
  const { root, repository, app, docs } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  repository.migrateApplication(app, docs, () => null);

  const libraryPath = path.join(root, 'data', 'ui-testing', app.id, 'library.json');
  const library = JSON.parse(fs.readFileSync(libraryPath, 'utf8'));
  const valid = library.testCases.find(item => item.scenarioId === 'valid_login');
  const invalid = library.testCases.find(item => item.scenarioId === 'invalid_login');
  invalid.dependencies = [valid.id];
  fs.writeFileSync(libraryPath, JSON.stringify(library, null, 2));

  const plan = repository.createPlan(app.id, { testCaseIds: [invalid.id] }, () => null);
  assert.deepEqual(plan.items.map(item => item.testCaseId), [valid.id, invalid.id]);
  assert.equal(plan.items[0].autoAdded, true);
  assert.equal(plan.preparationStatus, 'needs_preparation');
  assert.throws(() => repository.reorderPlan(app.id, plan.id, [invalid.id, valid.id]), /must run before/);
});

test('feature sessions stay app-isolated and promotion creates Draft cases only', t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', { title: 'Permissions', goal: 'Verify project role permissions', featureName: 'Permissions' });
  repository.setDraftCases('testapp', session.id, [{ id: 'viewer_access', title: 'Viewer access', objective: 'Verify read-only access', expectedResults: ['Editing is unavailable'] }]);

  const promoted = repository.promoteDraftCases('testapp', session.id, { draftCaseIds: ['viewer_access'], featureName: 'Permissions' });
  assert.equal(promoted.testCases[0].status, 'draft');
  assert.deepEqual(promoted.session.promotedDraftCaseIds, ['viewer_access']);
  assert.equal(repository.listSessions('dataapp').length, 0);
  assert.equal(repository.getLibrary('dataapp').testCases.length, 0);
});

test('chat-led feature sessions can start as drafts and receive structured context later', t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const draft = repository.createSession('testapp', { draft: true });
  assert.equal(draft.title, 'Untitled feature session');
  assert.equal(draft.goal, '');

  const updated = repository.updateSession('testapp', draft.id, {
    title: 'Project permissions',
    goal: 'Verify editors and viewers receive the correct project controls.',
    featureName: 'Permissions',
    targetUrl: 'https://staging.example.com/permissions',
  });
  assert.equal(updated.title, 'Project permissions');
  assert.equal(updated.featureTarget.name, 'Permissions');
  assert.equal(updated.targetUrl, undefined);
});

test('provisional design intake stays out of the session list until final approval', t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  repository.updateIntake('testapp', intake.id, {
    title: 'Team invitations',
    goal: 'Verify that a successful invitation appears in the pending member list.',
    featureName: 'Team invitations',
  });
  repository.addIntakeConversation('testapp', intake.id, 'user', 'Test successful team invitations.');
  repository.addIntakeConversation('testapp', intake.id, 'agent', {
    text: 'The prepared invitation flow was checked against the application and the pending member outcome was observed.',
    kind: 'certification',
    at: new Date().toISOString(),
  });
  assert.equal(repository.listSessions('testapp').length, 0);
  assert.throws(() => repository.convertIntake('testapp', intake.id), /Finalize and approve/);

  stageIntakeProposal(repository, 'testapp', intake.id);
  assert.throws(() => repository.approveIntake('testapp', intake.id, {
    analysisId: 'analysis-1',
    proposalRevision: 1,
    caseIds: ['successful_invitation'],
  }), /validated browser steps/);
  assert.equal(repository.listSessions('testapp').length, 0);
  const approval = {
    analysisId: 'analysis-1',
    proposalRevision: 1,
    caseIds: ['successful_invitation'],
    preparedPlans: preparedIntakePlans(),
  };
  const session = repository.approveIntake('testapp', intake.id, approval);
  const duplicate = repository.approveIntake('testapp', intake.id, approval);
  assert.equal(repository.listSessions('testapp').length, 1);
  assert.equal(session.title, 'Team invitations');
  assert.equal(session.conversation.length, 3);
  assert.equal(session.draftCases.length, 1);
  assert.equal(session.preparedPlan.preparationStatus, 'ready');
  assert.equal(session.executionApproval.status, 'approved');
  assert.equal(session.executionApproval.planId, session.preparedPlan.id);
  assert.ok(session.conversation.some(message => message.kind === 'process_summary'));
  assert.match(session.processSummary.overview, /1 approved case/);
  assert.equal(session.processSummary.updates[0].text, 'The prepared invitation flow was checked against the application and the pending member outcome was observed.');
  assert.equal(duplicate.id, session.id);
  assert.equal(repository.getIntake('testapp', intake.id).status, 'converted');
  assert.equal(repository.getIntake('testapp', intake.id).convertedSessionId, session.id);
});

test('process summary retains functional-defect reproduction steps and full process updates', () => {
  const summary = buildTestDesignProcessSummary({
    status: 'converted',
    artifactIds: ['source-1'],
    selectedCaseIds: ['case-1'],
    proposedCases: [{ id: 'case-1', title: 'Invite a teammate' }],
    conversation: [{ role: 'agent', at: '2026-10-20T10:00:00.000Z', text: 'Detailed update retained in full.' }],
    certification: {
      status: 'completed',
      preparedPlans: [{ draftCaseId: 'case-1', steps: [
        { action: 'fill', selector: '#invite-email', value: 'member@example.com' },
        { action: 'click', selector: '#send-invite-btn' },
      ] }],
      caseResults: [{
        caseId: 'case-1',
        status: 'failed',
        classification: { type: 'functional', decision: 'BUG_REPORT' },
        error: 'The success message did not appear after submission.',
        failedStep: { action: 'expect', selector: '#invite-success', expected: 'visible' },
      }],
    },
    processClock: { elapsedMs: 65_000, running: false },
  }, { generatedAt: '2026-10-20T10:02:00.000Z' });
  assert.equal(summary.activeElapsedMs, 65_000);
  assert.equal(summary.updates[0].text, 'Detailed update retained in full.');
  assert.equal(summary.issues[0].functionalDefect, true);
  assert.deepEqual(summary.issues[0].reproductionSteps, [
    'fill #invite-email with member@example.com',
    'click #send-invite-btn',
  ]);
});

test('intake stores an active-time clock and freezes it at approval statuses', t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  const working = repository.updateIntake('testapp', intake.id, { status: 'analyzing' });
  assert.equal(working.processClock.running, true);
  assert.ok(working.processClock.startedAt);
  const waiting = repository.updateIntake('testapp', intake.id, { status: 'awaiting_answers' });
  assert.equal(waiting.processClock.running, false);
  assert.equal(waiting.processClock.segmentStartedAt, null);
  assert.equal(repository.getIntake('testapp', intake.id).processClock.elapsedMs, waiting.processClock.elapsedMs);
});

test('server restart interruption freezes the active intake clock for QA review', t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  repository.updateIntake('testapp', intake.id, {
    status: 'certifying',
    certification: {
      id: 'certification-restart',
      status: 'running',
      proposalRevision: 0,
      caseResults: [],
      preparedPlans: [],
    },
  });
  assert.equal(repository.getIntake('testapp', intake.id).processClock.running, true);
  assert.equal(repository.interruptActiveCertifications('testapp'), true);
  const interrupted = repository.getIntake('testapp', intake.id);
  assert.equal(interrupted.status, 'certification_blocked');
  assert.equal(interrupted.processClock.running, false);
  assert.equal(interrupted.processClock.segmentStartedAt, null);
});

test('approved compiled cases create a Test Design and hand off directly to the automatic runner', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  repository.updateIntake('testapp', intake.id, {
    title: 'Team invitations',
    goal: 'Verify the documented Team access behavior with validated browser steps.',
    featureName: 'Team invitations',
  });
  stageIntakeProposal(repository, 'testapp', intake.id);
  const approval = {
    analysisId: 'analysis-1',
    proposalRevision: 1,
    caseIds: ['successful_invitation'],
  };
  let autoRunResult = null;
  const service = createFeatureSessionService({
    repository,
    onIntakeApproved: async ({ appId, session, plan }) => {
      assert.equal(session.executionApproval.status, 'approved');
      assert.equal(plan.status, 'ready');
      autoRunResult = await createPostApprovalAutoRunService({
        repository,
        launchExecution: async () => ({
          status: 'success',
          summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
          results: [{ scenarioId: 'successful_invitation', status: 'success' }],
        }),
      }).start({
        appId,
        sessionId: session.id,
        planId: plan.id,
        approvalId: session.executionApproval.id,
      });
    },
  });
  await assert.rejects(() => service.approveIntake('testapp', intake.id, approval), /compilation must finish/);
  assert.equal(repository.listSessions('testapp').length, 0);
  const selected = repository.getIntake('testapp', intake.id).proposedCases;
  repository.updateIntake('testapp', intake.id, {
    status: 'preparation_complete',
    preflight: {
      id: 'preflight-compiled-1',
      status: 'prepared',
      analysisId: 'analysis-1',
      proposalRevision: 1,
      caseResults: selected.map(testCase => ({ caseId: testCase.id, status: 'prepared' })),
      preparedPlans: preparedIntakePlans(selected),
    },
  });
  const session = await service.approveIntake('testapp', intake.id, approval);
  assert.equal(session.preparedPlan.preparationStatus, 'ready');
  assert.equal(session.preparedPlan.items[0].steps[1].value, 'Team access');
  assert.equal(repository.getSession('testapp', session.id).planId, session.preparedPlan.id);
  assert.equal(autoRunResult.started, true, autoRunResult.reason);
  assert.equal(repository.getSession('testapp', session.id).initialAutoRun.status, 'completed');
  assert.equal(repository.getIntake('testapp', intake.id).status, 'converted');
});

test('compiled preflight is the only approval gate before automatic execution handoff', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  repository.updateIntake('testapp', intake.id, {
    title: 'Team invitations',
    goal: 'Verify the documented Team invitation requirements and outcomes.',
  });
  stageIntakeProposal(repository, 'testapp', intake.id);
  const cases = repository.getIntake('testapp', intake.id).proposedCases;
  repository.updateIntake('testapp', intake.id, {
    status: 'preparation_complete',
    preflight: {
      id: 'preflight-compiled-2',
      analysisId: 'analysis-1',
      proposalRevision: 1,
      status: 'prepared',
      caseResults: cases.map(testCase => ({ caseId: testCase.id, status: 'prepared' })),
      preparedPlans: preparedIntakePlans(cases),
    },
  });
  let handedOff = false;
  const service = createFeatureSessionService({
    repository,
    certificationService: { start: () => { throw new Error('Legacy certification must not run.'); } },
    onIntakeApproved: ({ session, plan }) => {
      handedOff = true;
      assert.equal(plan.id, session.planId);
      assert.equal(session.executionApproval.status, 'approved');
      },
  });
  const result = await service.approveIntake('testapp', intake.id, {
    analysisId: 'analysis-1', proposalRevision: 1, caseIds: cases.map(testCase => testCase.id),
  });
  assert.equal(handedOff, true);
  assert.equal(result.planId, result.preparedPlan.id);
  assert.equal(repository.listSessions('testapp').length, 1);
});

test('unfinished legacy intake analysis is retained as stale and requires re-analysis', t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  repository.updateIntake('testapp', intake.id, {
    status: 'awaiting_answers',
    title: 'Legacy intake',
    goal: 'Verify retained sources can be analyzed again after the grounding upgrade.',
    activeQuestionGapId: 'old_gap',
    analysis: {
      id: 'legacy-analysis',
      status: 'awaiting_gap_resolution',
      sourceSummaries: [{ name: 'requirements.md', kind: 'md' }],
      gaps: [{
        id: 'old_gap',
        statement: 'Old ungrounded question',
        impact: 'Old ungrounded impact',
        blocking: true,
        options: [],
      }],
    },
    proposedCases: [{ id: 'old_case', title: 'Old case', objective: 'Old objective', expectedResults: ['Old result'], priority: 'high' }],
    selectedCaseIds: ['old_case'],
  });

  const restored = repository.getIntake('testapp', intake.id);
  assert.equal(restored.status, 'collecting_context');
  assert.equal(restored.analysis.status, 'stale');
  assert.equal(restored.activeQuestionGapId, null);
  assert.deepEqual(restored.proposedCases, []);
  assert.deepEqual(restored.selectedCaseIds, []);
  assert.equal(restored.analysis.sourceSummaries[0].name, 'requirements.md');
});

test('intake conversion transfers private artifacts to the canonical session', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  repository.updateIntake('testapp', intake.id, {
    title: 'Notification preferences',
    goal: 'Verify that saved notification preferences remain selected after reloading.',
    featureName: 'Notifications',
  });
  const artifact = await ingestArtifact({
    repository,
    appId: 'testapp',
    sessionId: intake.id,
    file: {
      originalname: 'notification-requirements.md',
      mimetype: 'text/markdown',
      buffer: Buffer.from('# Requirement\nSaved preferences persist after reload.'),
    },
  });
  const intakePath = path.join(repository.appDir('testapp'), artifact.storagePath);
  assert.equal(fs.existsSync(intakePath), true);

  stageIntakeProposal(repository, 'testapp', intake.id);
  const session = repository.approveIntake('testapp', intake.id, {
    analysisId: 'analysis-1',
    proposalRevision: 1,
    caseIds: ['successful_invitation'],
    preparedPlans: preparedIntakePlans(),
  });
  const transferred = repository.listArtifacts('testapp', session.id);
  assert.equal(transferred.length, 1);
  assert.equal(transferred[0].sessionId, session.id);
  assert.deepEqual(repository.getSession('testapp', session.id).artifactIds, [artifact.id]);
  assert.equal(fs.existsSync(intakePath), false);
  assert.equal(fs.existsSync(path.join(repository.appDir('testapp'), transferred[0].storagePath)), true);
});

test('intake chat analyzes context and proposes cases without creating a canonical session', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  const responses = [
    {
      contextPatch: {
        title: 'Team invitations',
        goal: 'Verify that a successful invite appears in the pending member list.',
        featureName: 'Team invitations',
      },
    },
    { gaps: [] },
    {
      testCases: [{
        id: 'successful_invitation',
        title: 'Successful invitation',
        objective: 'Verify a successful invite appears in the pending member list.',
        expectedResults: ['The pending member list contains the invitation.'],
        priority: 'critical',
        evidenceIds: ['description:requirement:1'],
      }],
    },
  ];
  let preflightStarts = 0;
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => JSON.stringify(responses.shift() || {}) } }),
    preflightService: {
      start(appId, intakeId) {
        preflightStarts += 1;
        return repository.updateIntake(appId, intakeId, { status: 'preflighting' });
      },
    },
  });

  const intakeResult = await service.chatIntake(
    'testapp',
    intake.id,
    'Test team invitations and verify that a successful invite appears in the pending member list.',
  );
  assert.equal(intakeResult.intake.status, 'awaiting_answers');
  const performanceGap = intakeResult.intake.analysis.gaps.find(gap => gap.id === 'performance_scope_target');
  const layerSelection = await service.submitIntakeGapAnswers('testapp', intake.id, {
    analysisId: intakeResult.intake.analysis.id,
    answers: [{ gapId: performanceGap.id, optionId: 'performance_skip' }],
  });
  assert.equal(layerSelection.status, 'awaiting_layer_selection');
  assert.equal(layerSelection.proposedCases.length, 0);
  const result = await service.generateIntakeCases('testapp', intake.id, {
    analysisId: layerSelection.analysis.id,
    selectedLayers: ['UI'],
  });
  assert.equal(result.status, 'waiting_for_confirmation');
  assert.equal(result.title, 'Team invitations');
  assert.equal(result.proposedCases.length, 1);
  assert.equal(preflightStarts, 0);
  assert.equal(repository.listSessions('testapp').length, 0);
  assert.match(result.conversation.find(message => message.kind === 'proposal_summary').text, /prepared 1 grounded test case/i);
  const sourceSummaryIndex = result.conversation.findIndex(message => message.kind === 'source_summary');
  const proposalSummaryIndex = result.conversation.findIndex(message => message.kind === 'proposal_summary');
  assert.ok(sourceSummaryIndex >= 0);
  assert.ok(proposalSummaryIndex > sourceSummaryIndex);
  assert.ok(result.conversation[sourceSummaryIndex].structured.summaryBullets.length >= 3);
  assert.deepEqual(result.conversation[proposalSummaryIndex].structured.riskCounts, {
    critical: 1,
    high: 0,
    medium: 0,
    low: 0,
  });
  const confirmed = service.confirmIntakeCases('testapp', intake.id, {
    analysisId: result.analysis.id,
    proposalRevision: result.proposalRevision,
    action: 'approve',
    caseIds: result.selectedCaseIds,
  });
  assert.equal(preflightStarts, 1);
  assert.equal(confirmed.status, 'preflighting');
});

test('file-backed intake derives its testing goal and analyzes without repeating a generic question', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  repository.updateIntake('testapp', intake.id, {
    title: 'Team Invitation',
    featureName: 'Team Invitation',
  });
  await ingestArtifact({
    repository,
    appId: 'testapp',
    sessionId: intake.id,
    file: {
      originalname: 'team-invitations.md',
      mimetype: 'text/markdown',
      buffer: Buffer.from('# Team Invitation\n\n## Requirements\n\n- A valid invitation must create a Pending member row.\n'),
    },
  });
  const source = buildSourceAnalysis(repository, 'testapp', repository.getIntake('testapp', intake.id));
  const requirementId = source.facts.find(fact => fact.kind === 'requirement').id;
  const responses = [
    { gaps: [] },
    {
      testCases: [{
        id: 'valid_invitation',
        title: 'Create a valid invitation',
        objective: 'Verify a valid invitation creates a Pending member row.',
        expectedResults: ['A Pending member row is displayed.'],
        priority: 'critical',
        evidenceIds: [requirementId],
      }],
    },
  ];
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => JSON.stringify(responses.shift()) } }),
  });

  const awaiting = await service.analyzeIntake('testapp', intake.id);
  assert.equal(awaiting.status, 'awaiting_answers');
  const performanceGap = awaiting.analysis.gaps.find(gap => gap.id === 'performance_scope_target');
  const layerSelection = await service.submitIntakeGapAnswers('testapp', intake.id, {
    analysisId: awaiting.analysis.id,
    answers: [{ gapId: performanceGap.id, optionId: 'performance_skip' }],
  });
  assert.equal(layerSelection.status, 'awaiting_layer_selection');
  const result = await service.generateIntakeCases('testapp', intake.id, {
    analysisId: layerSelection.analysis.id,
    selectedLayers: ['UI'],
  });

  assert.equal(result.status, 'waiting_for_confirmation');
  assert.match(result.goal, /documented requirements and observable outcomes/i);
  assert.equal(result.proposedCases.length, 1);
  assert.ok(!result.conversation.some(message => /what user behavior and observable outcome/i.test(message.text)));
});

test('feature session navigation remains inside the active application origin', () => {
  assert.equal(resolveApplicationUrl('/team', 'http://localhost:4000/testapp'), 'http://localhost:4000/team');
  assert.equal(resolveApplicationUrl('http://localhost:4000/profile', 'http://localhost:4000/testapp'), 'http://localhost:4000/profile');
  assert.throws(
    () => resolveApplicationUrl('https://example.com/team', 'http://localhost:4000/testapp'),
    /outside the active application/,
  );
});

test('clean, failed, and healed results use the expected lifecycle transitions', t => {
  const { root, repository, app, docs } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  repository.migrateApplication(app, docs, () => null);
  const testCase = repository.getLibrary(app.id).testCases[0];

  assert.equal(repository.recordTestCaseResult(app.id, testCase.id, { status: 'success', healCount: 0 }).status, 'verified');
  assert.equal(repository.recordTestCaseResult(app.id, testCase.id, { status: 'failed', healCount: 0 }).status, 'draft');
  assert.equal(repository.recordTestCaseResult(app.id, testCase.id, { status: 'success', healCount: 1, healedSteps: {} }).status, 'review_required');
  assert.equal(repository.approveHealedSteps(app.id, testCase.id).status, 'verified');
});

test('run history supports app isolation, filtering, detail lookup, and older records', t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const oldRun = repository.recordRun('testapp', {
    id: 'old-run', planId: 'plan-old', status: 'success', summary: { total: 1, passed: 1, failed: 0, healed: 0 },
    results: [{ scenarioId: 'valid_login', status: 'success' }],
  });
  repository.recordRun('testapp', {
    id: 'failed-run', planId: 'plan-new', planName: 'Checkout regression', status: 'failed', durationMs: 1200,
    summary: { total: 1, passed: 0, failed: 1, healed: 0 },
    results: [{ scenarioId: 'checkout_submit', scenarioName: 'Checkout submit', featureName: 'Checkout', status: 'failed' }],
  });
  repository.recordRun('dataapp', { id: 'other-app', planId: 'data-plan', status: 'success', results: [] });

  assert.equal(repository.getRun('testapp', oldRun.id).planName, undefined);
  assert.deepEqual(repository.listRuns('testapp', { status: 'failed' }).map(run => run.id), ['failed-run']);
  assert.deepEqual(repository.listRuns('testapp', { query: 'checkout submit' }).map(run => run.id), ['failed-run']);
  assert.equal(repository.listRuns('testapp').length, 2);
  assert.equal(repository.listRuns('dataapp').length, 1);
});

test('artifact ingestion sanitizes paths and deduplicates identical files', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', { title: 'Upload', goal: 'Verify a documented upload flow', featureName: 'Upload' });
  repository.updateSession('testapp', session.id, { analysisStatus: 'ready', clarificationQuestions: ['Old question'], planId: 'stale-plan' });
  const file = { originalname: '../../requirements.md', mimetype: 'text/markdown', buffer: Buffer.from('# Requirements\nThe user can upload a file.') };

  const first = await ingestArtifact({ repository, appId: 'testapp', sessionId: session.id, file });
  const second = await ingestArtifact({ repository, appId: 'testapp', sessionId: session.id, file });
  assert.equal(first.name, 'requirements.md');
  assert.equal(second.duplicate, true);
  assert.equal(repository.listArtifacts('testapp', session.id).length, 1);
  assert.equal(repository.getSession('testapp', session.id).analysisStatus, 'not_started');
  assert.equal(repository.getSession('testapp', session.id).planId, null);
  assert.deepEqual(repository.getSession('testapp', session.id).clarificationQuestions, []);
  const storedFile = path.join(repository.appDir('testapp'), first.storagePath);
  assert.equal(fs.existsSync(storedFile), true);
  repository.updateSession('testapp', session.id, { analysisStatus: 'ready' });
  const removed = repository.removeArtifact('testapp', session.id, first.id);
  assert.equal(removed.id, first.id);
  assert.equal(repository.listArtifacts('testapp', session.id).length, 0);
  assert.equal(repository.getSession('testapp', session.id).artifactIds.length, 0);
  assert.equal(repository.getSession('testapp', session.id).analysisStatus, 'not_started');
  assert.equal(fs.existsSync(storedFile), false);
  assert.equal(repository.removeArtifact('testapp', session.id, first.id), null);
  assert.equal(sanitizeUploadName('../unsafe name.json'), 'unsafe_name.json');
  assert.throws(() => validateUpload({ originalname: 'script.js', buffer: Buffer.from('x') }), /Supported files/);
  assert.throws(() => validateUpload({ originalname: 'requirements.pdf', mimetype: 'text/html', buffer: Buffer.from('x') }), /does not match/);
});

test('artifact validation accepts every supported format and enforces the size limit', () => {
  const supported = [
    ['requirements.pdf', 'application/pdf'],
    ['requirements.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['requirements.md', 'text/markdown'],
    ['requirements.txt', 'text/plain'],
    ['cases.csv', 'text/csv'],
    ['cases.json', 'application/json'],
  ];

  for (const [originalname, mimetype] of supported) {
    assert.equal(validateUpload({ originalname, mimetype, buffer: Buffer.from('content') }), path.extname(originalname));
  }
  assert.throws(() => validateUpload({
    originalname: 'oversized.txt',
    mimetype: 'text/plain',
    buffer: Buffer.alloc(MAX_UPLOAD_BYTES + 1),
  }), /smaller/);
});

test('structured artifact analysis extracts markdown criteria and quoted CSV samples', () => {
  const markdown = summarizeArtifact(
    { id: 'requirements', name: 'requirements.md', extension: '.md', extractionStatus: 'ready' },
    '# Invitations\n## Acceptance Criteria\n- A work email is required.\n- The selected role is saved.',
  );
  assert.deepEqual(markdown.headings, ['Invitations', 'Acceptance Criteria']);
  assert.deepEqual(markdown.acceptanceCriteria, ['A work email is required.', 'The selected role is saved.']);

  const csv = parseCsv('email,role,note\nqa@example.com,Viewer,\"First, invited\"\nadmin@example.com,Admin,Existing');
  assert.deepEqual(csv.columns, ['email', 'role', 'note']);
  assert.equal(csv.rowCount, 2);
  assert.deepEqual(csv.sampleValues.note, ['First, invited', 'Existing']);
  assert.deepEqual(csv.sampleRows[0], { email: 'qa@example.com', role: 'Viewer', note: 'First, invited' });
  assert.equal(csv.malformedRows, 0);
});

test('Team Invitation sources preserve requirement hierarchy and CSV row relationships', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requirements = fs.readFileSync(path.join(process.cwd(), 'feature-session-samples/team-invitations-requirements.md'), 'utf8');
  const data = fs.readFileSync(path.join(process.cwd(), 'feature-session-samples/team-invitations-test-data.csv'), 'utf8');
  const markdown = summarizeArtifact(
    { id: 'team-requirements', name: 'team-invitations-requirements.md', extension: '.md', extractionStatus: 'ready' },
    requirements,
  );
  const csv = summarizeArtifact(
    { id: 'team-data', name: 'team-invitations-test-data.csv', extension: '.csv', extractionStatus: 'ready' },
    data,
  );

  assert.ok(markdown.acceptanceCriteria.some(item => item.includes('Email address is required')));
  assert.ok(markdown.acceptanceCriteria.some(item => item.includes('normalized lowercase email')));
  assert.equal(markdown.acceptanceCriteria.length, 26);
  assert.ok(markdown.acceptanceCriteria.some(item => item.includes('total number of pending invitations')));
  assert.ok(markdown.facts.some(fact => fact.section.includes('R8 - Pending Invitation Count')));
  assert.equal(markdown.acceptanceCriteria.some(item => item.includes('Product: TestApp')), false);
  assert.equal(markdown.acceptanceCriteria.some(item => item.includes('Verify only behavior')), false);
  assert.equal(markdown.facts.filter(fact => fact.kind === 'requirement' && / > R\d+ - /.test(fact.section)).length > 7, true);
  assert.ok(markdown.selectors.includes('#invite-email'));
  assert.ok(markdown.selectors.includes('#invitation-note'));
  assert.ok(markdown.routes.includes('/team'));
  assert.equal(csv.sampleRows.length, 6);
  assert.equal(csv.sampleRows.find(row => row.case === 'valid_editor').expected_status, 'Pending');
  assert.equal(csv.sampleRows.find(row => row.case === 'empty_email').expected_status, 'No new row');

  const session = repository.createSession('testapp', {
    title: 'Team invitations',
    goal: 'Verify the documented Team invitation requirements and expected outcomes.',
    featureName: 'Team invitations',
  });
  await ingestArtifact({
    repository,
    appId: 'testapp',
    sessionId: session.id,
    file: { originalname: 'team-invitations-requirements.md', mimetype: 'text/markdown', buffer: Buffer.from(requirements) },
  });
  await ingestArtifact({
    repository,
    appId: 'testapp',
    sessionId: session.id,
    file: { originalname: 'team-invitations-test-data.csv', mimetype: 'text/csv', buffer: Buffer.from(data) },
  });
  const analysis = buildSourceAnalysis(repository, 'testapp', repository.getSession('testapp', session.id));
  assert.equal(analysis.schemaVersion, 3);
  assert.equal(analysis.conflicts.length, 0);
  assert.ok(analysis.facts.some(fact => fact.text.includes('must create one new table row')));
});

test('Team Invitation intake summary describes the complete feature and eight direct coverage scenarios', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requirements = fs.readFileSync(path.join(process.cwd(), 'feature-session-samples/team-invitations-requirements.md'), 'utf8');
  const data = fs.readFileSync(path.join(process.cwd(), 'feature-session-samples/team-invitations-test-data.csv'), 'utf8');
  const intake = repository.createIntake('testapp');
  repository.updateIntake('testapp', intake.id, {
    title: 'Team Invitation',
    goal: 'Verify the documented Team invitation requirements and observable outcomes.',
    featureName: 'Team Invitation',
  });
  await ingestArtifact({
    repository,
    appId: 'testapp',
    sessionId: intake.id,
    file: { originalname: 'team-invitations-requirements.md', mimetype: 'text/markdown', buffer: Buffer.from(requirements) },
  });
  await ingestArtifact({
    repository,
    appId: 'testapp',
    sessionId: intake.id,
    file: { originalname: 'team-invitations-test-data.csv', mimetype: 'text/csv', buffer: Buffer.from(data) },
  });
  const responses = [{ gaps: [] }, { testCases: [] }, { testCases: [] }];
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => JSON.stringify(responses.shift() || {}) } }),
  });

  const analyzed = await service.analyzeIntake('testapp', intake.id);
  assert.equal(analyzed.status, 'awaiting_answers');
  const performanceGap = analyzed.analysis.gaps.find(gap => gap.id === 'performance_scope_target');
  const layerSelection = await service.submitIntakeGapAnswers('testapp', intake.id, {
    analysisId: analyzed.analysis.id,
    answers: [{ gapId: performanceGap.id, optionId: 'performance_skip' }],
  });
  assert.equal(layerSelection.status, 'awaiting_layer_selection');
  const result = await service.generateIntakeCases('testapp', intake.id, {
    analysisId: layerSelection.analysis.id,
    selectedLayers: ['UI'],
  });
  const summary = result.conversation.find(message => message.kind === 'source_summary');
  assert.ok(summary);
  assert.match(summary.structured.understood, /open team access/i);
  assert.match(summary.structured.understood, /invite members by work email/i);
  assert.match(summary.structured.understood, /Viewer, Editor, and Admin roles/i);
  assert.match(summary.structured.understood, /Pending status/i);
  assert.match(summary.structured.understood, /empty, invalid, existing-member, and duplicate submissions/i);
  const markdownFinding = summary.structured.found.find(source => source.name.endsWith('.md'));
  const csvFinding = summary.structured.found.find(source => source.name.endsWith('.csv'));
  assert.equal(markdownFinding.requirementCount, 8);
  assert.equal(csvFinding.rowCount, 6);
  assert.equal(csvFinding.columns.length, 5);
  assert.deepEqual(summary.structured.coverageIntent.map(item => item.text), [
    'Open Team Access.',
    'Submit an empty Work Email.',
    'Submit an invalid Work Email.',
    'Submit an existing-member email.',
    'Send A Valid Invitation.',
    'Repeat a pending invitation.',
    'Replace previous feedback with the next submission result.',
    'Test pending invitation count.',
  ]);
  assert.equal(result.proposedCases.length, 8);
  assert.equal(summary.structured.coverageIntent.some(item => /performing the documented user action/i.test(item.text)), false);
  assert.match(summary.text, /I read 8 acceptance criteria from your requirements/i);
  assert.equal(/Open Team Access\.|Submit an empty Work Email\./i.test(summary.text), false);
});

test('Team Invitation analysis rejects a model-invented CSV conflict', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requirements = fs.readFileSync(path.join(process.cwd(), 'feature-session-samples/team-invitations-requirements.md'), 'utf8');
  const data = fs.readFileSync(path.join(process.cwd(), 'feature-session-samples/team-invitations-test-data.csv'), 'utf8');
  const session = repository.createSession('testapp', {
    title: 'Team invitations',
    goal: 'Verify the documented Team invitation requirements and observable outcomes.',
    featureName: 'Team invitations',
  });
  await ingestArtifact({
    repository,
    appId: 'testapp',
    sessionId: session.id,
    file: { originalname: 'team-invitations-requirements.md', mimetype: 'text/markdown', buffer: Buffer.from(requirements) },
  });
  await ingestArtifact({
    repository,
    appId: 'testapp',
    sessionId: session.id,
    file: { originalname: 'team-invitations-test-data.csv', mimetype: 'text/csv', buffer: Buffer.from(data) },
  });
  const facts = buildSourceAnalysis(repository, 'testapp', repository.getSession('testapp', session.id)).facts;
  const requirementEvidenceId = facts.find(fact => fact.text.includes('must create one new table row')).id;
  const rowEvidenceId = facts.find(fact => fact.row?.case === 'valid_editor').id;
  const responses = [
    { gaps: [{
      id: 'invented_conflict',
      question: 'Do valid Editor invitations conflict with the pending-row requirement?',
      impact: 'The expected member-list result would be uncertain.',
      details: 'The model incorrectly separated values that belong to complete CSV rows.',
      classification: 'expected_outcome',
      blocking: true,
      evidenceIds: [rowEvidenceId],
      options: [
        { id: 'row', label: 'Add pending row', resolution: 'Add one Pending row for every valid role.' },
        { id: 'none', label: 'Do not add row', resolution: 'Show only the success message for Editor invitations.' },
      ],
    }] },
    { gaps: [] },
    { testCases: [{
      id: 'stable_snake_case_id',
      title: 'Send a valid Editor invitation',
      objective: 'Verify a valid Editor invitation creates a pending member row.',
      expectedResults: ['One Pending row shows the normalized email and Editor role.'],
      priority: 'critical',
      evidenceIds: [requirementEvidenceId],
    }] },
    { testCases: [{
      id: 'valid_editor_invitation',
      title: 'Send a valid Editor invitation',
      objective: 'Verify a valid Editor invitation creates a pending member row.',
      expectedResults: ['One Pending row shows the normalized email and Editor role.'],
      priority: 'critical',
      evidenceIds: [requirementEvidenceId],
    }] },
  ];
  let calls = 0;
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => JSON.stringify(responses[calls++]) } }),
  });

  const result = await service.analyze('testapp', session.id);
  assert.equal(result.analysis.status, 'ready');
  assert.equal(result.analysis.gaps.length, 0);
  assert.equal(result.analysis.proposedCases.length, 8);
  assert.deepEqual(
    result.analysis.proposedCases.map(testCase => testCase.id),
    [
      'open_team_access',
      'work_email_is_required',
      'work_email_format',
      'existing_member_protection',
      'send_a_valid_invitation',
      'prevent_duplicate_pending_invitations',
      'message_replacement',
      'pending_invitation_count',
    ],
  );
  assert.deepEqual(result.analysis.riskCounts, {
    critical: 1,
    high: 4,
    medium: 3,
    low: 0,
  });
  assert.equal(calls, 4);
});

test('structured artifact analysis covers JSON, document text, and description-only sessions', t => {
  const json = summarizeArtifact(
    { id: 'data', name: 'cases.json', extension: '.json', extractionStatus: 'ready' },
    '[{"email":"qa@example.com","role":"Viewer"},{"email":"admin@example.com","role":"Admin"}]',
  );
  assert.equal(json.rootType, 'array');
  assert.equal(json.recordCount, 2);
  assert.deepEqual(json.fields, ['email', 'role']);
  assert.deepEqual(json.sampleValues.role, ['Viewer', 'Admin']);

  const document = summarizeArtifact(
    { id: 'requirements', name: 'requirements.docx', extension: '.docx', extractionStatus: 'ready' },
    'Invitation Rules\n1. A work email is required.\n2. The selected role must be saved.',
  );
  assert.deepEqual(document.headings, ['Invitation Rules']);
  assert.deepEqual(document.requirementStatements, ['A work email is required.', 'The selected role must be saved.']);

  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Team invitations',
    goal: 'Verify an invited teammate appears in the pending member list.',
    featureName: 'Team',
  });
  repository.addConversation('testapp', session.id, 'user', 'The selected role should be visible beside the pending invitation.');
  const analysis = buildSourceAnalysis(repository, 'testapp', repository.getSession('testapp', session.id));
  assert.equal(analysis.sourceSummaries.length, 1);
  assert.equal(analysis.sourceSummaries[0].name, 'Session description');
  assert.match(analysis.sourceSummaries[0].excerpt, /pending invitation/i);
});

test('artifact ingestion enforces the per-session file limit', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', { title: 'Upload limit', goal: 'Verify upload limits', featureName: 'Upload' });

  for (let index = 0; index < MAX_SESSION_FILES; index += 1) {
    await ingestArtifact({
      repository,
      appId: 'testapp',
      sessionId: session.id,
      file: { originalname: `requirement-${index}.txt`, mimetype: 'text/plain', buffer: Buffer.from(`requirement ${index}`) },
    });
  }

  await assert.rejects(() => ingestArtifact({
    repository,
    appId: 'testapp',
    sessionId: session.id,
    file: { originalname: 'one-too-many.txt', mimetype: 'text/plain', buffer: Buffer.from('extra') },
  }), /at most/);
});

test('UI step validation canonicalizes known aliases and rejects unsupported actions', () => {
  const legacyTextPlan = { module: 'table', scenario: 'sort', steps: [{ action: 'expectText', selector: '#result', value: 'Done' }] };
  assert.equal(validatePlan(legacyTextPlan), true);
  assert.equal(legacyTextPlan.steps[0].action, 'assertText');
  assert.throws(() => validatePlan({ module: 'table', scenario: 'sort', steps: [{ action: 'inventedTextCheck', selector: '#result', value: 'Done' }] }), /invalid action/);
  const plan = { module: 'table', scenario: 'sort', steps: [{ action: 'assertText', selector: '#result', value: 'Done' }] };
  assert.equal(validatePlan(plan), true);
  assert.throws(() => validatePlan({ module: 'team', scenario: 'fill', steps: [{ action: 'fill', selector: '#invite-email' }] }), /missing value/);
  assert.throws(() => validatePlan({ module: 'team', scenario: 'text', steps: [{ action: 'assertText', selector: '#invite-error', value: '' }] }), /empty value/);
  assert.throws(() => validatePlan({ module: 'team', scenario: 'wait', steps: [{ action: 'wait' }] }), /missing value/);
});

test('generated and cached legacy aliases share the canonical action contract', () => {
  assert.equal(canonicalUiAction('expectText'), 'assertText');
  assert.equal(normalizeGeneratedUiAction('expectText'), 'assertText');
  assert.equal(normalizeGeneratedUiAction('page.goto'), 'navigate');
  const plan = { module: 'team', scenario: 'open_team_access', steps: [
    { action: normalizeGeneratedUiAction('page.goto'), value: '/team' },
    { action: normalizeGeneratedUiAction('expectText'), selector: '#team-heading', value: 'Team access' },
  ] };
  assert.equal(validatePlan(plan), true);
  assert.throws(() => validatePlan({ module: 'team', scenario: 'open', steps: [{ action: 'expectUrl', value: 'Team access' }] }), /path beginning/);
});

test('grounded state normalization repairs supported URL, empty-input, and selected-option checks', () => {
  const plan = normalizeGroundedPlanState({
    module: 'team',
    scenario: 'initial_state',
    steps: [
      { action: 'navigate', value: '/team' },
      { action: 'expectUrl', value: 'Team access' },
      { action: 'assertText', selector: '#invite-email', value: '' },
      { action: 'assertText', selector: '#invite-role', value: 'Viewer' },
    ],
  }, {
    targetUrl: 'http://localhost:4000/team',
    expectedResults: [
      'The browser URL is `/team`.',
      'The Work email field (#invite-email) is empty.',
      "The Role selection (#invite-role) defaults to 'Viewer'.",
    ],
    browserContext: 'input #invite-email placeholder="teammate@company.com"\nselect #invite-role',
  });
  assert.equal(plan.steps[1].value, '/team');
  assert.deepEqual(plan.steps[2], { action: 'expect', selector: '#invite-email:placeholder-shown' });
  assert.deepEqual(plan.steps[3], { action: 'assertText', selector: '#invite-role', value: 'Viewer' });
  assert.equal(validatePlan(plan), true);
});

test('grounded state normalization removes incidental page-copy assertions', () => {
  const plan = normalizeGroundedPlanState({
    module: 'team',
    scenario: 'valid_invitation',
    steps: [
      { action: 'navigate', value: '/team' },
      { action: 'assertText', selector: '#invite-heading', value: 'Invite a teammate' },
      { action: 'fill', selector: '#invite-email', value: 'qa.viewer@testapp.com' },
      { action: 'click', selector: '#send-invite-btn' },
      { action: 'assertText', selector: '#invite-success', value: 'Invitation sent to qa.viewer@testapp.com as Viewer' },
    ],
  }, {
    targetUrl: 'http://localhost:4000/team',
    expectedResults: ['The page displays `Invitation sent to qa.viewer@testapp.com as Viewer` in #invite-success.'],
    browserContext: 'h2 #invite-heading "Invite a teammate"\ndiv #invite-success',
  });

  assert.equal(plan.steps.some(step => step.selector === '#invite-heading'), false);
  assert.equal(plan.steps.some(step => step.selector === '#invite-success'), true);
});

test('grounded state normalization uses the documented heading instead of an invented selector', () => {
  const plan = normalizeGroundedPlanState({
    module: 'team', scenario: 'open_team', steps: [
      { action: 'navigate', value: '/team' },
      { action: 'expect', selector: '#invite-heading' },
    ],
  }, {
    targetUrl: 'http://localhost:4000/team',
    expectedResults: ['The page heading (#team-heading) is visible.'],
    browserContext: 'h1 #team-heading "Team access"',
  });
  assert.deepEqual(plan.steps[1], { action: 'expect', selector: '#team-heading' });
  validatePlan(plan);
  validatePlanGrounding(plan, {
    applicationBaseUrl: 'http://localhost:4000',
    targetUrl: 'http://localhost:4000/team',
    docContent: 'Page heading `#team-heading`',
    browserContext: 'h1 #team-heading "Team access"',
    expectedResults: ['The page heading (#team-heading) is visible.'],
  });
});

test('empty text assertions become visibility checks only for documented visible outcomes', () => {
  const plan = normalizeGroundedPlanState({
    module: 'team', scenario: 'error_feedback', steps: [
      { action: 'navigate', value: '/team' },
      { action: 'assertText', selector: '#invite-error', value: '' },
    ],
  }, {
    targetUrl: 'http://localhost:4000/team',
    expectedResults: ['The #invite-error message is visible after invalid submission.'],
    browserContext: 'div #invite-error hidden',
  });
  assert.deepEqual(plan.steps[1], { action: 'expect', selector: '#invite-error' });
  validatePlan(plan);
});

test('grounding does not turn an unsupported assertion into a passing visibility check', () => {
  const plan = normalizeGroundedPlanState({
    module: 'team', scenario: 'message_replacement', steps: [
      { action: 'navigate', value: '/team' },
      { action: 'assertText', selector: '#invite-success', value: '' },
    ],
  }, {
    targetUrl: 'http://localhost:4000/team',
    expectedResults: ['A later invalid submission replaces an earlier success.'],
    browserContext: 'div #invite-success hidden',
  });
  assert.throws(() => validatePlan(plan), /empty value/);
});

test('read-only scenarios compile from documented state without an LLM interaction', () => {
  const plan = buildReadOnlyGroundedPlan({
    scenario: {
      id: 'initial_state',
      module: 'team',
      name: 'Verify Team Access page initial load and state',
      objective: 'Verify the documented initial page state.',
      expectedResults: [
        'The browser URL is `/team`.',
        'The page heading is `Team access` (#team-heading).',
        'The Work email field (#invite-email) is empty.',
        "The Role selection (#invite-role) defaults to 'Viewer'.",
      ],
    },
    targetUrl: 'http://localhost:4000/team',
    browserContext: 'h1 #team-heading "Team access"\ninput #invite-email placeholder="teammate@company.com"\nselect #invite-role',
  });
  assert.deepEqual(plan.steps, [
    { action: 'navigate', value: '/team' },
    { action: 'expectUrl', value: '/team' },
    { action: 'assertText', selector: '#team-heading', value: 'Team access' },
    { action: 'expect', selector: '#invite-email:placeholder-shown' },
    { action: 'assertText', selector: '#invite-role', value: 'Viewer' },
  ]);
  assert.equal(buildReadOnlyGroundedPlan({
    scenario: {
      id: 'submit',
      name: 'Send a valid invitation',
      objective: 'Submit the invitation form.',
      expectedResults: ['The success message (#invite-success) displays `Invitation sent`.'],
    },
    targetUrl: 'http://localhost:4000/team',
  }), null);
});

test('feature preparation resolves the documented route and rejects selectors from another page', () => {
  const requirements = fs.readFileSync(path.join(process.cwd(), 'feature-session-samples/team-invitations-requirements.md'), 'utf8');
  const targetUrl = resolveScenarioUrl(requirements, 'http://localhost:4000/testapp');
  assert.equal(targetUrl, 'http://localhost:4000/team');
  assert.ok(extractDocumentedSelectors(requirements).has('#invite-email'));

  const context = 'URL: http://localhost:4000/team\n  input #invite-email\n  button #send-invite-btn\n  div #invite-error';
  const plan = {
    module: 'team',
    scenario: 'required_email',
    steps: [
      { action: 'navigate', value: '/team' },
      { action: 'click', selector: '#send-invite-btn' },
      { action: 'assertText', selector: '#invite-error', value: 'Email address is required' },
    ],
  };
  assert.equal(validatePlanGrounding(plan, {
    applicationBaseUrl: 'http://localhost:4000/testapp',
    targetUrl,
    docContent: requirements,
    browserContext: context,
  }), true);
  assert.throws(() => validatePlanGrounding({
    ...plan,
    steps: [{ action: 'fill', selector: '#password', value: 'secret' }],
  }, {
    applicationBaseUrl: 'http://localhost:4000/testapp',
    targetUrl,
    docContent: requirements,
    browserContext: context,
  }), /not present/);
  assert.throws(() => validatePlanGrounding({
    ...plan,
    steps: [{ action: 'assertText', selector: '#member-count', value: '3 active members' }],
  }, {
    applicationBaseUrl: 'http://localhost:4000/testapp',
    targetUrl,
    docContent: requirements,
    browserContext: context,
    expectedResults: [
      'The success message (#invite-success) displays `Invitation sent`.',
      'The pending note (#invitation-note) displays `1 pending invitation.`.',
    ],
  }), /not part of this scenario's expected results/);
  assert.throws(() => validatePlanGrounding({
    ...plan,
    steps: [{ action: 'assertText', selector: '#invitation-note', value: '2 pending invitations.' }],
  }, {
    applicationBaseUrl: 'http://localhost:4000/testapp',
    targetUrl,
    docContent: requirements,
    browserContext: context,
    expectedResults: ['The pending note (#invitation-note) displays `1 pending invitation.`.'],
  }), /not stated in this scenario's expected results/);
  assert.equal(preparationContextHash({
    definitionHash: 'definition',
    targetUrl,
    docContent: requirements,
  }).length, 64);
  assert.equal(STEP_GROUNDING_VERSION, 6);
});

test('feature session source URLs are reduced to paths before LLM use', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', { title: 'Team', goal: 'Verify the documented team navigation behavior', featureName: 'Team' });
  await ingestArtifact({
    repository,
    appId: 'testapp',
    sessionId: session.id,
    file: { originalname: 'team.md', mimetype: 'text/markdown', buffer: Buffer.from('Open http://localhost:4300/team and verify Team access.') },
  });
  let prompt = '';
  const service = createFeatureSessionService({ repository, generate: async value => {
    prompt = value;
    return { response: { text: () => JSON.stringify({
      clarificationQuestions: [],
      testCases: [{ id: 'open_team', title: 'Open team', objective: 'Verify team opens', expectedResults: ['Team access is visible'] }],
    }) } };
  } });
  await service.analyze('testapp', session.id);
  assert.match(prompt, /Open \/team/);
  assert.doesNotMatch(prompt, /localhost:4300/);
});

test('feature analysis asks for clarification when context is insufficient', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', { title: 'Unknown', goal: 'Test it', featureName: 'Unknown' });
  const service = createFeatureSessionService({ repository, generate: async () => { throw new Error('LLM must not be called'); } });

  const result = await service.analyze('testapp', session.id);
  assert.equal(result.analysisStatus, 'needs_clarification');
  assert.equal(result.draftCases.length, 0);
});

test('feature analysis stores grounded proposals only inside its session', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const one = repository.createSession('testapp', { title: 'Save', goal: 'Verify the documented save confirmation behavior', featureName: 'Save' });
  const two = repository.createSession('testapp', { title: 'Delete', goal: 'Verify the documented delete confirmation behavior', featureName: 'Delete' });
  const generate = async () => ({ response: { text: () => JSON.stringify({
    clarificationQuestions: [],
    testCases: [{ id: 'save_success', title: 'Save succeeds', objective: 'Verify save confirmation', preconditions: [], expectedResults: ['Confirmation is visible'], priority: 'high', evidenceIds: ['description:requirement:1'] }],
  }) } });
  const service = createFeatureSessionService({ repository, generate });

  const result = await service.analyze('testapp', one.id);
  assert.equal(result.analysisStatus, 'ready');
  assert.equal(result.draftCases.length, 0);
  assert.equal(result.analysis.proposedCases.length, 1);
  assert.equal(result.analysis.proposalStatus, 'pending');
  const approved = await service.chat('testapp', one.id, 'Approve and create these proposed cases.');
  assert.equal(approved.session.draftCases.length, 1);
  assert.equal(approved.session.analysis.proposalStatus, 'approved');
  assert.equal(repository.getSession('testapp', two.id).draftCases.length, 0);
  assert.equal(repository.getLibrary('testapp').testCases.length, 0);
});

test('blocking requirement gaps prevent generation until a validated resolution is selected', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Invitations',
    goal: 'Verify that a teammate invitation produces an observable outcome.',
    featureName: 'Invitations',
  });
  let calls = 0;
  const generate = async () => {
    calls += 1;
    return { response: { text: () => JSON.stringify(calls === 1 ? {
      gaps: [{
        id: 'duplicate_behavior',
        statement: 'Duplicate invitation behavior is unspecified.',
        impact: 'The expected result for a repeated email cannot be asserted.',
        classification: 'business_rule',
        blocking: true,
        evidenceIds: ['description:requirement:1'],
        options: [
          { id: 'reject', label: 'Reject duplicates', resolution: 'Show a duplicate warning and create no second invitation.' },
          { id: 'replace', label: 'Replace pending invitation', resolution: 'Replace the existing pending invitation with the latest role.' },
        ],
      }],
    } : {
      testCases: [{
        id: 'duplicate_invitation',
        title: 'Reject a duplicate invitation',
        objective: 'Verify a repeated email is rejected',
        expectedResults: ['A duplicate warning is visible'],
        priority: 'high',
        evidenceIds: ['description:requirement:1'],
      }],
    }) } };
  };
  const service = createFeatureSessionService({ repository, generate });

  const awaiting = await service.analyze('testapp', session.id);
  assert.equal(awaiting.analysis.status, 'awaiting_gap_resolution');
  assert.equal(awaiting.draftCases.length, 0);
  assert.equal(calls, 1);

  const ready = await service.resolveGap('testapp', session.id, {
    analysisId: awaiting.analysis.id,
    gapId: 'duplicate_behavior',
    optionId: 'reject',
  });
  assert.equal(ready.analysis.status, 'ready');
  assert.equal(ready.draftCases.length, 0);
  assert.equal(ready.analysis.proposedCases.length, 1);
  assert.equal(ready.analysis.riskCounts.high, 1);
  assert.equal(calls, 2);
});

test('design intake retains blocking questions and generates only after atomic answer submission', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  repository.updateIntake('testapp', intake.id, {
    title: 'Team invitations',
    goal: 'Verify invitation validation and the observable pending-member outcome.',
    featureName: 'Team invitations',
  });
  const responses = [
    { gaps: [
      {
        id: 'duplicate_rule',
        statement: 'Duplicate invitation behavior is unspecified.',
        impact: 'A repeated email needs a deterministic expected outcome.',
        classification: 'business_rule',
        blocking: true,
        evidenceIds: ['description:requirement:1'],
        options: [
          { id: 'reject', label: 'Reject duplicate', resolution: 'Show an error and create no row.' },
          { id: 'replace', label: 'Replace invitation', resolution: 'Replace the existing pending invitation.' },
        ],
      },
      {
        id: 'expired_rule',
        statement: 'What happens after a pending invitation expires?',
        impact: 'Expiry needs a deterministic status and retry behavior.',
        classification: 'business_rule',
        blocking: true,
        evidenceIds: ['description:requirement:1'],
        options: [
          { id: 'show_expired', label: 'Show expired status', resolution: 'Keep the row and display an Expired status.' },
          { id: 'remove_expired', label: 'Remove expired row', resolution: 'Remove the invitation when it expires.' },
        ],
      },
    ] },
    { testCases: [{
      id: 'invite_success',
      title: 'Invite a teammate',
      objective: 'Verify a valid invitation.',
      expectedResults: ['The invitation is visible in the pending list.'],
      priority: 'critical',
      evidenceIds: ['description:requirement:1'],
    }] },
  ];
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => JSON.stringify(responses.shift() || {}) } }),
  });

  const awaiting = await service.analyzeIntake('testapp', intake.id);
  assert.equal(awaiting.status, 'awaiting_answers');
  assert.equal(awaiting.activeQuestionGapId, 'duplicate_rule');
  assert.equal(awaiting.analysis.gaps.filter(gap => gap.blocking).length, 3);
  const sourceSummary = awaiting.conversation.find(message => message.kind === 'source_summary');
  assert.match(sourceSummary.text, /need 2 requirement decisions and a performance scope choice from you/i);
  assert.doesNotMatch(sourceSummary.text, /Duplicate invitation behavior is unspecified/i);
  assert.doesNotMatch(sourceSummary.text, /What happens after a pending invitation expires/i);
  await assert.rejects(
    () => service.chatIntake('testapp', intake.id, 'Continue anyway.'),
    /active requirement question/,
  );

  const drafted = service.updateIntakeGapDrafts('testapp', intake.id, {
    analysisId: awaiting.analysis.id,
    answers: [{ gapId: 'duplicate_rule', optionId: 'reject' }],
  });
  assert.equal(drafted.draftGapAnswers.duplicate_rule.optionId, 'reject');
  assert.equal(drafted.activeQuestionGapId, 'expired_rule');
  await assert.rejects(
    () => service.submitIntakeGapAnswers('testapp', intake.id, {
      analysisId: awaiting.analysis.id,
      answers: [{ gapId: 'duplicate_rule', optionId: 'reject' }],
    }),
    error => error.gapId === 'expired_rule',
  );
  assert.equal(repository.getIntake('testapp', intake.id).proposedCases.length, 0);

  const layerSelection = await service.submitIntakeGapAnswers('testapp', intake.id, {
    analysisId: awaiting.analysis.id,
    answers: [
      { gapId: 'duplicate_rule', optionId: 'reject' },
      { gapId: 'expired_rule', customResolution: 'Keep the row and allow QA to resend the invitation.' },
      { gapId: 'performance_scope_target', optionId: 'performance_skip' },
    ],
  });
  assert.equal(layerSelection.activeQuestionGapId, null);
  assert.equal(layerSelection.status, 'awaiting_layer_selection');
  assert.equal(layerSelection.proposedCases.length, 0);
  const ready = await service.generateIntakeCases('testapp', intake.id, {
    analysisId: layerSelection.analysis.id,
    selectedLayers: ['UI'],
  });
  assert.equal(ready.status, 'waiting_for_confirmation');
  assert.equal(ready.proposedCases.length, 1);
  assert.equal(ready.proposalRevision, 1);
  assert.equal(ready.conversation.filter(message => message.kind === 'gap_answer').length, 3);
  assert.ok(ready.conversation.some(message => /applied 2 requirement decisions and the performance scope choice/i.test(message.text)));
  assert.throws(() => service.updateIntakeCases('testapp', intake.id, {
    analysisId: ready.analysis.id,
    proposalRevision: 0,
    cases: ready.proposedCases,
  }), /changed/);

  const superseded = service.supersedeIntake('testapp', intake.id, 'new_intake_started');
  assert.equal(superseded.status, 'superseded');
  assert.throws(() => service.updateIntakeCases('testapp', intake.id, {
    analysisId: ready.analysis.id,
    proposalRevision: 1,
    cases: ready.proposedCases,
  }), /superseded/);
  repository.updateIntake('testapp', intake.id, {
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  }, { allowTerminal: true });
  assert.throws(() => repository.assertIntakeMutable('testapp', intake.id), /expired/);
});

test('inline proposal edits preserve case identity and require the returned revision before preflight', t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  const original = {
    id: 'successful_invitation',
    title: 'Successful invitation',
    objective: 'Verify a valid invitation is accepted.',
    expectedResults: ['The invitation appears in the pending member list.'],
    preconditions: [],
    dependencies: [],
    priority: 'critical',
    evidenceIds: ['description:requirement:1'],
    requirementEvidenceIds: ['description:requirement:1'],
    browserEvidenceIds: [],
    selected: true,
  };
  stageIntakeProposal(repository, 'testapp', intake.id, [original]);
  let preflightStarts = 0;
  const service = createFeatureSessionService({
    repository,
    preflightService: {
      start(appId, intakeId) {
        preflightStarts += 1;
        return repository.updateIntake(appId, intakeId, { status: 'preflighting' });
      },
    },
  });

  const updated = service.updateIntakeCases('testapp', intake.id, {
    analysisId: 'analysis-1',
    proposalRevision: 1,
    cases: [{
      id: original.id,
      title: 'Send a valid Viewer invitation',
      objective: original.objective,
      expectedResults: original.expectedResults,
      priority: 'high',
      selected: true,
    }],
  });
  assert.equal(updated.proposalRevision, 2);
  assert.equal(updated.proposedCases[0].id, original.id);
  assert.deepEqual(updated.proposedCases[0].evidenceIds, original.evidenceIds);
  assert.throws(() => service.confirmIntakeCases('testapp', intake.id, {
    analysisId: 'analysis-1',
    proposalRevision: 1,
    action: 'approve',
    caseIds: [original.id],
  }), /changed/);
  assert.equal(preflightStarts, 0);
  service.confirmIntakeCases('testapp', intake.id, {
    analysisId: 'analysis-1',
    proposalRevision: 2,
    action: 'approve',
    caseIds: [original.id],
  });
  assert.equal(preflightStarts, 1);
});

test('gap classifications normalize safely while invalid case risk receives one corrective retry', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Invitations',
    goal: 'Verify that a documented invitation appears in the pending member list.',
    featureName: 'Invitations',
  });
  let calls = 0;
  const responses = [
    { gaps: [
      { id: 'outcome', statement: 'Outcome is unclear.', impact: 'No assertion is available.', classification: 'expected_behavior', blocking: false, evidenceIds: ['description:requirement:1'], options: [
        { id: 'pending', label: 'Show pending row', resolution: 'Add one pending row.' },
        { id: 'success', label: 'Show confirmation only', resolution: 'Show a success confirmation.' },
      ] },
      { id: 'ownership', statement: 'Ownership is unclear.', impact: 'The responsible role is not documented.', classification: 'mystery', blocking: false, evidenceIds: ['description:requirement:1'], options: [
        { id: 'admin', label: 'Administrator owns it', resolution: 'Assign this responsibility to administrators.' },
        { id: 'editor', label: 'Editor owns it', resolution: 'Assign this responsibility to editors.' },
      ] },
    ] },
    { testCases: [{ id: 'invite', title: 'Invite teammate', objective: 'Verify invitation', expectedResults: ['Pending row appears'], priority: 'urgent', evidenceIds: ['description:requirement:1'] }] },
    { testCases: [{ id: 'invite', title: 'Invite teammate', objective: 'Verify invitation', expectedResults: ['Pending row appears'], priority: 'critical', evidenceIds: ['description:requirement:1'] }] },
  ];
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => JSON.stringify(responses[calls++]) } }),
  });

  const result = await service.analyze('testapp', session.id);
  assert.equal(result.analysis.status, 'ready');
  assert.equal(result.analysis.gaps[0].classification, 'expected_outcome');
  assert.equal(result.analysis.gaps[1].classification, 'other');
  assert.equal(result.analysis.proposedCases[0].priority, 'critical');
  assert.equal(calls, 3);
});

test('case generation retries invented evidence IDs using the extracted evidence allowlist', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Invitations',
    goal: 'Verify that a documented invitation appears in the pending member list.',
    featureName: 'Invitations',
  });
  const prompts = [];
  const responses = [
    { gaps: [] },
    { testCases: [{
      title: 'Invite teammate',
      objective: 'Verify invitation',
      expectedResults: ['Pending row appears'],
      priority: 'critical',
      evidenceIds: ['source:requirement:1'],
    }] },
    { testCases: [{
      title: 'Invite teammate',
      objective: 'Verify invitation',
      expectedResults: ['Pending row appears'],
      priority: 'critical',
      evidenceIds: ['description:requirement:1'],
    }] },
  ];
  const service = createFeatureSessionService({
    repository,
    generate: async prompt => {
      prompts.push(prompt);
      return { response: { text: () => JSON.stringify(responses.shift()) } };
    },
  });

  const result = await service.analyze('testapp', session.id);
  assert.equal(result.analysis.status, 'ready');
  assert.equal(result.analysis.proposedCases[0].evidenceIds[0], 'description:requirement:1');
  assert.doesNotMatch(prompts[0], /"source:requirement:1"/);
  assert.doesNotMatch(prompts[1], /"source:requirement:1"/);
  assert.match(prompts[2], /references unknown evidence: source:requirement:1/);
  assert.match(prompts[2], /Allowed source evidence IDs:\s+- description:requirement:1/);
});

test('empty structured analysis responses preserve source findings and create no cases', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Profile',
    goal: 'Verify that profile changes have a documented observable result.',
    featureName: 'Profile',
  });
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => '' } }),
  });

  const result = await service.analyze('testapp', session.id);
  assert.equal(result.analysis.status, 'failed');
  assert.equal(result.analysis.sourceSummaries[0].name, 'Session description');
  assert.equal(result.draftCases.length, 0);
  assert.match(result.analysis.error, /empty response/i);
});

test('intake analysis keeps extracted evidence visible and hides raw model validation behind technical details', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const intake = repository.createIntake('testapp');
  repository.updateIntake('testapp', intake.id, {
    title: 'Profile preferences',
    goal: 'Verify that a saved profile preference has an observable confirmation.',
    featureName: 'Profile',
  });
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => '' } }),
  });

  const result = await service.analyzeIntake('testapp', intake.id);
  assert.equal(result.status, 'failed');
  assert.match(result.analysis.error, /understood the supplied context/i);
  assert.doesNotMatch(result.analysis.error, /empty response/i);
  assert.match(result.analysis.technicalError, /empty response/i);
  const sourceIndex = result.conversation.findIndex(message => message.kind === 'source_summary');
  const failureIndex = result.conversation.findIndex(message => message.kind === 'analysis_failure');
  assert.ok(sourceIndex >= 0);
  assert.ok(failureIndex > sourceIndex);
  assert.equal(result.conversation[failureIndex].structured.retryable, true);
});

test('case operations patch only requested cases and destructive changes are reversible', () => {
  const cases = [
    { id: 'critical_submit', title: 'Submit order', objective: 'Verify submission', expectedResults: ['Order is created'], priority: 'critical' },
    { id: 'validation', title: 'Validate input', objective: 'Verify validation', expectedResults: ['Error is visible'], priority: 'medium' },
  ];

  const priority = applyCaseOperation(cases, { operation: 'set_priority', caseIds: ['validation'], priority: 'high' });
  assert.equal(priority.cases[0].priority, 'critical');
  assert.equal(priority.cases[1].priority, 'high');

  const expected = applyCaseOperation(cases, {
    operation: 'update_expected_results',
    caseIds: ['validation'],
    expectedResults: ['A field-specific error is visible'],
  });
  assert.deepEqual(expected.cases[1].expectedResults, ['A field-specific error is visible']);

  const added = applyCaseOperation(cases, {
    operation: 'add_case',
    cases: [{ id: 'edge', title: 'Boundary value', objective: 'Verify the limit', expectedResults: ['The limit is accepted'], priority: 'medium' }],
  });
  assert.equal(added.cases.length, 3);
  assert.equal(added.cases[0].id, cases[0].id);

  const removed = applyCaseOperation(cases, { operation: 'remove_cases', caseIds: ['validation'] });
  assert.deepEqual(removed.cases.map(testCase => testCase.id), ['critical_submit']);
  assert.deepEqual(applyCaseUndo(removed.cases, { inversePatch: removed.inversePatch }).map(testCase => testCase.id), ['critical_submit', 'validation']);

  const split = applyCaseOperation(cases, {
    operation: 'split_case',
    caseIds: ['validation'],
    cases: [
      { id: 'required', title: 'Required value', objective: 'Verify required validation', expectedResults: ['Required error is visible'], priority: 'high' },
      { id: 'format', title: 'Invalid format', objective: 'Verify format validation', expectedResults: ['Format error is visible'], priority: 'high' },
    ],
  });
  assert.deepEqual(split.cases.map(testCase => testCase.id), ['critical_submit', 'required', 'format']);
  assert.deepEqual(applyCaseUndo(split.cases, { inversePatch: split.inversePatch }).map(testCase => testCase.id), ['critical_submit', 'validation']);

  const negative = applyCaseOperation(cases, {
    operation: 'add_negative_cases',
    sourceCaseIds: ['critical_submit'],
    cases: [{
      sourceCaseId: 'critical_submit',
      id: 'submit_rejected',
      title: 'Rejected submission',
      objective: 'Verify submission failure',
      expectedResults: ['The order is not created'],
      priority: 'high',
    }],
  });
  assert.equal(negative.cases.at(-1).id, 'submit_rejected');
});

test('chat case modification asks one clarification then invalidates a stale session plan', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const created = repository.createSession('testapp', {
    title: 'Checkout',
    goal: 'Verify checkout submission and validation outcomes.',
    featureName: 'Checkout',
  });
  repository.updateSession('testapp', created.id, {
    planId: 'stale-plan',
    draftCases: [
      { id: 'submit', title: 'Submit', objective: 'Verify submit', expectedResults: ['Submitted'], priority: 'critical' },
      { id: 'validation', title: 'Validation', objective: 'Verify validation', expectedResults: ['Error'], priority: 'medium' },
    ],
  });
  let calls = 0;
  const generate = async () => {
    calls += 1;
    return { response: { text: () => JSON.stringify(calls === 1
      ? { intent: 'clarify', question: 'Which test case should become High priority?' }
      : { intent: 'modify', operation: 'set_priority', caseIds: ['validation'], priority: 'high' }) } };
  };
  const service = createCaseModificationService({ repository, generate });

  const clarification = await service.modify('testapp', created.id, 'Change the priority');
  assert.match(clarification.reply, /\?$/);
  assert.ok(clarification.session.pendingCaseInstruction);

  const changed = await service.modify('testapp', created.id, 'The validation case');
  assert.equal(changed.session.draftCases.find(testCase => testCase.id === 'validation').priority, 'high');
  assert.equal(changed.session.planId, null);
  assert.equal(changed.session.caseRevision, 1);
  assert.equal(changed.reply, 'Changed the priority for 1 test case.');
});

test('chat-first Test Design intake creates a grounded multi-field context patch', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const draft = repository.createSession('testapp', { draft: true });
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => JSON.stringify({
      contextPatch: {
        title: 'Team invitations',
        goal: 'Verify that inviting a teammate displays an observable pending invitation.',
        featureName: 'Team invitations',
      },
    }) } }),
  });

  const result = await service.chat(
    'testapp',
    draft.id,
    'Test team invitations and verify that a successful invite appears as pending.',
  );
  assert.equal(result.session.title, 'Team invitations');
  assert.match(result.session.goal, /pending invitation/);
  assert.equal(result.session.featureTarget.name, 'Team invitations');
  assert.equal(result.session.conversation.at(-1).kind, 'context_update');
  assert.match(result.reply, /Attach requirements or test data/);
});

test('empty chat-first context extraction asks the next deterministic question without mutating context', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const draft = repository.createSession('testapp', { draft: true });
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => '' } }),
  });

  const result = await service.chat('testapp', draft.id, 'I need help.');
  assert.equal(result.session.title, 'Untitled feature session');
  assert.equal(result.contextPatch, null);
  assert.equal(result.reply, 'What feature or product change are you testing?');
});

test('new requirement context invalidates active analysis and its stale plan', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Team invitations',
    goal: 'Verify that an invited teammate appears in the pending member list.',
    featureName: 'Team',
  });
  repository.updateSession('testapp', session.id, {
    planId: 'stale-plan',
    analysisStatus: 'ready',
    analysis: {
      id: 'analysis-1',
      status: 'ready',
      inputHash: 'old',
      sourceSummaries: [],
      gaps: [],
      riskCounts: { critical: 0, high: 1, medium: 0, low: 0 },
      error: null,
    },
  });
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => 'The new requirement is recorded; analyze the context again before preparing a plan.' } }),
  });

  const result = await service.chat('testapp', session.id, 'Duplicate invitations must show a validation error.');
  assert.equal(result.session.analysis.status, 'not_started');
  assert.equal(result.session.analysisStatus, 'not_started');
  assert.equal(result.session.planId, null);
});
