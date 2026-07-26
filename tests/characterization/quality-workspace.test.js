import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { createQualityService } from '../../scripts/quality/quality-service.js';
import { createHelpService, sectionsFromMarkdown } from '../../scripts/knowledge/help-service.js';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-quality-'));
  const repository = createUiTestRepository({ root });
  const app = { id: 'testapp', name: 'TestApp', docsDir: './docs' };
  const docs = [{
    name: 'login',
    path: 'login.md',
    content: '## Description\nAuthentication\n\n## Test Scenarios\n- valid_login: Login succeeds\n- invalid_login: Login fails\n',
  }];
  repository.migrateApplication(app, docs, (_appId, _module, scenario) => scenario === 'valid_login'
    ? { steps: [{ action: 'navigate', value: '/testapp' }] }
    : null);
  return { root, repository, app, docs };
}

test('quality overview links deterministic attention items to canonical records', t => {
  const { root, repository, app } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession(app.id, { title: 'Permissions', goal: 'Verify role-specific controls', featureName: 'Permissions' });
  repository.recordRun(app.id, {
    id: 'failed-run',
    planName: 'Login regression: 2 tests',
    status: 'failed',
    summary: { total: 2, passed: 1, failed: 1, healed: 0 },
    results: [{ scenarioId: 'invalid_login', scenarioName: 'Invalid login', status: 'failed', error: 'Expected error missing' }],
    completedAt: new Date().toISOString(),
  });

  const overview = createQualityService({ repository }).overview(app.id);
  assert.equal(overview.metrics.reusableAssets, 2);
  assert.equal(overview.metrics.activeDesigns, 1);
  assert.equal(overview.metrics.latestExecution.id, 'failed-run');
  assert.equal(overview.attentionItems[0].target.workspace, 'executions');
  assert.ok(overview.capabilities.find(item => item.id === 'ui' && item.status === 'available'));
  assert.ok(overview.capabilities.filter(item => item.id !== 'ui').every(item => item.status === 'not_configured'));
  assert.equal(session.status, 'active');
});

test('quality insights keep counts factual and suppress conclusions below five runs', t => {
  const { root, repository, app } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  repository.recordRun(app.id, {
    id: 'one-run',
    status: 'success',
    durationMs: 1800,
    summary: { total: 2, passed: 2, failed: 0, healed: 1 },
    results: [{ scenarioId: 'valid_login', status: 'success' }, { scenarioId: 'invalid_login', status: 'success', healCount: 1 }],
    completedAt: new Date().toISOString(),
  });

  const insights = createQualityService({ repository }).insights(app.id, '30d');
  assert.equal(insights.outcomes.cleanPassed, 1);
  assert.equal(insights.outcomes.healed, 1);
  assert.equal(insights.evidence.sufficientForTrends, false);
  assert.equal(insights.duration.p95Ms, null);
  assert.equal(insights.duration.averageMs, 1800);
});

test('grounded help retrieves curated manual, application knowledge, and current evidence labels', t => {
  const { root, repository, app, docs } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'knowledge', 'aegis'), { recursive: true });
  fs.writeFileSync(path.join(root, 'knowledge', 'aegis', 'assets.md'), '# Test Assets\n\n## Step Readiness\n\nNeeds Preparation means browser steps must be reviewed before execution.\n');
  const qualityService = createQualityService({ repository });
  const help = createHelpService({ root, repository, qualityService, loadDocs: () => docs });
  const reply = help.answer({
    app,
    text: 'What does Needs Preparation mean?',
    context: { workspace: 'test_assets', entityType: 'test_asset', entityId: repository.getLibrary(app.id).testCases[1].id },
  });

  assert.match(reply.text, /Needs Preparation/i);
  assert.ok(reply.sources.some(source => source.type === 'aegis_help'));
  assert.ok(reply.sources.some(source => source.type === 'current_evidence'));
  assert.ok(reply.actions.every(action => action.id === 'navigate_workspace'));
});

test('general application knowledge is not replaced by the Overview workspace context', t => {
  const { root, repository, app } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const docs = [{
    name: 'projects',
    path: 'projects.md',
    content: '# Projects Module\n\n## URL\n/projects\n\n## Description\nLists projects and allows users to create a project.\n',
  }];
  const help = createHelpService({
    root,
    repository,
    qualityService: createQualityService({ repository }),
    loadDocs: () => docs,
  });

  assert.equal(help.shouldHandle('run the valid login test', { workspace: 'overview' }), false);
  const moduleReply = help.answer({ app, text: 'What does the Projects module do?', context: { workspace: 'overview' } });
  assert.match(moduleReply.text, /Lists projects and allows users to create a project/i);
  const appReply = help.answer({ app, text: 'Tell me about the TestApp application', context: { workspace: 'overview' } });
  assert.match(appReply.text, /TestApp includes Projects/i);
});

test('manual parser keeps headings attached to deterministic source labels', () => {
  const sections = sectionsFromMarkdown('# Help\n\nIntro\n\n## Plans\n\nSelected assets only.', { id: 'manual', type: 'aegis_help', label: 'AEGIS Help' });
  assert.deepEqual(sections.map(section => section.heading), ['Help', 'Plans']);
  assert.ok(sections.every(section => section.source.label === 'AEGIS Help'));
});
