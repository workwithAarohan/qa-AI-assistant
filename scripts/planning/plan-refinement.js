import { parseScenariosFromDoc } from '../applications/module-catalog.js';

function buildPlanInput(text, decision) {
  const moduleName = decision.intent?.scope?.module?.name || decision.intent?.scope?.module?.id;
  if (moduleName && /^(yes|yeah|yep|sure|ok|okay|please do|do it|go ahead|sounds good|proceed)\b/i.test(text)) {
    return `Create a comprehensive layered test plan ONLY for the ${moduleName} module. Do not include related modules or post-login destination modules.`;
  }
  if (moduleName) {
    return `${text}. Scope this plan ONLY to the ${moduleName} module. Do not include related modules or post-login destination modules.`;
  }
  return text;
}

function speakExploreDecision(decision, appName = 'this app') {
  const module = decision.intent?.scope?.module;
  const testType = decision.intent?.scope?.testType;
  if (module) {
    const scenarios = module.scenarios || [];
    const scenarioText = scenarios.length
      ? scenarios.slice(0, 6).map(s => `- **${s.name}**: ${s.description}`).join('\n')
      : '- No documented scenarios yet.';
    return `The **${module.name}** module has ${scenarios.length} documented scenario${scenarios.length === 1 ? '' : 's'}.\n${scenarioText}`;
  }
  if (testType === 'api') {
    return `API testing checks HTTP contracts, schemas, status codes, validation errors, and cross-endpoint consistency. Switch to the API Tests runner, then use a scenario Run button, module Run all, or Run All (API).`;
  }
  return speakExploreFallback(null, appName);
}

function enforcePlanScope(plan, moduleId, docs = []) {
  if (!moduleId || !plan?.layers) return plan;
  const doc = docs.find(d => d.name === moduleId);
  const sec = doc?.content.match(/##\s*Test Scenarios\s*\n([\s\S]*?)(?=\n##|$)/i);
  const docScenarios = sec ? sec[1].trim().split('\n').map(line => {
    const m = line.match(/[-*]\s*([a-z_]+):\s*(.+)/i);
    return m ? { id: m[1].toLowerCase(), name: titleCase(m[1].replace(/_/g, ' ')), module: moduleId, description: m[2].trim() } : null;
  }).filter(Boolean) : [];
  const docIds = new Set(docScenarios.map(s => s.id));

  const scopedLayers = plan.layers
    .map(layer => ({
      ...layer,
      scenarios: (layer.scenarios || []).filter(s =>
        String(s.module || '').toLowerCase() === moduleId.toLowerCase() &&
        (!docIds.size || docIds.has(String(s.id || '').toLowerCase()))
      ),
    }))
    .filter(layer => layer.scenarios.length > 0);

  if (scopedLayers.length) {
    const hasUiLayer = scopedLayers.some(l => l.runner === 'ui' || l.type === 'UI');
    const normalizedLayers = scopedLayers;
    if (docScenarios.length && !hasUiLayer) {
      normalizedLayers.push({
        type: 'UI',
        reason: `Verify the documented ${moduleId} user flows.`,
        runner: 'ui',
        scenarios: docScenarios,
        depends_on: scopedLayers.at(-1)?.type || null,
      });
    }
    const recommended_order = (plan.recommended_order || []).filter(t => normalizedLayers.some(l => l.type === t));
    return {
      ...plan,
      feature: `${titleCase(moduleId)} Module`,
      layers: normalizedLayers,
      recommended_order: recommended_order.length ? recommended_order : normalizedLayers.map(l => l.type),
      ui_only: normalizedLayers.every(l => l.runner === 'ui'),
    };
  }

  return {
    feature: `${titleCase(moduleId)} Module`,
    risk: plan.risk || 'medium',
    risk_reason: doc ? `Focused coverage for the ${moduleId} module only.` : plan.risk_reason || '',
    ui_only: true,
    layers: [{
      type: 'UI',
      reason: `Verify the documented ${moduleId} user flows.`,
      runner: 'ui',
      scenarios: docScenarios,
      depends_on: null,
    }],
    recommended_order: ['UI'],
  };
}

function titleCase(text) {
  return String(text || '').replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function slugify(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'custom_scenario';
}

function scenarioKeyId(layerType, scenario = {}) {
  return `${layerType || 'UI'}:${scenario.module || 'general'}:${scenario.id || scenario.name || 'scenario'}`;
}

function isPlanRemoveRequest(text) {
  return /\b(remove|exclude|drop|skip|without|don'?t include|do not include)\b/i.test(text) &&
    /\b(scenario|case|check|layer|api|ui|performance|data|invalid|empty|valid|password|login)\b/i.test(text);
}

function isPlanOnlyRequest(text) {
  return /\b(only|just|keep only|only keep)\b/i.test(text) &&
    /\b(scenario|case|check|valid|invalid|empty|blank|login|password)\b/i.test(text);
}

function isPlanAddRequest(text) {
  return /\b(add|include|also|create|new)\b/i.test(text) &&
    /\b(scenario|case|check|valid|invalid|empty|blank|locked|login|user)\b/i.test(text);
}

function isPlanRefinementRequest(text) {
  return isPlanRemoveRequest(text) || isPlanOnlyRequest(text) || isPlanAddRequest(text);
}

function requestedScenarioDescriptors(text) {
  const lower = String(text || '').toLowerCase();
  const descriptors = [];
  const add = (d) => {
    if (!descriptors.some(x => x.id === d.id)) descriptors.push(d);
  };

  [...lower.matchAll(/\b([a-z]+(?:_[a-z0-9]+)+)\b/g)].forEach(m => {
    const id = m[1];
    add({ id, name: titleCase(id), aliases: [id, id.replace(/_/g, ' ')], description: titleCase(id) });
  });
  if (/\bempty\b|\bblank\b|\bempty fields\b/.test(lower)) {
    add({
      id: 'empty_fields',
      name: 'Empty Fields',
      aliases: ['empty_fields', 'empty fields', 'empty', 'blank'],
      description: 'Submit login form without filling any fields and verify the error message appears.',
      steps: [
        { action: 'navigate', value: '/testapp' },
        { action: 'click', selector: '#login-btn' },
        { action: 'expect', selector: '#error' },
      ],
    });
  }
  if (/\binvalid\b|\bwrong password\b|\binvalid password\b/.test(lower)) {
    add({
      id: 'invalid_password',
      name: 'Invalid Password',
      aliases: ['invalid_password', 'invalid password', 'wrong password', 'invalid'],
      description: 'Login with an invalid password and verify the error message appears.',
    });
  }
  if (/\bvalid\b/.test(lower) && !/\binvalid\b/.test(lower)) {
    add({
      id: 'valid_login',
      name: 'Valid Login',
      aliases: ['valid_login', 'valid login', 'valid'],
      description: 'Login with valid credentials and verify the dashboard opens.',
    });
  }
  if (/\blocked\b|\block(ed)? out\b/.test(lower)) {
    add({
      id: 'locked_out_user',
      name: 'Locked Out User',
      aliases: ['locked_out_user', 'locked out user', 'locked user', 'locked'],
      description: 'Try to sign in as a locked out user and verify access is blocked with a clear error.',
    });
  }
  return descriptors;
}

function scenarioMatchesDescriptor(scenario, descriptor) {
  const id = String(scenario?.id || '').toLowerCase();
  const name = String(scenario?.name || '').toLowerCase();
  const desc = String(scenario?.description || '').toLowerCase();
  const text = `${id} ${name} ${desc}`;
  if (!descriptor) return false;
  if (id === descriptor.id) return true;
  if (descriptor.id === 'valid_login') {
    return (/\bvalid\b/.test(text) || id === 'valid_login') && !/\binvalid\b/.test(text);
  }
  return (descriptor.aliases || []).some(alias => {
    const a = String(alias || '').toLowerCase();
    return a.includes('_') ? id === a : text.includes(a);
  });
}

function getPlanScenarios(plan) {
  return (plan?.layers || []).flatMap(layer => (layer.scenarios || []).map(s => ({ ...s, layerType: layer.type, runner: layer.runner })));
}

function findDocumentedScenario(docs, descriptor, preferredModule = null) {
  const candidates = [];
  for (const doc of docs) {
    for (const scenario of parseScenariosFromDoc(doc)) {
      if (preferredModule && scenario.module !== preferredModule) continue;
      if (scenarioMatchesDescriptor(scenario, descriptor)) candidates.push(scenario);
    }
  }
  return candidates.length === 1 ? candidates[0] : null;
}

function inferPlanModule(plan, fallback = 'login') {
  const first = getPlanScenarios(plan)[0];
  return first?.module || fallback;
}

function createTemporaryScenario(descriptor, moduleId = 'login') {
  return {
    id: descriptor.id || slugify(descriptor.name),
    name: descriptor.name || titleCase(descriptor.id),
    module: moduleId,
    description: descriptor.description || `Temporary scenario for ${descriptor.name || descriptor.id}.`,
    temporary: true,
    source: 'temporary',
    steps: descriptor.steps || null,
  };
}

function normalizePlan(plan) {
  const layers = (plan.layers || []).filter(l => (l.scenarios || []).length);
  return {
    ...plan,
    layers,
    recommended_order: (plan.recommended_order || []).filter(t => layers.some(l => l.type === t)).length
      ? (plan.recommended_order || []).filter(t => layers.some(l => l.type === t))
      : layers.map(l => l.type),
    ui_only: layers.length ? layers.every(l => l.runner === 'ui') : !!plan.ui_only,
  };
}

function addScenarioToPlan(plan, scenario, layerType = 'UI', runner = 'ui') {
  const key = scenarioKeyId(layerType, scenario);
  const exists = getPlanScenarios(plan).some(s => scenarioKeyId(s.layerType, s) === key);
  if (exists) return { plan, changed: false };

  const layers = [...(plan.layers || [])];
  let index = layers.findIndex(l => l.type === layerType && (l.runner || runner) === runner);
  if (index === -1) {
    layers.push({ type: layerType, reason: 'User-added scenario.', runner, scenarios: [], depends_on: null });
    index = layers.length - 1;
  }
  layers[index] = { ...layers[index], scenarios: [...(layers[index].scenarios || []), scenario] };
  const recommended = plan.recommended_order?.includes(layerType) ? plan.recommended_order : [...(plan.recommended_order || []), layerType];
  return { plan: normalizePlan({ ...plan, layers, recommended_order: recommended }), changed: true };
}

function removeScenarioFromPlan(plan, matcher) {
  const removed = [];
  const layers = (plan.layers || []).map(layer => {
    const kept = [];
    for (const scenario of layer.scenarios || []) {
      if (matcher(scenario, layer)) removed.push({ ...scenario, layer: layer.type });
      else kept.push(scenario);
    }
    return { ...layer, scenarios: kept };
  });
  return { plan: normalizePlan({ ...plan, layers }), removed, changed: removed.length > 0 };
}

function applyOnlyScenarioScope(plan, text, docs = []) {
  const descriptors = requestedScenarioDescriptors(text);
  if (!descriptors.length || !plan?.layers?.length) return { plan, added: [], removed: [], changed: false };

  const moduleId = inferPlanModule(plan);
  const removed = [];
  const keptKeys = new Set();
  const layers = (plan.layers || []).map(layer => {
    const kept = [];
    for (const scenario of layer.scenarios || []) {
      const keep = descriptors.some(d => scenarioMatchesDescriptor(scenario, d));
      if (keep) {
        kept.push(scenario);
        keptKeys.add(scenario.id);
      } else {
        removed.push({ ...scenario, layer: layer.type });
      }
    }
    return { ...layer, scenarios: kept };
  });

  let scoped = normalizePlan({ ...plan, layers });
  const added = [];
  descriptors.forEach(d => {
    if (getPlanScenarios(scoped).some(s => scenarioMatchesDescriptor(s, d))) return;
    const documented = findDocumentedScenario(docs, d, moduleId);
    const scenario = documented || createTemporaryScenario(d, moduleId);
    const res = addScenarioToPlan(scoped, scenario, 'UI', 'ui');
    scoped = res.plan;
    if (res.changed) added.push(scenario);
  });

  return { plan: scoped, added, removed, changed: added.length > 0 || removed.length > 0 };
}

function refineCurrentPlan(plan, text) {
  if (!plan?.layers?.length) return { plan, removed: [], added: [], changed: false };

  const lower = String(text || '').toLowerCase();
  const removeLayerTypes = [];
  if (/\b(api|contract)\b/.test(lower) && /\b(layer|check|test|scenario|api)\b/.test(lower)) removeLayerTypes.push('API');
  if (/\b(data validation|data layer|data check)\b/.test(lower)) removeLayerTypes.push('DATA_VALIDATION');
  if (/\b(performance|perf)\b/.test(lower)) removeLayerTypes.push('PERFORMANCE');
  if (/\b(ui|browser)\b/.test(lower) && /\b(layer|check|test)\b/.test(lower)) removeLayerTypes.push('UI');

  const descriptors = requestedScenarioDescriptors(text);

  const removed = [];
  const refinedLayers = [];

  for (const layer of plan.layers) {
    if (removeLayerTypes.includes(layer.type)) {
      removed.push(...(layer.scenarios || []).map(s => ({ ...s, layer: layer.type })));
      continue;
    }

    const keptScenarios = (layer.scenarios || []).filter(s => {
      if (!descriptors.length) return true;
      const shouldRemove = descriptors.some(d => scenarioMatchesDescriptor(s, d));
      if (shouldRemove) removed.push({ ...s, layer: layer.type });
      return !shouldRemove;
    });

    if (keptScenarios.length) refinedLayers.push({ ...layer, scenarios: keptScenarios });
  }

  if (!removed.length) return { plan, removed, changed: false };

  const refinedPlan = {
    ...plan,
    layers: refinedLayers,
    recommended_order: (plan.recommended_order || []).filter(t => refinedLayers.some(l => l.type === t)),
  };
  if (!refinedPlan.recommended_order.length) refinedPlan.recommended_order = refinedLayers.map(l => l.type);
  refinedPlan.ui_only = refinedLayers.length ? refinedLayers.every(l => l.runner === 'ui') : plan.ui_only;

  return { plan: refinedPlan, removed, added: [], changed: true };
}

function speakPlanRefined(refinement) {
  const removedNames = (refinement.removed || []).map(s => s.name || s.id).filter(Boolean);
  const addedNames = (refinement.added || []).map(s => s.name || s.id).filter(Boolean);
  const parts = [];
  if (removedNames.length) parts.push(`removed **${removedNames.length === 1 ? removedNames[0] : `${removedNames.length} scenarios`}**`);
  if (addedNames.length) parts.push(`added **${addedNames.length === 1 ? addedNames[0] : `${addedNames.length} scenarios`}**`);
  const temp = (refinement.added || []).some(s => s.temporary) ? ' New scenarios are temporary until they pass and you choose to save them.' : '';
  return `Updated the plan and ${parts.join(' and ') || 'kept the requested scenarios'}. Review the planning workspace, then run the remaining checks when ready.${temp}`;
}

export { 
  buildPlanInput,
  speakExploreDecision,
  enforcePlanScope,
  titleCase,
  slugify,
  scenarioKeyId,
  isPlanRemoveRequest,
  isPlanOnlyRequest,
  isPlanAddRequest,
  isPlanRefinementRequest,
  requestedScenarioDescriptors,
  scenarioMatchesDescriptor,
  getPlanScenarios,
  findDocumentedScenario,
  inferPlanModule,
  createTemporaryScenario,
  normalizePlan,
  addScenarioToPlan,
  removeScenarioFromPlan,
  applyOnlyScenarioScope,
  refineCurrentPlan,
  speakPlanRefined,
};
