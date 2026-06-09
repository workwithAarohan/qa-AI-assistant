import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addScenarioToPlan,
  applyOnlyScenarioScope,
  createTemporaryScenario,
  refineCurrentPlan,
  requestedScenarioDescriptors,
} from '../../scripts/planning/plan-refinement.js';

const basePlan = {
  feature: 'login',
  recommended_order: ['UI'],
  layers: [{
    type: 'UI',
    runner: 'ui',
    scenarios: [
      { id: 'valid_login', name: 'valid login', module: 'login' },
      { id: 'invalid_password', name: 'invalid password', module: 'login' },
    ],
  }],
};

test('plan refinement removes a requested scenario without regenerating the plan', () => {
  const result = refineCurrentPlan(basePlan, 'remove invalid scenario');
  assert.equal(result.changed, true);
  assert.deepEqual(result.plan.layers[0].scenarios.map(s => s.id), ['valid_login']);
});

test('only scope keeps matching scenarios', () => {
  const result = applyOnlyScenarioScope(basePlan, 'only valid login');
  assert.deepEqual(result.plan.layers[0].scenarios.map(s => s.id), ['valid_login']);
});

test('new scenarios are temporary and can be added to a plan', () => {
  const descriptor = requestedScenarioDescriptors('add locked out user scenario')[0];
  const temporary = createTemporaryScenario(descriptor, 'login');
  const result = addScenarioToPlan(basePlan, temporary);
  assert.equal(temporary.temporary, true);
  assert.equal(result.changed, true);
});
