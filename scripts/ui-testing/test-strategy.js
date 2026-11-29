const LAYERS = Object.freeze({
  UI: { runner: 'ui', label: 'UI testing', runnableInTestDesign: true },
  API: { runner: 'api', label: 'API testing', runnableInTestDesign: false },
  DATA_VALIDATION: { runner: 'data', label: 'Data validation', runnableInTestDesign: false },
  PERFORMANCE: { runner: 'perf', label: 'Performance testing', runnableInTestDesign: false },
});

const API_SIGNAL = /\b(?:api|rest|graphql|endpoint|http request|backend service|server-side|server side|database|concurren(?:t|cy)|simultaneous|race condition)\b|\/api\//i;
const DATA_SOURCE_SIGNAL = /\b(?:persist(?:s|ed|ence)?|stored|database|api response|backend data|server data|transformed data)\b/i;
const DATA_VIEW_SIGNAL = /\b(?:display(?:s|ed|ing)?|render(?:s|ed|ing)?|table|list|grid|record|row|count|total)\b/i;
const PERFORMANCE_TARGET = /(?:\b(?:under|within|less than|at most|no more than|<=|≤|p\d{2}\s*(?:under|below|<=|≤))\s*\d+(?:\.\d+)?\s*(?:ms|milliseconds?|seconds?|s)\b|\b\d+(?:\.\d+)?\s*(?:ms|milliseconds?|seconds?|s)\s*(?:or less|maximum|target|sla|slo)\b|\b\d[\d,]*\s*(?:concurrent\s+users?|users?\s+at\s+once|requests?\s+per\s+second|rps|records?|items?)\b|\b(?:sla|slo)\b[^.\n]{0,60}\d)/i;

export function isMeasurablePerformanceTarget(value) {
  return PERFORMANCE_TARGET.test(String(value || ''));
}

export function emptyTestStrategy() {
  return {
    status: 'unavailable',
    recommendations: [],
    recommendedLayers: [],
    selectedLayers: ['UI'],
    acceptedLayers: ['UI'],
    overrides: { added: [], removed: [] },
    performanceTarget: null,
    updatedAt: null,
  };
}

function uniqueEvidence(items) {
  return [...new Map(items.filter(item => item?.id).map(item => [String(item.id), item])).values()];
}

function recommendation(type, evidence, evidenceTier, reason, prerequisites = []) {
  const layer = LAYERS[type];
  return {
    type,
    label: layer.label,
    runner: layer.runner,
    reason,
    evidenceTier,
    confidence: ['observed_browser', 'qa_confirmed'].includes(evidenceTier) ? 'high' : 'medium',
    evidenceIds: evidence.map(item => String(item.id)),
    prerequisites,
    availableInIntake: layer.runnableInTestDesign,
  };
}

export function buildDeterministicTestStrategy({ facts = [], browserEvidence = [], selectedLayers, performanceTarget = null, performanceDecision = null } = {}) {
  const requirements = uniqueEvidence(facts.filter(fact => fact.kind === 'requirement'));
  const sources = uniqueEvidence(facts);
  const network = uniqueEvidence(browserEvidence.filter(item =>
    item.kind === 'network_request' && item.sameOrigin === true && ['xhr', 'fetch'].includes(item.resourceType),
  ));
  const visibleData = uniqueEvidence(browserEvidence.filter(item =>
    item.kind === 'element' && /\b(?:table|list|grid|row|record|count|total)\b/i.test(item.text || ''),
  ));
  const recommendations = [];

  const uiEvidence = uniqueEvidence([
    ...browserEvidence.filter(item => item.kind === 'route' || item.kind === 'element'),
    ...sources.filter(item => /\b(?:page|screen|form|button|field|menu|interface|ui)\b/i.test(item.text || '')),
  ]).slice(0, 6);
  if (uiEvidence.length) {
    const observed = uiEvidence.some(item => String(item.id).startsWith('browser:'));
    recommendations.push(recommendation(
      'UI', uiEvidence, observed ? 'observed_browser' : 'explicit_requirement',
      observed ? 'The documented feature route and its controls are observable in the application.' : 'The requirements describe user-visible application behavior.',
    ));
  }

  const apiFacts = requirements.filter(item => API_SIGNAL.test(item.text || ''));
  if (network.length || apiFacts.length) {
    const observed = network.length > 0;
    const evidence = observed ? network : apiFacts;
    recommendations.push(recommendation(
      'API', evidence.slice(0, 6), observed ? 'observed_browser' : 'explicit_requirement',
      observed
        ? 'A same-origin fetch/XHR endpoint was observed while loading the documented feature route.'
        : 'The requirements explicitly describe an API, endpoint, server-side operation, or database interaction.',
      ['A feature-specific API test plan is not part of the current Test Design certification flow.'],
    ));
  }

  const explicitDataFacts = requirements.filter(item => DATA_SOURCE_SIGNAL.test(item.text || '')
    && DATA_VIEW_SIGNAL.test(item.text || ''));
  if (explicitDataFacts.length || (network.length && visibleData.length)) {
    const evidence = explicitDataFacts.length
      ? explicitDataFacts
      : [...network.slice(0, 3), ...visibleData.slice(0, 3)];
    const observed = !explicitDataFacts.length;
    recommendations.push(recommendation(
      'DATA_VALIDATION', evidence,
      observed ? 'observed_browser' : 'explicit_requirement',
      observed
        ? 'The feature route makes a same-origin data request and renders structured records or counts.'
        : 'The requirements describe backend data being persisted or transformed into displayed records.',
      ['A feature-specific data validation plan is not part of the current Test Design certification flow.'],
    ));
  }

  const performanceFacts = requirements.filter(item => PERFORMANCE_TARGET.test(item.text || ''));
  const qaPerformanceFacts = facts.filter(item => item.kind === 'qa_confirmation' && item.performanceTarget === true);
  const target = performanceTarget || performanceFacts.map(item => item.text).join(' ');
  if (performanceFacts.length || (performanceTarget && performanceDecision === 'included')) {
    const targetEvidence = performanceFacts.length ? performanceFacts : qaPerformanceFacts;
    if (targetEvidence.length) {
    recommendations.push(recommendation(
      'PERFORMANCE', targetEvidence.slice(0, 6), performanceFacts.length ? 'explicit_requirement' : 'qa_confirmed',
      performanceFacts.length
        ? 'The requirements state a measurable response-time, load, scale, or throughput expectation.'
        : 'QA supplied a measurable response-time or load target for this feature.',
      ['A performance runner is not part of the current Test Design certification flow.'],
    ));
    }
  }

  const recommendedLayers = recommendations.map(item => item.type);
  const defaults = selectedLayers === undefined
    ? [...recommendedLayers]
    : [...new Set(selectedLayers.map(value => String(value).toUpperCase()).filter(type => LAYERS[type]))];
  const accepted = defaults;
  return {
    status: recommendations.length ? 'ready' : 'unavailable',
    recommendations,
    recommendedLayers,
    selectedLayers: defaults,
    acceptedLayers: accepted,
    overrides: {
      added: accepted.filter(type => !recommendedLayers.includes(type)),
      removed: recommendedLayers.filter(type => !accepted.includes(type)),
    },
    performanceTarget: target || null,
    performanceDecision: performanceDecision || null,
    updatedAt: null,
    needsPerformanceDecision: !performanceFacts.length && !performanceTarget && !performanceDecision,
  };
}

export function normalizeTestStrategy(value, { allowedEvidenceIds = [] } = {}) {
  const allowed = new Set(allowedEvidenceIds.map(String));
  const raw = Array.isArray(value?.recommendations) ? value.recommendations : [];
  const recommendations = [];
  const seen = new Set();
  for (const item of raw) {
    const type = String(item?.type || '').toUpperCase();
    if (!LAYERS[type] || seen.has(type)) continue;
    const evidenceIds = [...new Set((Array.isArray(item.evidenceIds) ? item.evidenceIds : []).map(String))]
      .filter(id => allowed.has(id));
    if (!evidenceIds.length) continue;
    const reason = String(item.reason || '').trim().slice(0, 240);
    if (!reason) continue;
    seen.add(type);
    recommendations.push({
      type,
      label: LAYERS[type].label,
      runner: LAYERS[type].runner,
      reason,
      evidenceTier: ['observed_browser', 'explicit_requirement', 'qa_confirmed', 'inferred'].includes(item.evidenceTier)
        ? item.evidenceTier
        : 'explicit_requirement',
      confidence: ['high', 'medium', 'low'].includes(item.confidence) ? item.confidence : 'medium',
      evidenceIds,
      prerequisites: (Array.isArray(item.prerequisites) ? item.prerequisites : [])
        .map(entry => String(entry).trim().slice(0, 120)).filter(Boolean).slice(0, 4),
      availableInIntake: LAYERS[type].runnableInTestDesign,
    });
  }

  const recommendedLayers = recommendations.map(item => item.type);
  const selectedLayers = [...new Set((Array.isArray(value?.selectedLayers)
    ? value.selectedLayers
    : (recommendedLayers.length ? recommendedLayers : ['UI']))
    .map(item => String(item).toUpperCase()).filter(type => LAYERS[type]))];
  const acceptedLayers = [...new Set((Array.isArray(value?.acceptedLayers) ? value.acceptedLayers : selectedLayers)
    .map(item => String(item).toUpperCase()).filter(type => LAYERS[type]))];
  return {
    status: recommendations.length ? 'ready' : 'unavailable',
    recommendations,
    recommendedLayers,
    selectedLayers,
    acceptedLayers,
    overrides: {
      added: acceptedLayers.filter(type => !recommendedLayers.includes(type)),
      removed: recommendedLayers.filter(type => !acceptedLayers.includes(type)),
    },
    performanceTarget: String(value?.performanceTarget || '').trim() || null,
    performanceDecision: ['included', 'skipped'].includes(value?.performanceDecision) ? value.performanceDecision : null,
    needsPerformanceDecision: value?.needsPerformanceDecision === true,
    updatedAt: value?.updatedAt || null,
  };
}

export function testStrategyLayerTypes() {
  return Object.keys(LAYERS);
}
