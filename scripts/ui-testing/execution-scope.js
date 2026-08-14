import crypto from 'node:crypto';

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

export function testDesignPlanScopeHash(plan) {
  if (!plan?.id || !Array.isArray(plan.items)) return null;
  const scope = {
    planId: plan.id,
    featureSessionId: plan.featureSessionId || null,
    certificationId: plan.certification?.id || null,
    proposalRevision: Number(plan.certification?.proposalRevision) || 0,
    items: plan.items.map(item => ({
      order: Number(item.order) || 0,
      testCaseId: item.testCaseId || null,
      draftCaseId: item.draftCaseId || null,
      scenarioId: item.scenarioId || null,
      version: Number(item.version) || 0,
      definitionHash: item.definitionHash || null,
      groundingVersion: Number(item.groundingVersion) || 0,
      preparationContextHash: item.preparationContextHash || null,
      steps: item.steps || [],
    })),
  };
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(stableValue(scope))).digest('hex')}`;
}
