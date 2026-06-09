function planHasRunnableScenarios(plan) {
  return (plan?.layers || []).some(l => (l.scenarios || []).length);
}

function resultToPlanState(status, healCount=0) {
  if (healCount > 0) return 'healed';
  if (status === 'success' || status === 'pass') return 'passed';
  if (status === 'skipped' || status === 'skip') return 'skipped';
  if (status === 'failed' || status === 'fail') return 'failed';
  return 'pending';
}

function scenarioKey(layer, scenario) {
  return `${layer || 'UI'}:${scenario?.module || 'general'}:${scenario?.id || scenario?.name || 'scenario'}`;
}

export { planHasRunnableScenarios, resultToPlanState, scenarioKey };
