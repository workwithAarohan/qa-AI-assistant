function previewStepsForScenario(savedSteps = []) {
  if (Array.isArray(savedSteps) && savedSteps.length) {
    return savedSteps.map(step => ({
      action: step.action || 'check',
      selector: step.selector || '',
      value: step.value || step.target || step.selector || '',
    }));
  }
  return [];
}

function humanStep(step = {}) {
  const action = String(step.action || '').toLowerCase();
  const target = step.selector || step.value || '';
  const cleanTarget = humanTarget(target);
  if (action === 'api_test') return { action:'API check', target: humanTarget(step.target || target) };
  if (action === 'api_check') return { action:'assert API', target: humanTarget(step.target || target) };
  if (action === 'type' || action === 'fill') return { action:'type', target: cleanTarget };
  if (action === 'click') return { action:'click', target: cleanTarget };
  if (action === 'navigate') return { action:'open', target: cleanTarget };
  if (action === 'expect' || action === 'assert') return { action:'check', target: cleanTarget };
  if (action === 'expecturl') return { action:'check URL', target: cleanTarget };
  return { action: action || 'step', target: cleanTarget };
}

function humanTarget(target) {
  return String(target || '')
    .replace(/^#/, '')
    .replace(/^\./, '')
    .replace(/\[data-testid=["']?([^"'\]]+)["']?\]/i, '$1')
    .replace(/\[aria-label=["']?([^"'\]]+)["']?\]/i, '$1')
    .replace(/-/g, ' ')
    .replace(/_/g, ' ')
    .replace(/^https?:\/\/localhost:\d+\//, '/')
    .trim();
}

export { previewStepsForScenario, humanStep, humanTarget };
