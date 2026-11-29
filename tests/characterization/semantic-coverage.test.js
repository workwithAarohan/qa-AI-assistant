import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createFeatureSessionService } from '../../scripts/ui-testing/feature-session-service.js';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { projectTestDesignReadModel } from '../../scripts/ui-testing/test-design-read-model.js';
import {
  normalizeCaseCoverage,
  normalizeSemanticCoverage,
} from '../../scripts/ui-testing/semantic-coverage.js';

const EVIDENCE_ID = 'description:requirement:1';

function intelligenceItem(id, overrides = {}) {
  return {
    id,
    statement: `${id} behavior is relevant to the feature.`,
    interpretation: 'explicit',
    confidence: 'high',
    evidenceIds: [EVIDENCE_ID],
    ...overrides,
  };
}

function intelligence() {
  return {
    status: 'ready',
    actors: [intelligenceItem('actor')],
    behaviors: [intelligenceItem('behavior')],
    businessRules: [intelligenceItem('rule')],
    constraints: [intelligenceItem('constraint')],
    preconditions: [intelligenceItem('precondition')],
    stateTransitions: [intelligenceItem('transition')],
    positivePaths: [intelligenceItem('positive')],
    negativePaths: [intelligenceItem('negative')],
    validationExpectations: [intelligenceItem('validation')],
    dataDimensions: [intelligenceItem('data')],
    coveragePriorities: [],
    dependencies: [],
    ambiguities: [intelligenceItem('ambiguity', { interpretation: 'unresolved', confidence: 'low' })],
    uncertainties: [intelligenceItem('uncertainty', { interpretation: 'inferred', confidence: 'low' })],
    conflictingRequirements: [intelligenceItem('conflict', { interpretation: 'unresolved', confidence: 'low' })],
  };
}

function relationship(coverageType, intelligenceIds, rationale = 'This case exercises the related behavior.') {
  return { coverageType, intelligenceIds, rationale, evidenceIds: [EVIDENCE_ID] };
}

function response(value) {
  return { response: { text: () => JSON.stringify(value) } };
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-semantic-coverage-'));
  return { root, repository: createUiTestRepository({ root }) };
}

test('semantic coverage preserves model reasoning across coverage categories and uncertainty', () => {
  const requirementIntelligence = intelligence();
  const caseOneCoverage = normalizeCaseCoverage([
    relationship('interaction', ['actor', 'behavior', 'rule']),
    relationship('negative_path', ['negative', 'validation']),
    relationship('state_transition', ['transition']),
    relationship('data_variation', ['data']),
  ], {
    requirementIntelligence,
    allowedEvidenceIds: [EVIDENCE_ID],
    caseId: 'combined-flow',
  });
  const cases = [{ id: 'combined-flow', coverage: caseOneCoverage.coverage }];
  const semanticCoverage = normalizeSemanticCoverage({
    items: [
      { intelligenceId: 'actor', coverageStatus: 'covered', caseIds: ['combined-flow'], rationale: 'The actor performs the combined flow.' },
      { intelligenceId: 'behavior', coverageStatus: 'covered', caseIds: ['combined-flow'], rationale: 'The primary behavior is exercised directly.' },
      { intelligenceId: 'rule', coverageStatus: 'partially_covered', caseIds: ['combined-flow'], rationale: 'The core rule is covered without every variation.' },
      { intelligenceId: 'negative', coverageStatus: 'covered', caseIds: ['combined-flow'], rationale: 'The negative path is asserted.' },
      { intelligenceId: 'validation', coverageStatus: 'covered', caseIds: ['combined-flow'], rationale: 'The validation outcome is asserted.' },
      { intelligenceId: 'transition', coverageStatus: 'covered', caseIds: ['combined-flow'], rationale: 'The state transition is observed.' },
      { intelligenceId: 'data', coverageStatus: 'covered', caseIds: ['combined-flow'], rationale: 'A material data variation is represented.' },
      { intelligenceId: 'constraint', coverageStatus: 'not_covered', caseIds: [], rationale: 'The constraint is outside this focused flow.' },
      { intelligenceId: 'precondition', coverageStatus: 'intentionally_not_covered', caseIds: [], rationale: 'The precondition is setup rather than a dedicated test.' },
      { intelligenceId: 'ambiguity', coverageStatus: 'ambiguous', caseIds: [], rationale: 'The source does not establish one expected outcome.' },
      { intelligenceId: 'conflict', coverageStatus: 'conflicting', caseIds: [], rationale: 'The supplied evidence has conflicting interpretations.' },
      { intelligenceId: 'uncertainty', coverageStatus: 'insufficient_evidence', caseIds: [], rationale: 'The inference is too weak for explicit coverage.' },
      { intelligenceId: 'positive', coverageStatus: 'not_covered', caseIds: [], rationale: 'The positive path is intentionally outside this example.' },
    ],
    redundancy: [],
  }, {
    requirementIntelligence,
    cases,
    allowedEvidenceIds: [EVIDENCE_ID],
  });

  assert.equal(caseOneCoverage.diagnostics.length, 0);
  assert.equal(semanticCoverage.status, 'ready');
  assert.equal(semanticCoverage.items.find(item => item.intelligenceId === 'ambiguity').interpretation, 'unresolved');
  assert.equal(semanticCoverage.items.find(item => item.intelligenceId === 'ambiguity').confidence, 'low');
  assert.equal(semanticCoverage.items.find(item => item.intelligenceId === 'rule').coverageStatus, 'partially_covered');
  assert.equal(semanticCoverage.items.find(item => item.intelligenceId === 'constraint').coverageStatus, 'not_covered');
  assert.equal(semanticCoverage.items.find(item => item.intelligenceId === 'precondition').coverageStatus, 'intentionally_not_covered');
  assert.equal(semanticCoverage.structuralFacts.validRelationships, 4);
  assert.equal('percentage' in semanticCoverage.structuralFacts, false);
});

test('case coverage rejects invalid references, evidence, types, duplicates, and malformed rationale', () => {
  const requirementIntelligence = intelligence();
  const normalized = normalizeCaseCoverage([
    relationship('direct', ['behavior', 'behavior']),
    relationship('direct', ['behavior']),
    relationship('unsupported', ['rule']),
    relationship('validation', ['unknown-intelligence']),
    { coverageType: 'risk', intelligenceIds: ['rule'], rationale: { verbose: true } },
    { ...relationship('constraint', ['constraint']), evidenceIds: ['unknown:evidence'] },
  ], {
    requirementIntelligence,
    allowedEvidenceIds: [EVIDENCE_ID],
    caseId: 'case-one',
  });

  assert.equal(normalized.coverage.length, 1);
  assert.deepEqual(normalized.coverage[0].intelligenceIds, ['behavior']);
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'duplicate_intelligence_reference'));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'duplicate_coverage_relationship'));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'unsupported_coverage_type'));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'invalid_intelligence_reference'));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'invalid_coverage_rationale'));
  assert.ok(normalized.diagnostics.some(entry => entry.code === 'invalid_coverage_evidence'));
});

test('semantic coverage bounds collections and rejects malformed projection and redundancy references', () => {
  const requirementIntelligence = intelligence();
  const coverage = normalizeCaseCoverage(
    Array.from({ length: 14 }, (_, index) => relationship(
      index % 2 ? 'direct' : 'risk',
      index % 3 ? ['behavior'] : ['rule'],
      `Relationship ${index}`,
    )),
    { requirementIntelligence, allowedEvidenceIds: [EVIDENCE_ID], caseId: 'case-one' },
  );
  const cases = [{ id: 'case-one', coverage: coverage.coverage }];
  const semanticCoverage = normalizeSemanticCoverage({
    items: [
      { intelligenceId: 'behavior', coverageStatus: 'covered', caseIds: ['missing-case'], rationale: 'Invalid case reference.' },
      { intelligenceId: 'behavior', coverageStatus: 'covered', caseIds: ['case-one'], rationale: 'Valid projection.' },
      { intelligenceId: 'behavior', coverageStatus: 'covered', caseIds: ['case-one'], rationale: 'Duplicate projection.' },
      { intelligenceId: 'missing', coverageStatus: 'covered', caseIds: ['case-one'], rationale: 'Invalid intelligence.' },
      { intelligenceId: 'rule', coverageStatus: 'invented_status', caseIds: ['case-one'], rationale: 'Invalid status.' },
    ],
    redundancy: [{ caseIds: ['case-one', 'missing-case'], rationale: 'Invalid overlap.' }],
  }, {
    requirementIntelligence,
    cases,
    allowedEvidenceIds: [EVIDENCE_ID],
    relationshipDiagnostics: coverage.diagnostics,
  });

  assert.ok(coverage.diagnostics.some(entry => entry.code === 'case_coverage_bounded'));
  assert.equal(semanticCoverage.status, 'partial');
  assert.ok(semanticCoverage.diagnostics.some(entry => entry.code === 'invalid_case_reference'));
  assert.ok(semanticCoverage.diagnostics.some(entry => entry.code === 'duplicate_coverage_projection'));
  assert.ok(semanticCoverage.diagnostics.some(entry => entry.code === 'invalid_intelligence_reference'));
  assert.ok(semanticCoverage.diagnostics.some(entry => entry.code === 'unsupported_coverage_status'));
  assert.ok(semanticCoverage.diagnostics.some(entry => entry.code === 'invalid_redundancy_reasoning'));
});

test('the existing generation call returns multi-intelligence coverage without adding an LLM call', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Team invitations',
    goal: 'Workspace administrators invite teammates and see pending access.',
    featureName: 'Team invitations',
  });
  const prompts = [];
  const generate = async prompt => {
    prompts.push(prompt);
    if (prompts.length === 1) {
      return response({
        featureSummary: 'Workspace administrators invite teammates and see pending access.',
        requirementIntelligence: {
          actors: [intelligenceItem('admin')],
          behaviors: [intelligenceItem('invite')],
          stateTransitions: [intelligenceItem('pending')],
        },
        gaps: [],
      });
    }
    return response({
      testCases: [{
        id: 'invite_and_track',
        title: 'Invite and track',
        objective: 'Confirm an administrator can invite a teammate and see pending access.',
        expectedResults: ['The invitation is shown as pending.'],
        priority: 'high',
        layer: 'API',
        evidenceIds: [EVIDENCE_ID],
        coverage: [relationship('interaction', ['admin', 'invite', 'pending'])],
      }],
      semanticCoverage: {
        items: [
          { intelligenceId: 'admin', coverageStatus: 'covered', caseIds: ['invite_and_track'], rationale: 'The administrator performs the flow.' },
          { intelligenceId: 'invite', coverageStatus: 'covered', caseIds: ['invite_and_track'], rationale: 'The invitation behavior is exercised.' },
          { intelligenceId: 'pending', coverageStatus: 'covered', caseIds: ['invite_and_track'], rationale: 'The resulting state is asserted.' },
        ],
        redundancy: [],
      },
    });
  };
  const service = createFeatureSessionService({ repository, generate });

  const result = await service.analyze('testapp', session.id);

  assert.equal(prompts.length, 2, 'analysis and generation remain the only two logical LLM calls');
  assert.match(prompts[1], /smallest strong set of cases/);
  assert.match(prompts[1], /One case may cover several intelligence items/);
  assert.equal(result.analysis.proposedCases.length, 1);
  assert.equal(result.analysis.proposedCases[0].layer, 'UI', 'the current intake runner must not accept a model-selected non-runnable layer');
  assert.deepEqual(result.analysis.proposedCases[0].coverage[0].intelligenceIds, ['admin', 'invite', 'pending']);
  assert.equal(result.analysis.semanticCoverage.status, 'ready');
  assert.equal(result.analysis.semanticCoverage.structuralFacts.referencedItems, 3);
});

test('malformed or missing model coverage cannot break compatible case generation', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Save settings',
    goal: 'Users save settings and see a confirmation.',
    featureName: 'Settings',
  });
  let calls = 0;
  const service = createFeatureSessionService({
    repository,
    generate: async () => response(++calls === 1 ? {
      featureSummary: 'Users save settings and see a confirmation.',
      requirementIntelligence: { behaviors: [intelligenceItem('save')] },
      gaps: [],
    } : {
      testCases: [{
        id: 'save_settings',
        title: 'Save settings',
        objective: 'Confirm settings can be saved.',
        expectedResults: ['A confirmation is visible.'],
        priority: 'high',
        evidenceIds: [EVIDENCE_ID],
        coverage: [relationship('invented_type', ['missing-intelligence'])],
      }],
      semanticCoverage: { items: [{ intelligenceId: 'invented', coverageStatus: 'covered', caseIds: ['save_settings'], rationale: 'Invalid.' }] },
    }),
  });

  const result = await service.analyze('testapp', session.id);
  assert.equal(calls, 2);
  assert.equal(result.analysis.proposedCases.length, 1);
  assert.deepEqual(result.analysis.proposedCases[0].coverage, []);
  assert.equal(result.analysis.semanticCoverage.status, 'partial');
  assert.ok(result.analysis.semanticCoverage.diagnostics.length > 0);
});

test('repository restoration preserves valid coverage and discards malformed historical references', t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Coverage persistence',
    goal: 'Users exercise behavior with persisted semantic coverage.',
    featureName: 'Coverage',
  });
  const testCase = {
    id: 'covered-case',
    title: 'Covered case',
    objective: 'Exercise covered behavior.',
    expectedResults: ['The behavior succeeds.'],
    priority: 'high',
    evidenceIds: [EVIDENCE_ID],
    coverage: [
      relationship('direct', ['behavior']),
      relationship('direct', ['unknown-intelligence'], 'This malformed relationship must be discarded.'),
    ],
  };
  repository.updateSession('testapp', session.id, {
    analysisStatus: 'ready',
    draftCases: [testCase],
    analysis: {
      id: 'analysis-one',
      status: 'ready',
      facts: [{ id: EVIDENCE_ID, kind: 'requirement', text: 'The behavior succeeds.' }],
      conflicts: [],
      requirementIntelligence: { behaviors: [intelligenceItem('behavior')] },
      proposedCases: [testCase],
      semanticCoverage: {
        items: [
          { intelligenceId: 'behavior', coverageStatus: 'covered', caseIds: ['covered-case'], rationale: 'The case directly covers the behavior.' },
          { intelligenceId: 'unknown-intelligence', coverageStatus: 'covered', caseIds: ['covered-case'], rationale: 'Malformed historical reference.' },
        ],
      },
    },
  });

  const restored = repository.getSession('testapp', session.id);
  assert.equal(restored.draftCases[0].coverage.length, 1);
  assert.equal(restored.draftCases[0].coverage[0].intelligenceIds[0], 'behavior');
  assert.equal(restored.analysis.semanticCoverage.items.length, 1);
  assert.equal(restored.analysis.semanticCoverage.items[0].intelligenceId, 'behavior');
  assert.ok(restored.analysis.semanticCoverage.diagnostics.some(entry => entry.code === 'invalid_intelligence_reference'));

  const legacy = repository.createSession('testapp', {
    title: 'Legacy coverage',
    goal: 'Legacy sessions remain usable without semantic coverage.',
    featureName: 'Legacy',
  });
  assert.equal(repository.getSession('testapp', legacy.id).analysis.semanticCoverage.status, 'unavailable');
});

test('semantic coverage is advisory and cannot alter approval or runnable state', () => {
  const proposal = {
    id: 'case-one',
    title: 'Case one',
    objective: 'Exercise case one.',
    expectedResults: ['Case one succeeds.'],
    priority: 'high',
    coverage: [relationship('direct', ['behavior'])],
  };
  const candidate = {
    id: proposal.id,
    originalProposal: proposal,
    currentProposal: proposal,
    sourceRequirement: { evidenceIds: [EVIDENCE_ID] },
    priority: 'high',
    status: 'preflight_passed',
    selected: true,
    compilation: { status: 'passed', planHash: 'plan-hash' },
    preflight: { status: 'passed', result: { caseId: proposal.id, status: 'passed' } },
    decision: null,
    finalScope: { included: true, reason: 'preflight_passed' },
  };
  const session = {
    id: 'session-one',
    status: 'active',
    planId: 'plan-one',
    candidateCases: [candidate],
    draftCases: [proposal],
    analysis: {
      facts: [{ id: EVIDENCE_ID }],
      conflicts: [],
      requirementIntelligence: { behaviors: [intelligenceItem('behavior')] },
      semanticCoverage: {
        items: [{
          intelligenceId: 'behavior',
          coverageStatus: 'not_covered',
          caseIds: [],
          rationale: 'This contradictory advisory claim must not change readiness.',
        }],
      },
    },
  };
  const plan = {
    id: 'plan-one',
    status: 'ready',
    preparationStatus: 'ready',
    items: [{ draftCaseId: 'case-one', title: 'Case one', steps: [{ action: 'navigate', value: '/team' }] }],
  };

  const projection = projectTestDesignReadModel({ session, plan });
  assert.equal(projection.counts.runnable, 1);
  assert.equal(projection.readiness.allowedToExecute, true);
  assert.ok(projection.semanticCoverage.diagnostics.some(entry => entry.code === 'contradictory_coverage_claim'));
});
