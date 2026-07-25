import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { ingestArtifact, MAX_SESSION_FILES, MAX_UPLOAD_BYTES, sanitizeUploadName, validateUpload } from '../../scripts/ui-testing/artifact-service.js';
import { validatePlan } from '../../scripts/validator.js';
import { createFeatureSessionService } from '../../scripts/ui-testing/feature-session-service.js';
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
  repository.updateSession('testapp', session.id, { analysisStatus: 'ready', clarificationQuestions: ['Old question'] });
  const file = { originalname: '../../requirements.md', mimetype: 'text/markdown', buffer: Buffer.from('# Requirements\nThe user can upload a file.') };

  const first = await ingestArtifact({ repository, appId: 'testapp', sessionId: session.id, file });
  const second = await ingestArtifact({ repository, appId: 'testapp', sessionId: session.id, file });
  assert.equal(first.name, 'requirements.md');
  assert.equal(second.duplicate, true);
  assert.equal(repository.listArtifacts('testapp', session.id).length, 1);
  assert.equal(repository.getSession('testapp', session.id).analysisStatus, 'not_started');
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
  assert.equal(result.draftCases.length, 1);
  assert.equal(repository.getSession('testapp', two.id).draftCases.length, 0);
  assert.equal(repository.getLibrary('testapp').testCases.length, 0);
});
