import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createFeatureSessionService } from '../../scripts/ui-testing/feature-session-service.js';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { projectTestDesignActivity } from '../../scripts/ui-testing/test-design-activity.js';
import { projectTestDesignReadModel } from '../../scripts/ui-testing/test-design-read-model.js';
import { normalizeSemanticCoverage } from '../../scripts/ui-testing/semantic-coverage.js';
import {
  createTestDesignReviewService,
  normalizeTestDesignReview,
  testDesignReviewScopeHash,
} from '../../scripts/ui-testing/test-design-review.js';

const EVIDENCE_ID = 'description:requirement:1';

function intelligenceItem(id, overrides = {}) {
  return {
    id,
    statement: `${id} is relevant to this feature.`,
    interpretation: 'explicit',
    confidence: 'high',
    evidenceIds: [EVIDENCE_ID],
    ...overrides,
  };
}

function requirementIntelligence() {
  return {
    status: 'ready',
    behaviors: [intelligenceItem('save_behavior')],
    negativePaths: [intelligenceItem('save_error')],
    ambiguities: [intelligenceItem('save_ambiguity', {
      interpretation: 'unresolved',
      confidence: 'low',
    })],
  };
}

function cases() {
  return [{
    id: 'save_settings',
    title: 'Save settings',
    objective: 'Confirm valid settings are saved.',
    expectedResults: ['A success confirmation is visible.'],
    priority: 'high',
    evidenceIds: [EVIDENCE_ID],
    coverage: [],
  }, {
    id: 'reject_invalid_settings',
    title: 'Reject invalid settings',
    objective: 'Confirm invalid settings are rejected.',
    expectedResults: ['An error is visible.'],
    priority: 'critical',
    evidenceIds: [EVIDENCE_ID],
    coverage: [],
  }];
}

function semanticCoverage() {
  return {
    status: 'ready',
    items: [{
      intelligenceId: 'save_behavior',
      coverageStatus: 'covered',
      caseIds: ['save_settings'],
      rationale: 'The positive save flow is covered.',
    }, {
      intelligenceId: 'save_error',
      coverageStatus: 'covered',
      caseIds: ['reject_invalid_settings'],
      rationale: 'The negative save flow is covered.',
    }, {
      intelligenceId: 'save_ambiguity',
      coverageStatus: 'ambiguous',
      caseIds: [],
      rationale: 'The source does not resolve this behavior.',
    }],
    redundancy: [],
  };
}

function modelResponse(value, extras = {}) {
  return {
    response: { text: () => JSON.stringify(value) },
    _via: 'ollama',
    _model: 'test-local-model',
    ...extras,
  };
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-test-design-review-'));
  return { root, repository: createUiTestRepository({ root }) };
}

function validReview() {
  return {
    summary: 'The core flows are represented, with one unresolved requirement needing QA attention.',
    findings: [{
      type: 'strength',
      title: 'Positive and negative flows are represented',
      explanation: 'The proposal covers successful saves and rejected invalid input.',
      priority: 'high',
      confidence: 'high',
      intelligenceIds: ['save_behavior', 'save_error'],
      caseIds: ['save_settings', 'reject_invalid_settings'],
      evidenceIds: [EVIDENCE_ID],
    }, {
      type: 'ambiguity',
      title: 'Unresolved save behavior remains',
      explanation: 'The sources do not establish the expected behavior for this condition.',
      priority: 'medium',
      confidence: 'low',
      intelligenceIds: ['save_ambiguity'],
      caseIds: [],
      evidenceIds: [EVIDENCE_ID],
    }],
  };
}

test('review normalization accepts bounded grounded findings and preserves requirement interpretation', () => {
  const reviewTypes = ['strength', 'gap', 'weak_coverage', 'redundancy', 'ambiguity', 'conflict', 'risk', 'review_priority'];
  const normalized = normalizeTestDesignReview({
    status: 'completed',
    summary: 'Advisory review complete.',
    findings: reviewTypes.map((type, index) => ({
      type,
      title: `${type} finding`,
      explanation: `Grounded explanation ${index}.`,
      priority: index === 0 ? 'critical' : 'medium',
      confidence: type === 'ambiguity' ? 'low' : 'high',
      intelligenceIds: [type === 'ambiguity' ? 'save_ambiguity' : 'save_behavior'],
      caseIds: type === 'ambiguity' ? [] : ['save_settings'],
      evidenceIds: [EVIDENCE_ID],
    })),
  }, {
    requirementIntelligence: requirementIntelligence(),
    cases: cases(),
    allowedEvidenceIds: [EVIDENCE_ID],
    scopeHash: 'scope-one',
  });

  assert.equal(normalized.status, 'completed');
  assert.equal(normalized.findings.length, reviewTypes.length);
  assert.equal(new Set(normalized.findings.map(finding => finding.id)).size, reviewTypes.length);
  const ambiguity = normalized.findings.find(finding => finding.type === 'ambiguity');
  assert.equal(ambiguity.requirementContext[0].interpretation, 'unresolved');
  assert.equal(ambiguity.requirementContext[0].confidence, 'low');
  assert.equal('score' in normalized, false);
});

test('review validation rejects unknown references, invalid enums, duplicates, and ungrounded findings', () => {
  const base = {
    type: 'gap',
    title: 'Missing behavior',
    explanation: 'A meaningful behavior is not represented.',
    priority: 'high',
    confidence: 'medium',
    intelligenceIds: ['save_behavior'],
    caseIds: ['save_settings'],
    evidenceIds: [EVIDENCE_ID],
  };
  const normalized = normalizeTestDesignReview({
    status: 'completed',
    findings: [
      base,
      { ...base },
      { ...base, title: 'Unknown requirement', intelligenceIds: ['invented'] },
      { ...base, title: 'Unknown case', caseIds: ['invented'] },
      { ...base, title: 'Unknown evidence', evidenceIds: ['invented'] },
      { ...base, title: 'Invalid type', type: 'quality_score' },
      { ...base, title: 'Invalid priority', priority: 'urgent' },
      { ...base, title: 'Invalid confidence', confidence: 'certain' },
      { ...base, title: 'Ungrounded', intelligenceIds: [], caseIds: [], evidenceIds: [] },
    ],
  }, {
    requirementIntelligence: requirementIntelligence(),
    cases: cases(),
    allowedEvidenceIds: [EVIDENCE_ID],
    scopeHash: 'scope-one',
  });

  assert.equal(normalized.status, 'completed');
  assert.equal(normalized.findings.length, 1);
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'duplicate_finding'));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'invalid_reference'));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'invalid_finding_type'));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'invalid_priority'));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'invalid_confidence'));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'ungrounded_finding'));
});

test('review bounds findings and text while preserving valid partial output', () => {
  const findings = Array.from({ length: 28 }, (_, index) => ({
    type: index === 4 ? 'invented_type' : 'risk',
    title: `Risk ${index} ${'x'.repeat(180)}`,
    explanation: `Explanation ${index} ${'y'.repeat(800)}`,
    priority: 'medium',
    confidence: 'medium',
    intelligenceIds: ['save_behavior'],
    caseIds: ['save_settings'],
    evidenceIds: [EVIDENCE_ID],
  }));
  const normalized = normalizeTestDesignReview({
    status: 'completed',
    summary: 'z'.repeat(1200),
    findings,
  }, {
    requirementIntelligence: requirementIntelligence(),
    cases: cases(),
    allowedEvidenceIds: [EVIDENCE_ID],
    scopeHash: 'scope-bounded',
  });

  assert.equal(normalized.status, 'completed');
  assert.equal(normalized.findings.length, 19);
  assert.equal(normalized.summary.length, 800);
  assert.ok(normalized.findings.every(finding => finding.title.length <= 140));
  assert.ok(normalized.findings.every(finding => finding.explanation.length <= 700));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'invalid_finding_type'));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'findings_bounded'));
});

test('the local review service runs once per unchanged design scope and reassesses changed coverage', async () => {
  let calls = 0;
  const prompts = [];
  const service = createTestDesignReviewService({
    generate: async prompt => {
      calls += 1;
      prompts.push(prompt);
      return modelResponse(validReview());
    },
  });
  const input = {
    featureSummary: 'Users save valid settings and receive feedback.',
    requirementIntelligence: requirementIntelligence(),
    semanticCoverage: semanticCoverage(),
    cases: cases(),
    gaps: [],
    evidence: [{ id: EVIDENCE_ID, text: 'Users must receive save feedback.', kind: 'requirement' }],
  };

  const first = await service.review(input);
  const repeated = await service.review({ ...input, existingReview: first.review });
  const changedCases = cases();
  changedCases[0].objective = 'Confirm valid settings and notification preferences are saved.';
  const changed = await service.review({ ...input, cases: changedCases, existingReview: first.review });

  assert.equal(calls, 2);
  assert.equal(first.called, true);
  assert.equal(repeated.called, false);
  assert.equal(changed.called, true);
  assert.notEqual(first.scopeHash, changed.scopeHash);
  assert.match(prompts[0], /requirementIntelligence/);
  assert.match(prompts[0], /semanticCoverage/);
  assert.match(prompts[0], /This review is advisory/);
  assert.match(prompts[0], /Do not calculate a percentage or numeric quality score/);
});

test('review provider failures and malformed responses degrade without blocking the proposal', async () => {
  const unavailable = createTestDesignReviewService({
    generate: async () => { throw new Error('local provider unavailable'); },
  });
  const malformedCalls = [];
  const malformed = createTestDesignReviewService({
    generate: async prompt => {
      malformedCalls.push(prompt);
      return { response: { text: () => 'not json' }, _via: 'ollama' };
    },
  });
  const wrongProvider = createTestDesignReviewService({
    generate: async () => modelResponse(validReview(), { _via: 'gemini' }),
  });
  const timedOut = createTestDesignReviewService({
    generate: async () => { throw new DOMException('The local review timed out.', 'TimeoutError'); },
  });
  const input = {
    featureSummary: 'Users save settings.',
    requirementIntelligence: requirementIntelligence(),
    semanticCoverage: semanticCoverage(),
    cases: cases(),
    evidence: [{ id: EVIDENCE_ID, text: 'Users save settings.' }],
  };

  assert.equal((await unavailable.review(input)).review.status, 'failed');
  assert.equal((await malformed.review(input)).review.status, 'failed');
  assert.equal(malformedCalls.length, 2, 'one corrective retry is allowed for malformed local output');
  assert.equal((await wrongProvider.review(input)).review.status, 'failed');
  assert.equal((await timedOut.review(input)).review.status, 'failed');
});

test('review remains useful with missing intelligence and semantic coverage', async () => {
  const service = createTestDesignReviewService({
    generate: async () => modelResponse({
      summary: 'The proposal has one grounded execution risk.',
      findings: [{
        type: 'risk',
        title: 'Single flow carries the proposal',
        explanation: 'The current proposal relies on one case for the observable behavior.',
        priority: 'medium',
        confidence: 'medium',
        intelligenceIds: [],
        caseIds: ['save_settings'],
        evidenceIds: [EVIDENCE_ID],
      }],
    }),
  });
  const result = await service.review({
    featureSummary: 'Users save settings.',
    requirementIntelligence: null,
    semanticCoverage: null,
    cases: [cases()[0]],
    evidence: [{ id: EVIDENCE_ID, text: 'Users save settings.' }],
  });

  assert.equal(result.review.status, 'completed');
  assert.equal(result.review.findings.length, 1);
  assert.deepEqual(result.review.findings[0].intelligenceIds, []);
});

test('feature analysis adds exactly one Ollama review operation after the existing two calls', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Save settings',
    goal: 'Users save settings and receive visible feedback.',
    featureName: 'Settings',
  });
  const generationPrompts = [];
  const reviewPrompts = [];
  const generate = async prompt => {
    generationPrompts.push(prompt);
    if (generationPrompts.length === 1) {
      return modelResponse({
        featureSummary: 'Users save settings and receive visible feedback.',
        requirementIntelligence: {
          behaviors: [intelligenceItem('save_behavior')],
          negativePaths: [intelligenceItem('save_error')],
        },
        gaps: [],
      });
    }
    return modelResponse({
      testCases: cases(),
      semanticCoverage: semanticCoverage(),
    });
  };
  const service = createFeatureSessionService({
    repository,
    generate,
    reviewGenerate: async prompt => {
      reviewPrompts.push(prompt);
      return modelResponse(validReview());
    },
  });

  const result = await service.analyze('testapp', session.id);

  assert.equal(generationPrompts.length, 2);
  assert.equal(reviewPrompts.length, 1);
  assert.equal(result.analysis.status, 'ready');
  assert.equal(result.analysis.testDesignReview.status, 'completed');
  assert.equal(result.analysis.proposedCases.length, 2);
  assert.equal(result.analysis.proposalStatus, 'pending');
});

test('repository restores valid reviews, marks changed scopes stale, and keeps legacy sessions readable', t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Review persistence',
    goal: 'Users save settings.',
    featureName: 'Settings',
  });
  const proposedCases = cases();
  const analysis = {
    id: 'analysis-review',
    status: 'ready',
    featureSummary: 'Users save settings.',
    facts: [{ id: EVIDENCE_ID, kind: 'requirement', text: 'Users save settings.' }],
    conflicts: [],
    gaps: [],
    requirementIntelligence: requirementIntelligence(),
    semanticCoverage: semanticCoverage(),
    proposedCases,
  };
  analysis.semanticCoverage = normalizeSemanticCoverage(analysis.semanticCoverage, {
    requirementIntelligence: analysis.requirementIntelligence,
    cases: proposedCases,
    allowedEvidenceIds: [EVIDENCE_ID],
  });
  const scopeHash = testDesignReviewScopeHash({
    featureSummary: analysis.featureSummary,
    requirementIntelligence: analysis.requirementIntelligence,
    semanticCoverage: analysis.semanticCoverage,
    cases: proposedCases,
    gaps: [],
    evidence: analysis.facts,
  });
  analysis.testDesignReview = normalizeTestDesignReview({
    ...validReview(),
    status: 'completed',
    scopeHash,
    reviewedAt: new Date().toISOString(),
  }, {
    requirementIntelligence: analysis.requirementIntelligence,
    cases: proposedCases,
    allowedEvidenceIds: [EVIDENCE_ID],
    scopeHash,
  });
  repository.updateSession('testapp', session.id, {
    analysisStatus: 'ready',
    analysis,
    draftCases: proposedCases,
  });

  const restored = repository.getSession('testapp', session.id);
  assert.equal(restored.analysis.testDesignReview.status, 'completed');
  assert.equal(restored.analysis.testDesignReview.findings.length, 2);

  const changed = structuredClone(restored.analysis);
  changed.proposedCases[0].objective = 'Changed objective invalidates the previous advisory review.';
  repository.updateSession('testapp', session.id, { analysis: changed });
  assert.equal(repository.getSession('testapp', session.id).analysis.testDesignReview.status, 'stale');

  const legacy = repository.createSession('testapp', {
    title: 'Legacy session',
    goal: 'Older Test Designs remain readable.',
    featureName: 'Legacy',
  });
  assert.equal(repository.getSession('testapp', legacy.id).analysis.testDesignReview.status, 'unavailable');

  const malformed = repository.createSession('testapp', {
    title: 'Malformed historical review',
    goal: 'Malformed review data cannot become trusted.',
    featureName: 'Settings',
  });
  const malformedAnalysis = structuredClone(analysis);
  malformedAnalysis.testDesignReview = {
    status: 'completed',
    scopeHash,
    findings: [{
      type: 'gap',
      title: 'Invented gap',
      explanation: 'This finding references evidence outside the stored scope.',
      priority: 'high',
      confidence: 'high',
      intelligenceIds: ['invented-intelligence'],
      caseIds: ['invented-case'],
      evidenceIds: ['invented-evidence'],
    }],
  };
  repository.updateSession('testapp', malformed.id, {
    analysisStatus: 'ready',
    analysis: malformedAnalysis,
    draftCases: proposedCases,
  });
  const restoredMalformed = repository.getSession('testapp', malformed.id).analysis.testDesignReview;
  assert.equal(restoredMalformed.status, 'failed');
  assert.equal(restoredMalformed.findings.length, 0);
  assert.ok(restoredMalformed.diagnostics.some(entry => entry.code === 'invalid_reference'));
});

test('advisory review cannot change lifecycle blockers, approval, or runnable scope', () => {
  const proposedCase = cases()[0];
  const candidate = {
    id: proposedCase.id,
    originalProposal: proposedCase,
    currentProposal: proposedCase,
    sourceRequirement: { evidenceIds: [EVIDENCE_ID] },
    priority: 'high',
    status: 'preflight_passed',
    selected: true,
    compilation: { status: 'passed', planHash: 'plan-hash' },
    preflight: { status: 'passed', result: { caseId: proposedCase.id, status: 'passed' } },
    decision: null,
    finalScope: { included: true, reason: 'preflight_passed' },
  };
  const session = {
    id: 'session-review-safety',
    status: 'active',
    planId: 'plan-review-safety',
    candidateCases: [candidate],
    draftCases: [proposedCase],
    analysis: {
      featureSummary: 'Users save settings.',
      facts: [{ id: EVIDENCE_ID, kind: 'requirement', text: 'Users save settings.' }],
      conflicts: [],
      gaps: [],
      requirementIntelligence: requirementIntelligence(),
      semanticCoverage: semanticCoverage(),
      proposedCases: [proposedCase],
      testDesignReview: {
        ...validReview(),
        status: 'completed',
        scopeHash: 'deliberately-stale-review',
      },
    },
  };
  const plan = {
    id: 'plan-review-safety',
    status: 'ready',
    preparationStatus: 'ready',
    items: [{ draftCaseId: proposedCase.id, title: proposedCase.title, steps: [{ action: 'navigate', value: '/settings' }] }],
  };

  const projection = projectTestDesignReadModel({ session, plan });
  assert.equal(projection.counts.runnable, 1);
  assert.equal(projection.readiness.allowedToExecute, true);
  assert.deepEqual(projection.blockers, []);
  assert.equal(projection.testDesignReview.status, 'stale');
});

test('activity exposes one advisory review milestone rather than one row per finding', () => {
  const review = normalizeTestDesignReview({
    ...validReview(),
    status: 'completed',
    scopeHash: 'activity-scope',
    reviewedAt: '2026-08-21T10:00:00.000Z',
  }, {
    requirementIntelligence: requirementIntelligence(),
    cases: cases(),
    allowedEvidenceIds: [EVIDENCE_ID],
    scopeHash: 'activity-scope',
  });
  const timeline = projectTestDesignActivity({
    intake: {
      id: 'intake-review-activity',
      status: 'waiting_for_confirmation',
      updatedAt: '2026-08-21T10:00:00.000Z',
      proposedCases: cases(),
      selectedCaseIds: cases().map(testCase => testCase.id),
      analysis: {
        status: 'ready',
        proposalStatus: 'pending',
        proposedCases: cases(),
        testDesignReview: review,
      },
    },
  });

  const reviewActivities = timeline.activities.filter(activity => activity.type === 'test_design_review');
  assert.equal(reviewActivities.length, 1);
  assert.equal(reviewActivities[0].status, 'completed');
  assert.equal(reviewActivities[0].evidence.findingCount, 2);
  assert.notEqual(reviewActivities[0].commentary.llmUsed, true);
});

test('production wiring and UI keep review local, advisory, accessible, and bounded', () => {
  const server = fs.readFileSync(path.resolve('scripts/server/websocket-server.js'), 'utf8');
  const reviewSource = fs.readFileSync(path.resolve('scripts/ui-testing/test-design-review.js'), 'utf8');
  const intakeUi = fs.readFileSync(path.resolve('public/assets/js/app.js'), 'utf8');
  const sessionUi = fs.readFileSync(path.resolve('public/assets/js/features/ui-testing.js'), 'utf8');
  const css = fs.readFileSync(path.resolve('public/assets/styles/app.css'), 'utf8');

  assert.match(server, /generate:\s*llmOllama/);
  assert.match(server, /reviewGenerate:\s*llmOllama/);
  assert.doesNotMatch(reviewSource, /Gemini|GoogleGenerativeAI/);
  assert.match(intakeUi, /aria-label="AI Test Design Review"/);
  assert.match(sessionUi, /aria-label="Test Design advisory review"/);
  assert.doesNotMatch(intakeUi, /JSON\.stringify\(analysis\.testDesignReview/);
  assert.match(css, /\.design-review-sections>section\{min-width:0\}/);
  assert.match(css, /@media\(max-width:760px\)\{\.design-review-sections\{grid-template-columns:1fr\}/);
});
