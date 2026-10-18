import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUiTestRepository, normalizeDraftCase } from '../../scripts/ui-testing/repository.js';
import { createFeatureSessionService } from '../../scripts/ui-testing/feature-session-service.js';
import { captureRouteEvidence } from '../../scripts/ui-testing/browser-reconnaissance.js';
import { testingScopeExplanation } from '../../public/assets/js/features/testing-scope-explanation.js';
import {
  buildDeterministicTestStrategy,
  isMeasurablePerformanceTarget,
  normalizeTestStrategy,
} from '../../scripts/ui-testing/test-strategy.js';

const browserRoute = { id: 'browser:route:team', kind: 'route', route: 'http://localhost:4000/team', text: 'Team access page.' };

test('a UI-only feature recommends UI without padding unsupported layers', () => {
  const strategy = buildDeterministicTestStrategy({
    facts: [{ id: 'source:requirement:1', kind: 'requirement', text: 'The administrator opens the Team page and submits an invitation form.' }],
    browserEvidence: [browserRoute],
  });
  assert.deepEqual(strategy.recommendedLayers, ['UI']);
  assert.deepEqual(strategy.selectedLayers, ['UI']);
  assert.equal(strategy.needsPerformanceDecision, true);
  assert.equal(strategy.recommendations.some(item => item.type === 'PERFORMANCE'), false);
});

test('the intake renders only evidence-backed layer recommendations in a single column', () => {
  const app = fs.readFileSync(new URL('../../public/assets/js/app.js', import.meta.url), 'utf8');
  const styles = fs.readFileSync(new URL('../../public/assets/styles/app.css', import.meta.url), 'utf8');
  const start = app.indexOf('const strategyLayers =');
  const end = app.indexOf('const activePreflightIssue =', start);
  const renderer = app.slice(start, end);

  assert.match(renderer, /testStrategy\.recommendations\s*\|\|\s*\[\]/);
  assert.match(renderer, /item\.evidenceIds\.length\s*&&\s*item\.reason/);
  assert.doesNotMatch(renderer, /No direct evidence currently supports this layer/);
  assert.match(renderer, /testingScopeExplanation\(item, intake\)/);
  assert.doesNotMatch(renderer, /Evidence:\s*\$\{/);
  assert.doesNotMatch(renderer, /Confidence:\s*\$\{/);
  assert.doesNotMatch(app, /Approve automatic fix/);
  assert.match(app, /Approve &amp; create/);
  assert.match(app, /preparationProgress\?\.completedPreparations/);
  assert.match(styles, /\.intake-test-strategy-options\{display:grid;grid-template-columns:minmax\(0,1fr\)/);
});

test('testing scope explains observed page controls without exposing internal evidence IDs', () => {
  const recommendation = {
    type: 'UI',
    evidenceIds: ['browser:route:1', 'browser:element:1:1', 'browser:element:1:2'],
  };
  const intake = { reconnaissance: { browserEvidence: [
    { id: 'browser:route:1', kind: 'route', text: 'http://localhost:4000/team loaded as "Team access".' },
    { id: 'browser:element:1:1', kind: 'element', text: 'input #invite-email labelled "Work email".' },
    { id: 'browser:element:1:2', kind: 'element', text: 'select #invite-role labelled "Role" with options Viewer, Editor, Admin.' },
  ] } };
  const explanation = testingScopeExplanation(recommendation, intake);
  assert.match(explanation.reason, /Browser tests can check/);
  assert.match(explanation.basis, /Team access/);
  assert.match(explanation.basis, /Work email/);
  assert.match(explanation.basis, /Role/);
  assert.doesNotMatch(JSON.stringify(explanation), /browser:|#invite-/);
});

test('testing scope uses plain requirements language when browser evidence is unavailable', () => {
  const explanation = testingScopeExplanation({ type: 'UI', evidenceIds: ['source:requirement:1'] }, {});
  assert.match(explanation.basis, /requirements describe a page or form/i);
  assert.doesNotMatch(JSON.stringify(explanation), /source:requirement:1/);
});

test('testing scope acknowledges an observed route without exposing its URL', () => {
  const explanation = testingScopeExplanation({ type: 'UI', evidenceIds: ['browser:route:1'] }, {
    reconnaissance: { browserEvidence: [{ id: 'browser:route:1', kind: 'route', text: 'http://localhost:4000/team loaded as "http://localhost:4000/team".' }] },
  });
  assert.match(explanation.basis, /opened the feature page/i);
  assert.doesNotMatch(explanation.basis, /localhost|browser:/);
});

test('chat readability overrides increase the small testing-scope and composer text', () => {
  const styles = fs.readFileSync(new URL('../../public/assets/styles/chat-readability.css', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../../public/index.html', import.meta.url), 'utf8');
  assert.match(styles, /#assistant-panel \.intake-test-strategy-option details p,\s*#assistant-panel \.intake-preflight-issue p\s*\{[^}]*font-size: 13px/s);
  assert.match(styles, /#assistant-panel \.intake-test-strategy > header span,/);
  assert.match(styles, /#assistant-panel #chat-input\s*\{[^}]*font-size: 13px/s);
  assert.match(html, /chat-readability\.css/);
});

test('observed same-origin API traffic recommends API and cites the request evidence', () => {
  const request = {
    id: 'browser:request:1:1',
    kind: 'network_request',
    url: 'http://localhost:4000/api/invitations',
    method: 'POST',
    resourceType: 'fetch',
    sameOrigin: true,
    trigger: 'documented_route_load',
    text: 'POST /api/invitations (fetch), observed during documented route load.',
  };
  const strategy = buildDeterministicTestStrategy({
    facts: [{ id: 'source:requirement:1', kind: 'requirement', text: 'An administrator sends an invitation.' }],
    browserEvidence: [browserRoute, request],
  });
  const api = strategy.recommendations.find(item => item.type === 'API');
  assert.ok(api);
  assert.deepEqual(api.evidenceIds, [request.id]);
  assert.equal(api.evidenceTier, 'observed_browser');
  assert.equal(api.availableInIntake, false);
  assert.ok(strategy.selectedLayers.includes('API'));
});

test('browser reconnaissance records route-load XHR/fetch requests without query strings', async () => {
  const listeners = new Map();
  const request = {
    url: () => 'http://localhost:4000/api/invitations?session=secret',
    method: () => 'GET',
    resourceType: () => 'fetch',
    failure: () => null,
  };
  const page = {
    on: (event, callback) => listeners.set(event, callback),
    goto: async () => {
      listeners.get('request')(request);
      listeners.get('response')({ request: () => request, status: () => 200 });
      return { status: () => 200, ok: () => true };
    },
    evaluate: async () => ({ url: 'http://localhost:4000/team', title: 'Team', heading: 'Team', domSnapshot: '<html/>', elements: [] }),
    url: () => 'http://localhost:4000/team',
  };
  const evidence = await captureRouteEvidence('http://localhost:4000/team', {
    launchBrowser: async () => ({ newPage: async () => page, close: async () => {} }),
  });
  assert.equal(evidence.networkRequests.length, 1);
  assert.equal(evidence.networkRequests[0].url, 'http://localhost:4000/api/invitations');
  assert.equal(evidence.networkRequests[0].status, 200);
  assert.equal(evidence.networkRequests[0].sameOrigin, true);
  assert.equal(evidence.networkRequests[0].trigger, 'documented_route_load');
  assert.doesNotMatch(evidence.networkRequests[0].url, /secret/);
});

test('backend-derived displayed records recommend data validation only with supporting evidence', () => {
  const strategy = buildDeterministicTestStrategy({
    facts: [{ id: 'source:requirement:1', kind: 'requirement', text: 'The persisted invitation is displayed as a row in the members table.' }],
    browserEvidence: [browserRoute],
  });
  assert.ok(strategy.recommendations.some(item => item.type === 'DATA_VALIDATION'));
  assert.ok(strategy.recommendations.find(item => item.type === 'DATA_VALIDATION').evidenceIds.includes('source:requirement:1'));
});

test('concurrent same-email behavior is API/functional scope, not performance scope', () => {
  const strategy = buildDeterministicTestStrategy({
    facts: [{ id: 'source:requirement:race', kind: 'requirement', text: 'Two simultaneous invitations for the same email must not create duplicate members.' }],
    browserEvidence: [browserRoute],
  });
  assert.ok(strategy.recommendations.some(item => item.type === 'API'));
  assert.equal(strategy.recommendations.some(item => item.type === 'PERFORMANCE'), false);
  assert.equal(strategy.needsPerformanceDecision, true);
});

test('performance is not recommended without a measurable target and recognizes QA targets', () => {
  const facts = [{ id: 'source:requirement:1', kind: 'requirement', text: 'An administrator submits a valid invitation.' }];
  const baseline = buildDeterministicTestStrategy({ facts, browserEvidence: [browserRoute] });
  assert.equal(baseline.recommendations.some(item => item.type === 'PERFORMANCE'), false);
  assert.equal(baseline.needsPerformanceDecision, true);
  assert.equal(isMeasurablePerformanceTarget('P95 under 500 ms'), true);
  assert.equal(isMeasurablePerformanceTarget('make it fast'), false);

  const withQaTarget = buildDeterministicTestStrategy({
    facts: [...facts, {
      id: 'qa:performance-target:analysis-1',
      kind: 'qa_confirmation',
      performanceTarget: true,
      text: 'QA confirmed performance target: P95 under 500 ms',
    }],
    browserEvidence: [browserRoute],
    performanceTarget: 'P95 under 500 ms',
    performanceDecision: 'included',
  });
  const recommendation = withQaTarget.recommendations.find(item => item.type === 'PERFORMANCE');
  assert.ok(recommendation);
  assert.deepEqual(recommendation.evidenceIds, ['qa:performance-target:analysis-1']);
  assert.equal(recommendation.evidenceTier, 'qa_confirmed');
  assert.equal(recommendation.confidence, 'high');
  assert.equal(recommendation.availableInIntake, false);
  const skipped = buildDeterministicTestStrategy({ facts, browserEvidence: [browserRoute], performanceDecision: 'skipped' });
  assert.equal(skipped.needsPerformanceDecision, false);
  assert.equal(skipped.recommendations.some(item => item.type === 'PERFORMANCE'), false);
});

test('non-runnable layer recommendations are explicit and cannot create UI execution cases', () => {
  const strategy = buildDeterministicTestStrategy({
    facts: [{ id: 'source:requirement:1', kind: 'requirement', text: 'The application sends a request to the invitations API.' }],
    browserEvidence: [browserRoute, {
      id: 'browser:request:1:1', kind: 'network_request', sameOrigin: true,
      resourceType: 'xhr', text: 'POST /api/invitations',
    }],
  });
  const api = strategy.recommendations.find(item => item.type === 'API');
  assert.equal(api.availableInIntake, false);
  assert.match(api.prerequisites.join(' '), /not part of the current Test Design/i);
  assert.equal(normalizeDraftCase({ title: 'Legacy API case', layer: 'API' }).layer, 'API');
});

test('strategy normalization keeps recommended non-runnable layers selected and filters ungrounded evidence', () => {
  const strategy = normalizeTestStrategy({
    recommendations: [
      { type: 'UI', reason: 'The feature has a visible route.', evidenceIds: ['browser:route:team'] },
      { type: 'API', reason: 'A request was observed.', evidenceIds: ['browser:request:1:1'] },
      { type: 'PERFORMANCE', reason: 'Unsupported.', evidenceIds: ['invented:evidence'] },
    ],
  }, { allowedEvidenceIds: ['browser:route:team', 'browser:request:1:1'] });
  assert.deepEqual(strategy.recommendedLayers, ['UI', 'API']);
  assert.deepEqual(strategy.selectedLayers, ['UI', 'API']);
  assert.deepEqual(strategy.overrides, { added: [], removed: [] });
  assert.equal(strategy.recommendations[1].availableInIntake, false);
});

test('layer recommendations are deterministic and independent of model response content', () => {
  const args = {
    facts: [{ id: 'source:requirement:1', kind: 'requirement', text: 'The administrator opens the Team page.' }],
    browserEvidence: [browserRoute],
  };
  const baseline = buildDeterministicTestStrategy(args);
  assert.deepEqual(buildDeterministicTestStrategy(args), baseline);
});

test('legacy sessions without strategy data hydrate with the existing UI default', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-test-strategy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repository = createUiTestRepository({ root });
  const session = repository.createSession('testapp', {
    title: 'Legacy session',
    goal: 'Check the existing user-facing workflow.',
  });
  const sessionsFile = path.join(repository.appDir('testapp'), 'sessions.json');
  const stored = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
  const legacy = stored.sessions.find(item => item.id === session.id);
  delete legacy.testStrategy;
  delete legacy.reconnaissance;
  delete legacy.analysis.testStrategy;
  fs.writeFileSync(sessionsFile, JSON.stringify(stored));
  const hydrated = repository.getSession('testapp', session.id);
  assert.deepEqual(hydrated.testStrategy.selectedLayers, ['UI']);
  assert.deepEqual(hydrated.testStrategy.recommendations, []);
  assert.equal(normalizeDraftCase({ id: 'old-case', title: 'Old saved case' }).layer, 'UI');
});

test('strategy overrides persist on an intake and stale analyses are rejected', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-test-strategy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repository = createUiTestRepository({ root });
  const intake = repository.createIntake('testapp');
  const strategy = buildDeterministicTestStrategy({
    facts: [{ id: 'source:requirement:1', kind: 'requirement', text: 'The administrator opens the Team page.' }],
    browserEvidence: [browserRoute],
  });
  repository.updateIntake('testapp', intake.id, {
    analysis: {
      ...intake.analysis,
      id: 'analysis-current',
      status: 'ready',
      facts: [{ id: 'source:requirement:1', kind: 'requirement', text: 'The administrator opens the Team page.' }],
      testStrategy: strategy,
    },
    reconnaissance: { status: 'ready', browserContextAvailable: true, browserEvidence: [browserRoute], routes: [], mismatches: [] },
    testStrategy: strategy,
    status: 'waiting_for_confirmation',
  });
  const service = createFeatureSessionService({ repository });
  const updated = service.updateIntakeTestStrategy('testapp', intake.id, {
    analysisId: 'analysis-current',
    selectedLayers: ['UI', 'API'],
  });
  assert.deepEqual(updated.testStrategy.selectedLayers, ['UI', 'API']);
  assert.deepEqual(updated.testStrategy.overrides, { added: ['API'], removed: [] });
  assert.deepEqual(repository.getIntake('testapp', intake.id).testStrategy.selectedLayers, ['UI', 'API']);
  assert.throws(() => service.updateIntakeTestStrategy('testapp', intake.id, {
    analysisId: 'stale-analysis',
    selectedLayers: ['API'],
  }), /outdated analysis/i);
});

test('an intake asks for an unstated performance target and persists a measurable QA answer', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-performance-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repository = createUiTestRepository({ root });
  const intake = repository.createIntake('testapp');
  const responses = [
    { contextPatch: {
      title: 'Team invitations',
      goal: 'Verify a workspace admin can invite a teammate and see pending status.',
      featureName: 'Team invitations',
    } },
    { featureSummary: 'Admins invite teammates and see pending status.', gaps: [] },
    { testCases: [{
      id: 'invite_teammate',
      title: 'Invite a teammate',
      objective: 'Submit a valid work email and verify pending status.',
      expectedResults: ['The invitation appears as Pending.'],
      priority: 'high',
      evidenceIds: ['description:requirement:1'],
    }] },
  ];
  const service = createFeatureSessionService({
    repository,
    generate: async () => ({ response: { text: () => JSON.stringify(responses.shift() || {}) } }),
  });

  const analyzed = await service.chatIntake('testapp', intake.id,
    'Plan tests for team invitations and pending membership status.');
  assert.equal(analyzed.intake.status, 'awaiting_answers');
  const performanceGap = analyzed.intake.analysis.gaps.find(gap => gap.id === 'performance_scope_target');
  assert.ok(performanceGap);
  assert.equal(analyzed.intake.testStrategy.recommendations.some(item => item.type === 'PERFORMANCE'), false);

  const layerSelection = await service.submitIntakeGapAnswers('testapp', intake.id, {
    analysisId: analyzed.intake.analysis.id,
    answers: [{ gapId: performanceGap.id, customResolution: 'P95 under 500 ms' }],
  });
  assert.equal(layerSelection.status, 'awaiting_layer_selection');
  assert.equal(layerSelection.proposedCases.length, 0);
  const deselected = service.updateIntakeTestStrategy('testapp', intake.id, {
    analysisId: layerSelection.analysis.id,
    selectedLayers: ['PERFORMANCE'],
  });
  assert.deepEqual(deselected.testStrategy.selectedLayers, ['PERFORMANCE']);
  await assert.rejects(
    () => service.generateIntakeCases('testapp', intake.id, {
      analysisId: layerSelection.analysis.id,
      selectedLayers: ['PERFORMANCE'],
    }),
    /UI testing is the only runnable layer today/,
  );
  assert.equal(repository.getIntake('testapp', intake.id).status, 'awaiting_layer_selection');
  const proposed = await service.generateIntakeCases('testapp', intake.id, {
    analysisId: layerSelection.analysis.id,
    selectedLayers: ['UI', 'PERFORMANCE'],
  });
  const storedStrategy = proposed.testStrategy;
  const performance = storedStrategy.recommendations.find(item => item.type === 'PERFORMANCE');
  assert.ok(performance);
  assert.equal(storedStrategy.performanceDecision, 'included');
  assert.equal(storedStrategy.performanceTarget, 'P95 under 500 ms');
  assert.deepEqual(performance.evidenceIds, [`qa:performance-target:${analyzed.intake.analysis.id}`]);
  assert.equal(proposed.status, 'waiting_for_confirmation');
  assert.ok(proposed.proposedCases.every(testCase => testCase.layer === 'UI'));
});
