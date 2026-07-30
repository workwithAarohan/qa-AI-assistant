import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createBrowserReconnaissanceService } from '../../scripts/ui-testing/browser-reconnaissance.js';
import { createIntakePreflightService } from '../../scripts/ui-testing/preflight-service.js';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { createExecutionLeaseManager } from '../../scripts/execution/execution-lease.js';
import { createTestEnvironmentAdapterRegistry } from '../../scripts/applications/test-environment-adapters.js';

function adapterFixture(calls = []) {
  return {
    resolve: () => ({
      id: 'isolated-browser',
      version: 1,
      async healthCheck() { calls.push('health'); },
      async reset() { calls.push('reset'); },
      async seed() { calls.push('seed'); },
      async cleanup() { calls.push('cleanup'); },
    }),
  };
}

test('application adapters distinguish browser-only TestApp state from DataApp mock fixtures', async () => {
  const requests = [];
  const registry = createTestEnvironmentAdapterRegistry({
    fetchImpl: async input => {
      requests.push(String(input));
      const fixtureRequest = String(input).endsWith('/api/dataapp/employees');
      return {
        ok: true,
        status: 200,
        url: String(input),
        async json() {
          return fixtureRequest ? [{ id: 1 }] : {};
        },
      };
    },
  });
  const testApp = registry.resolve({
    baseUrl: 'http://localhost:4000/testapp',
    testEnvironment: { adapter: 'isolated-browser' },
  });
  const dataApp = registry.resolve({
    baseUrl: 'http://localhost:4001',
    testEnvironment: { adapter: 'dataapp-mock-browser' },
  });

  assert.equal(testApp.id, 'isolated-browser');
  assert.equal(dataApp.id, 'dataapp-mock-browser');
  assert.equal((await dataApp.healthCheck()).fixtureRows, 1);
  assert.ok(requests.some(url => url.endsWith('/api/dataapp/employees')));
});

test('browser reconnaissance captures hidden documented controls and blocks missing selectors', async () => {
  const sourceAnalysis = {
    inputHash: 'source-hash',
    facts: [
      { id: 'requirements:route:1', kind: 'route', route: '/team', text: 'Documented route /team' },
      { id: 'requirements:selector:1', kind: 'selector', selector: '#invite-error', text: 'Validation message' },
      { id: 'requirements:requirement:1', kind: 'requirement', text: 'Viewer, Editor, and Admin are available role choices.' },
      { id: 'requirements:requirement:2', kind: 'requirement', text: 'Viewer selected as the default role.' },
    ],
    sourceSummaries: [{
      routes: ['/team'],
      selectors: ['#invite-error', '#invite-success', '#invite-role'],
      selectorDefinitions: [
        { selector: '#invite-error', label: 'Validation message', evidenceId: 'requirements:selector:1' },
        { selector: '#invite-success', label: 'Success message', evidenceId: 'requirements:selector:2' },
        { selector: '#invite-role', label: 'Role selection', evidenceId: 'requirements:selector:3' },
      ],
    }],
  };
  const service = createBrowserReconnaissanceService({
    adapterRegistry: adapterFixture(),
    getApplication: () => ({
      id: 'testapp',
      baseUrl: 'http://localhost:4000/testapp',
      testEnvironment: { adapter: 'isolated-browser' },
    }),
    captureRoute: async url => ({
      requestedUrl: url,
      url,
      title: 'Team access',
      heading: 'Team access',
      status: 200,
      ok: true,
      consoleErrors: [],
      networkFailures: [],
      error: null,
      elements: [
        { selector: '#invite-error', tag: 'div', visible: false, enabled: true, options: [] },
        { selector: '#invite-success', tag: 'div', visible: false, enabled: true, options: [] },
        {
          selector: '#invite-role',
          tag: 'select',
          visible: true,
          enabled: true,
          options: [
            { value: 'viewer', label: 'Viewer', selected: true },
            { value: 'editor', label: 'Editor', selected: false },
            { value: 'admin', label: 'Admin', selected: false },
          ],
        },
      ],
    }),
  });

  const ready = await service.inspect('testapp', sourceAnalysis);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.routes[0].elements.find(element => element.selector === '#invite-error').visible, false);
  assert.ok(ready.browserEvidence.some(evidence => evidence.selector === '#invite-success'));

  const stateMismatchService = createBrowserReconnaissanceService({
    adapterRegistry: adapterFixture(),
    getApplication: () => ({
      id: 'testapp',
      baseUrl: 'http://localhost:4000/testapp',
      testEnvironment: { adapter: 'isolated-browser' },
    }),
    captureRoute: async url => ({
      requestedUrl: url,
      url,
      status: 200,
      ok: true,
      elements: [
        { selector: '#invite-error', tag: 'div', visible: false, enabled: true, options: [] },
        { selector: '#invite-success', tag: 'div', visible: false, enabled: true, options: [] },
        {
          selector: '#invite-role',
          tag: 'select',
          visible: true,
          enabled: true,
          options: [{ value: 'viewer', label: 'Viewer', selected: true }],
        },
      ],
      consoleErrors: [],
      networkFailures: [],
    }),
  });
  const stateMismatch = await stateMismatchService.inspect('testapp', sourceAnalysis);
  assert.equal(stateMismatch.status, 'blocked');
  assert.equal(stateMismatch.mismatches.find(mismatch => mismatch.type === 'state_mismatch')?.requirement,
    'Viewer, Editor, and Admin are available role choices.');

  const blockedService = createBrowserReconnaissanceService({
    adapterRegistry: adapterFixture(),
    getApplication: () => ({
      id: 'testapp',
      baseUrl: 'http://localhost:4000/testapp',
      testEnvironment: { adapter: 'isolated-browser' },
    }),
    captureRoute: async url => ({
      requestedUrl: url,
      url,
      status: 200,
      ok: true,
      elements: [{ selector: '#invite-error', tag: 'div', visible: false }],
      consoleErrors: [],
      networkFailures: [],
    }),
  });
  const blocked = await blockedService.inspect('testapp', sourceAnalysis);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.mismatches[0].type, 'selector_missing');
  assert.match(blocked.mismatches[0].application, /#invite-success/);
});

function preflightFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-preflight-'));
  const repository = createUiTestRepository({ root });
  const intake = repository.createIntake('testapp');
  const testCase = {
    id: 'successful_invitation',
    title: 'Successful invitation',
    objective: 'Verify a pending invitation is created.',
    preconditions: [],
    expectedResults: ['The pending invitation is visible.'],
    priority: 'critical',
    selected: true,
    route: 'http://localhost:4000/team',
    requirementEvidenceIds: ['requirements:requirement:1'],
    browserEvidenceIds: ['browser:route:1'],
    testDataRows: [{ row: { email: 'qa@example.com', role: 'viewer' } }],
    feasibility: 'ready',
  };
  repository.updateIntake('testapp', intake.id, {
    status: 'reviewing_cases',
    title: 'Team invitations',
    goal: 'Verify a valid invitation creates a pending member row.',
    featureName: 'Team invitations',
    analysis: {
      schemaVersion: 3,
      id: 'analysis-1',
      status: 'ready',
      inputHash: 'source-hash',
      sourceSummaries: [],
      facts: [],
      conflicts: [],
      gaps: [],
      riskCounts: { critical: 1, high: 0, medium: 0, low: 0 },
      proposedCases: [testCase],
      proposalStatus: 'pending',
    },
    reconnaissance: {
      version: 1,
      status: 'ready',
      inputHash: 'source-hash',
      adapterId: 'isolated-browser',
      adapterVersion: 1,
      routes: [],
      browserEvidence: [],
      mismatches: [],
      environmentStatus: 'ready',
      snapshotHash: 'browser-hash',
    },
    proposedCases: [testCase],
    contracts: [testCase],
    selectedCaseIds: [testCase.id],
    proposalRevision: 1,
  });
  return { root, repository, intake: repository.getIntake('testapp', intake.id), testCase };
}

function preparedPlan(testCase) {
  return {
    id: testCase.id,
    draftCaseId: testCase.id,
    module: 'team_invitations',
    scenario: testCase.id,
    groundingVersion: 3,
    preparationContextHash: 'context-hash',
    steps: [
      { action: 'navigate', value: '/team' },
      { action: 'assertText', selector: '#team-heading', value: 'Team access' },
    ],
  };
}

function preflightService(repository, calls, overrides = {}) {
  return createIntakePreflightService({
    repository,
    adapterRegistry: adapterFixture(calls),
    getApplication: () => ({
      id: 'testapp',
      baseUrl: 'http://localhost:4000/testapp',
      testEnvironment: { adapter: 'isolated-browser' },
    }),
    executionLeases: createExecutionLeaseManager(),
    preparePlans: async ({ selectedCases }) => selectedCases.map(preparedPlan),
    executePlan: async () => ({
      result: { status: 'success', results: [], error: null },
      durationMs: 5,
      evidence: {},
    }),
    repairPlan: async ({ plan }) => ({ plan, diff: {} }),
    classifyFailure: () => ({
      type: 'unknown',
      decision: 'ASK',
      confidence: 'low',
      reason: 'Manual review required.',
    }),
    ...overrides,
  });
}

test('sandbox preflight resets and seeds every case before approval becomes available', async t => {
  const { root, repository, intake } = preflightFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const service = preflightService(repository, calls);
  service.start('testapp', intake.id, {
    analysisId: intake.analysis.id,
    proposalRevision: intake.proposalRevision,
  });
  await service.waitForIdle('testapp', intake.id);

  const completed = repository.getIntake('testapp', intake.id);
  assert.equal(completed.status, 'validation_complete');
  assert.equal(completed.preflight.status, 'passed');
  assert.equal(completed.preflight.caseResults[0].status, 'passed');
  assert.equal(completed.preflight.preparedPlans[0].planHash.length, 64);
  assert.deepEqual(calls, ['health', 'reset', 'seed', 'cleanup']);
  assert.equal(repository.listSessions('testapp').length, 0);
});

test('preparation and product mismatches remain preflight issues instead of regression failures', async t => {
  const preparation = preflightFixture();
  t.after(() => fs.rmSync(preparation.root, { recursive: true, force: true }));
  let executions = 0;
  const malformed = preflightService(preparation.repository, [], {
    preparePlans: async () => {
      throw new Error('Step 3 action "assertText" has an empty value');
    },
    executePlan: async () => {
      executions += 1;
      return { result: { status: 'success' } };
    },
  });
  malformed.start('testapp', preparation.intake.id, {
    analysisId: preparation.intake.analysis.id,
    proposalRevision: preparation.intake.proposalRevision,
  });
  await malformed.waitForIdle('testapp', preparation.intake.id);
  const preparationBlocked = preparation.repository.getIntake('testapp', preparation.intake.id);
  assert.equal(preparationBlocked.preflight.blockedIssue.type, 'preparation_error');
  assert.equal(executions, 0);

  const product = preflightFixture();
  t.after(() => fs.rmSync(product.root, { recursive: true, force: true }));
  const mismatch = preflightService(product.repository, [], {
    executePlan: async () => {
      const step = { action: 'assertText', selector: '#invite-success', value: 'Invitation sent' };
      return {
        result: {
          status: 'failed',
          error: 'Text validation failed',
          results: [{ status: 'failed', step, error: 'Text validation failed' }],
        },
        evidence: {},
      };
    },
    classifyFailure: () => ({
      type: 'assertion',
      decision: 'BUG_REPORT',
      confidence: 'high',
      reason: 'The application result differs from the requirement.',
    }),
  });
  mismatch.start('testapp', product.intake.id, {
    analysisId: product.intake.analysis.id,
    proposalRevision: product.intake.proposalRevision,
  });
  await mismatch.waitForIdle('testapp', product.intake.id);
  const productBlocked = product.repository.getIntake('testapp', product.intake.id);
  assert.equal(productBlocked.status, 'validation_complete');
  assert.equal(productBlocked.preflight.blockedIssue, null);
  assert.equal(productBlocked.preflight.excludedDefects[0].type, 'possible_defect');
  assert.equal(productBlocked.preflight.caseResults[0].status, 'excluded');
  assert.equal(product.repository.listRuns('testapp').length, 0);
});
