import assert from 'node:assert/strict';
import test from 'node:test';
import { validatePlanGrounding } from '../../scripts/ui-testing/step-grounding.js';

const context = {
  applicationBaseUrl: 'http://localhost:4000',
  targetUrl: 'http://localhost:4000/login',
  docContent: 'Outcome: #result. Other message: #other.',
  browserContext: 'div #result\ndiv #other',
  expectedResults: ['The #result displays `Login successful`.'],
};
const plan = steps => ({ module: 'login', scenario: 'success', steps });

test('quoted outcome text cannot be replaced with visibility or a shared substring', () => {
  for (const step of [
    { action: 'expect', selector: '#result' },
    { action: 'assertText', selector: '#result', value: 'Login' },
    { action: 'expect', selector: '#result', value: 'successful' },
  ]) {
    assert.throws(() => validatePlanGrounding(plan([step]), context), /does not verify the documented text/);
  }
});

test('text from another expected outcome cannot satisfy the result assertion', () => {
  assert.throws(() => validatePlanGrounding(plan([
    { action: 'assertText', selector: '#result', value: 'Access denied' },
    { action: 'assertText', selector: '#other', value: 'Login successful' },
  ]), { ...context, expectedResults: [...context.expectedResults, 'The #other displays `Access denied`.'] }),
  /does not verify the documented text/);
});

test('full documented text is accepted for both supported text assertion actions', () => {
  for (const action of ['expect', 'assertText']) {
    assert.equal(validatePlanGrounding(plan([
      { action, selector: '#result', value: 'Login successful' },
    ]), context), true);
  }
});

test('visibility remains valid when visibility is the documented outcome', () => {
  assert.equal(validatePlanGrounding(plan([{ action: 'expect', selector: '#result' }]), {
    ...context, expectedResults: ['The #result is visible.'],
  }), true);
});

test('multiple documented messages for the same element must each be checked', () => {
  const options = { ...context, expectedResults: [...context.expectedResults, 'The #result later displays `Session expired`.'] };
  const first = { action: 'assertText', selector: '#result', value: 'Login successful' };
  assert.throws(() => validatePlanGrounding(plan([first]), options), /Session expired/);
  assert.equal(validatePlanGrounding(plan([first,
    { action: 'assertText', selector: '#result', value: 'Session expired' },
  ]), options), true);
});
