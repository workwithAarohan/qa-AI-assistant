import { REQUIREMENT_INTELLIGENCE_FIELDS } from './requirement-intelligence.js';

export const SEMANTIC_COVERAGE_SCHEMA_VERSION = 1;

export const SEMANTIC_COVERAGE_TYPES = Object.freeze([
  'direct',
  'interaction',
  'negative_path',
  'state_transition',
  'data_variation',
  'constraint',
  'validation',
  'risk',
]);

export const SEMANTIC_COVERAGE_STATUSES = Object.freeze([
  'covered',
  'partially_covered',
  'not_covered',
  'intentionally_not_covered',
  'ambiguous',
  'conflicting',
  'insufficient_evidence',
]);

const COVERAGE_TYPE_SET = new Set(SEMANTIC_COVERAGE_TYPES);
const COVERAGE_STATUS_SET = new Set(SEMANTIC_COVERAGE_STATUSES);
const CASE_RELATIONSHIP_LIMIT = 12;
const INTELLIGENCE_IDS_PER_RELATIONSHIP = 12;
const PROJECTION_LIMIT = 120;
const REDUNDANCY_LIMIT = 12;
const DIAGNOSTIC_LIMIT = 80;
const RATIONALE_LIMIT = 280;

function boundedText(value, limit = RATIONALE_LIMIT) {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, limit)
    : '';
}

function safeToken(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function uniqueStrings(values, limit = Infinity) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map(String)
    .map(value => value.trim())
    .filter(Boolean))].slice(0, limit);
}

function diagnostic(code, message, details = {}) {
  return { code, message, ...details };
}

export function requirementIntelligenceItems(requirementIntelligence) {
  return REQUIREMENT_INTELLIGENCE_FIELDS.flatMap(field =>
    (Array.isArray(requirementIntelligence?.[field]) ? requirementIntelligence[field] : [])
      .map(item => ({ ...item, field }))
  );
}

function intelligenceContext(requirementIntelligence) {
  const items = requirementIntelligenceItems(requirementIntelligence);
  return {
    items,
    byId: new Map(items.map(item => [String(item.id), item])),
  };
}

function evidenceForItems(items) {
  return uniqueStrings(items.flatMap(item => item.evidenceIds || []), 24);
}

function normalizeRelationshipEvidence(value, referencedItems, allowedEvidenceIds) {
  const inherited = evidenceForItems(referencedItems);
  const supplied = uniqueStrings(value, 24);
  if (!supplied.length) return { evidenceIds: inherited, error: null };
  const inheritedSet = new Set(inherited);
  const unknown = supplied.filter(id => !allowedEvidenceIds.has(id) || !inheritedSet.has(id));
  if (unknown.length) {
    return {
      evidenceIds: [],
      error: `Coverage references evidence not owned by its intelligence items: ${unknown.join(', ')}.`,
    };
  }
  return { evidenceIds: supplied, error: null };
}

export function normalizeCaseCoverage(value, {
  requirementIntelligence,
  allowedEvidenceIds = [],
  caseId = null,
  validateReferences = true,
} = {}) {
  const diagnostics = [];
  const supplied = value === undefined || value === null
    ? []
    : Array.isArray(value) ? value : [value];
  if (value !== undefined && value !== null && !Array.isArray(value) && typeof value !== 'object') {
    return {
      coverage: [],
      diagnostics: [diagnostic('invalid_case_coverage', 'Case coverage must be an object or array.', { caseId })],
    };
  }
  const { byId } = intelligenceContext(requirementIntelligence);
  const allowedEvidence = new Set(allowedEvidenceIds.map(String));
  const coverage = [];
  const seen = new Set();

  for (const [index, relationship] of supplied.slice(0, CASE_RELATIONSHIP_LIMIT).entries()) {
    if (!relationship || typeof relationship !== 'object' || Array.isArray(relationship)) {
      diagnostics.push(diagnostic('invalid_coverage_relationship', 'A case coverage relationship was not an object.', { caseId, index }));
      continue;
    }
    const coverageType = safeToken(relationship.coverageType || relationship.type);
    if (!COVERAGE_TYPE_SET.has(coverageType)) {
      diagnostics.push(diagnostic('unsupported_coverage_type', `Unsupported coverage type "${coverageType || 'empty'}" was rejected.`, { caseId, index }));
      continue;
    }
    const suppliedIntelligenceIds = (Array.isArray(relationship.intelligenceIds) ? relationship.intelligenceIds : [])
      .map(String)
      .map(id => id.trim())
      .filter(Boolean);
    const intelligenceIds = uniqueStrings(suppliedIntelligenceIds, INTELLIGENCE_IDS_PER_RELATIONSHIP);
    if (suppliedIntelligenceIds.length !== new Set(suppliedIntelligenceIds).size) {
      diagnostics.push(diagnostic('duplicate_intelligence_reference', 'Duplicate intelligence IDs in one coverage relationship were collapsed.', { caseId, index }));
    }
    if (!intelligenceIds.length) {
      diagnostics.push(diagnostic('missing_intelligence_ids', 'A case coverage relationship did not reference requirement intelligence.', { caseId, index }));
      continue;
    }
    const unknown = validateReferences ? intelligenceIds.filter(id => !byId.has(id)) : [];
    if (unknown.length) {
      diagnostics.push(diagnostic('invalid_intelligence_reference', `Unknown intelligence references were rejected: ${unknown.join(', ')}.`, {
        caseId,
        index,
        intelligenceIds: unknown,
      }));
      continue;
    }
    const rationale = boundedText(relationship.rationale);
    if (!rationale) {
      diagnostics.push(diagnostic('invalid_coverage_rationale', 'A case coverage relationship requires a concise rationale.', { caseId, index }));
      continue;
    }
    if (String(relationship.rationale).replace(/\s+/g, ' ').trim().length > RATIONALE_LIMIT) {
      diagnostics.push(diagnostic('coverage_rationale_bounded', `Coverage rationale was limited to ${RATIONALE_LIMIT} characters.`, { caseId, index }));
    }
    const referencedItems = intelligenceIds.map(id => byId.get(id)).filter(Boolean);
    const evidence = validateReferences
      ? normalizeRelationshipEvidence(relationship.evidenceIds, referencedItems, allowedEvidence)
      : { evidenceIds: uniqueStrings(relationship.evidenceIds, 24), error: null };
    if (evidence.error) {
      diagnostics.push(diagnostic('invalid_coverage_evidence', evidence.error, { caseId, index }));
      continue;
    }
    const key = `${coverageType}:${[...intelligenceIds].sort().join(',')}`;
    if (seen.has(key)) {
      diagnostics.push(diagnostic('duplicate_coverage_relationship', 'A duplicate case coverage relationship was rejected.', { caseId, index }));
      continue;
    }
    seen.add(key);
    coverage.push({
      coverageType,
      intelligenceIds,
      rationale,
      evidenceIds: evidence.evidenceIds,
    });
  }

  if (supplied.length > CASE_RELATIONSHIP_LIMIT) {
    diagnostics.push(diagnostic('case_coverage_bounded', `Case coverage was limited to ${CASE_RELATIONSHIP_LIMIT} relationships.`, { caseId }));
  }
  return { coverage, diagnostics };
}

function resolveCaseId(value, aliases, validCaseIds) {
  const supplied = String(value || '').trim();
  if (validCaseIds.has(supplied)) return supplied;
  return aliases.get(supplied) || aliases.get(safeToken(supplied)) || null;
}

function referencedCases(cases) {
  const result = new Map();
  for (const testCase of cases) {
    for (const relationship of testCase.coverage || []) {
      for (const intelligenceId of relationship.intelligenceIds || []) {
        if (!result.has(intelligenceId)) result.set(intelligenceId, new Set());
        result.get(intelligenceId).add(String(testCase.id));
      }
    }
  }
  return result;
}

export function emptySemanticCoverage() {
  return {
    schemaVersion: SEMANTIC_COVERAGE_SCHEMA_VERSION,
    status: 'unavailable',
    items: [],
    redundancy: [],
    structuralFacts: {
      intelligenceItems: 0,
      reasonedItems: 0,
      unreasonedItems: 0,
      referencedItems: 0,
      unreferencedItems: 0,
      validRelationships: 0,
      rejectedRelationships: 0,
    },
    diagnostics: [],
  };
}

export function normalizeSemanticCoverage(value, {
  requirementIntelligence,
  cases = [],
  allowedEvidenceIds = [],
  caseIdAliases = new Map(),
  relationshipDiagnostics = [],
} = {}) {
  const base = emptySemanticCoverage();
  const { items: intelligenceItems, byId } = intelligenceContext(requirementIntelligence);
  const validCaseIds = new Set(cases.map(testCase => String(testCase.id)));
  const aliases = caseIdAliases instanceof Map
    ? caseIdAliases
    : new Map(Object.entries(caseIdAliases || {}));
  const allowedEvidence = new Set(allowedEvidenceIds.map(String));
  const byIntelligenceId = referencedCases(cases);
  const diagnostics = [...relationshipDiagnostics];
  const suppliedItems = Array.isArray(value?.items)
    ? value.items
    : Array.isArray(value?.coverage) ? value.coverage : [];
  const normalizedItems = [];
  const seenItems = new Set();

  for (const [index, candidate] of suppliedItems.slice(0, PROJECTION_LIMIT).entries()) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      diagnostics.push(diagnostic('invalid_coverage_projection', 'A semantic coverage item was not an object.', { index }));
      continue;
    }
    const intelligenceId = String(candidate.intelligenceId || '').trim();
    const intelligence = byId.get(intelligenceId);
    if (!intelligence) {
      diagnostics.push(diagnostic('invalid_intelligence_reference', `Semantic coverage referenced unknown intelligence "${intelligenceId || 'empty'}".`, { index }));
      continue;
    }
    if (seenItems.has(intelligenceId)) {
      diagnostics.push(diagnostic('duplicate_coverage_projection', `Duplicate semantic coverage for "${intelligenceId}" was rejected.`, { index }));
      continue;
    }
    const coverageStatus = safeToken(candidate.coverageStatus || candidate.status);
    if (!COVERAGE_STATUS_SET.has(coverageStatus)) {
      diagnostics.push(diagnostic('unsupported_coverage_status', `Unsupported semantic coverage status "${coverageStatus || 'empty'}" was rejected.`, { index, intelligenceId }));
      continue;
    }
    const suppliedCaseIds = uniqueStrings(candidate.caseIds, 20);
    const caseIds = uniqueStrings(suppliedCaseIds.map(id => resolveCaseId(id, aliases, validCaseIds)).filter(Boolean), 20);
    if (caseIds.length !== suppliedCaseIds.length) {
      diagnostics.push(diagnostic('invalid_case_reference', `Semantic coverage for "${intelligenceId}" referenced an unknown case.`, { index, intelligenceId }));
      continue;
    }
    const structurallyReferenced = [...(byIntelligenceId.get(intelligenceId) || [])];
    const effectiveCaseIds = caseIds.length ? caseIds : structurallyReferenced;
    if (['covered', 'partially_covered'].includes(coverageStatus)
      && (!effectiveCaseIds.length || effectiveCaseIds.some(id => !byIntelligenceId.get(intelligenceId)?.has(id)))) {
      diagnostics.push(diagnostic('untraced_coverage_claim', `Coverage for "${intelligenceId}" was not traced through the referenced cases.`, { index, intelligenceId }));
      continue;
    }
    if (['not_covered', 'intentionally_not_covered'].includes(coverageStatus) && effectiveCaseIds.length) {
      diagnostics.push(diagnostic('contradictory_coverage_claim', `Uncovered intelligence "${intelligenceId}" cannot reference a covering case.`, { index, intelligenceId }));
      continue;
    }
    const rationale = boundedText(candidate.rationale);
    if (!rationale) {
      diagnostics.push(diagnostic('invalid_coverage_rationale', `Semantic coverage for "${intelligenceId}" requires a concise rationale.`, { index, intelligenceId }));
      continue;
    }
    const evidence = normalizeRelationshipEvidence(candidate.evidenceIds, [intelligence], allowedEvidence);
    if (evidence.error) {
      diagnostics.push(diagnostic('invalid_coverage_evidence', evidence.error, { index, intelligenceId }));
      continue;
    }
    seenItems.add(intelligenceId);
    normalizedItems.push({
      intelligenceId,
      coverageStatus,
      caseIds: effectiveCaseIds,
      rationale,
      interpretation: intelligence.interpretation,
      confidence: intelligence.confidence,
      evidenceIds: evidence.evidenceIds,
    });
  }

  if (suppliedItems.length > PROJECTION_LIMIT) {
    diagnostics.push(diagnostic('coverage_projection_bounded', `Semantic coverage was limited to ${PROJECTION_LIMIT} items.`));
  }

  for (const intelligence of intelligenceItems) {
    if (seenItems.has(String(intelligence.id))) continue;
    normalizedItems.push({
      intelligenceId: String(intelligence.id),
      coverageStatus: 'insufficient_evidence',
      caseIds: [...(byIntelligenceId.get(String(intelligence.id)) || [])],
      rationale: 'No validated semantic coverage judgment was returned for this intelligence item.',
      interpretation: intelligence.interpretation,
      confidence: intelligence.confidence,
      evidenceIds: evidenceForItems([intelligence]),
    });
  }

  const redundancy = [];
  const seenRedundancy = new Set();
  for (const [index, candidate] of (Array.isArray(value?.redundancy) ? value.redundancy : []).slice(0, REDUNDANCY_LIMIT).entries()) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      diagnostics.push(diagnostic('invalid_redundancy_reasoning', 'A redundancy observation was not an object.', { index }));
      continue;
    }
    const suppliedCaseIds = uniqueStrings(candidate.caseIds, 8);
    const caseIds = uniqueStrings(suppliedCaseIds.map(id => resolveCaseId(id, aliases, validCaseIds)).filter(Boolean), 8).sort();
    const rationale = boundedText(candidate.rationale);
    if (caseIds.length < 2 || caseIds.length !== suppliedCaseIds.length || !rationale) {
      diagnostics.push(diagnostic('invalid_redundancy_reasoning', 'Redundancy reasoning requires at least two valid case IDs and a concise rationale.', { index }));
      continue;
    }
    const key = caseIds.join(',');
    if (seenRedundancy.has(key)) {
      diagnostics.push(diagnostic('duplicate_redundancy_reasoning', 'Duplicate redundancy reasoning was rejected.', { index }));
      continue;
    }
    seenRedundancy.add(key);
    redundancy.push({ caseIds, rationale });
  }

  const referencedIds = new Set(cases.flatMap(testCase =>
    (testCase.coverage || []).flatMap(relationship => relationship.intelligenceIds || [])
  ));
  const validRelationships = cases.reduce((total, testCase) => total + (testCase.coverage || []).length, 0);
  const rejectedRelationships = diagnostics.filter(entry => [
    'invalid_case_coverage',
    'invalid_coverage_relationship',
    'unsupported_coverage_type',
    'missing_intelligence_ids',
    'invalid_intelligence_reference',
    'duplicate_intelligence_reference',
    'invalid_coverage_rationale',
    'invalid_coverage_evidence',
    'duplicate_coverage_relationship',
  ].includes(entry.code)).length;
  const hasModelReasoning = suppliedItems.length > 0 || redundancy.length > 0;
  const unreasonedItems = intelligenceItems.length - seenItems.size;

  return {
    schemaVersion: SEMANTIC_COVERAGE_SCHEMA_VERSION,
    status: !intelligenceItems.length || (!hasModelReasoning && !validRelationships)
      ? 'unavailable'
      : diagnostics.length || unreasonedItems > 0 ? 'partial' : 'ready',
    items: normalizedItems,
    redundancy,
    structuralFacts: {
      intelligenceItems: intelligenceItems.length,
      reasonedItems: seenItems.size,
      unreasonedItems,
      referencedItems: [...referencedIds].filter(id => byId.has(id)).length,
      unreferencedItems: intelligenceItems.filter(item => !referencedIds.has(String(item.id))).length,
      validRelationships,
      rejectedRelationships,
    },
    diagnostics: diagnostics.slice(0, DIAGNOSTIC_LIMIT),
  };
}
