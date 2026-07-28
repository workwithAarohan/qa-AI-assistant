import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { ingestArtifact, MAX_SESSION_FILES, MAX_UPLOAD_BYTES, sanitizeUploadName, validateUpload } from '../../scripts/ui-testing/artifact-service.js';
import { validatePlan } from '../../scripts/validator.js';
import { createFeatureSessionService } from '../../scripts/ui-testing/feature-session-service.js';
import { buildSourceAnalysis, parseCsv, summarizeArtifact } from '../../scripts/ui-testing/artifact-analysis.js';
import { applyCaseOperation, applyCaseUndo, createCaseModificationService } from '../../scripts/ui-testing/case-modification-service.js';
import { resolveApplicationUrl } from '../../shared/app-url.js';
import { canonicalUiAction, normalizeGeneratedUiAction } from '../../shared/ui-actions.js';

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
    id: 'analysis-1',
    status: 'ready',
    inputHash: 'fixture',
    analyzedAt: new Date().toISOString(),
    sourceSummaries: [],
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
  assert.equal(repository.listSessions('testapp').length, 0);
  assert.throws(() => repository.convertIntake('testapp', intake.id), /Finalize and approve/);

  stageIntakeProposal(repository, 'testapp', intake.id);
  const approval = { analysisId: 'analysis-1', proposalRevision: 1, caseIds: ['successful_invitation'] };
  const session = repository.approveIntake('testapp', intake.id, approval);
  const duplicate = repository.approveIntake('testapp', intake.id, approval);
  assert.equal(repository.listSessions('testapp').length, 1);
  assert.equal(session.title, 'Team invitations');
  assert.equal(session.conversation.length, 1);
  assert.equal(session.draftCases.length, 1);
  assert.equal(duplicate.id, session.id);
  assert.equal(repository.getIntake('testapp', intake.id).status, 'converted');
  assert.equal(repository.getIntake('testapp', intake.id).convertedSessionId, session.id);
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
      }],
    },
  ];
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => JSON.stringify(responses.shift() || {}) } }),
  });

  const result = await service.chatIntake(
    'testapp',
    intake.id,
    'Test team invitations and verify that a successful invite appears in the pending member list.',
  );
  assert.equal(result.readyForCreation, false);
  assert.equal(result.intake.title, 'Team invitations');
  assert.equal(result.intake.status, 'reviewing_cases');
  assert.equal(result.intake.proposedCases.length, 1);
  assert.equal(repository.listSessions('testapp').length, 0);
  assert.match(result.reply, /prepared 1 risk-ranked test case/i);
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
  assert.equal(csv.malformedRows, 0);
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

test('UI step validation rejects aliases outside the shared action contract', () => {
  assert.throws(() => validatePlan({ module: 'table', scenario: 'sort', steps: [{ action: 'expectText', selector: '#result', value: 'Done' }] }), /invalid action/);
  const plan = { module: 'table', scenario: 'sort', steps: [{ action: 'assertText', selector: '#result', value: 'Done' }] };
  assert.equal(validatePlan(plan), true);
});

test('generated legacy aliases are normalized before strict validation', () => {
  assert.equal(canonicalUiAction('expectText'), null);
  assert.equal(normalizeGeneratedUiAction('expectText'), 'assertText');
  assert.equal(normalizeGeneratedUiAction('page.goto'), 'navigate');
  const plan = { module: 'team', scenario: 'open_team_access', steps: [
    { action: normalizeGeneratedUiAction('page.goto'), value: '/team' },
    { action: normalizeGeneratedUiAction('expectText'), selector: '#team-heading', value: 'Team access' },
  ] };
  assert.equal(validatePlan(plan), true);
  assert.throws(() => validatePlan({ module: 'team', scenario: 'open', steps: [{ action: 'expectUrl', value: 'Team access' }] }), /path beginning/);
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
    testCases: [{ id: 'save_success', title: 'Save succeeds', objective: 'Verify save confirmation', preconditions: [], expectedResults: ['Confirmation is visible'], priority: 'high' }],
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

test('design intake resolves blocking gaps sequentially and rejects stale proposal edits', async t => {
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
        options: [
          { id: 'reject', label: 'Reject duplicate', resolution: 'Show an error and create no row.' },
          { id: 'replace', label: 'Replace invitation', resolution: 'Replace the existing pending invitation.' },
        ],
      },
      {
        id: 'success_message',
        statement: 'The successful confirmation is unspecified.',
        impact: 'The success assertion needs an observable message or row.',
        classification: 'expected_outcome',
        blocking: true,
        options: [
          { id: 'row_only', label: 'Pending row only', resolution: 'Show the invitation in the pending list.' },
          { id: 'message_only', label: 'Message only', resolution: 'Show a success confirmation.' },
        ],
      },
    ] },
    { testCases: [{
      id: 'invite_success',
      title: 'Invite a teammate',
      objective: 'Verify a valid invitation.',
      expectedResults: ['The invitation is visible in the pending list.'],
      priority: 'critical',
    }] },
  ];
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => JSON.stringify(responses.shift() || {}) } }),
  });

  const awaiting = await service.analyzeIntake('testapp', intake.id);
  assert.equal(awaiting.status, 'awaiting_answers');
  assert.equal(awaiting.activeQuestionGapId, 'duplicate_rule');
  await assert.rejects(
    () => service.chatIntake('testapp', intake.id, 'Continue anyway.'),
    /active requirement question/,
  );

  const second = await service.resolveIntakeGap('testapp', intake.id, {
    analysisId: awaiting.analysis.id,
    gapId: 'duplicate_rule',
    optionId: 'reject',
  });
  assert.equal(second.activeQuestionGapId, 'success_message');
  assert.equal(second.proposedCases.length, 0);

  const ready = await service.resolveIntakeGap('testapp', intake.id, {
    analysisId: awaiting.analysis.id,
    gapId: 'success_message',
    customResolution: 'Show the invitation in the pending list and display a confirmation banner.',
  });
  assert.equal(ready.status, 'reviewing_cases');
  assert.equal(ready.proposedCases.length, 1);
  assert.equal(ready.proposalRevision, 1);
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

test('invalid gap classifications and case risk values receive one corrective retry', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Invitations',
    goal: 'Verify that a documented invitation appears in the pending member list.',
    featureName: 'Invitations',
  });
  let calls = 0;
  const responses = [
    { gaps: [{ id: 'outcome', statement: 'Outcome is unclear.', impact: 'No assertion is available.', classification: 'mystery', blocking: false, options: [
      { id: 'pending', label: 'Show pending row', resolution: 'Add one pending row.' },
      { id: 'success', label: 'Show confirmation only', resolution: 'Show a success confirmation.' },
    ] }] },
    { gaps: [] },
    { testCases: [{ id: 'invite', title: 'Invite teammate', objective: 'Verify invitation', expectedResults: ['Pending row appears'], priority: 'urgent' }] },
    { testCases: [{ id: 'invite', title: 'Invite teammate', objective: 'Verify invitation', expectedResults: ['Pending row appears'], priority: 'critical' }] },
  ];
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => JSON.stringify(responses[calls++]) } }),
  });

  const result = await service.analyze('testapp', session.id);
  assert.equal(result.analysis.status, 'ready');
  assert.equal(result.analysis.proposedCases[0].priority, 'critical');
  assert.equal(calls, 4);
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
