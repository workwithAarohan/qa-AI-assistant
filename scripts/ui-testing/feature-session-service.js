import crypto from 'crypto';
import { generate as llm } from '../llm.js';
import { readArtifactText } from './artifact-service.js';
import { gatherApplicationKnowledge } from './knowledge-context.js';
import {
  ANALYSIS_SCHEMA_VERSION,
  buildSourceAnalysis,
  sourceSummaryForPrompt,
} from './artifact-analysis.js';
import { createCaseModificationService, looksLikeCaseModification } from './case-modification-service.js';
import {
  emptyRequirementIntelligence,
  normalizeRequirementIntelligence,
  requirementIntelligenceForPrompt,
  requirementIntelligenceHasContent,
} from './requirement-intelligence.js';
import {
  emptySemanticCoverage,
  normalizeCaseCoverage,
  normalizeSemanticCoverage,
} from './semantic-coverage.js';
import {
  createTestDesignReviewService,
  emptyTestDesignReview,
} from './test-design-review.js';
import { buildDeterministicTestStrategy, isMeasurablePerformanceTarget, normalizeTestStrategy, testStrategyLayerTypes } from './test-strategy.js';

const MAX_CONTEXT_CHARS = 80_000;
const MAX_MODEL_JSON_CHARS = 200_000;
const PRIORITIES = ['critical', 'high', 'medium', 'low'];
const GAP_CLASSIFICATIONS = new Set([
  'expected_outcome',
  'business_rule',
  'validation_rule',
  'precondition',
  'test_data',
  'scope',
  'other',
]);
const GAP_CLASSIFICATION_ALIASES = new Map([
  ['expected_behavior', 'expected_outcome'],
  ['expected_result', 'expected_outcome'],
  ['outcome', 'expected_outcome'],
  ['requirement', 'business_rule'],
  ['ambiguity', 'business_rule'],
  ['business_requirement', 'business_rule'],
  ['validation', 'validation_rule'],
  ['setup', 'precondition'],
  ['state', 'precondition'],
  ['data', 'test_data'],
  ['fixture', 'test_data'],
  ['test_fixture', 'test_data'],
]);
const GAP_LIMITS = {
  question: 24,
  impact: 32,
  details: 120,
  optionLabel: 12,
  optionResolution: 32,
};
const PLACEHOLDER_IDS = new Set(['stable_snake_case_id', 'stable_snake_case_id_1', 'scenario_id']);

function isolateSourceUrls(text) {
  return String(text || '').replace(/https?:\/\/[^\s`]+/gi, value => {
    try {
      const parsed = new URL(value);
      return `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
    } catch {
      return value;
    }
  });
}

function extractJson(text) {
  const cleaned = String(text || '').replace(/```json|```/g, '').trim();
  if (!cleaned) throw new Error('The model returned an empty response.');
  if (cleaned.length > MAX_MODEL_JSON_CHARS) throw new Error('The model response exceeded the structured-output limit.');
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('The model did not return structured JSON.');
  return JSON.parse(match[0]);
}

function safeId(value, fallback) {
  return String(value || fallback).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || fallback;
}

function wordCount(value) {
  return String(value || '').trim().split(/\s+/).filter(Boolean).length;
}

function requireWordLimit(value, limit, label) {
  if (wordCount(value) > limit) throw new Error(`${label} must use at most ${limit} words.`);
}

function normalizeGapClassification(value) {
  const classification = safeId(value, 'other');
  if (GAP_CLASSIFICATIONS.has(classification)) return classification;
  return GAP_CLASSIFICATION_ALIASES.get(classification) || 'other';
}

function concise(value, maxLength = 180) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function sentence(value) {
  const text = concise(value, 260).replace(/[.!?]+$/, '');
  return text ? `${text}.` : '';
}

function naturalList(values) {
  const items = values.map(value => String(value || '').trim()).filter(Boolean);
  if (items.length < 2) return items[0] || '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
}

function requirementGroupsFromAnalysis(analysis) {
  return functionalRequirementGroups(analysis);
}

function requirementGuardrail(group) {
  const title = String(group.title || '').toLowerCase();
  if (/required/.test(title)) return 'empty';
  if (/format|invalid/.test(title)) return 'invalid';
  if (/existing/.test(title)) return 'existing-member';
  if (/duplicate/.test(title)) return 'duplicate';
  return null;
}

function featureUnderstanding(owner, analysis) {
  const feature = concise(owner.featureTarget?.name || owner.title || 'This feature', 80)
    .replace(/[.!?]+$/, '');
  let behavior = concise(owner.goal || '', 150)
    .replace(/^(?:test|verify|validate|ensure|confirm|check)\s+/i, '')
    .replace(/[.!?]+$/, '');
  const groups = requirementGroupsFromAnalysis(analysis || {});
  if (!groups.length) {
    if (!behavior) return `${feature} provides the user behavior defined in the supplied requirements.`;
    return `${feature} enables users to ${behavior.charAt(0).toLowerCase()}${behavior.slice(1)}.`;
  }

  const openGroup = groups.find(group => /^open\b/i.test(group.title));
  const primaryGroup = groups.find(group => /\b(?:send|create|add|submit|save)\b.*\b(?:valid|success)/i.test(group.title))
    || groups.find(group => /\b(?:send|create|add|submit|save)\b/i.test(group.title))
    || groups.reduce((best, group) => group.facts.length > (best?.facts.length || 0) ? group : best, null);
  const facts = groups.flatMap(group => group.facts).map(fact => String(fact.text || ''));
  const roleFact = facts.find(fact => /available role choices/i.test(fact));
  const roles = roleFact?.match(/^(.+?)\s+are available role choices/i)?.[1]
    ?.replace(/,?\s+and\s+/i, ', ')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean) || [];
  const pendingFact = facts.find(fact => /\bPending status\b/i.test(fact));
  const firstActions = [];
  if (openGroup) firstActions.push(`open ${openGroup.title.replace(/^open\s+/i, '').toLowerCase()}`);
  if (primaryGroup) {
    const emailFact = primaryGroup.facts.map(fact => String(fact.text || ''))
      .find(text => /email/i.test(text));
    firstActions.push(emailFact ? 'invite members by work email' : primaryGroup.title.toLowerCase());
  }
  if (roles.length) firstActions.push(`assign ${naturalList(roles)} roles`);
  if (pendingFact) firstActions.push('track invitations with Pending status');
  const guardrails = groups.map(requirementGuardrail).filter(Boolean);
  if (guardrails.length) {
    firstActions.push(`reject ${naturalList([...new Set(guardrails)])} submissions`);
  }
  const actor = /invitation/i.test(feature) ? 'workspace admins' : 'users';
  return sentence(`${feature} lets ${actor} ${naturalList([...new Set(firstActions)])}`);
}

function sourceRequirementCount(source) {
  const groups = new Set();
  for (const fact of source.facts || []) {
    if (fact.kind !== 'requirement') continue;
    const match = String(fact.section || '').match(/(?:^| > )(R\d+)\s*-\s*[^>]+$/i);
    if (match) groups.add(match[1].toUpperCase());
  }
  return groups.size || (source.acceptanceCriteria || []).length;
}

function sourceReadingSummary(analysis) {
  const requirementSources = (analysis.sourceSummaries || []).filter(source => sourceRequirementCount(source));
  const dataSources = (analysis.sourceSummaries || []).filter(source => source.kind === 'csv' && Number(source.rowCount));
  const requirementCount = requirementSources.reduce((total, source) => total + sourceRequirementCount(source), 0);
  const rowCount = dataSources.reduce((total, source) => total + (Number(source.rowCount) || 0), 0);
  const columns = [...new Set(dataSources.flatMap(source => source.columns || []))];
  const rowFacts = dataSources.flatMap(source => source.facts || []).filter(fact => fact.kind === 'test_data');
  const values = rowFacts.flatMap(fact => Object.values(fact.row || {})).map(value => String(value || '').toLowerCase());
  const patterns = [];
  if (values.some(value => /valid/.test(value))) patterns.push('valid invitations');
  if (values.some(value => /empty/.test(value))) patterns.push('empty emails');
  if (values.some(value => /invalid/.test(value))) patterns.push('invalid formats');
  if (values.some(value => /existing/.test(value))) patterns.push('existing members');
  const roles = ['Viewer', 'Editor', 'Admin'].filter(role => values.some(value => value === role.toLowerCase()));
  if (roles.length) patterns.push(`${naturalList(roles)} roles`);

  const clauses = [];
  if (requirementCount) clauses.push(`${requirementCount} acceptance ${requirementCount === 1 ? 'criterion' : 'criteria'} from your requirements`);
  if (rowCount) {
    clauses.push(`${rowCount} test-data ${rowCount === 1 ? 'row' : 'rows'}${columns.length ? ` across ${columns.length} columns` : ''}${patterns.length ? ` covering ${naturalList(patterns)}` : ''}`);
  }
  if (analysis.knowledgeSources?.length) {
    clauses.push(`${analysis.knowledgeSources.length} relevant section${analysis.knowledgeSources.length === 1 ? '' : 's'} from the application knowledge base`);
  }
  if (!clauses.length) return 'I read the behavior and expected outcomes you provided in the conversation.';
  return sentence(`I read ${naturalList(clauses)}`);
}

function clarificationSummary(analysis) {
  const gaps = (analysis.gaps || []).filter(gap => gap.blocking && !gap.selectedOptionId);
  if (!gaps.length) return '';
  const scopeChoices = gaps.filter(gap => gap.id === 'performance_scope_target').length;
  const requirementCount = gaps.length - scopeChoices;
  const parts = [];
  if (requirementCount) parts.push(`${requirementCount} requirement ${requirementCount === 1 ? 'decision' : 'decisions'}`);
  if (scopeChoices) parts.push('a performance scope choice');
  return `Before I generate the cases, I need ${naturalList(parts)} from you.`;
}

function normalizeFeatureSummary(value) {
  const text = concise(value, 220);
  if (!text || /\b(?:AEGIS|session|test design|test cases?|create a test)\b/i.test(text)) return null;
  const sentences = text.match(/[^.!?]+[.!?]?/g)?.map(item => item.trim()).filter(Boolean) || [];
  if (sentences.length !== 1 || wordCount(sentences[0]) > 45) return null;
  return sentences[0];
}

function sourceLabelsForEvidence(evidenceIds, sourceSummaries) {
  const labels = new Set();
  for (const evidenceId of evidenceIds || []) {
    const source = sourceSummaries.find(summary =>
      summary.artifactId
        ? evidenceId.startsWith(`${summary.artifactId}:`)
        : evidenceId.startsWith('description:')
    );
    labels.add(source?.name || 'QA description');
  }
  return [...labels];
}

function buildUnderstandingSummary(owner, analysis) {
  const sourceSummaries = analysis.sourceSummaries || [];
  const bullets = [{
    text: featureUnderstanding(owner, analysis),
    sources: sourceSummaries.map(source => source.name || 'QA description'),
  }];
  for (const source of sourceSummaries) {
    bullets.push({
      text: `${source.name || 'Session description'} supplied ${intakeSourceExtractionLabel(source)}.`,
      sources: [source.name || 'QA description'],
    });
  }
  const firstCoverage = buildCoverageIntent(analysis)[0];
  if (firstCoverage) {
    bullets.push({
      text: firstCoverage.text,
      sources: sourceLabelsForEvidence(firstCoverage.evidenceIds, sourceSummaries),
    });
  }
  const unresolved = (analysis.gaps || []).filter(gap => gap.blocking && !gap.selectedOptionId);
  if (unresolved.length) {
    bullets.push({
      text: `${unresolved.length === 1 ? 'One detail needs' : `${unresolved.length} details need`} QA input before reliable cases can be generated: ${naturalList(unresolved.map(gap => gap.question || gap.statement))}.`,
      sources: sourceLabelsForEvidence(unresolved.flatMap(gap => gap.evidenceIds || []), sourceSummaries),
    });
  }
  return bullets.slice(0, 6).map(bullet => ({
    ...bullet,
    sources: [...new Set((bullet.sources || []).filter(Boolean))],
  }));
}

function intakeSourceExtractionLabel(source) {
  if (source.kind === 'csv') return `${Number(source.rowCount) || 0} complete test-data rows`;
  const requirements = sourceRequirementCount(source);
  if (requirements) return `${requirements} requirement${requirements === 1 ? '' : 's'} and supporting structure`;
  if (source.fields?.length) return `${source.fields.length} structured fields`;
  return 'structured context and supporting details';
}

function buildCoverageIntent(analysis) {
  const groups = functionalRequirementGroups(analysis);
  const actionForGroup = group => {
    const title = String(group.title || '').trim();
    if (/^open\b/i.test(title)) return sentence(title);
    const required = title.match(/^(.+?)\s+is required$/i);
    if (required) return sentence(`Submit an empty ${required[1]}`);
    const format = title.match(/^(.+?)\s+format$/i);
    if (format) return sentence(`Submit an invalid ${format[1]}`);
    if (/existing.*protection/i.test(title)) return 'Submit an existing-member email.';
    if (/^send\b/i.test(title)) return sentence(title);
    if (/prevent duplicate/i.test(title)) return 'Repeat a pending invitation.';
    if (/message replacement/i.test(title)) return 'Replace previous feedback with the next submission result.';
    return sentence(`Test ${title.toLowerCase()}`);
  };
  const intent = groups.map(group => ({
    text: actionForGroup(group),
    evidenceIds: [...group.evidenceIds],
  }));
  const requirementFacts = (analysis.facts || []).filter(fact => fact.kind === 'requirement');
  for (const fact of requirementFacts) {
    if (intent.length >= 7) break;
    if (intent.some(item => item.evidenceIds.includes(fact.id))) continue;
    intent.push({
      text: sentence(`Test ${fact.text.replace(/[.!?]+$/, '').replace(/^(?:the|a|an)\s+/i, '')}`),
      evidenceIds: [fact.id],
    });
  }
  for (const source of analysis.sourceSummaries || []) {
    for (const rowFact of source.facts?.filter(fact => fact.kind === 'test_data') || []) {
      if (intent.length >= 7) break;
      const caseName = rowFact.row?.case || 'the supplied test data';
      const expected = rowFact.row?.expected_message || rowFact.row?.expected_status || 'the documented result';
      intent.push({
        text: concise(`Submit ${String(caseName).replace(/_/g, ' ')} data and confirm ${expected}.`, 180),
        evidenceIds: [rowFact.id],
      });
    }
  }
  return intent;
}

function sourceBackedGoal(repository, appId, owner) {
  if (String(owner.goal || '').trim().length >= 12) return null;
  if (!repository.listArtifacts(appId, owner.id).some(artifact => artifact.extractionStatus === 'ready')) return null;
  const sourceAnalysis = buildSourceAnalysis(repository, appId, owner);
  if (!sourceAnalysis.facts.some(fact => fact.kind === 'requirement')) return null;
  const feature = owner.featureTarget?.name || owner.title || 'the supplied feature';
  return `Verify the documented requirements and observable outcomes for ${feature}.`;
}

function friendlyAnalysisFailure(error) {
  const technicalError = String(error?.message || error || 'Unknown analysis error.');
  if (/empty response|structured json|json/i.test(technicalError)) {
    return {
      message: 'I understood the supplied context, but I could not produce a reliable structured analysis. Your sources are still available, so you can retry.',
      technicalError,
    };
  }
  if (/unknown evidence|source evidence|conflict/i.test(technicalError)) {
    return {
      message: 'I understood the supplied context, but part of the generated analysis was not supported by the available evidence. Nothing was added; retry to regenerate it safely.',
      technicalError,
    };
  }
  return {
    message: 'I understood the supplied context, but I could not safely complete the requirement analysis. Your extracted sources remain available for another attempt.',
    technicalError,
  };
}

function similarity(left, right) {
  const a = meaningfulTokens(left);
  const b = meaningfulTokens(right);
  if (!a.size || !b.size) return 0;
  const overlap = [...a].filter(token => b.has(token)).length;
  return overlap / Math.max(a.size, b.size);
}

function normalizeEvidenceIds(values, availableEvidenceIds, label) {
  const evidenceIds = [...new Set((Array.isArray(values) ? values : []).map(String).filter(Boolean))];
  if (availableEvidenceIds.size && !evidenceIds.length) throw new Error(`${label} must reference source evidence.`);
  const unknown = evidenceIds.filter(id => !availableEvidenceIds.has(id));
  if (unknown.length) throw new Error(`${label} references unknown evidence: ${unknown.join(', ')}.`);
  return evidenceIds;
}

function normalizeCases(cases, availableEvidenceIds = new Set()) {
  if (!Array.isArray(cases) || !cases.length) throw new Error('At least one test case is required.');
  const ids = new Set();
  const normalizedCases = [];
  for (const [index, testCase] of cases.slice(0, 20).entries()) {
    const title = String(testCase.title || '').trim();
    const objective = String(testCase.objective || '').trim();
    const expectedResults = Array.isArray(testCase.expectedResults)
      ? testCase.expectedResults.map(String).map(value => value.trim()).filter(Boolean)
      : [];
    const priority = String(testCase.priority || '').toLowerCase();
    if (!title || !objective || !expectedResults.length) {
      throw new Error(`Test case ${index + 1} requires a title, objective, and observable expected result.`);
    }
    if (!PRIORITIES.includes(priority)) {
      throw new Error(`Test case ${index + 1} has invalid risk "${testCase.priority || ''}".`);
    }
    if (PLACEHOLDER_IDS.has(safeId(testCase.id))) {
      throw new Error(`Test case ${index + 1} returned a schema placeholder instead of a real definition.`);
    }
    if (normalizedCases.some(existing =>
      similarity(`${existing.title} ${existing.objective}`, `${title} ${objective}`) >= 0.85
    )) continue;

    let id = safeId(title, `scenario_${index + 1}`);
    const base = id;
    let suffix = 2;
    while (ids.has(id)) id = `${base}_${suffix++}`;
    ids.add(id);
    normalizedCases.push({
      id,
      title,
      objective,
      preconditions: Array.isArray(testCase.preconditions) ? testCase.preconditions.map(String).map(value => value.trim()).filter(Boolean) : [],
      expectedResults,
      dependencies: Array.isArray(testCase.dependencies) ? testCase.dependencies.map(String).filter(Boolean) : [],
      priority,
      evidenceIds: normalizeEvidenceIds(testCase.evidenceIds, availableEvidenceIds, `Test case ${index + 1}`),
      selected: true,
    });
  }
  if (!normalizedCases.length) throw new Error('No unique grounded test cases were returned.');
  return normalizedCases;
}

function normalizeEditedCases(cases, existingCases) {
  if (!Array.isArray(cases) || !cases.length) throw new Error('At least one test case is required.');
  const existingById = new Map(existingCases.map(testCase => [String(testCase.id), testCase]));
  const seen = new Set();
  return cases.map((testCase, index) => {
    const id = String(testCase.id || '');
    const existing = existingById.get(id);
    const title = String(testCase.title || '').trim();
    const objective = String(testCase.objective || '').trim();
    const expectedResults = Array.isArray(testCase.expectedResults)
      ? testCase.expectedResults.map(String).map(value => value.trim()).filter(Boolean)
      : [];
    const priority = String(testCase.priority || '').toLowerCase();
    if (!existing || seen.has(id)) throw new Error(`Test case ${index + 1} is stale or duplicated.`);
    if (!title || !objective || !expectedResults.length) {
      throw new Error(`Test case ${index + 1} requires a title, description, and observable expected result.`);
    }
    if (!PRIORITIES.includes(priority)) throw new Error(`Test case ${index + 1} has invalid risk "${testCase.priority || ''}".`);
    seen.add(id);
    return {
      ...existing,
      title,
      objective,
      expectedResults,
      priority,
      selected: testCase.selected !== false,
    };
  });
}

function tokenize(value) {
  return new Set(String(value || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []);
}

function overlapScore(left, right) {
  const a = tokenize(left);
  const b = tokenize(right);
  if (!a.size || !b.size) return 0;
  return [...a].filter(token => b.has(token)).length / Math.min(a.size, b.size);
}

function bindTestDataRows(testCase, sourceSummaries) {
  const candidates = sourceSummaries.flatMap(summary =>
    (summary.sampleRows || []).map((row, index) => ({
      row,
      evidenceId: summary.facts?.find(fact => fact.kind === 'test_data' && fact.row === row)?.id
        || `${summary.artifactId || 'description'}:row:${index + 1}`,
    }))
  );
  const target = `${testCase.title} ${testCase.objective} ${(testCase.expectedResults || []).join(' ')}`;
  const ranked = candidates
    .map(candidate => ({
      ...candidate,
      score: overlapScore(target, Object.values(candidate.row).join(' ')),
    }))
    .filter(candidate => candidate.score >= 0.12)
    .sort((left, right) => right.score - left.score);
  if (!ranked.length) return [];
  const best = ranked[0].score;
  return ranked.filter(candidate => candidate.score >= Math.max(0.2, best - 0.08)).slice(0, 3)
    .map(candidate => ({ evidenceId: candidate.evidenceId, row: candidate.row }));
}

function contractRoute(testCase, reconnaissance) {
  const available = (reconnaissance.routes || [])
    .filter(candidate => candidate.ok)
    .map(candidate => candidate.requestedUrl)
    .filter(Boolean);
  const browserEvidenceRoute = (testCase.browserEvidenceIds || [])
    .map(evidenceId => (reconnaissance.browserEvidence || []).find(evidence => evidence.id === evidenceId)?.route)
    .find(Boolean);
  const requested = testCase.route || browserEvidenceRoute || available[0] || null;
  if (!requested || !available.length) return null;
  let resolved;
  try {
    resolved = new URL(requested, available[0]).href;
  } catch {
    throw new Error(`Test case "${testCase.title}" has an invalid route.`);
  }
  if (!available.includes(resolved)) {
    throw new Error(`Test case "${testCase.title}" references an uninspected route: ${requested}.`);
  }
  return resolved;
}

function buildContracts(cases, analysis, reconnaissance) {
  const browserEvidenceIds = new Set((reconnaissance.browserEvidence || []).map(evidence => evidence.id));
  return cases.map(testCase => {
    const route = contractRoute(testCase, reconnaissance);
    const requestedBrowserEvidence = (testCase.browserEvidenceIds || [])
      .filter(evidenceId => {
        if (!browserEvidenceIds.has(evidenceId)) return false;
        const evidence = reconnaissance.browserEvidence.find(candidate => candidate.id === evidenceId);
        return !evidence?.route || evidence.route === route;
      });
    const routeEvidence = reconnaissance.browserEvidence
      ?.find(evidence => evidence.kind === 'route' && evidence.route === route)?.id;
    const boundRows = bindTestDataRows(testCase, analysis.sourceSummaries || []);
    return {
      ...testCase,
      layer: 'UI',
      route,
      requirementEvidenceIds: testCase.requirementEvidenceIds?.length
        ? testCase.requirementEvidenceIds
        : testCase.evidenceIds || [],
      browserEvidenceIds: requestedBrowserEvidence.length
        ? requestedBrowserEvidence
        : routeEvidence ? [routeEvidence] : [],
      expectedOutcomes: (testCase.expectedResults || []).map(description => ({
        description,
        evidenceIds: testCase.evidenceIds || [],
      })),
      testDataRows: testCase.testDataRows?.length ? testCase.testDataRows : boundRows,
      stateEffects: Array.isArray(testCase.stateEffects) ? testCase.stateEffects : [],
      feasibility: reconnaissance.status === 'ready'
        ? 'ready'
        : reconnaissance.status === 'documents_only' ? 'needs_context' : 'blocked',
    };
  });
}

function normalizeGapOptions(options, gapIndex) {
  const normalized = (Array.isArray(options) ? options : []).slice(0, 4).map((option, optionIndex) => {
    const label = String(option.label || '').trim();
    const resolution = String(option.resolution || option.value || '').trim();
    requireWordLimit(label, GAP_LIMITS.optionLabel, `Gap ${gapIndex + 1} option label`);
    requireWordLimit(resolution, GAP_LIMITS.optionResolution, `Gap ${gapIndex + 1} option resolution`);
    return {
      id: safeId(option.id || option.label, `option_${gapIndex + 1}_${optionIndex + 1}`),
      label,
      resolution,
    };
  }).filter(option => option.label && option.resolution);
  const unique = new Map(normalized.map(option => [option.id, option]));
  if (unique.size < 2) {
    return [
      {
        id: `gap_${gapIndex + 1}_documented_only`,
        label: 'Use documented behavior only',
        resolution: 'Test only behavior explicitly stated in the cited sources and leave the uncertain detail unasserted.',
      },
      {
        id: `gap_${gapIndex + 1}_exclude_behavior`,
        label: 'Exclude this uncertain behavior',
        resolution: 'Do not include this unresolved behavior in the current test coverage.',
      },
    ];
  }
  return [...unique.values()];
}

function normalizeGaps(parsed, availableEvidenceIds = new Set(), conflictEvidenceIds = new Set(), maxGaps = Infinity) {
  const supplied = Array.isArray(parsed.gaps) ? parsed.gaps : [];
  const legacyQuestions = Array.isArray(parsed.clarificationQuestions) ? parsed.clarificationQuestions : [];
  const candidates = supplied.length ? supplied : legacyQuestions.map((question, index) => ({
    id: `clarification_${index + 1}`,
    statement: question,
    impact: 'The expected behavior is not explicit enough to create a reliable test case.',
    classification: 'other',
    blocking: true,
    options: [
      {
        id: 'exclude',
        label: 'Exclude this behavior',
        resolution: 'Exclude this uncertain behavior from the current test design.',
      },
      {
        id: 'documented_only',
        label: 'Use documented behavior only',
        resolution: 'Cover only the behavior explicitly stated in the supplied sources.',
      },
    ],
  }));
  const ids = new Set();
  const limited = Number.isFinite(maxGaps) ? candidates.slice(0, maxGaps) : candidates;
  return limited.map((gap, index) => {
    const question = String(gap.question || gap.statement || '').trim();
    const id = safeId(gap.id || question, `gap_${index + 1}`);
    const impact = String(gap.impact || '').trim();
    const details = String(gap.details || '').trim();
    const classification = normalizeGapClassification(gap.classification);
    if (!question || !impact) throw new Error(`Gap ${index + 1} requires a question and impact.`);
    requireWordLimit(question, GAP_LIMITS.question, `Gap ${index + 1} question`);
    requireWordLimit(impact, GAP_LIMITS.impact, `Gap ${index + 1} impact`);
    requireWordLimit(details, GAP_LIMITS.details, `Gap ${index + 1} details`);
    if (ids.has(id)) throw new Error(`Gap IDs must be unique; "${id}" was repeated.`);
    ids.add(id);
    const evidenceIds = normalizeEvidenceIds(gap.evidenceIds, availableEvidenceIds, `Gap ${index + 1}`);
    if (/\b(?:conflict|contradict|inconsisten)\w*/i.test(`${question} ${impact} ${details}`)
      && !evidenceIds.some(evidenceId => conflictEvidenceIds.has(evidenceId))) {
      throw new Error(`Gap ${index + 1} claims a source conflict that deterministic extraction did not find.`);
    }
    return {
      id,
      question,
      statement: question,
      impact,
      details,
      classification,
      blocking: gap.blocking !== false,
      evidenceIds,
      options: normalizeGapOptions(gap.options, index),
      selectedOptionId: null,
    };
  });
}

function riskCounts(cases) {
  return Object.fromEntries(PRIORITIES.map(priority => [
    priority,
    cases.filter(testCase => testCase.priority === priority).length,
  ]));
}

function functionalRequirementGroups(analysis) {
  const groups = new Map();
  for (const fact of analysis.facts || []) {
    if (fact.kind !== 'requirement') continue;
    const section = String(fact.section || '');
    const match = section.match(/(?:^| > )(R\d+)\s*-\s*([^>]+)$/i);
    if (!match) continue;
    const key = match[1].toUpperCase();
    if (!groups.has(key)) {
      groups.set(key, {
        id: key,
        title: match[2].trim(),
        facts: [],
        evidenceIds: [],
      });
    }
    const group = groups.get(key);
    group.facts.push(fact);
    group.evidenceIds.push(fact.id);
  }
  return [...groups.values()].sort((left, right) =>
    Number(left.id.slice(1)) - Number(right.id.slice(1))
  );
}

function validateFunctionalRequirementCoverage(cases, groups) {
  if (!groups.length) return cases;
  const missing = groups.filter(group => !cases.some(testCase =>
    (testCase.evidenceIds || []).some(evidenceId => group.evidenceIds.includes(evidenceId))
  ));
  if (cases.length < groups.length || missing.length) {
    const missingLabels = missing.map(group => `${group.id} ${group.title}`).join(', ');
    throw new Error(
      `The proposal must include at least ${groups.length} cases and cover every documented functional requirement group.${missingLabels ? ` Missing: ${missingLabels}.` : ''}`,
    );
  }
  return cases;
}

function requirementRisk(group) {
  if (group.id === 'R5') return 'critical';
  if (new Set(['R2', 'R3', 'R4', 'R6']).has(group.id)) return 'high';
  return 'medium';
}

function deterministicRequirementCases(groups, analysis) {
  const route = analysis.sourceSummaries
    ?.flatMap(summary => summary.routes || [])
    .find(Boolean) || null;
  return groups.map(group => {
    const title = group.title;
    return {
      id: safeId(title, group.id.toLowerCase()),
      title,
      objective: `Verify ${title.toLowerCase()} follows the documented behavior.`,
      route,
      preconditions: [],
      expectedResults: group.facts.map(fact => fact.text),
      dependencies: [],
      priority: requirementRisk(group),
      evidenceIds: [...group.evidenceIds],
      browserEvidenceIds: [],
      stateEffects: [],
      selected: true,
    };
  });
}

function compactStructuredAnalysis(analysis, includeCases = false, cases = []) {
  return {
    schemaVersion: analysis.schemaVersion || ANALYSIS_SCHEMA_VERSION,
    analysisId: analysis.id,
    sourceSummaries: analysis.sourceSummaries,
    facts: analysis.facts || [],
    conflicts: analysis.conflicts || [],
    gaps: analysis.gaps,
    requirementIntelligence: analysis.requirementIntelligence || emptyRequirementIntelligence(),
    semanticCoverage: analysis.semanticCoverage || emptySemanticCoverage(),
    testDesignReview: analysis.testDesignReview || emptyTestDesignReview(),
    riskCounts: analysis.riskCounts,
    proposalStatus: analysis.proposalStatus,
    cases: includeCases ? cases.map(testCase => ({
      id: testCase.id,
      title: testCase.title,
      priority: testCase.priority,
      evidenceIds: testCase.evidenceIds || [],
    })) : [],
  };
}

function analysisStatus(status) {
  if (status === 'ready') return 'ready';
  if (status === 'awaiting_gap_resolution') return 'needs_clarification';
  if (status === 'analyzing' || status === 'generating_cases') return 'analyzing';
  return status === 'failed' ? 'failed' : 'not_started';
}

function needsSessionContext(session) {
  return session.title.trim().length < 4
    || /^untitled\b/i.test(session.title)
    || session.goal.trim().length < 12;
}

function looksLikeRequirementContext(text) {
  return /\b(?:must|shall|should|required|expected|acceptance|business rule|validation rule|cannot|can not|user can|outcome)\b/i.test(String(text || ''));
}

function meaningfulTokens(value) {
  return new Set(String(value || '').toLowerCase().match(/[a-z0-9]{4,}/g) || []);
}

function isGroundedInMessage(value, message, minimumMatches = 1) {
  const valueTokens = meaningfulTokens(value);
  const messageTokens = meaningfulTokens(message);
  if (!valueTokens.size) return false;
  let matches = 0;
  for (const token of valueTokens) if (messageTokens.has(token)) matches += 1;
  return matches >= Math.min(minimumMatches, valueTokens.size);
}

async function generatedJson(generate, prompt, validate) {
  let lastError = null;
  let currentPrompt = prompt;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await generate(currentPrompt, { maxAttempts: 2 });
      const parsed = extractJson(result?.response?.text?.());
      return validate(parsed);
    } catch (error) {
      lastError = error;
      currentPrompt = `${prompt}

CORRECTION REQUIRED
The previous response failed validation: ${error.message}
Use only evidence IDs explicitly listed in this prompt. Do not copy illustrative or invented IDs.
Return only corrected JSON matching the requested schema.`;
    }
  }
  throw new Error(lastError?.message || 'The model did not return usable structured content.');
}

function sessionContext(repository, appId, session) {
  const sources = repository.listArtifacts(appId, session.id)
    .filter(artifact => artifact.extractionStatus === 'ready')
    .map(artifact => `## Source: ${artifact.name}\n${isolateSourceUrls(readArtifactText(repository, appId, artifact))}`);
  const conversation = session.conversation
    .filter(message => message.kind === 'text' || !message.kind)
    .slice(-20)
    .map(message => `${message.role === 'user' ? 'QA' : 'Assistant'}: ${message.text}`)
    .join('\n');
  const knowledge = (session.analysis?.knowledgeSources || [])
    .map(source => `## Application knowledge: ${source.name} / ${source.heading}\n${source.excerpt}`);
  return `${sources.join('\n\n')}\n\n${knowledge.join('\n\n')}\n\n## Session conversation\n${conversation}`.slice(0, MAX_CONTEXT_CHARS);
}

export function createFeatureSessionService({
  repository,
  generate = llm,
  reviewGenerate = null,
  generateStream = null,
  prepareIntakePlans = null,
  certificationService = null,
  reconnaissanceService = null,
  preflightService = null,
  getApplication = null,
  onIntakeApproved = async () => {},
  onActivity = () => {},
} = {}) {
  const caseModificationService = createCaseModificationService({ repository, generate });
  const testDesignReviewService = createTestDesignReviewService({ generate: reviewGenerate });

  function emitIntakeActivity(appId, intakeId, phase, label, details = {}) {
    onActivity({
      appId,
      intakeId,
      phase,
      label,
      message: label,
      persistent: false,
      ...details,
    });
  }

  function getContext(appId, sessionId) {
    const session = repository.getSession(appId, sessionId);
    return session ? sessionContext(repository, appId, session) : '';
  }

  function getIntakeContext(appId, intakeId) {
    const intake = repository.getIntake(appId, intakeId);
    return intake ? sessionContext(repository, appId, intake) : '';
  }

  function storeAnalysis(appId, ownerId, analysis, changes = {}, kind = 'session') {
    if (kind === 'intake') {
      return repository.updateIntake(appId, ownerId, {
        analysis,
        activeQuestionGapId: analysis.gaps.find(gap => gap.blocking && !gap.selectedOptionId)?.id || null,
        ...changes,
      });
    }
    return repository.updateSession(appId, ownerId, {
      analysis,
      analysisStatus: analysisStatus(analysis.status),
      clarificationQuestions: analysis.gaps
        .filter(gap => gap.blocking && !gap.selectedOptionId)
        .map(gap => gap.question || gap.statement),
      ...changes,
    });
  }

  function appendSourceSummaryMessage(appId, owner, analysis) {
    const currentIntake = repository.getIntake(appId, owner.id);
    const existing = (currentIntake?.conversation || [])
      .find(message => message.kind === 'source_summary' && message.structured?.analysisId === analysis.id);
    if (existing) return repository.getIntake(appId, owner.id);
    const documentsOnly = currentIntake?.reconnaissance?.status === 'documents_only';
    const understood = analysis.featureSummary || featureUnderstanding(owner, analysis);
    const read = sourceReadingSummary(analysis);
    const needs = clarificationSummary(analysis);
    const browserNote = documentsOnly ? 'Browser context is unavailable, so I used the documents only.' : '';
    const testStrategy = currentIntake?.testStrategy || analysis.testStrategy;
    const recommendedLayers = (testStrategy?.recommendations || []).map(item => item.label || item.type);
    const strategyLine = recommendedLayers.length
      ? `Based on the available evidence, ${recommendedLayers.join(' and ')} ${recommendedLayers.length === 1 ? 'looks' : 'look'} relevant; only browser/UI cases can run in this Test Design today.`
      : 'This Test Design can execute browser/UI cases today, but the supplied evidence does not support an additional testing-layer recommendation.';
    const knowledgeNote = analysis.knowledgeWarning
      ? 'I could not load the application knowledge base, so I continued with the supplied sources and browser evidence.'
      : '';
    const text = [understood, [read, browserNote, knowledgeNote].filter(Boolean).join(' '), strategyLine, needs].filter(Boolean).join('\n\n');
    return repository.addIntakeConversation(appId, owner.id, 'agent', {
      kind: 'source_summary',
      text,
      structured: {
        analysisId: analysis.id,
        understood,
        read,
        needs,
        found: analysis.sourceSummaries.map(source => ({
          name: source.name || 'Session description',
          extracted: intakeSourceExtractionLabel(source),
          requirementCount: sourceRequirementCount(source),
          rowCount: Number(source.rowCount) || 0,
          columns: Array.isArray(source.columns) ? source.columns : [],
        })),
        gaps: (analysis.gaps || []).filter(gap => gap.blocking && !gap.selectedOptionId).map(gap => ({
          id: gap.id,
          question: gap.question || gap.statement,
          evidenceIds: gap.evidenceIds || [],
        })),
        coverageIntent: buildCoverageIntent(analysis),
        summaryBullets: buildUnderstandingSummary(owner, analysis),
        sourceSummaries: analysis.sourceSummaries,
        knowledgeSources: analysis.knowledgeSources || [],
        knowledgeWarning: analysis.knowledgeWarning || null,
        evidenceCount: analysis.facts.length,
        conflictCount: analysis.conflicts.length,
        requirementIntelligence: analysis.requirementIntelligence || emptyRequirementIntelligence(),
        browserContextAvailable: currentIntake?.reconnaissance?.status === 'ready',
        browserContextNote: documentsOnly ? 'Browser context unavailable — using documents only' : null,
        testStrategy: currentIntake?.testStrategy || analysis.testStrategy,
      },
    });
  }

  function appendProposalSummaryMessage(appId, ownerId, analysis, cases) {
    const counts = riskCounts(cases);
    const representedRisks = PRIORITIES
      .filter(priority => counts[priority])
      .map(priority => `${counts[priority]} ${priority}`)
      .join(', ');
    const advisoryExclusions = analysis.gaps
      .filter(gap => !gap.blocking && !gap.selectedOptionId)
      .map(gap => gap.question || gap.statement);
    return repository.addIntakeConversation(appId, ownerId, 'agent', {
      kind: 'proposal_summary',
      text: `I prepared ${cases.length} grounded test case${cases.length === 1 ? '' : 's'}${representedRisks ? ` (${representedRisks})` : ''}. They cover the confirmed behavior and use only supplied source and browser evidence.`,
      structured: {
        analysisId: analysis.id,
        riskCounts: counts,
        caseIds: cases.map(testCase => testCase.id),
        caseTitles: cases.map(testCase => testCase.title),
        advisoryExclusions,
        grounded: true,
        waitingForConfirmation: true,
      },
    });
  }

  function appendAnalysisFailureMessage(appId, ownerId, analysis, error) {
    const failure = friendlyAnalysisFailure(error);
    const failedAnalysis = {
      ...analysis,
      status: 'failed',
      analyzedAt: new Date().toISOString(),
      error: failure.message,
      technicalError: failure.technicalError,
    };
    storeAnalysis(appId, ownerId, failedAnalysis, { status: 'failed' }, 'intake');
    return repository.addIntakeConversation(appId, ownerId, 'agent', {
      kind: 'analysis_failure',
      text: failure.message,
      structured: {
        analysisId: failedAnalysis.id,
        retryable: true,
        technicalError: failure.technicalError,
      },
    });
  }

  function appendAnalysisMessage(appId, ownerId, analysis, cases = [], kind = 'session') {
    if (kind === 'intake') {
      const unresolvedGap = analysis.gaps.find(gap => gap.blocking && !gap.selectedOptionId);
      return unresolvedGap
        ? repository.getIntake(appId, ownerId)
        : appendProposalSummaryMessage(appId, ownerId, analysis, cases);
    }
    const sourceCount = analysis.sourceSummaries.length;
    const unresolved = analysis.gaps.filter(gap => gap.blocking && !gap.selectedOptionId).length;
    const text = unresolved
      ? `I read ${sourceCount} source${sourceCount === 1 ? '' : 's'} and found ${unresolved} decision${unresolved === 1 ? '' : 's'} that affect reliable test expectations. I will ask them one at a time, then generate cases from the confirmed behavior.`
      : `I used the confirmed requirements to propose ${cases.length} risk-ranked test case${cases.length === 1 ? '' : 's'}. Review the proposal below and approve it when the coverage is correct.`;
    const message = {
      kind: 'analysis',
      text,
      structured: compactStructuredAnalysis(analysis, cases.length > 0, cases),
    };
    return kind === 'intake'
      ? repository.addIntakeConversation(appId, ownerId, 'agent', message)
      : repository.addConversation(appId, ownerId, 'agent', message);
  }

  async function generateCases(appId, session, analysis, kind = 'session') {
    if (kind === 'intake') {
      if (reconnaissanceService && (!session.reconnaissance
        || !['ready', 'documents_only'].includes(session.reconnaissance.status))) {
        throw new Error('Browser reconnaissance must complete before test cases can be generated.');
      }
      emitIntakeActivity(appId, session.id, 'generating_cases', 'Generating test cases');
    }
    const selectedResolutions = analysis.gaps
      .filter(gap => gap.selectedOptionId)
      .map(gap => {
        const option = gap.options.find(candidate => candidate.id === gap.selectedOptionId);
        return `${gap.question || gap.statement}: ${option?.resolution || option?.label}`;
      });
    const advisoryExclusions = analysis.gaps
      .filter(gap => !gap.blocking && !gap.selectedOptionId)
      .map(gap => gap.question || gap.statement);
    const context = sessionContext(repository, appId, session);
    const sourceEvidenceIds = (analysis.facts || []).map(fact => fact.id);
    const browserEvidenceIds = kind === 'intake'
      ? (session.reconnaissance?.browserEvidence || []).map(evidence => evidence.id)
      : [];
    const browserContextAvailable = kind !== 'intake'
      || session.reconnaissance?.status === 'ready';
    const requirementIntelligence = analysis.requirementIntelligence || emptyRequirementIntelligence();
    const hasRequirementIntelligence = requirementIntelligenceHasContent(requirementIntelligence);
    const coverageEvidenceIds = [...new Set([
      ...sourceEvidenceIds,
      ...browserEvidenceIds,
      ...(analysis.conflicts || []).map(conflict => conflict.id),
    ])];
    const sourceEvidenceExample = sourceEvidenceIds[0] || null;
    const browserEvidenceExample = browserEvidenceIds[0] || null;
    const requirementGroups = functionalRequirementGroups(analysis);
    const requirementCoverage = requirementGroups.map(group =>
      `- ${group.id} ${group.title}: ${group.evidenceIds.join(', ')}`
    ).join('\n');
    const prompt = `You are a senior UI QA analyst. Generate focused test case definitions from confirmed source facts.

Feature goal: ${session.goal}
Feature: ${session.featureTarget?.id || session.featureTarget?.name || 'New feature'}

Structured source summary:
${analysis.sourceSummaries.map(sourceSummaryForPrompt).join('\n\n')}

Relevant application knowledge (supporting context; do not override explicit requirements or QA answers):
${(analysis.knowledgeSources || []).map(source => `- ${source.name} / ${source.heading} [${source.id}]: ${source.excerpt}`).join('\n') || 'No relevant application knowledge was found.'}

Observed application evidence:
${kind === 'intake'
    ? (session.reconnaissance?.browserEvidence || []).map(evidence => `- ${evidence.id}: ${evidence.text}`).join('\n') || 'No browser evidence is available.'
    : 'Canonical sessions retain their existing analysis behavior.'}

Rendered DOM from documented feature routes:
${kind === 'intake'
    ? (session.reconnaissance?.routes || [])
        .filter(route => route.ok && route.domSnapshot)
        .map(route => `--- ${route.requestedUrl} ---\n${route.domSnapshot}`)
        .join('\n\n') || 'Browser context unavailable - use document evidence only.'
    : 'Canonical sessions retain their existing analysis behavior.'}

Allowed source evidence IDs:
${sourceEvidenceIds.map(id => `- ${id}`).join('\n') || '- None'}

Allowed browser evidence IDs:
${browserEvidenceIds.map(id => `- ${id}`).join('\n') || '- None for canonical sessions'}

Selected requirement resolutions:
${selectedResolutions.join('\n') || 'None were required.'}

Requirement intelligence from the existing analysis call:
${requirementIntelligenceForPrompt(requirementIntelligence)}

Do not cover these unresolved advisory topics:
${advisoryExclusions.join('\n') || 'None.'}

Required functional requirement coverage:
${requirementCoverage || 'No numbered functional requirement groups were supplied.'}

Grounded source context:
${context || 'Use only the session title and goal.'}

Rules:
- Do not invent business rules, credentials, messages, selectors, URLs, or acceptance criteria.
- Treat application knowledge as supporting context. If it differs from an explicit requirement or QA answer, preserve the conflict for review instead of silently choosing one.
- Keep every case inside the active application environment.
- Return test definitions, not browser steps.
- Every case must have observable expected results.
- Every generated case belongs to the UI layer. Do not generate API, data-validation, or performance cases; those layers are not runnable in this Test Design flow today.
- Every case must reference one or more valid evidence IDs from the structured source summary.
- For intake cases, reference one or more valid browser evidence IDs when browser context is available.
- Derive feasible actions and visible outcomes from the rendered DOM for the documented feature route.
- When browser context is unavailable, use document evidence only and do not invent browser observations.
- Use the documented target route and bind only relevant supplied test data.
- Assign risk as critical, high, medium, or low.
- Keep at most 12 high-value cases.
- Use requirement intelligence to reason about actors, rule interactions, state transitions, negative paths, data variations, and coverage priorities.
- Preserve unresolved ambiguity and uncertainty. Do not turn an uncertain interpretation into an asserted expected result.
- Treat numbered requirement groups and intelligence items as coverage signals, not a mechanical one-case-per-item checklist.
- Decide which combinations deserve separate cases, which are redundant, and which can be combined while retaining meaningful coverage.
- Produce the smallest strong set of cases that provides meaningful behavioral coverage rather than maximizing case count.
- For each meaningful case-to-intelligence relationship, return a short coverage rationale and one supported coverage type.
- One case may cover several intelligence items. Intelligence may be partially covered or intentionally have no dedicated case.
- Return a semantic coverage judgment for intelligence that is covered, partially covered, not covered, intentionally not covered, ambiguous, conflicting, or lacks sufficient evidence.
- Preserve each intelligence item's interpretation and confidence through its ID. Do not promote inferred or unresolved intelligence into a confirmed requirement.
- Identify substantial case redundancy only when the cases add little distinct behavioral value. Do not remove cases mechanically.
${hasRequirementIntelligence
    ? '- The requirement intelligence is available. Explain coverage through the selected cases and their evidence rather than mechanically expanding every intelligence item.'
    : `- Requirement intelligence is unavailable. Preserve compatibility by representing every numbered requirement group and returning at least ${requirementGroups.length || 1} cases.`}
- Do not return schema placeholder IDs. The server owns final case IDs.
- Do not return overlapping cases that verify the same behavior.

Return only JSON:
{
  "testCases": [{
    "id": "descriptive_case_id",
    "title": "Clear scenario title",
    "objective": "What behavior is verified",
    "route": "/documented-route",
    "preconditions": ["Known setup"],
    "expectedResults": ["Observable expected result"],
    "priority": "critical|high|medium|low",
    "layer": "UI",
    "evidenceIds": ${JSON.stringify(sourceEvidenceExample ? [sourceEvidenceExample] : [])},
    "browserEvidenceIds": ${JSON.stringify(browserContextAvailable && browserEvidenceExample ? [browserEvidenceExample] : [])},
    "stateEffects": ["Creates one pending invitation"],
    "coverage": [{
      "intelligenceIds": ["valid intelligence ID from the requirement intelligence above"],
      "coverageType": "direct|interaction|negative_path|state_transition|data_variation|constraint|validation|risk",
      "rationale": "Short explanation of why this case covers these intelligence signals",
      "evidenceIds": ${JSON.stringify(sourceEvidenceExample ? [sourceEvidenceExample] : [])}
    }]
  }],
  "semanticCoverage": {
    "items": [{
      "intelligenceId": "valid intelligence ID from the requirement intelligence above",
      "coverageStatus": "covered|partially_covered|not_covered|intentionally_not_covered|ambiguous|conflicting|insufficient_evidence",
      "caseIds": ["descriptive_case_id"],
      "rationale": "Short semantic coverage judgment",
      "evidenceIds": ${JSON.stringify(sourceEvidenceExample ? [sourceEvidenceExample] : [])}
    }],
    "redundancy": [{
      "caseIds": ["first_case_id", "second_case_id"],
      "rationale": "Short explanation of the substantial overlap"
    }]
  }
}`;

    let cases;
    let semanticCoverage = emptySemanticCoverage();
    try {
      const generated = await generatedJson(generate, prompt, parsed => {
        const normalized = normalizeCases(
          parsed.testCases,
          new Set((analysis.facts || []).map(fact => fact.id)),
        );
        if (!normalized.length) throw new Error('No complete grounded test cases were returned.');
        const coverageDiagnostics = [];
        const caseIdAliases = new Map();
        const enriched = normalized.map(testCase => {
          const source = parsed.testCases.find(candidate =>
            safeId(candidate.title, '') === testCase.id
          ) || {};
          const normalizedCoverage = normalizeCaseCoverage(source.coverage, {
            requirementIntelligence,
            allowedEvidenceIds: coverageEvidenceIds,
            caseId: testCase.id,
          });
          coverageDiagnostics.push(...normalizedCoverage.diagnostics);
          for (const alias of [source.id, source.title, safeId(source.id, ''), safeId(source.title, '')]) {
            if (alias) caseIdAliases.set(String(alias), testCase.id);
          }
          return {
            ...testCase,
            layer: 'UI',
            route: source.route || null,
            browserEvidenceIds: Array.isArray(source.browserEvidenceIds)
              ? source.browserEvidenceIds.map(String).filter(Boolean)
              : [],
            stateEffects: Array.isArray(source.stateEffects)
              ? source.stateEffects.map(String).filter(Boolean)
              : [],
            coverage: normalizedCoverage.coverage,
          };
        });
        const validatedCases = hasRequirementIntelligence
          ? enriched
          : validateFunctionalRequirementCoverage(enriched, requirementGroups);
        return {
          cases: validatedCases,
          semanticCoverage: normalizeSemanticCoverage(parsed.semanticCoverage, {
            requirementIntelligence,
            cases: validatedCases,
            allowedEvidenceIds: coverageEvidenceIds,
            caseIdAliases,
            relationshipDiagnostics: coverageDiagnostics,
          }),
        };
      });
      cases = generated.cases;
      semanticCoverage = generated.semanticCoverage;
    } catch (error) {
      if (!requirementGroups.length) throw error;
      cases = deterministicRequirementCases(requirementGroups, analysis);
      semanticCoverage = normalizeSemanticCoverage(null, {
        requirementIntelligence,
        cases,
        allowedEvidenceIds: coverageEvidenceIds,
      });
    }
    if (kind === 'intake') cases = buildContracts(cases, analysis, session.reconnaissance || {});
    const reviewEvidence = [
      ...(analysis.facts || []),
      ...(analysis.conflicts || []),
      ...(kind === 'intake' ? session.reconnaissance?.browserEvidence || [] : []),
    ].map(item => ({ id: item.id, text: item.text, kind: item.kind || item.type || 'evidence' }));
    if (kind === 'intake') {
      emitIntakeActivity(appId, session.id, 'reviewing_test_design', 'Reviewing proposed test coverage', {
        suppressSemanticCommentary: true,
      });
    }
    const reviewResult = await testDesignReviewService.review({
      featureSummary: analysis.featureSummary || session.goal,
      requirementIntelligence,
      semanticCoverage,
      cases,
      gaps: analysis.gaps || [],
      evidence: reviewEvidence,
      existingReview: analysis.testDesignReview,
    });
    const testDesignReview = reviewResult.review;
    if (kind === 'intake') {
      emitIntakeActivity(
        appId,
        session.id,
        testDesignReview.status === 'completed' ? 'test_design_review_completed' : 'test_design_review_unavailable',
        testDesignReview.status === 'completed' ? 'Test design review completed' : 'Test design review unavailable',
        { suppressSemanticCommentary: true },
      );
    }
    const readyAnalysis = {
      ...analysis,
      status: 'ready',
      analyzedAt: new Date().toISOString(),
      riskCounts: riskCounts(cases),
      proposedCases: cases,
      semanticCoverage,
      testDesignReview,
      proposalStatus: 'pending',
      approvedAt: null,
      error: null,
    };
    const changes = kind === 'intake'
      ? {
          status: 'waiting_for_confirmation',
          proposedCases: cases,
          contracts: cases,
          selectedCaseIds: cases.map(testCase => testCase.id),
          proposalRevision: (session.proposalRevision || 0) + 1,
          pendingCaseInstruction: null,
          preflight: null,
        }
      : { planId: null };
    let updated = storeAnalysis(appId, session.id, readyAnalysis, changes, kind);
    updated = appendAnalysisMessage(appId, session.id, readyAnalysis, cases, kind);
    return updated;
  }

  function confirmIntakeCases(appId, intakeId, input = {}) {
    let intake = repository.assertIntakeMutable(appId, intakeId);
    if (!['waiting_for_confirmation', 'reviewing_cases'].includes(intake.status)
      || intake.analysis?.status !== 'ready') {
      throw new Error('The current test-case proposal is not waiting for confirmation.');
    }
    if (input.analysisId !== intake.analysis.id
      || Number(input.proposalRevision) !== intake.proposalRevision) {
      throw new Error('The proposed cases changed. Review the latest proposal before continuing.');
    }
    const action = String(input.action || '').trim();
    if (action === 'review') return intake;
    if (action === 'modify') {
      return repository.updateIntake(appId, intakeId, { status: 'reviewing_cases' });
    }
    if (action !== 'approve') throw new Error('Choose Review cases, Approve all, or Modify.');

    const requestedIds = input.caseIds?.length ? input.caseIds : intake.selectedCaseIds;
    const selectedIds = new Set(requestedIds.map(String));
    const selectedCases = intake.proposedCases.filter(testCase => selectedIds.has(testCase.id));
    if (!selectedCases.length) throw new Error('Approve at least one proposed test case.');
    if (selectedCases.length !== selectedIds.size) throw new Error('One or more proposed test cases are stale.');
    const analysis = {
      ...intake.analysis,
      proposalStatus: 'confirmed',
      approvedAt: new Date().toISOString(),
    };
    intake = repository.updateIntake(appId, intakeId, {
      status: 'waiting_for_confirmation',
      analysis,
      selectedCaseIds: selectedCases.map(testCase => testCase.id),
      preflight: null,
      certification: null,
    });
    if (!preflightService) throw new Error('Sandbox validation is unavailable.');
    const prepare = preflightService.prepare || preflightService.start;
    return prepare.call(preflightService, appId, intakeId, {
      analysisId: analysis.id,
      proposalRevision: intake.proposalRevision,
    }, {
      context: sessionContext(repository, appId, intake),
      onPrepared: completed => {
        if (completed.status !== 'preparation_complete'
          || completed.preflight?.status !== 'prepared'
          || completed.analysis?.proposalStatus !== 'confirmed') return;
        return approveIntake(appId, intakeId, {
          analysisId: completed.analysis.id,
          proposalRevision: completed.proposalRevision,
          caseIds: completed.selectedCaseIds,
        }, { context: sessionContext(repository, appId, completed) });
      },
    });
  }

  function approveProposedCases(appId, sessionId, input = {}) {
    const session = repository.getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    const analysis = session.analysis;
    if (analysis?.status !== 'ready' || !analysis.proposedCases?.length) {
      throw new Error('Analyze the current context before approving test cases.');
    }
    if (input.analysisId && input.analysisId !== analysis.id) {
      throw new Error('These proposals are no longer current. Review the latest analysis.');
    }
    const selectedIds = new Set((input.caseIds?.length ? input.caseIds : analysis.proposedCases.map(testCase => testCase.id)).map(String));
    const approvedCases = analysis.proposedCases.filter(testCase => selectedIds.has(testCase.id));
    if (!approvedCases.length) throw new Error('Approve at least one proposed test case.');
    const unknownIds = [...selectedIds].filter(id => !analysis.proposedCases.some(testCase => testCase.id === id));
    if (unknownIds.length) throw new Error(`Unknown proposed test case: ${unknownIds.join(', ')}`);

    const approvedAt = new Date().toISOString();
    const approvedAnalysis = {
      ...analysis,
      proposalStatus: 'approved',
      approvedAt,
    };
    repository.updateSession(appId, sessionId, {
      analysis: approvedAnalysis,
      analysisStatus: 'ready',
      draftCases: approvedCases,
      caseRevision: session.caseRevision + 1,
      planId: null,
    });
    const confirmation = `Approved ${approvedCases.length} proposed test case${approvedCases.length === 1 ? '' : 's'} for form and chat editing.`;
    const updated = repository.addConversation(appId, sessionId, 'agent', {
      kind: 'case_approval',
      text: confirmation,
      structured: {
        analysisId: analysis.id,
        approvedCaseIds: approvedCases.map(testCase => testCase.id),
      },
    });
    return { session: updated, reply: confirmation };
  }

  async function analyzeOwner(appId, owner, kind = 'session') {
    if (kind === 'intake') {
      const inferredGoal = sourceBackedGoal(repository, appId, owner);
      if (inferredGoal) owner = repository.updateIntake(appId, owner.id, { goal: inferredGoal });
    }
    if (owner.title.trim().length < 4 || /^untitled\b/i.test(owner.title)) {
      if (kind === 'intake') return repository.updateIntake(appId, owner.id, { status: 'collecting_context' });
      return repository.updateSession(appId, owner.id, {
        analysisStatus: 'needs_clarification',
        clarificationQuestions: ['Give this test design a meaningful title before analysis.'],
      });
    }
    if (owner.goal.trim().length < 12) {
      if (kind === 'intake') return repository.updateIntake(appId, owner.id, { status: 'collecting_context' });
      return repository.updateSession(appId, owner.id, {
        analysisStatus: 'needs_clarification',
        clarificationQuestions: ['Add a meaningful testing goal describing the user behavior and expected outcome.'],
      });
    }

    if (kind === 'intake') {
      emitIntakeActivity(appId, owner.id, 'reading_files', 'Gathering files and application knowledge');
    }
    const knowledgePromise = Promise.resolve().then(() =>
      gatherApplicationKnowledge(getApplication?.(appId), owner)
    ).catch(error => ({
      sources: [],
      facts: [],
      contentHash: '',
      warning: `Application knowledge could not be loaded: ${error.message}`,
    }));
    const sourceAnalysis = buildSourceAnalysis(repository, appId, owner);
    let reconnaissancePromise = null;
    if (kind === 'intake' && reconnaissanceService) {
      emitIntakeActivity(appId, owner.id, 'inspecting_application', 'Inspecting the application');
      reconnaissancePromise = Promise.resolve().then(() => reconnaissanceService.inspect(appId, {
        schemaVersion: sourceAnalysis.schemaVersion,
        sourceSummaries: sourceAnalysis.sourceSummaries,
        facts: sourceAnalysis.facts,
        conflicts: sourceAnalysis.conflicts,
        inputHash: sourceAnalysis.inputHash,
      })).then(reconnaissance => ({ reconnaissance }))
        .catch(error => ({ error }));
    }
    const knowledgeResult = await knowledgePromise;
    const {
      schemaVersion,
      sourceSummaries,
      conflicts,
    } = sourceAnalysis;
    const knowledgeSources = knowledgeResult.sources || [];
    const facts = [...sourceAnalysis.facts, ...(knowledgeResult.facts || [])];
    const inputHash = crypto.createHash('sha256').update(JSON.stringify({
      sourceHash: sourceAnalysis.inputHash,
      knowledgeHash: knowledgeResult.contentHash || '',
    })).digest('hex');
    const baseAnalysis = {
      schemaVersion,
      id: crypto.randomUUID(),
      status: 'analyzing',
      inputHash,
      analyzedAt: null,
      sourceSummaries,
      knowledgeSources,
      knowledgeWarning: knowledgeResult.warning || null,
      facts,
      conflicts,
      gaps: [],
      requirementIntelligence: emptyRequirementIntelligence(),
      semanticCoverage: emptySemanticCoverage(),
      testDesignReview: emptyTestDesignReview(),
      riskCounts: riskCounts([]),
      proposedCases: [],
      proposalStatus: null,
      approvedAt: null,
      error: null,
    };
    storeAnalysis(appId, owner.id, baseAnalysis, kind === 'intake'
      ? {
          status: 'analyzing',
          reconnaissance: {
            status: 'inspecting',
            inputHash,
            routes: [],
            browserEvidence: [],
            mismatches: [],
            environmentStatus: 'checking',
            browserContextAvailable: false,
            fallbackReason: null,
          },
          contracts: [],
          preflight: null,
          draftGapAnswers: {},
        }
      : {}, kind);
    if (kind === 'intake') {
      emitIntakeActivity(appId, owner.id, 'understanding_requirements', 'Understanding requirements');
    }

    let reconnaissance = null;
    if (kind === 'intake' && reconnaissanceService) {
      const outcome = await reconnaissancePromise;
      if (outcome.error) {
        appendSourceSummaryMessage(appId, owner, baseAnalysis);
        return appendAnalysisFailureMessage(appId, owner.id, baseAnalysis, outcome.error);
      }
      reconnaissance = outcome.reconnaissance;
      if (reconnaissance.status === 'blocked') {
        const failed = {
          ...baseAnalysis,
          status: 'environment_blocked',
          analyzedAt: new Date().toISOString(),
          error: reconnaissance.mismatches[0]?.application
            || 'The application environment does not match the supplied requirements.',
        };
        storeAnalysis(appId, owner.id, failed, {
          status: 'environment_blocked',
          reconnaissance,
          contracts: [],
          preflight: null,
        }, kind);
        appendSourceSummaryMessage(appId, owner, failed);
        return repository.addIntakeConversation(appId, owner.id, 'agent', {
          kind: 'environment_alignment',
          text: `I checked the documented application routes and found ${reconnaissance.mismatches.length} blocking environment mismatch${reconnaissance.mismatches.length === 1 ? '' : 'es'}. Resolve them before I generate executable cases.`,
          structured: { reconnaissance },
        });
      }
      repository.updateIntake(appId, owner.id, { reconnaissance });
    }

    if (kind === 'intake') {
      emitIntakeActivity(appId, owner.id, 'checking_requirements', 'Checking requirement gaps');
    }
    const evidenceExample = facts[0]?.id || null;
    const prompt = `You are a senior QA requirement analyst. Interpret the supplied requirement evidence and identify only ambiguities or missing decisions that could make UI test expectations unreliable.

Feature goal: ${owner.goal}
Feature: ${owner.featureTarget?.id || owner.featureTarget?.name || 'New feature'}

Structured sources:
${sourceSummaries.map(sourceSummaryForPrompt).join('\n\n')}

Relevant application knowledge (supporting context; uploaded requirements and explicit QA answers determine expected behavior):
${knowledgeSources.map(source => `- ${source.name} / ${source.heading} [${source.id}]: ${source.excerpt}`).join('\n') || 'No relevant application knowledge was found.'}

Confirmed evidence IDs:
${facts.map(fact => `- ${fact.id}: ${fact.text}`).join('\n') || 'No explicit facts were extracted.'}

Deterministic source conflicts:
${conflicts.map(conflict => `- ${conflict.id}: ${conflict.text}`).join('\n') || 'None. Do not claim that sources conflict.'}

Observed application:
${reconnaissance
    ? reconnaissance.browserEvidence.slice(0, 120).map(evidence => `- ${evidence.id}: ${evidence.text}`).join('\n')
    : 'Browser reconnaissance is not used for existing canonical sessions.'}

Rules:
- Do not generate test cases.
- Do not invent expected behavior.
- Build a structured requirement understanding from the supplied evidence. Interpret natural language, relationships between rules, meaningful negative paths, important data variations, priorities, ambiguity, uncertainty, and conflicts.
- Distinguish explicit evidence from inferred interpretation and unresolved uncertainty.
- Every requirement-intelligence item must reference one or more evidence IDs listed in this prompt.
- Use "explicit" only for conclusions directly stated or observed, "inferred" for evidence-supported interpretation, and "unresolved" when the evidence does not establish one reliable meaning.
- Do not mechanically create one intelligence item per source fact. Combine related evidence when that better represents the requirement meaning.
- Describe the complete user-facing feature behavior in one conversational sentence of at most 45 words. Do not mention AEGIS, analysis, sessions, or test design.
- A blocking gap prevents reliable expected results.
- An advisory gap may be excluded while confirmed behavior is tested.
- Ask a question only when an explicit source requirement cannot be tested without the answer.
- Do not ask about unspecified presentation or post-action details such as row order, sorting, message placement, or form reset. Exclude those details from coverage instead.
- A gap must clarify an existing source requirement. It must not introduce a new assertion or ask QA to make an unrelated product decision.
- Each gap must offer at least two concrete, mutually distinct resolutions.
- Option labels must describe the actual resolution, not yes/no and not "tell us more".
- Each gap must reference one or more valid evidence IDs.
- Do not claim conflict, contradiction, or inconsistency unless a deterministic conflict ID is supplied above.
- Treat application knowledge as supporting context. If it differs from an explicit uploaded requirement, preserve the disagreement as unresolved and do not use it to invent an expected result.
- Do not choose testing layers. The server derives layer signals from source and browser evidence.
- If a measurable performance target is explicitly stated, preserve the evidence in requirement intelligence. Do not invent a target.
- Keep question to 24 words, impact to 32 words, details to 120 words, option labels to 12 words, and option resolutions to 32 words.
- Return no gaps when the supplied behavior is sufficiently explicit.

Return only JSON:
{
  "featureSummary": "A concise, source-grounded description of what the feature lets the user do",
  "requirementIntelligence": {
    "actors": [{ "id": "actor_id", "statement": "User or actor and their role", "interpretation": "explicit|inferred|unresolved", "confidence": "high|medium|low", "evidenceIds": ${JSON.stringify(evidenceExample ? [evidenceExample] : [])} }],
    "behaviors": [{ "id": "behavior_id", "statement": "User-facing behavior", "interpretation": "explicit|inferred|unresolved", "confidence": "high|medium|low", "evidenceIds": ${JSON.stringify(evidenceExample ? [evidenceExample] : [])} }],
    "businessRules": [],
    "constraints": [],
    "preconditions": [],
    "stateTransitions": [],
    "positivePaths": [],
    "negativePaths": [],
    "validationExpectations": [],
    "dataDimensions": [],
    "coveragePriorities": [{ "id": "priority_id", "statement": "Coverage area", "priority": "critical|high|medium|low", "rationale": "Evidence-supported reason", "interpretation": "inferred", "confidence": "high|medium|low", "evidenceIds": ${JSON.stringify(evidenceExample ? [evidenceExample] : [])} }],
    "dependencies": [],
    "ambiguities": [],
    "uncertainties": [],
    "conflictingRequirements": []
  },
  "gaps": [{
    "id": "stable_gap_id",
    "question": "One direct question about the missing decision",
    "impact": "Why this affects testing",
    "details": "Optional supporting context kept concise",
    "classification": "expected_outcome|business_rule|validation_rule|precondition|test_data|scope|other",
    "blocking": true,
    "evidenceIds": ${JSON.stringify(evidenceExample ? [evidenceExample] : [])},
    "options": [{
      "id": "stable_option_id",
      "label": "Specific resolution",
      "resolution": "Exact behavior to use when generating cases"
    }]
  }]
}`;

    try {
      const sourceEvidenceIds = facts.map(fact => fact.id);
      const browserEvidenceIds = (reconnaissance?.browserEvidence || []).map(evidence => evidence.id);
      const conflictEvidenceIds = conflicts.map(conflict => conflict.id);
      const availableGapEvidenceIds = new Set([...sourceEvidenceIds, ...browserEvidenceIds, ...conflictEvidenceIds]);
      const generatedAnalysis = await generatedJson(generate, prompt, parsed => ({
        gaps: normalizeGaps(
          parsed,
          availableGapEvidenceIds,
          new Set(conflictEvidenceIds),
          kind === 'intake' ? Infinity : 8,
        ),
        featureSummary: normalizeFeatureSummary(parsed.featureSummary),
        requirementIntelligence: normalizeRequirementIntelligence(parsed.requirementIntelligence, {
          sourceEvidenceIds,
          browserEvidenceIds,
          conflictEvidenceIds,
        }),
      }));
      const testStrategy = buildDeterministicTestStrategy({
        facts,
        browserEvidence: reconnaissance?.browserEvidence || [],
      });
      let gaps = generatedAnalysis.gaps;
      if (kind === 'intake' && testStrategy.needsPerformanceDecision && facts.length) {
        const performanceGap = normalizeGaps({
          gaps: [{
            id: 'performance_scope_target',
            question: 'No performance target is stated. Enter a measurable response-time or load target, or skip performance checks.',
            impact: 'Without a target, performance results have no pass threshold; the other confirmed cases can still be generated after this scope choice.',
            details: 'Performance is not recommended without an explicit threshold. This optional scope decision only records a target or excludes performance checks.',
            classification: 'scope',
            blocking: true,
            evidenceIds: (facts.filter(fact => fact.kind === 'requirement').length
              ? facts.filter(fact => fact.kind === 'requirement')
              : facts).slice(0, 3).map(fact => fact.id),
            options: [
              { id: 'performance_skip', label: 'Skip performance checks', resolution: 'Exclude performance testing from this Test Design.' },
              { id: 'performance_include', label: 'Set a measurable target', resolution: 'Provide the response-time or load threshold in the Other answer field.' },
            ],
          }],
        }, availableGapEvidenceIds, new Set(conflictEvidenceIds), Infinity)[0];
        gaps = [...gaps, performanceGap];
      }
      const awaiting = gaps.some(gap => gap.blocking);
      const analysis = {
        ...baseAnalysis,
        featureSummary: generatedAnalysis.featureSummary || featureUnderstanding(owner, baseAnalysis),
        requirementIntelligence: generatedAnalysis.requirementIntelligence,
        testStrategy,
        status: awaiting ? 'awaiting_gap_resolution' : 'awaiting_layer_selection',
        gaps,
        analyzedAt: new Date().toISOString(),
      };
      storeAnalysis(appId, owner.id, analysis, kind === 'intake'
        ? {
            status: awaiting ? 'awaiting_answers' : 'awaiting_layer_selection',
            draftGapAnswers: {},
            testStrategy,
          }
        : {}, kind);
      if (kind === 'intake') appendSourceSummaryMessage(appId, owner, analysis);
      if (awaiting) return appendAnalysisMessage(appId, owner.id, analysis, [], kind);
      if (kind === 'intake') return repository.getIntake(appId, owner.id);
      const currentOwner = repository.getSession(appId, owner.id);
      return await generateCases(appId, currentOwner, analysis, kind);
    } catch (error) {
      if (kind === 'intake') {
        appendSourceSummaryMessage(appId, owner, baseAnalysis);
        return appendAnalysisFailureMessage(appId, owner.id, baseAnalysis, error);
      }
      const failed = {
        ...baseAnalysis,
        status: 'failed',
        analyzedAt: new Date().toISOString(),
        error: error.message,
      };
      return storeAnalysis(appId, owner.id, failed, {}, kind);
    }
  }

  async function analyze(appId, sessionId) {
    const session = repository.getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    return analyzeOwner(appId, session, 'session');
  }

  async function analyzeIntake(appId, intakeId) {
    const intake = repository.assertIntakeMutable(appId, intakeId);
    return analyzeOwner(appId, intake, 'intake');
  }

  async function resolveGap(appId, sessionId, input = {}) {
    const session = repository.getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    const analysis = session.analysis;
    if (!analysis?.id || analysis.id !== input.analysisId) throw new Error('This analysis is no longer current. Analyze the latest context again.');
    const gap = analysis.gaps.find(candidate => candidate.id === input.gapId);
    if (!gap) throw new Error('Requirement gap not found.');
    if (!gap.options.some(option => option.id === input.optionId)) throw new Error('Select one of the provided requirement resolutions.');
    const gaps = analysis.gaps.map(candidate => candidate.id === gap.id
      ? { ...candidate, selectedOptionId: input.optionId }
      : candidate);
    const unresolvedBlocking = gaps.some(candidate => candidate.blocking && !candidate.selectedOptionId);
    const updatedAnalysis = {
      ...analysis,
      gaps,
      status: unresolvedBlocking ? 'awaiting_gap_resolution' : 'generating_cases',
      error: null,
    };
    const updated = storeAnalysis(appId, sessionId, updatedAnalysis);
    if (unresolvedBlocking) return updated;
    try {
      return await generateCases(appId, updated, updatedAnalysis);
    } catch (error) {
      return storeAnalysis(appId, sessionId, {
        ...updatedAnalysis,
        status: 'failed',
        analyzedAt: new Date().toISOString(),
        error: error.message,
      });
    }
  }

  async function resolveIntakeGap(appId, intakeId, input = {}) {
    let intake = repository.assertIntakeMutable(appId, intakeId);
    const analysis = intake.analysis;
    if (intake.status !== 'awaiting_answers' || !analysis?.id || analysis.id !== input.analysisId) {
      throw new Error('This intake question is no longer current.');
    }
    const gap = analysis.gaps.find(candidate => candidate.id === input.gapId);
    if (!gap || gap.id !== intake.activeQuestionGapId) throw new Error('Answer the active requirement question first.');
    if (gap.selectedOptionId) throw new Error('This requirement question has already been answered.');

    let optionId = String(input.optionId || '').trim();
    let options = gap.options;
    if (optionId) {
      if (!options.some(option => option.id === optionId)) throw new Error('Select one of the provided requirement resolutions.');
    } else {
      const customResolution = String(input.customResolution || '').trim().slice(0, 1000);
      if (customResolution.length < 4) throw new Error('Provide a specific custom resolution.');
      optionId = `custom_${crypto.createHash('sha256').update(customResolution).digest('hex').slice(0, 10)}`;
      options = [...options, {
        id: optionId,
        label: 'QA supplied resolution',
        resolution: customResolution,
        custom: true,
      }];
    }

    const selectedOption = options.find(option => option.id === optionId);
    const gaps = analysis.gaps.map(candidate => candidate.id === gap.id
      ? { ...candidate, options, selectedOptionId: optionId }
      : candidate);
    const unresolved = gaps.find(candidate => candidate.blocking && !candidate.selectedOptionId);
    const performanceDecision = applyPerformanceScopeDecision(analysis, gaps, {
      ...intake.draftGapAnswers,
      [gap.id]: selectedOption.custom ? { customResolution: selectedOption.resolution } : { optionId },
    }, intake.testStrategy, intake.reconnaissance?.browserEvidence || []);
    const updatedAnalysis = {
      ...performanceDecision.analysis,
      testStrategy: performanceDecision.testStrategy,
      status: unresolved ? 'awaiting_gap_resolution' : 'awaiting_layer_selection',
      error: null,
    };
    repository.updateIntake(appId, intakeId, {
      analysis: updatedAnalysis,
      testStrategy: performanceDecision.testStrategy,
      status: unresolved ? 'awaiting_answers' : 'awaiting_layer_selection',
      activeQuestionGapId: unresolved?.id || null,
    });
    intake = repository.addIntakeConversation(appId, intakeId, 'user', {
      kind: 'gap_answer',
      text: selectedOption.resolution,
      structured: {
        analysisId: analysis.id,
        gapId: gap.id,
        optionId,
        label: selectedOption.label,
      },
    });
    const remainingCount = gaps.filter(candidate => candidate.blocking && !candidate.selectedOptionId).length;
    const transitionText = unresolved
      ? `I will use "${selectedOption.label}" for this requirement. ${remainingCount} decision${remainingCount === 1 ? '' : 's'} ${remainingCount === 1 ? 'remains' : 'remain'} before I can generate the cases.`
      : `I will use "${selectedOption.label}" for this requirement. The summary is complete; choose the testing layers you want before I generate cases.`;
    intake = repository.addIntakeConversation(appId, intakeId, 'agent', {
      kind: 'gap_transition',
      text: transitionText,
      structured: {
        analysisId: analysis.id,
        gapId: gap.id,
        optionId,
        remainingCount,
      },
    });
    return repository.getIntake(appId, intakeId);
  }

  function normalizeGapDrafts(analysis, input = {}) {
    const supplied = Array.isArray(input.answers)
      ? input.answers
      : Object.entries(input.answers || {}).map(([gapId, answer]) => ({ gapId, ...answer }));
    const blockingIds = new Set((analysis.gaps || []).filter(gap => gap.blocking).map(gap => gap.id));
    const drafts = {};
    for (const answer of supplied) {
      const gapId = String(answer?.gapId || '').trim();
      if (!blockingIds.has(gapId)) throw new Error('A requirement answer references an unknown or advisory question.');
      const gap = analysis.gaps.find(candidate => candidate.id === gapId);
      const optionId = String(answer.optionId || '').trim();
      const customResolution = String(answer.customResolution || '').trim().slice(0, 1000);
      if (optionId && optionId !== 'other') {
        if (!gap.options.some(option => option.id === optionId)) {
          throw new Error(`Select a current option for "${gap.question || gap.statement}".`);
        }
        drafts[gapId] = { optionId };
      } else if (customResolution) {
        if (customResolution.length < 4) {
          throw new Error(`Provide a specific custom answer for "${gap.question || gap.statement}".`);
        }
        drafts[gapId] = { customResolution };
      }
    }
    return drafts;
  }

  function applyPerformanceScopeDecision(analysis, gaps, drafts, currentStrategy, browserEvidence = []) {
    const performanceGap = gaps.find(gap => gap.id === 'performance_scope_target');
    if (!performanceGap || !drafts[performanceGap.id]) {
      return { analysis: { ...analysis, gaps }, testStrategy: currentStrategy };
    }
    const draft = drafts[performanceGap.id];
    if (draft.optionId === 'performance_skip') {
      const selectedLayers = (currentStrategy?.selectedLayers || ['UI']).filter(layer => layer !== 'PERFORMANCE');
      return {
        analysis: { ...analysis, gaps },
        testStrategy: buildDeterministicTestStrategy({
          facts: analysis.facts || [], browserEvidence, selectedLayers, performanceDecision: 'skipped',
        }),
      };
    }
    const target = String(draft.customResolution || '').trim();
    if (draft.optionId === 'performance_include' || !isMeasurablePerformanceTarget(target)) {
      const error = new Error('Enter a measurable response-time, load, scale, or throughput target, or choose Skip performance checks.');
      error.gapId = performanceGap.id;
      throw error;
    }
    const evidenceId = `qa:performance-target:${analysis.id}`;
    const targetEvidence = {
      id: evidenceId,
      kind: 'qa_confirmation',
      performanceTarget: true,
      sourceName: 'QA clarification',
      text: `QA confirmed performance target: ${target}`,
    };
    const facts = [...(analysis.facts || []).filter(fact => fact.id !== evidenceId), targetEvidence];
    const selectedLayers = [...new Set([...(currentStrategy?.selectedLayers || ['UI']), 'PERFORMANCE'])];
    return {
      analysis: { ...analysis, facts, gaps },
      testStrategy: buildDeterministicTestStrategy({
        facts, browserEvidence, selectedLayers, performanceTarget: target, performanceDecision: 'included',
      }),
    };
  }

  function updateIntakeGapDrafts(appId, intakeId, input = {}) {
    const intake = repository.assertIntakeMutable(appId, intakeId);
    if (intake.status !== 'awaiting_answers' || !intake.analysis?.id
      || intake.analysis.id !== input.analysisId) {
      throw new Error('These requirement questions are no longer current.');
    }
    const draftGapAnswers = normalizeGapDrafts(intake.analysis, input);
    const blockingGaps = intake.analysis.gaps.filter(gap => gap.blocking);
    const firstUnanswered = blockingGaps.find(gap => !draftGapAnswers[gap.id]);
    return repository.updateIntake(appId, intakeId, {
      draftGapAnswers,
      activeQuestionGapId: firstUnanswered?.id || blockingGaps[0]?.id || null,
    });
  }

  function updateIntakeTestStrategy(appId, intakeId, input = {}) {
    const intake = repository.assertIntakeMutable(appId, intakeId);
    if (!intake.analysis?.id || intake.analysis.id !== input.analysisId) {
      throw new Error('The test strategy belongs to an outdated analysis. Refresh and try again.');
    }
    const allowed = new Set(testStrategyLayerTypes());
    const selectedLayers = [...new Set((Array.isArray(input.selectedLayers) ? input.selectedLayers : [])
      .map(value => String(value).toUpperCase()))];
    if (selectedLayers.some(type => !allowed.has(type))) {
      throw new Error('Choose a supported testing layer.');
    }
    const priorLayers = intake.testStrategy?.selectedLayers || ['UI'];
    const wasUiSelected = priorLayers.includes('UI');
    const isUiSelected = selectedLayers.includes('UI');
    const currentCaseIds = new Set(intake.selectedCaseIds || []);
    const selectedCaseIds = intake.proposedCases
      .filter(testCase => {
        const layer = testCase.layer || 'UI';
        if (!selectedLayers.includes(layer)) return false;
        return currentCaseIds.has(testCase.id) || (!wasUiSelected && isUiSelected && layer === 'UI');
      })
      .map(testCase => testCase.id);
    const strategy = normalizeTestStrategy({
      ...intake.testStrategy,
      selectedLayers,
      acceptedLayers: selectedLayers,
      updatedAt: new Date().toISOString(),
    }, {
      allowedEvidenceIds: [
        ...(intake.analysis.facts || []),
        ...(intake.analysis.conflicts || []),
        ...(intake.reconnaissance?.browserEvidence || []),
      ].map(item => item.id),
    });
    return repository.updateIntake(appId, intakeId, { testStrategy: strategy, selectedCaseIds });
  }

  async function generateIntakeCases(appId, intakeId, input = {}) {
    let intake = repository.assertIntakeMutable(appId, intakeId);
    if (intake.status !== 'awaiting_layer_selection'
      || !intake.analysis?.id
      || intake.analysis.id !== input.analysisId) {
      throw new Error('The analysis is not waiting for a testing-layer decision. Refresh and try again.');
    }
    intake = updateIntakeTestStrategy(appId, intakeId, input);
    if (!intake.testStrategy.selectedLayers.includes('UI')) {
      throw new Error('UI testing is the only runnable layer today. Select UI testing to generate executable cases.');
    }
    if ((intake.analysis.gaps || []).some(gap => gap.blocking && !gap.selectedOptionId)) {
      throw new Error('Resolve all blocking questions before generating test cases.');
    }
    const analysis = { ...intake.analysis, status: 'generating_cases', error: null };
    intake = repository.updateIntake(appId, intakeId, { status: 'generating_cases', analysis });
    try {
      return await generateCases(appId, intake, analysis, 'intake');
    } catch (error) {
      return appendAnalysisFailureMessage(appId, intakeId, analysis, error);
    }
  }

  async function submitIntakeGapAnswers(appId, intakeId, input = {}) {
    let intake = repository.assertIntakeMutable(appId, intakeId);
    const analysis = intake.analysis;
    if (intake.status !== 'awaiting_answers' || !analysis?.id || analysis.id !== input.analysisId) {
      throw new Error('These requirement questions are no longer current.');
    }
    const drafts = normalizeGapDrafts(analysis, {
      answers: input.answers === undefined ? intake.draftGapAnswers : input.answers,
    });
    const blockingGaps = analysis.gaps.filter(gap => gap.blocking);
    const firstUnanswered = blockingGaps.find(gap => !drafts[gap.id]);
    if (firstUnanswered) {
      repository.updateIntake(appId, intakeId, {
        draftGapAnswers: drafts,
        activeQuestionGapId: firstUnanswered.id,
      });
      const error = new Error(`Answer "${firstUnanswered.question || firstUnanswered.statement}" before submitting.`);
      error.gapId = firstUnanswered.id;
      throw error;
    }

    const resolvedAnswers = new Map();
    const gaps = analysis.gaps.map(gap => {
      if (!gap.blocking) return gap;
      const draft = drafts[gap.id];
      let options = gap.options;
      let optionId = draft.optionId || '';
      if (!optionId) {
        optionId = `custom_${crypto.createHash('sha256').update(draft.customResolution).digest('hex').slice(0, 10)}`;
        options = [...options.filter(option => option.id !== optionId), {
          id: optionId,
          label: 'QA supplied resolution',
          resolution: draft.customResolution,
          custom: true,
        }];
      }
      const selectedOption = options.find(option => option.id === optionId);
      resolvedAnswers.set(gap.id, selectedOption);
      return { ...gap, options, selectedOptionId: optionId };
    });
    const performanceDecision = applyPerformanceScopeDecision(
      analysis,
      gaps,
      drafts,
      intake.testStrategy,
      intake.reconnaissance?.browserEvidence || [],
    );
    const updatedAnalysis = {
      ...performanceDecision.analysis,
      testStrategy: performanceDecision.testStrategy,
      status: 'awaiting_layer_selection',
      error: null,
    };
    const answeredAt = new Date().toISOString();
    const answerMessages = blockingGaps.map(gap => {
      const selectedOption = resolvedAnswers.get(gap.id);
      return {
        id: crypto.randomUUID(),
        role: 'user',
        kind: 'gap_answer',
        text: selectedOption.resolution,
        structured: {
          analysisId: analysis.id,
          gapId: gap.id,
          optionId: selectedOption.id,
          label: selectedOption.label,
        },
        at: answeredAt,
      };
    });
    const performanceScopeAnswered = blockingGaps.some(gap => gap.id === 'performance_scope_target');
    const requirementDecisionCount = blockingGaps.length - Number(performanceScopeAnswered);
    const transitionText = performanceScopeAnswered
      ? `${requirementDecisionCount ? `I applied ${requirementDecisionCount} requirement decision${requirementDecisionCount === 1 ? '' : 's'} and ` : 'I recorded '}the performance scope choice. Choose the testing layers you want before I generate cases.`
      : `I applied ${requirementDecisionCount} requirement decision${requirementDecisionCount === 1 ? '' : 's'}. The summary is complete; choose the testing layers you want before I generate cases.`;
    const transitionMessage = {
      id: crypto.randomUUID(),
      role: 'agent',
      kind: 'gap_transition',
      text: transitionText,
      structured: {
        analysisId: analysis.id,
        answeredGapIds: blockingGaps.map(gap => gap.id),
        remainingCount: 0,
      },
      at: answeredAt,
    };
    intake = repository.updateIntake(appId, intakeId, {
      analysis: updatedAnalysis,
      testStrategy: performanceDecision.testStrategy,
      status: 'awaiting_layer_selection',
      activeQuestionGapId: null,
      draftGapAnswers: {},
      conversation: [...intake.conversation, ...answerMessages, transitionMessage].slice(-100),
    });
    return intake;
  }

  function updateIntakeCases(appId, intakeId, input = {}) {
    const intake = repository.assertIntakeMutable(appId, intakeId);
    if (!['waiting_for_confirmation', 'reviewing_cases', 'preflight_blocked', 'certification_blocked'].includes(intake.status) || intake.analysis?.status !== 'ready') {
      throw new Error('Proposed cases are not ready for editing.');
    }
    if (input.analysisId !== intake.analysis.id || Number(input.proposalRevision) !== intake.proposalRevision) {
      throw new Error('The proposed cases changed. Review the latest revision.');
    }
    const normalized = normalizeEditedCases(input.cases, intake.proposedCases);
    const contracts = buildContracts(normalized, intake.analysis, intake.reconnaissance);
    const proposalRevision = intake.proposalRevision + 1;
    const analysis = {
      ...intake.analysis,
      proposedCases: normalized,
      riskCounts: riskCounts(normalized),
      proposalStatus: 'pending',
      approvedAt: null,
    };
    const updated = repository.updateIntake(appId, intakeId, {
      status: 'waiting_for_confirmation',
      analysis,
      proposedCases: contracts,
      contracts,
      selectedCaseIds: contracts.filter(testCase => testCase.selected).map(testCase => testCase.id),
      proposalRevision,
      preflight: null,
      certification: null,
    });
    appendProposalSummaryMessage(appId, intakeId, analysis, contracts);
    return repository.getIntake(appId, intakeId);
  }

  async function collectSessionContext(appId, session, text) {
    const features = repository.getLibrary(appId).features || [];
    const prompt = `Extract only Test Design context explicitly stated by the QA. Return JSON only.

Current session:
${JSON.stringify({
  title: session.title,
  goal: session.goal,
  featureTarget: session.featureTarget,
})}

Known application features:
${JSON.stringify(features.map(feature => ({ id: feature.id, name: feature.name })))}

Latest QA message:
${text}

Rules:
- Do not invent expected behavior, business rules, or outcomes.
- Include only fields supported by the QA message.
- title is a concise name for the change being tested.
- goal must preserve the stated behavior and observable outcome.
- Use featureId only when the QA clearly refers to a known feature.
- Otherwise use featureName for a new feature.

Return only:
{"contextPatch":{"title":"optional","goal":"optional","featureId":"optional","featureName":"optional"}}`;
    let patch = null;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await generate(attempt ? `${prompt}\nThe previous response was invalid. Return one valid JSON object.` : prompt, { maxAttempts: 1 });
        const parsed = extractJson(result?.response?.text?.());
        const candidate = parsed.contextPatch && typeof parsed.contextPatch === 'object' ? parsed.contextPatch : null;
        if (!candidate || !Object.values(candidate).some(value => String(value || '').trim())) throw new Error('No explicit context fields were returned.');
        patch = {};
        const title = String(candidate.title || '').trim();
        const goal = String(candidate.goal || '').trim();
        const featureId = String(candidate.featureId || '').trim();
        const featureName = String(candidate.featureName || '').trim();
        if (title.length >= 4 && !/^untitled\b/i.test(title) && isGroundedInMessage(title, text)) patch.title = title.slice(0, 100);
        if (goal.length >= 12 && isGroundedInMessage(goal, text, 2)) patch.goal = goal.slice(0, 2000);
        const knownFeature = features.find(feature => feature.id === featureId);
        if (knownFeature && (isGroundedInMessage(knownFeature.id, text) || isGroundedInMessage(knownFeature.name, text))) patch.featureId = featureId;
        else if (featureName.length >= 2 && isGroundedInMessage(featureName, text)) patch.featureName = featureName.slice(0, 80);
        if (!Object.keys(patch).length) throw new Error('No valid explicit context fields were returned.');
        break;
      } catch (error) {
        lastError = error;
      }
    }

    if (!patch) {
      const question = session.title.trim().length < 4 || /^untitled\b/i.test(session.title)
        ? 'What feature or product change are you testing?'
        : 'What user behavior and observable outcome should QA verify?';
      const updated = repository.addConversation(appId, session.id, 'agent', question);
      return { session: updated, reply: question, contextPatch: null, fallback: lastError?.message || null };
    }

    let updated = repository.updateSession(appId, session.id, patch);
    const applied = [];
    if (patch.title) applied.push(`named this design "${patch.title}"`);
    if (patch.goal) applied.push('saved the testing goal');
    if (patch.featureId) applied.push(`linked it to ${features.find(feature => feature.id === patch.featureId)?.name || patch.featureId}`);
    if (patch.featureName) applied.push(`set ${patch.featureName} as a new feature`);
    const nextQuestion = updated.title.trim().length < 4 || /^untitled\b/i.test(updated.title)
      ? ' What feature or product change are you testing?'
      : updated.goal.trim().length < 12
        ? ' What user behavior and observable outcome should QA verify?'
        : ' Attach requirements or test data when available, then analyze the context.';
    const reply = `I ${applied.join(' and ')}.${nextQuestion}`;
    updated = repository.addConversation(appId, session.id, 'agent', {
      kind: 'context_update',
      text: reply,
      structured: { contextPatch: patch },
    });
    return { session: updated, reply, contextPatch: patch };
  }

  async function chatIntake(appId, intakeId, text, options = {}) {
    let intake = repository.assertIntakeMutable(appId, intakeId);
    if (intake.status === 'preparing_plan') {
      throw new Error('Wait for the approved browser plan to finish preparing.');
    }
    if (intake.status === 'awaiting_answers') {
      throw new Error('Answer the active requirement question before continuing the conversation.');
    }
    intake = repository.addIntakeConversation(appId, intakeId, 'user', {
      id: options.messageId,
      text,
    });
    if (intake.status === 'reviewing_cases' && looksLikeCaseModification(text)) {
      const response = await caseModificationService.modifyIntake(appId, intakeId, text);
      if (!response.change) return response;
      const changedIds = new Set(response.change.changedCaseIds || []);
      const conversationEvidenceId = `conversation:${crypto.createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
      const routeEvidenceId = response.intake.reconnaissance?.browserEvidence
        ?.find(evidence => evidence.kind === 'route')?.id;
      const groundedCases = response.intake.proposedCases.map(testCase => changedIds.has(testCase.id)
        ? {
            ...testCase,
            evidenceIds: testCase.evidenceIds?.length ? testCase.evidenceIds : [conversationEvidenceId],
            requirementEvidenceIds: testCase.requirementEvidenceIds?.length
              ? testCase.requirementEvidenceIds
              : [conversationEvidenceId],
            browserEvidenceIds: testCase.browserEvidenceIds?.length
              ? testCase.browserEvidenceIds
              : routeEvidenceId ? [routeEvidenceId] : [],
            route: testCase.route || response.intake.reconnaissance?.routes?.find(route => route.ok)?.requestedUrl || null,
            expectedOutcomes: (testCase.expectedResults || []).map(description => ({
              description,
              evidenceIds: [conversationEvidenceId],
            })),
            feasibility: 'ready',
          }
        : testCase);
      const groundedAnalysis = {
        ...response.intake.analysis,
        facts: [
          ...(response.intake.analysis.facts || []).filter(fact => fact.id !== conversationEvidenceId),
          { id: conversationEvidenceId, kind: 'requirement', text },
        ],
        proposedCases: groundedCases,
      };
      response.intake = repository.updateIntake(appId, intakeId, {
        status: 'waiting_for_confirmation',
        analysis: groundedAnalysis,
        proposedCases: groundedCases,
        contracts: groundedCases,
      });
      appendProposalSummaryMessage(appId, intakeId, groundedAnalysis, groundedCases);
      return { ...response, intake: repository.getIntake(appId, intakeId) };
    }
    if (intake.status === 'reviewing_cases' && !looksLikeRequirementContext(text)) {
      const reply = 'Describe the case change you want, or return to the proposal and approve the final selection.';
      intake = repository.addIntakeConversation(appId, intakeId, 'agent', reply);
      return { intake, reply, contextPatch: null, readyForCreation: false };
    }
    if (intake.status === 'waiting_for_confirmation') {
      const reply = 'The proposal is waiting for your decision. Review the cases, approve all, or choose Modify to change the proposal in chat.';
      intake = repository.addIntakeConversation(appId, intakeId, 'agent', reply);
      return { intake, reply, contextPatch: null, readyForCreation: false };
    }
    const features = repository.getLibrary(appId).features || [];
    const prompt = `Extract only Test Design context explicitly stated by the QA. Return JSON only.

Current intake:
${JSON.stringify({
  title: intake.title,
  goal: intake.goal,
  featureTarget: intake.featureTarget,
})}

Known application features:
${JSON.stringify(features.map(feature => ({ id: feature.id, name: feature.name })))}

Latest QA message:
${text}

Rules:
- Do not invent expected behavior, business rules, or outcomes.
- Include only fields supported by the latest QA message.
- title is a concise name for the change being tested.
- goal must preserve the stated behavior and observable outcome.
- Use featureId only when the QA clearly refers to a known feature.
- Otherwise use featureName for a new feature.

Return only:
{"contextPatch":{"title":"optional","goal":"optional","featureId":"optional","featureName":"optional"}}`;
    let patch = null;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await generate(attempt ? `${prompt}\nThe previous response was invalid. Return one valid JSON object.` : prompt, { maxAttempts: 1 });
        const parsed = extractJson(result?.response?.text?.());
        const candidate = parsed.contextPatch && typeof parsed.contextPatch === 'object' ? parsed.contextPatch : null;
        if (!candidate || !Object.values(candidate).some(value => String(value || '').trim())) throw new Error('No explicit context fields were returned.');
        patch = {};
        const title = String(candidate.title || '').trim();
        const goal = String(candidate.goal || '').trim();
        const featureId = String(candidate.featureId || '').trim();
        const featureName = String(candidate.featureName || '').trim();
        if (title.length >= 4 && isGroundedInMessage(title, text)) patch.title = title.slice(0, 100);
        if (goal.length >= 12 && isGroundedInMessage(goal, text, 2)) patch.goal = goal.slice(0, 2000);
        const knownFeature = features.find(feature => feature.id === featureId);
        if (knownFeature && (isGroundedInMessage(knownFeature.id, text) || isGroundedInMessage(knownFeature.name, text))) patch.featureId = featureId;
        else if (featureName.length >= 2 && isGroundedInMessage(featureName, text)) patch.featureName = featureName.slice(0, 80);
        if (!Object.keys(patch).length) throw new Error('No valid explicit context fields were returned.');
        break;
      } catch (error) {
        lastError = error;
      }
    }

    if (patch) {
      intake = repository.updateIntake(appId, intakeId, {
        ...patch,
        status: 'collecting_context',
        analysis: {
          id: null,
          status: 'not_started',
          inputHash: null,
          analyzedAt: null,
          sourceSummaries: [],
          gaps: [],
          riskCounts: riskCounts([]),
          proposedCases: [],
          proposalStatus: null,
          approvedAt: null,
          error: null,
        },
        proposedCases: [],
        selectedCaseIds: [],
        activeQuestionGapId: null,
      });
    }
    const inferredGoal = sourceBackedGoal(repository, appId, intake);
    if (inferredGoal) intake = repository.updateIntake(appId, intakeId, { goal: inferredGoal });
    const contextReady = intake.title.length >= 4 && intake.goal.length >= 12;
    if (contextReady) {
      const analyzed = await analyzeIntake(appId, intakeId);
      const latestAgent = [...(analyzed.conversation || [])].reverse().find(message => message.role === 'agent');
      return {
        intake: analyzed,
        reply: latestAgent?.text || (analyzed.status === 'failed'
          ? 'I could not complete grounded source analysis. Review the error and retry.'
          : 'I analyzed the supplied context.'),
        contextPatch: patch,
        readyForCreation: false,
      };
    }
    const sourceCount = repository.listArtifacts(appId, intakeId).length;
    let reply;
    if (!patch) {
      reply = intake.title.length < 4
        ? 'What feature or product change are you testing?'
        : 'What user behavior and observable outcome should QA verify?';
    } else {
      reply = intake.title.length < 4
        ? 'I saved the testing goal. What concise name should identify this test design?'
        : 'I saved the feature context. What user behavior and observable outcome should QA verify?';
    }
    intake = repository.addIntakeConversation(appId, intakeId, 'agent', {
      kind: 'intake_update',
      text: reply,
      structured: {
        contextPatch: patch,
        readyForCreation: false,
        sourceCount,
        fallback: patch ? null : lastError?.message || null,
      },
    });
    return { intake, reply, contextPatch: patch, readyForCreation: false };
  }

  async function chat(appId, sessionId, text, options = {}) {
    const existing = repository.getSession(appId, sessionId);
    if (!existing) throw new Error('Feature test session not found.');
    const caseInstruction = existing.draftCases.length
      && (existing.pendingCaseInstruction || looksLikeCaseModification(text));
    const invalidateAnalysis = !caseInstruction
      && existing.analysis?.status !== 'not_started'
      && looksLikeRequirementContext(text);
    let session = repository.addConversation(appId, sessionId, 'user', {
      id: options.messageId,
      text,
      invalidateAnalysis,
    });
    if (needsSessionContext(session)) return collectSessionContext(appId, session, text);
    if (session.analysis?.proposalStatus === 'pending'
      && /\b(?:approve|accept|create)\b[\s\S]*\b(?:case|cases|proposal|proposals)\b/i.test(text)) {
      return approveProposedCases(appId, sessionId, { analysisId: session.analysis.id });
    }
    if (caseInstruction) {
      return caseModificationService.modify(appId, sessionId, text);
    }
    const context = sessionContext(repository, appId, session);
    const prompt = `You are the QA partner for one feature test session. Answer using only the session goal, documents, conversation, and draft cases below. If the answer is not grounded, ask one precise clarification question. Do not add cases to the permanent library and do not claim a test was run.

Session goal: ${session.goal}
Draft cases: ${JSON.stringify(session.draftCases)}
Context:
${context}

Latest QA message: ${text}

Respond in no more than 120 words.`;
    let reply = '';
    try {
      const result = options.onDelta && typeof generateStream === 'function'
        ? await generateStream(prompt, {
            maxAttempts: 1,
            onDelta: options.onDelta,
            onReset: options.onReset,
          })
        : await generate(prompt, { maxAttempts: 1 });
      reply = String(result?.response?.text?.() || '').trim();
    } catch {}
    if (!reply) reply = 'I could not produce a grounded answer from this session context. Rephrase the request or add the missing requirement detail.';
    session = repository.addConversation(appId, sessionId, 'agent', reply);
    return { session, reply };
  }

  function undoIntakeChange(appId, intakeId, changeId) {
    const response = caseModificationService.undoIntake(appId, intakeId, changeId);
    const intake = repository.updateIntake(appId, intakeId, { status: 'waiting_for_confirmation' });
    appendProposalSummaryMessage(appId, intakeId, intake.analysis, intake.proposedCases);
    return { ...response, intake: repository.getIntake(appId, intakeId) };
  }

  async function recheckIntakeEnvironment(appId, intakeId) {
    const intake = repository.getIntake(appId, intakeId);
    if (!intake) throw new Error('Test design intake not found.');
    if (!reconnaissanceService) throw new Error('Browser reconnaissance is unavailable.');
    const sourceAnalysis = buildSourceAnalysis(repository, appId, intake);
    const reconnaissance = await reconnaissanceService.inspect(appId, sourceAnalysis);
    const updated = repository.updateIntake(appId, intakeId, {
      reconnaissance,
      status: reconnaissance.status === 'ready' ? 'collecting_context' : 'environment_blocked',
    });
    if (reconnaissance.status !== 'ready') return updated;
    return analyzeOwner(appId, updated, 'intake');
  }

  function retryIntakePreflight(appId, intakeId) {
    if (!preflightService) throw new Error('Sandbox preflight is unavailable.');
    const intake = repository.getIntake(appId, intakeId);
    return preflightService.retry(appId, intakeId, {
      analysisId: intake?.analysis?.id,
      proposalRevision: intake?.proposalRevision,
    }, {
      context: intake ? sessionContext(repository, appId, intake) : '',
    });
  }

  function retryIntakePreflightCase(appId, intakeId, input = {}) {
    if (!preflightService) throw new Error('Sandbox preflight is unavailable.');
    const intake = repository.getIntake(appId, intakeId);
    return preflightService.retryCase(appId, intakeId, input, {
      context: intake ? sessionContext(repository, appId, intake) : '',
    });
  }

  function resolveIntakeDefect(appId, intakeId, input = {}) {
    const intake = repository.assertIntakeMutable(appId, intakeId);
    if (!intake.preflight || !['needs_review', 'passed'].includes(intake.preflight.status)) {
      throw new Error('Preflight issues can be reviewed only after sandbox validation reaches a decision point.');
    }
    if (input.preflightId !== intake.preflight.id) throw new Error('This validation result is stale.');
    const caseId = String(input.caseId || '');
    const issue = (intake.preflight.caseIssues || []).find(item => String(item.caseId) === caseId);
    if (!issue) throw new Error('Preflight issue not found.');
    const decision = String(input.decision || '');
    if (!['keep', 'exclude', 'known_defect'].includes(decision)) {
      throw new Error('Choose whether to keep, exclude, or mark the issue as a known defect.');
    }
    const selected = new Set(intake.selectedCaseIds);
    if (decision === 'keep') selected.add(caseId);
    else selected.delete(caseId);
    const caseIssues = intake.preflight.caseIssues.map(item => String(item.caseId) === caseId
      ? {
          ...item,
          decision,
          status: decision === 'keep' ? 'unresolved' : 'resolved',
          decidedAt: new Date().toISOString(),
        }
      : item);
    const unresolved = caseIssues.filter(item => item.status !== 'resolved');
    const passedIds = new Set(intake.preflight.caseResults
      .filter(result => result.status === 'passed')
      .map(result => String(result.caseId)));
    const selectedIds = [...selected];
    const preparedIds = new Set(intake.preflight.preparedPlans
      .map(plan => String(plan.draftCaseId || plan.scenario)));
    const canComplete = !unresolved.length && selectedIds.every(id =>
      intake.preflight.mode === 'compile_only' ? preparedIds.has(id) : passedIds.has(id)
    );
    const preparationOnly = intake.preflight.mode === 'compile_only';
    const preparedPlans = intake.preflight.preparedPlans.filter(plan =>
      selected.has(String(plan.draftCaseId || plan.scenario))
    );
    return repository.updateIntake(appId, intakeId, {
      status: canComplete
        ? preparationOnly ? 'preparation_complete' : 'validation_complete'
        : 'preflight_blocked',
      selectedCaseIds: selectedIds,
      preflight: {
        ...intake.preflight,
        status: canComplete ? preparationOnly ? 'prepared' : 'passed' : 'needs_review',
        preparedPlans,
        caseIssues,
        blockedIssue: unresolved[0] || null,
        excludedDefects: intake.preflight.excludedDefects.map(item =>
          String(item.caseId) === caseId
            ? { ...item, decision, decidedAt: new Date().toISOString() }
            : item
        ),
      },
    });
  }

  async function approveIntake(appId, intakeId, input = {}, runtime = {}) {
    const approval = repository.validateIntakeApproval(appId, intakeId, input);
    if (approval.converted) return approval.converted;
    const preflight = approval.intake.preflight;
    if (!preflight || !['prepared', 'passed'].includes(preflight.status)
      || preflight.analysisId !== approval.intake.analysis.id
      || Number(preflight.proposalRevision) !== Number(approval.intake.proposalRevision)) {
      throw new Error('Browser-step compilation must finish successfully before the approved Test Design can run.');
    }
    const preparedIds = new Set((preflight.preparedPlans || [])
      .map(plan => String(plan.draftCaseId || plan.scenario || '')));
    if (approval.selectedCases.some(testCase => !preparedIds.has(String(testCase.id)))) {
      throw new Error('One or more approved cases do not have compiled browser steps.');
    }
    const session = repository.approveIntake(appId, intakeId, {
      ...input,
      preparedPlans: preflight.preparedPlans,
    });
    const plan = session.preparedPlan || repository.getPlan(appId, session.planId);
    await onIntakeApproved({ appId, session, plan, runtime });
    return { ...repository.getSession(appId, session.id), preparedPlan: plan };
  }

  function supersedeIntake(appId, intakeId, reason = 'context_changed') {
    return repository.supersedeIntake(appId, intakeId, reason);
  }

  return {
    analyze,
    analyzeIntake,
    approveIntake,
    approveProposedCases,
    confirmIntakeCases,
    chat,
    chatIntake,
    getContext,
    getIntakeContext,
    recheckIntakeEnvironment,
    resolveIntakeDefect,
    resolveGap,
    resolveIntakeGap,
    submitIntakeGapAnswers,
    retryIntakePreflight,
    retryIntakePreflightCase,
    supersedeIntake,
    undoIntakeChange,
    undoCaseChange: caseModificationService.undo,
    updateIntakeGapDrafts,
    updateIntakeTestStrategy,
    generateIntakeCases,
    updateIntakeCases,
  };
}
