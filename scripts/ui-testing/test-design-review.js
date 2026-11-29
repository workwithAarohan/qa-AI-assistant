import crypto from 'crypto';
import { requirementIntelligenceItems } from './semantic-coverage.js';

export const TEST_DESIGN_REVIEW_SCHEMA_VERSION = 1;

export const TEST_DESIGN_REVIEW_FINDING_TYPES = Object.freeze([
  'strength',
  'gap',
  'weak_coverage',
  'redundancy',
  'ambiguity',
  'conflict',
  'risk',
  'review_priority',
]);

export const TEST_DESIGN_REVIEW_STATUSES = Object.freeze([
  'completed',
  'unavailable',
  'failed',
  'stale',
]);

const FINDING_TYPES = new Set(TEST_DESIGN_REVIEW_FINDING_TYPES);
const PRIORITIES = new Set(['critical', 'high', 'medium', 'low']);
const CONFIDENCE = new Set(['high', 'medium', 'low']);
const FINDING_LIMIT = 20;
const REFERENCE_LIMIT = 16;
const DIAGNOSTIC_LIMIT = 64;

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function boundedText(value, limit) {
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

function uniqueStrings(values, limit = REFERENCE_LIMIT) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map(String)
    .map(value => value.trim())
    .filter(Boolean))].slice(0, limit);
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex');
}

function caseScope(testCase) {
  return {
    id: String(testCase?.id || ''),
    title: boundedText(testCase?.title, 180),
    objective: boundedText(testCase?.objective, 600),
    expectedResults: (Array.isArray(testCase?.expectedResults) ? testCase.expectedResults : [])
      .map(value => boundedText(value, 400))
      .filter(Boolean)
      .slice(0, 12),
    priority: safeToken(testCase?.priority),
    coverage: clone(Array.isArray(testCase?.coverage) ? testCase.coverage : []),
  };
}

export function testDesignReviewScopeHash({
  featureSummary = '',
  requirementIntelligence = null,
  semanticCoverage = null,
  cases = [],
  gaps = [],
  evidence = [],
} = {}) {
  return digest({
    featureSummary: boundedText(featureSummary, 800),
    intelligence: requirementIntelligenceItems(requirementIntelligence).map(item => ({
      id: String(item.id),
      field: item.field,
      statement: item.statement,
      interpretation: item.interpretation,
      confidence: item.confidence,
      priority: item.priority || null,
      evidenceIds: uniqueStrings(item.evidenceIds),
    })),
    semanticCoverage: {
      items: clone(Array.isArray(semanticCoverage?.items) ? semanticCoverage.items : []),
      redundancy: clone(Array.isArray(semanticCoverage?.redundancy) ? semanticCoverage.redundancy : []),
    },
    cases: cases.map(caseScope),
    gaps: (Array.isArray(gaps) ? gaps : []).map(gap => ({
      id: String(gap?.id || ''),
      question: boundedText(gap?.question || gap?.statement, 240),
      blocking: gap?.blocking !== false,
      selectedOptionId: gap?.selectedOptionId || null,
      evidenceIds: uniqueStrings(gap?.evidenceIds),
    })),
    evidence: (Array.isArray(evidence) ? evidence : []).map(item => ({
      id: String(item?.id || ''),
      text: boundedText(item?.text, 500),
    })),
  });
}

function diagnostic(code, message, details = {}) {
  return { code, message, ...details };
}

function serverFindingId(finding) {
  return `review_${digest({
    type: finding.type,
    title: finding.title.toLowerCase(),
    intelligenceIds: [...finding.intelligenceIds].sort(),
    caseIds: [...finding.caseIds].sort(),
    evidenceIds: [...finding.evidenceIds].sort(),
  }).slice(0, 14)}`;
}

export function emptyTestDesignReview(status = 'unavailable', details = {}) {
  return {
    schemaVersion: TEST_DESIGN_REVIEW_SCHEMA_VERSION,
    status,
    scopeHash: details.scopeHash || null,
    summary: boundedText(details.summary, 800),
    findings: [],
    reviewedAt: details.reviewedAt || null,
    provider: details.provider || 'ollama',
    model: details.model || null,
    error: boundedText(details.error, 500) || null,
    diagnostics: Array.isArray(details.diagnostics)
      ? clone(details.diagnostics.slice(0, DIAGNOSTIC_LIMIT))
      : [],
  };
}

export function normalizeTestDesignReview(value, {
  requirementIntelligence = null,
  cases = [],
  allowedEvidenceIds = [],
  scopeHash = null,
  reviewedAt = null,
  provider = 'ollama',
  model = null,
} = {}) {
  const expectedScopeHash = scopeHash || testDesignReviewScopeHash({
    requirementIntelligence,
    cases,
  });
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return emptyTestDesignReview('unavailable', { scopeHash: expectedScopeHash });
  }

  const suppliedStatus = TEST_DESIGN_REVIEW_STATUSES.includes(value.status)
    ? value.status
    : null;
  const storedScopeHash = String(value.scopeHash || expectedScopeHash);
  const stale = !!expectedScopeHash && storedScopeHash !== expectedScopeHash;
  const intelligence = requirementIntelligenceItems(requirementIntelligence);
  const intelligenceById = new Map(intelligence.map(item => [String(item.id), item]));
  const caseIds = new Set(cases.map(testCase => String(testCase.id)));
  const evidenceIds = new Set(allowedEvidenceIds.map(String));
  const diagnostics = [];
  const findings = [];
  const seen = new Set();
  const suppliedFindings = Array.isArray(value.findings) ? value.findings : [];

  if (value.findings !== undefined && !Array.isArray(value.findings)) {
    diagnostics.push(diagnostic('invalid_findings', 'Test Design Review findings must be an array.'));
  }

  for (const [index, candidate] of suppliedFindings.slice(0, FINDING_LIMIT).entries()) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      diagnostics.push(diagnostic('invalid_finding', 'A review finding was not an object.', { index }));
      continue;
    }
    const type = safeToken(candidate.type);
    const priority = safeToken(candidate.priority || candidate.severity);
    const confidence = safeToken(candidate.confidence);
    const title = boundedText(candidate.title, 140);
    const explanation = boundedText(candidate.explanation || candidate.description, 700);
    const rationale = boundedText(candidate.rationale, 500);
    if (!FINDING_TYPES.has(type)) {
      diagnostics.push(diagnostic('invalid_finding_type', `Unsupported review finding type "${type || 'empty'}".`, { index }));
      continue;
    }
    if (!PRIORITIES.has(priority)) {
      diagnostics.push(diagnostic('invalid_priority', `Unsupported review priority "${priority || 'empty'}".`, { index }));
      continue;
    }
    if (!CONFIDENCE.has(confidence)) {
      diagnostics.push(diagnostic('invalid_confidence', `Unsupported review confidence "${confidence || 'empty'}".`, { index }));
      continue;
    }
    if (!title || !explanation) {
      diagnostics.push(diagnostic('missing_finding_content', 'A review finding requires a title and concise explanation.', { index }));
      continue;
    }

    const intelligenceIds = uniqueStrings(candidate.intelligenceIds);
    const referencedCaseIds = uniqueStrings(candidate.caseIds);
    const referencedEvidenceIds = uniqueStrings(candidate.evidenceIds);
    const unknownIntelligence = intelligenceIds.filter(id => !intelligenceById.has(id));
    const unknownCases = referencedCaseIds.filter(id => !caseIds.has(id));
    const unknownEvidence = referencedEvidenceIds.filter(id => !evidenceIds.has(id));
    if (unknownIntelligence.length || unknownCases.length || unknownEvidence.length) {
      diagnostics.push(diagnostic('invalid_reference', 'A review finding referenced evidence outside the trusted review scope.', {
        index,
        intelligenceIds: unknownIntelligence,
        caseIds: unknownCases,
        evidenceIds: unknownEvidence,
      }));
      continue;
    }
    if (!intelligenceIds.length && !referencedCaseIds.length && !referencedEvidenceIds.length) {
      diagnostics.push(diagnostic('ungrounded_finding', 'A review finding must reference trusted intelligence, cases, or evidence.', { index }));
      continue;
    }

    const signature = JSON.stringify([
      type,
      title.toLowerCase(),
      [...intelligenceIds].sort(),
      [...referencedCaseIds].sort(),
    ]);
    if (seen.has(signature)) {
      diagnostics.push(diagnostic('duplicate_finding', 'A duplicate review finding was rejected.', { index }));
      continue;
    }
    seen.add(signature);
    const requirementContext = intelligenceIds.map(id => {
      const item = intelligenceById.get(id);
      return {
        intelligenceId: id,
        interpretation: item.interpretation,
        confidence: item.confidence,
      };
    });
    const normalized = {
      type,
      title,
      explanation,
      priority,
      confidence,
      intelligenceIds,
      caseIds: referencedCaseIds,
      evidenceIds: referencedEvidenceIds,
      requirementContext,
      ...(rationale ? { rationale } : {}),
    };
    findings.push({ id: serverFindingId(normalized), ...normalized });
  }

  if (suppliedFindings.length > FINDING_LIMIT) {
    diagnostics.push(diagnostic('findings_bounded', `Review findings were limited to ${FINDING_LIMIT}.`));
  }

  let status = stale ? 'stale' : suppliedStatus;
  if (!status || status === 'completed') {
    status = suppliedFindings.length > 0 && !findings.length ? 'failed' : 'completed';
  }
  if (['failed', 'unavailable'].includes(status) && findings.length) status = stale ? 'stale' : 'completed';

  return {
    schemaVersion: TEST_DESIGN_REVIEW_SCHEMA_VERSION,
    status,
    scopeHash: storedScopeHash,
    summary: boundedText(value.summary, 800),
    findings,
    reviewedAt: value.reviewedAt || reviewedAt || null,
    provider: value.provider || provider || 'ollama',
    model: value.model || model || null,
    error: boundedText(value.error, 500) || (status === 'failed' ? 'The local review response could not be validated.' : null),
    diagnostics: diagnostics.slice(0, DIAGNOSTIC_LIMIT),
  };
}

function extractJson(result) {
  const text = typeof result?.response?.text === 'function' ? result.response.text() : '';
  const cleaned = String(text || '').replace(/```json|```/gi, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('Ollama did not return structured Test Design Review JSON.');
  return JSON.parse(match[0]);
}

function trustedReviewPacket(input) {
  const evidence = (Array.isArray(input.evidence) ? input.evidence : []).slice(0, 180).map(item => ({
    id: String(item.id),
    text: boundedText(item.text, 500),
    kind: boundedText(item.kind, 80),
  }));
  return {
    featureSummary: boundedText(input.featureSummary, 800),
    requirementIntelligence: requirementIntelligenceItems(input.requirementIntelligence).slice(0, 180),
    semanticCoverage: {
      status: input.semanticCoverage?.status || 'unavailable',
      items: clone((input.semanticCoverage?.items || []).slice(0, 120)),
      redundancy: clone((input.semanticCoverage?.redundancy || []).slice(0, 12)),
    },
    cases: input.cases.slice(0, 20).map(caseScope),
    gaps: (input.gaps || []).slice(0, 20).map(gap => ({
      id: String(gap.id || ''),
      question: boundedText(gap.question || gap.statement, 240),
      blocking: gap.blocking !== false,
      selectedOptionId: gap.selectedOptionId || null,
      evidenceIds: uniqueStrings(gap.evidenceIds),
    })),
    evidence,
  };
}

function reviewPrompt(packet) {
  return `You are a senior QA reviewer. Review the behavioral quality of an already-generated Test Design.

Reason semantically about strengths, meaningful gaps, weak coverage, overlaps, ambiguity, conflicts, risks, and review priorities. A smaller case set may be stronger than a larger one. Distinguish direct coverage from interaction coverage, negative paths, state transitions, data variations, constraints, and validations.

Rules:
- This review is advisory. Never approve, reject, edit, execute, promote, or recover a case.
- Do not calculate a percentage or numeric quality score.
- Do not demand one test per requirement-intelligence item.
- Preserve explicit, inferred, and unresolved interpretations and high, medium, and low confidence.
- Do not turn ambiguity, conflict, or insufficient evidence into a confirmed requirement.
- Every finding must reference only IDs present in the trusted packet.
- Prioritize only meaningful QA attention. Low-value uncovered behavior may remain intentionally uncovered.
- Return at most 20 concise findings.
- Return JSON only. Do not include lifecycle, approval, readiness, runnable, or execution fields.

Trusted review packet:
${JSON.stringify(packet)}

Return:
{
  "summary": "Concise overall behavioral review without a score",
  "findings": [{
    "type": "strength|gap|weak_coverage|redundancy|ambiguity|conflict|risk|review_priority",
    "title": "Concise finding title",
    "explanation": "Why this matters to QA",
    "priority": "critical|high|medium|low",
    "confidence": "high|medium|low",
    "intelligenceIds": ["trusted intelligence ID"],
    "caseIds": ["trusted case ID"],
    "evidenceIds": ["trusted evidence ID"],
    "rationale": "Optional concise semantic rationale"
  }]
}`;
}

export function createTestDesignReviewService({ generate = null } = {}) {
  async function review(input = {}) {
    const packet = trustedReviewPacket(input);
    const allowedEvidenceIds = packet.evidence.map(item => item.id);
    const scopeHash = testDesignReviewScopeHash({
      featureSummary: packet.featureSummary,
      requirementIntelligence: input.requirementIntelligence,
      semanticCoverage: input.semanticCoverage,
      cases: input.cases,
      gaps: input.gaps,
      evidence: packet.evidence,
    });
    const existing = normalizeTestDesignReview(input.existingReview, {
      requirementIntelligence: input.requirementIntelligence,
      cases: input.cases,
      allowedEvidenceIds,
      scopeHash,
    });
    if (input.existingReview?.scopeHash === scopeHash
      && ['completed', 'failed', 'unavailable'].includes(existing.status)) {
      return { review: existing, called: false, scopeHash };
    }
    if (typeof generate !== 'function') {
      return {
        review: emptyTestDesignReview('unavailable', {
          scopeHash,
          error: 'The local Ollama Test Design Review provider is not configured.',
        }),
        called: false,
        scopeHash,
      };
    }

    const prompt = reviewPrompt(packet);
    let correction = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let result;
      try {
        result = await generate(`${prompt}${correction}`, { maxAttempts: 1 });
      } catch (error) {
        return {
          review: emptyTestDesignReview('failed', {
            scopeHash,
            error: `Local Test Design Review unavailable: ${boundedText(error?.message, 380) || 'Ollama request failed.'}`,
          }),
          called: true,
          scopeHash,
        };
      }
      if (result?._via && result._via !== 'ollama') {
        return {
          review: emptyTestDesignReview('failed', {
            scopeHash,
            error: 'Test Design Review rejected a non-Ollama provider response.',
          }),
          called: true,
          scopeHash,
        };
      }
      try {
        const parsed = extractJson(result);
        const normalized = normalizeTestDesignReview({
          ...parsed,
          status: 'completed',
          scopeHash,
          reviewedAt: new Date().toISOString(),
          provider: 'ollama',
          model: result?._model || null,
        }, {
          requirementIntelligence: input.requirementIntelligence,
          cases: input.cases,
          allowedEvidenceIds,
          scopeHash,
        });
        if (normalized.status !== 'failed') return { review: normalized, called: true, scopeHash };
        correction = `\n\nCORRECTION REQUIRED\nThe previous review contained no valid grounded findings. Return only schema-valid JSON using IDs from the trusted packet.`;
      } catch (error) {
        correction = `\n\nCORRECTION REQUIRED\nThe previous response was invalid: ${boundedText(error.message, 300)}. Return only corrected JSON using IDs from the trusted packet.`;
      }
    }
    return {
      review: emptyTestDesignReview('failed', {
        scopeHash,
        error: 'The local Test Design Review response remained invalid after one corrective retry.',
      }),
      called: true,
      scopeHash,
    };
  }

  return { review };
}

export function projectTestDesignReview(value, context = {}) {
  const review = normalizeTestDesignReview(value, context);
  const byType = type => review.findings.filter(finding => finding.type === type);
  return {
    ...review,
    highPriorityFindings: review.findings.filter(finding => ['critical', 'high'].includes(finding.priority)),
    strengths: byType('strength'),
    gaps: [...byType('gap'), ...byType('weak_coverage')],
    redundancies: byType('redundancy'),
    ambiguitiesAndConflicts: [...byType('ambiguity'), ...byType('conflict')],
    risks: byType('risk'),
    reviewPriorities: byType('review_priority'),
  };
}
