import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createUiTestRepository } from '../../scripts/ui-testing/repository.js';
import { createFeatureSessionService } from '../../scripts/ui-testing/feature-session-service.js';
import {
  REQUIREMENT_INTELLIGENCE_FIELDS,
  normalizeRequirementIntelligence,
  requirementIntelligenceForPrompt,
  requirementIntelligenceHasContent,
} from '../../scripts/ui-testing/requirement-intelligence.js';

const SOURCE_EVIDENCE = 'description:requirement:1';
const BROWSER_EVIDENCE = 'browser:route:team';

function item(id, statement, overrides = {}) {
  return {
    id,
    statement,
    interpretation: 'explicit',
    confidence: 'high',
    evidenceIds: [SOURCE_EVIDENCE],
    ...overrides,
  };
}

function completeIntelligence() {
  return {
    actors: [item('workspace_admin', 'Workspace administrators invite teammates.')],
    behaviors: [item('invite_member', 'An administrator submits a teammate invitation.')],
    businessRules: [item('unique_email', 'Existing members cannot be invited again.')],
    constraints: [item('same_workspace', 'Invitations remain inside the current workspace.')],
    preconditions: [item('team_access', 'The administrator has access to Team settings.')],
    stateTransitions: [item('pending_transition', 'A valid submission creates a Pending invitation.')],
    positivePaths: [item('valid_invitation', 'A valid work email and role create an invitation.')],
    negativePaths: [item('duplicate_invitation', 'A duplicate email is rejected.')],
    validationExpectations: [item('email_validation', 'Invalid work email input displays an error.')],
    dataDimensions: [item('role_variation', 'Viewer, Editor, and Admin roles require coverage.')],
    coveragePriorities: [item('invitation_priority', 'Invitation creation is critical coverage.', {
      interpretation: 'inferred',
      confidence: 'medium',
      priority: 'critical',
      rationale: 'It is the primary state-changing workflow.',
    })],
    dependencies: [item('team_page_dependency', 'Invitation behavior depends on Team access.')],
    ambiguities: [item('pending_lifetime', 'The lifetime of Pending status is not specified.', {
      interpretation: 'unresolved',
      confidence: 'low',
    })],
    uncertainties: [item('delivery_timing', 'Invitation delivery timing is not established.', {
      interpretation: 'unresolved',
      confidence: 'low',
    })],
    conflictingRequirements: [item('role_conflict', 'Role behavior conflicts across two supplied facts.', {
      interpretation: 'unresolved',
      confidence: 'low',
      evidenceIds: [SOURCE_EVIDENCE, BROWSER_EVIDENCE],
    })],
  };
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-requirement-intelligence-'));
  return { root, repository: createUiTestRepository({ root }) };
}

function response(value) {
  return { response: { text: () => JSON.stringify(value) } };
}

test('requirement intelligence preserves every supported reasoning dimension with evidence', () => {
  const intelligence = normalizeRequirementIntelligence(completeIntelligence(), {
    sourceEvidenceIds: [SOURCE_EVIDENCE],
    browserEvidenceIds: [BROWSER_EVIDENCE],
  });

  assert.equal(intelligence.status, 'ready');
  for (const field of REQUIREMENT_INTELLIGENCE_FIELDS) {
    assert.equal(intelligence[field].length, 1, `${field} should be preserved`);
    assert.ok(intelligence[field][0].evidenceIds.length > 0);
  }
  assert.equal(intelligence.actors[0].interpretation, 'explicit');
  assert.equal(intelligence.coveragePriorities[0].priority, 'critical');
  assert.equal(intelligence.ambiguities[0].interpretation, 'unresolved');
});

test('invalid evidence and unsupported enum values cannot become trusted intelligence', () => {
  const intelligence = normalizeRequirementIntelligence({
    actors: [item('valid_actor', 'A workspace administrator uses the feature.')],
    behaviors: [item('invented_behavior', 'An invented behavior occurs.', { evidenceIds: ['invented:evidence:1'] })],
    businessRules: [item('unsupported_rule', 'A rule exists.', { interpretation: 'certainly_true' })],
    negativePaths: [item('unsupported_confidence', 'A negative path exists.', { confidence: 'absolute' })],
    constraints: [item('missing_evidence', 'A constraint is claimed without evidence.', { evidenceIds: [] })],
  }, { sourceEvidenceIds: [SOURCE_EVIDENCE] });

  assert.equal(intelligence.status, 'partial');
  assert.equal(intelligence.actors.length, 1);
  assert.equal(intelligence.behaviors.length, 0);
  assert.equal(intelligence.businessRules.length, 0);
  assert.equal(intelligence.negativePaths.length, 0);
  assert.equal(intelligence.constraints.length, 0);
  assert.ok(intelligence.diagnostics.some(entry => entry.code === 'invalid_evidence'));
  assert.ok(intelligence.diagnostics.some(entry => entry.code === 'unsupported_interpretation'));
  assert.ok(intelligence.diagnostics.some(entry => entry.code === 'unsupported_confidence'));
  assert.ok(intelligence.diagnostics.some(entry => entry.code === 'missing_evidence'));
  assert.doesNotMatch(requirementIntelligenceForPrompt(intelligence), /invented behavior/i);
});

test('malformed, partial, and empty requirement intelligence degrade safely', () => {
  const malformed = normalizeRequirementIntelligence('not-an-object', { sourceEvidenceIds: [SOURCE_EVIDENCE] });
  assert.equal(malformed.status, 'unavailable');
  assert.equal(requirementIntelligenceHasContent(malformed), false);

  const partial = normalizeRequirementIntelligence({
    actors: [item('admin', 'An administrator uses the feature.')],
    behaviors: 'invalid collection',
  }, { sourceEvidenceIds: [SOURCE_EVIDENCE] });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.actors.length, 1);
  assert.ok(partial.diagnostics.some(entry => entry.code === 'invalid_collection'));

  const empty = normalizeRequirementIntelligence(undefined, { sourceEvidenceIds: [SOURCE_EVIDENCE] });
  assert.equal(empty.status, 'unavailable');
  assert.deepEqual(empty.actors, []);

  const oversized = normalizeRequirementIntelligence({
    actors: Array.from({ length: 25 }, (_, index) => item(`actor_${index}`, `Actor ${index} uses the feature.`)),
  }, { sourceEvidenceIds: [SOURCE_EVIDENCE] });
  assert.equal(oversized.actors.length, 20);
  assert.ok(oversized.diagnostics.some(entry => entry.code === 'collection_bounded'));
});

test('the existing analysis call produces intelligence and the existing generation call receives it', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Team invitations',
    goal: 'Workspace administrators should invite teammates and see a pending invitation.',
    featureName: 'Team invitations',
  });
  const prompts = [];
  const generate = async prompt => {
    prompts.push(prompt);
    if (prompts.length === 1) {
      return response({
        featureSummary: 'Workspace administrators invite teammates and track pending access.',
        requirementIntelligence: {
          actors: [item('workspace_admin', 'Workspace administrators invite teammates.')],
          behaviors: [item('pending_invitation', 'A successful invitation becomes Pending.', {
            interpretation: 'inferred',
            confidence: 'medium',
          })],
          negativePaths: [item('invalid_invitation', 'Invalid invitation input must be rejected.')],
          coveragePriorities: [item('primary_flow', 'The invitation flow is high-priority coverage.', {
            interpretation: 'inferred',
            confidence: 'medium',
            priority: 'high',
          })],
        },
        gaps: [],
      });
    }
    return response({
      testCases: [{
        id: 'invite_teammate',
        title: 'Invite a teammate',
        objective: 'Confirm a valid invitation becomes pending.',
        preconditions: [],
        expectedResults: ['A pending invitation is shown.'],
        priority: 'high',
        evidenceIds: [SOURCE_EVIDENCE],
      }],
    });
  };
  const service = createFeatureSessionService({ repository, generate });

  const result = await service.analyze('testapp', session.id);

  assert.equal(prompts.length, 2, 'analysis and generation remain the only two logical LLM calls');
  assert.equal(result.analysis.requirementIntelligence.status, 'ready');
  assert.equal(result.analysis.requirementIntelligence.behaviors[0].interpretation, 'inferred');
  assert.match(prompts[1], /Requirement intelligence from the existing analysis call/);
  assert.match(prompts[1], /A successful invitation becomes Pending/);
  assert.match(prompts[1], /coverage signals, not a mechanical one-case-per-item checklist/);
  assert.doesNotMatch(prompts[1], /return at least one distinct case for every group/i);
  assert.equal(result.analysis.proposedCases.length, 1);
});

test('missing intelligence preserves the existing analysis and generation path', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Save settings',
    goal: 'Users should save settings and see a confirmation.',
    featureName: 'Settings',
  });
  let calls = 0;
  const service = createFeatureSessionService({
    repository,
    generate: async () => response(++calls === 1 ? {
      featureSummary: 'Users save settings and see a confirmation.',
      gaps: [],
    } : {
      testCases: [{
        id: 'save_settings',
        title: 'Save settings',
        objective: 'Confirm settings can be saved.',
        expectedResults: ['A confirmation is visible.'],
        priority: 'high',
        evidenceIds: [SOURCE_EVIDENCE],
      }],
    }),
  });

  const result = await service.analyze('testapp', session.id);
  assert.equal(calls, 2);
  assert.equal(result.analysis.requirementIntelligence.status, 'unavailable');
  assert.equal(result.analysis.proposedCases.length, 1);
});

test('provider failure retains extracted analysis evidence and uses the existing failed lifecycle', async t => {
  const { root, repository } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = repository.createSession('testapp', {
    title: 'Notifications',
    goal: 'Users should receive a visible notification after saving.',
    featureName: 'Notifications',
  });
  const service = createFeatureSessionService({
    repository,
    generate: async () => { throw new Error('provider unavailable'); },
  });

  const result = await service.analyze('testapp', session.id);
  assert.equal(result.analysis.status, 'failed');
  assert.ok(result.analysis.facts.length > 0);
  assert.equal(result.analysis.requirementIntelligence.status, 'unavailable');
  assert.equal(result.analysis.proposedCases.length, 0);
});
