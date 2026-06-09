import test from 'node:test';
import assert from 'node:assert/strict';
import { computeDiff, splicePlan } from '../../scripts/execution/healing-service.js';
import { reportFromRunnerResults, runnerAppliesToScenario } from '../../scripts/execution/specialist-suite.js';

test('healing service replaces only the failed step', () => {
  const original = { steps: [{ action: 'navigate' }, { action: 'click', selector: '#old' }] };
  const healed = { steps: [{ action: 'navigate' }, { action: 'click', selector: '#new' }] };
  const result = splicePlan(original, healed, 1);
  assert.equal(result.steps[0].action, 'navigate');
  assert.equal(result.steps[1].selector, '#new');
  assert.equal(computeDiff(original.steps, result.steps).changes.length, 1);
});

test('specialist reports preserve runner result summaries', () => {
  const report = reportFromRunnerResults([
    { result: { status: 'pass' } },
    { result: { status: 'fail' } },
  ], 'api');
  assert.deepEqual(report.summary, { total: 2, passed: 1, failed: 1, skipped: 0, healed: 0 });
  assert.equal(runnerAppliesToScenario('api', { id: 'filter_by_text', module: 'dataapp-tables' }), true);
});
