import test from 'node:test';
import assert from 'node:assert/strict';
import { createExplanationService, appendAssistantMessage, validateRefinement } from '../../scripts/explanations/explanation-service.js';

function repositoryFixture() {
  const plan = {
    id: 'plan-1', name: 'Login regression', preparationStatus: 'ready',
    items: [
      { testCaseId: 'login-valid', scenarioId: 'valid_login', title: 'Valid Login', status: 'verified', steps: [{ action: 'click', selector: '#login' }] },
      { testCaseId: 'login-page', scenarioId: 'login_page', title: 'Login Page Loads', status: 'draft', autoAdded: true, steps: [] },
    ],
  };
  const run = {
    id: 'run-1', planId: 'plan-1', planName: 'Login regression', status: 'failed', summary: { total: 2, passed: 0, failed: 1, healed: 1 },
    results: [
      {
        testCaseId: 'login-valid', scenarioId: 'valid_login', scenarioName: 'Valid Login', featureId: 'login', status: 'failed', healCount: 0,
        failure: {
          stepIndex: 2, step: { action: 'assertText', selector: '#welcome', value: 'Welcome' }, error: 'Expected Welcome but found Error',
          classification: { type: 'ASSERTION', decision: 'BUG_REPORT', confidence: 'high', reason: 'Displayed content was incorrect.' }, confidence: 'high',
        },
      },
      {
        testCaseId: 'login-page', scenarioId: 'login_page', scenarioName: 'Login Page Loads', featureId: 'login', status: 'success', healCount: 1,
        healing: {
          failedIndex: 0, failedStep: { action: 'click', selector: '#old' }, fixedStep: { action: 'click', selector: '#new' },
          classification: { type: 'AUTOMATION', decision: 'HEAL', confidence: 'high', reason: 'The selector changed.' },
        },
      },
    ],
  };
  return { getPlan: (_appId, id) => id === plan.id ? plan : null, getRun: (_appId, id) => id === run.id ? run : null };
}

test('plan explanations identify explicit and dependency-added cases', () => {
  const service = createExplanationService({ repository: repositoryFixture(), generate: async () => ({ response: { text: () => '{}' } }) });
  const plan = service.buildFacts('testapp', { type: 'plan', planId: 'plan-1' });
  assert.equal(plan.explanation.kind, 'plan');
  assert.match(plan.explanation.summary, /2 UI test cases/);
  const dependency = service.buildFacts('testapp', { type: 'plan', planId: 'plan-1', scenarioId: 'login_page' });
  assert.match(dependency.explanation.summary, /prerequisite/);
});

test('failure and heal explanations stay grounded in stored evidence', () => {
  const service = createExplanationService({ repository: repositoryFixture(), generate: async () => ({ response: { text: () => '{}' } }) });
  const failure = service.buildFacts('testapp', { type: 'scenario_result', runId: 'run-1', scenarioId: 'valid_login' }).explanation;
  assert.equal(failure.kind, 'failure');
  assert.match(failure.summary, /assertText #welcome/);
  assert.doesNotMatch(failure.actions.map(item => item.id).join(' '), /approve_heal/);
  const heal = service.buildFacts('testapp', { type: 'heal', runId: 'run-1', scenarioId: 'login_page' }).explanation;
  assert.equal(heal.kind, 'heal');
  assert.match(heal.summary, /#old/);
  assert.match(heal.summary, /#new/);
  assert.ok(heal.actions.some(item => item.id === 'approve_heal'));
});

test('older failures expose limited evidence instead of inventing a cause', () => {
  const repository = { getPlan: () => null, getRun: () => ({ id: 'old', status: 'failed', summary: { total: 1, failed: 1 }, results: [{ scenarioId: 'old-case', scenarioName: 'Old Case', status: 'failed' }] }) };
  const service = createExplanationService({ repository, generate: async () => ({ response: { text: () => '{}' } }) });
  const explanation = service.buildFacts('testapp', { type: 'scenario_result', runId: 'old', scenarioId: 'old-case' }).explanation;
  assert.equal(explanation.limitedEvidence, true);
  assert.match(explanation.sections[2].body, /manual/i);
  assert.ok(!explanation.actions.some(item => item.id === 'approve_heal'));
});

test('unknown failures require manual review and never offer healing', () => {
  const repository = { getPlan: () => null, getRun: () => ({
    id: 'unknown-run', planId: 'plan-1', status: 'failed', summary: { total: 1, failed: 1 },
    results: [{
      scenarioId: 'unknown-case', scenarioName: 'Unknown Case', status: 'failed', error: 'Unexpected runtime condition',
      failure: {
        stepIndex: 1, step: { action: 'click', selector: '#submit' }, error: 'Unexpected runtime condition',
        classification: { type: 'UNKNOWN', decision: 'ASK', confidence: 'low', reason: 'Could not determine failure cause. Review manually.' },
      },
    }],
  }) };
  const service = createExplanationService({ repository, generate: async () => ({ response: { text: () => '{}' } }) });
  const explanation = service.buildFacts('testapp', { type: 'scenario_result', runId: 'unknown-run', scenarioId: 'unknown-case' }).explanation;
  assert.match(explanation.sections[2].body, /manual/i);
  assert.ok(!explanation.actions.some(item => ['approve_heal', 'preview_heal'].includes(item.id)));
});

test('refinement validation rejects evidence that was not supplied', () => {
  assert.throws(() => validateRefinement({
    summary: 'Summary', whatHappened: 'What', reasoning: 'Why', recommendation: 'Next', evidenceIds: ['invented'],
  }, [{ id: 'e1' }]), /unknown evidence/);
});

test('assistant threads remain scoped and bounded to twelve messages', () => {
  const workspace = {};
  for (let index = 0; index < 14; index++) appendAssistantMessage(workspace, 'run:1', { type: 'run', runId: '1' }, { id: String(index), role: 'user', text: `message ${index}` });
  appendAssistantMessage(workspace, 'plan:1', { type: 'plan', planId: '1' }, { id: 'plan', role: 'assistant', text: 'plan' });
  assert.equal(workspace.assistantThreads['run:1'].messages.length, 12);
  assert.equal(workspace.assistantThreads['run:1'].messages[0].id, '2');
  assert.equal(workspace.assistantThreads['plan:1'].messages.length, 1);
});
