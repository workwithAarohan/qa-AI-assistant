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

    const needsSelector = new Set(['type', 'fill', 'click', 'expect', 'select', 'assertText']);
    if (needsSelector.has(canonical) && !String(step.selector || '').trim()) {
      throw new Error(`Step ${i + 1} action "${step.action}" missing selector`);
    }

    const needsValue = new Set(['navigate', 'expectUrl', 'type', 'fill', 'select', 'assertText', 'wait']);
    const hasValue = Object.prototype.hasOwnProperty.call(step, 'value')
      && step.value !== null
      && step.value !== undefined;
    if (needsValue.has(canonical) && !hasValue) {
      throw new Error(`Step ${i + 1} action "${step.action}" missing value`);
    }
    if (new Set(['navigate', 'expectUrl', 'type', 'select', 'assertText', 'wait']).has(canonical)
      && !String(step.value ?? '').trim()) {
      throw new Error(`Step ${i + 1} action "${step.action}" has an empty value`);
    }
    if (new Set(['navigate', 'expectUrl']).has(canonical)
      && !/^(https?:\/\/|\/)/i.test(String(step.value))) {
      throw new Error(`Step ${i + 1} action "${canonical}" requires an absolute URL or a path beginning with "/"`);
    }
    if (canonical === 'wait' && !Number.isFinite(Number(step.value))
      && !String(step.value).trim().match(/^(?:#|\.|\[|text=|role=|[a-z][a-z0-9-]*(?:\s|>|[#.\[]|$))/i)) {
      throw new Error(`Step ${i + 1} action "wait" requires milliseconds or a selector`);
    }
    if (canonical === 'wait' && Number.isFinite(Number(step.value)) && Number(step.value) < 0) {
      throw new Error(`Step ${i + 1} action "wait" requires a non-negative duration`);
    }
  }

  return true;
}
