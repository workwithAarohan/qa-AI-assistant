import { canonicalUiAction, UI_ACTIONS } from '../shared/ui-actions.js';

export function validatePlan(plan) {
  if (!plan) throw new Error('Plan is empty');
  if (!plan.module) throw new Error('Missing module');
  if (!plan.scenario) throw new Error('Missing scenario');
  if (!Array.isArray(plan.steps)) throw new Error('Steps must be an array');

  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    if (!step.action) throw new Error(`Step ${i + 1} missing action`);

    const canonical = canonicalUiAction(step.action);
    if (!canonical) {
      throw new Error(
        `Step ${i + 1} has invalid action "${step.action}". ` +
        `Supported: ${UI_ACTIONS.join(', ')}`
      );
    }
    step.action = canonical;

    // selector required for interaction/assertion steps
    const needsSelector = new Set(['type', 'fill', 'click', 'expect', 'select', 'assertText']);
    if (needsSelector.has(canonical) && !step.selector) {
      throw new Error(`Step ${i + 1} action "${step.action}" missing selector`);
    }

    // value required for navigation/url steps
    const needsValue = new Set(['navigate', 'expectUrl']);
    if (needsValue.has(canonical) && !step.value) {
      throw new Error(`Step ${i + 1} action "${step.action}" missing value (URL)`);
    }
    if (canonical === 'expectUrl' && !/^(https?:\/\/|\/)/i.test(String(step.value))) {
      throw new Error(`Step ${i + 1} action "expectUrl" requires an absolute URL or a path beginning with "/"`);
    }
  }

  return true;
}
