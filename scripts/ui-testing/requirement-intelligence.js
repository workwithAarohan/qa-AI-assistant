export const REQUIREMENT_INTELLIGENCE_SCHEMA_VERSION = 1;

export const REQUIREMENT_INTELLIGENCE_FIELDS = Object.freeze([
  'actors',
  'behaviors',
  'businessRules',
  'constraints',
  'preconditions',
  'stateTransitions',
  'positivePaths',
  'negativePaths',
  'validationExpectations',
  'dataDimensions',
  'coveragePriorities',
  'dependencies',
  'ambiguities',
  'uncertainties',
  'conflictingRequirements',
]);

const ITEM_LIMIT = 20;
const DIAGNOSTIC_LIMIT = 40;
const STATEMENT_LIMIT = 500;
const RATIONALE_LIMIT = 400;
const INTERPRETATIONS = new Set(['explicit', 'inferred', 'unresolved']);
const INTERPRETATION_ALIASES = new Map([
  ['observed', 'explicit'],
  ['fact', 'explicit'],
  ['interpreted', 'inferred'],
  ['interpretation', 'inferred'],
  ['implicit', 'inferred'],
  ['uncertain', 'unresolved'],
  ['unknown', 'unresolved'],
  ['ambiguous', 'unresolved'],
]);
const CONFIDENCE = new Set(['high', 'medium', 'low']);
const PRIORITIES = new Set(['critical', 'high', 'medium', 'low']);

function boundedText(value, limit) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function safeId(value, fallback) {
  return String(value || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || fallback;
}

function emptyFields() {
  return Object.fromEntries(REQUIREMENT_INTELLIGENCE_FIELDS.map(field => [field, []]));
}

export function emptyRequirementIntelligence(status = 'unavailable', diagnostics = []) {
  return {
    schemaVersion: REQUIREMENT_INTELLIGENCE_SCHEMA_VERSION,
    status,
    ...emptyFields(),
    diagnostics: Array.isArray(diagnostics) ? diagnostics.slice(0, DIAGNOSTIC_LIMIT) : [],
  };
}

function normalizeInterpretation(value) {
  const normalized = safeId(value, '');
  if (INTERPRETATIONS.has(normalized)) return normalized;
  return INTERPRETATION_ALIASES.get(normalized) || null;
}

function normalizeConfidence(value) {
  const normalized = safeId(value, '');
  return CONFIDENCE.has(normalized) ? normalized : null;
}

function itemStatement(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  return boundedText(
    value.statement
      || value.description
      || value.behavior
      || value.rule
      || value.path
      || value.transition
      || value.dimension
      || value.dependency,
    STATEMENT_LIMIT,
  );
}

function diagnostic(field, index, code, message, evidenceIds = []) {
  return {
    code,
    field,
    index,
    message,
    evidenceIds: evidenceIds.slice(0, 8),
  };
}

function normalizeItem(value, field, index, allowedEvidenceIds, evidenceRequired) {
  const statement = itemStatement(value);
  if (!statement) {
    return { diagnostic: diagnostic(field, index, 'missing_statement', 'The intelligence item has no meaningful statement.') };
  }

  const interpretation = normalizeInterpretation(value.interpretation || value.status || value.basis);
  if (!interpretation) {
    return { diagnostic: diagnostic(field, index, 'unsupported_interpretation', 'The intelligence item uses an unsupported interpretation status.') };
  }
  const confidence = normalizeConfidence(value.confidence || (interpretation === 'explicit' ? 'high' : 'medium'));
  if (!confidence) {
    return { diagnostic: diagnostic(field, index, 'unsupported_confidence', 'The intelligence item uses an unsupported confidence value.') };
  }

  const evidenceIds = [...new Set((Array.isArray(value.evidenceIds) ? value.evidenceIds : [])
    .map(String)
    .map(item => item.trim())
    .filter(Boolean))].slice(0, 12);
  const unknownEvidenceIds = allowedEvidenceIds.size
    ? evidenceIds.filter(id => !allowedEvidenceIds.has(id))
    : [];
  if (unknownEvidenceIds.length) {
    return {
      diagnostic: diagnostic(
        field,
        index,
        'invalid_evidence',
        `Unsupported evidence references were rejected: ${unknownEvidenceIds.join(', ')}.`,
        unknownEvidenceIds,
      ),
    };
  }
  if (evidenceRequired && !evidenceIds.length) {
    return { diagnostic: diagnostic(field, index, 'missing_evidence', 'The intelligence item is not linked to available evidence.') };
  }

  const priority = value.priority === undefined ? null : safeId(value.priority, '');
  if (field === 'coveragePriorities' && !PRIORITIES.has(priority)) {
    return { diagnostic: diagnostic(field, index, 'unsupported_priority', 'The coverage priority is unsupported.') };
  }

  return {
    item: {
      id: safeId(value.id, `${field}_${index + 1}`),
      statement,
      interpretation,
      confidence,
      evidenceIds,
      ...(boundedText(value.rationale, RATIONALE_LIMIT)
        ? { rationale: boundedText(value.rationale, RATIONALE_LIMIT) }
        : {}),
      ...(field === 'coveragePriorities' ? { priority } : {}),
    },
  };
}

export function normalizeRequirementIntelligence(value, {
  sourceEvidenceIds = [],
  browserEvidenceIds = [],
  conflictEvidenceIds = [],
} = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return emptyRequirementIntelligence('unavailable', value === undefined || value === null
      ? []
      : [diagnostic('root', 0, 'invalid_model', 'Requirement intelligence must be a structured object.')]);
  }

  const allowedEvidenceIds = new Set([
    ...sourceEvidenceIds.map(String),
    ...browserEvidenceIds.map(String),
    ...conflictEvidenceIds.map(String),
  ]);
  const evidenceRequired = allowedEvidenceIds.size > 0;
  const result = emptyRequirementIntelligence();
  const diagnostics = (Array.isArray(value.diagnostics) ? value.diagnostics : [])
    .slice(0, DIAGNOSTIC_LIMIT)
    .map((item, index) => diagnostic(
      boundedText(item?.field, 80) || 'stored',
      Number(item?.index) || index,
      safeId(item?.code, 'validation_note'),
      boundedText(item?.message, 300) || 'Requirement intelligence validation note.',
      Array.isArray(item?.evidenceIds) ? item.evidenceIds.map(String).slice(0, 8) : [],
    ));
  let accepted = 0;
  const seenIds = new Set();

  for (const field of REQUIREMENT_INTELLIGENCE_FIELDS) {
    const seenStatements = new Set();
    const supplied = value[field];
    if (supplied !== undefined && !Array.isArray(supplied)) {
      diagnostics.push(diagnostic(field, 0, 'invalid_collection', `${field} must be an array.`));
      continue;
    }
    for (const [index, candidate] of (supplied || []).slice(0, ITEM_LIMIT).entries()) {
      const normalized = normalizeItem(candidate, field, index, allowedEvidenceIds, evidenceRequired);
      if (normalized.item) {
        const statementKey = normalized.item.statement.toLowerCase();
        if (seenIds.has(normalized.item.id) || seenStatements.has(statementKey)) {
          diagnostics.push(diagnostic(field, index, 'duplicate_item', 'A duplicate intelligence item was rejected.'));
          continue;
        }
        seenIds.add(normalized.item.id);
        seenStatements.add(statementKey);
        result[field].push(normalized.item);
        accepted += 1;
      } else if (normalized.diagnostic) {
        diagnostics.push(normalized.diagnostic);
      }
    }
    if (Array.isArray(supplied) && supplied.length > ITEM_LIMIT) {
      diagnostics.push(diagnostic(field, ITEM_LIMIT, 'collection_bounded', `${field} was limited to ${ITEM_LIMIT} items.`));
    }
  }

  result.status = accepted ? (diagnostics.length ? 'partial' : 'ready') : 'unavailable';
  result.diagnostics = diagnostics.slice(0, DIAGNOSTIC_LIMIT);
  return result;
}

export function requirementIntelligenceHasContent(value) {
  return REQUIREMENT_INTELLIGENCE_FIELDS.some(field => Array.isArray(value?.[field]) && value[field].length > 0);
}

export function requirementIntelligenceForPrompt(value) {
  const normalized = value && typeof value === 'object'
    ? value
    : emptyRequirementIntelligence();
  return JSON.stringify({
    schemaVersion: normalized.schemaVersion || REQUIREMENT_INTELLIGENCE_SCHEMA_VERSION,
    status: normalized.status || 'unavailable',
    ...Object.fromEntries(REQUIREMENT_INTELLIGENCE_FIELDS.map(field => [
      field,
      Array.isArray(normalized[field]) ? normalized[field] : [],
    ])),
  }, null, 2);
}
