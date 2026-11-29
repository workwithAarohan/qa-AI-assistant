import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import {
  buildTestDesignCommentaryPacket,
  createTestDesignCommentaryService,
  deterministicTestDesignCommentary,
} from '../../scripts/ui-testing/test-design-commentary.js';
import {
  projectTestDesignActivityEvent,
  reduceTestDesignActivityTimeline,
} from '../../scripts/ui-testing/test-design-activity.js';

function intakeFixture() {
  return {
    id: 'intake-14',
    status: 'preflight_blocked',
    proposedCases: [{ id: 'case-1', title: 'Invite a teammate', selected: true }],
    selectedCaseIds: ['case-1'],
    preflight: {
      id: 'preflight-14',
      status: 'needs_review',
      totalCases: 1,
      completedCases: 0,
      caseResults: [],
      preparedPlans: [],
      selectorCorrections: [],
      excludedDefects: [],
      activity: { phase: 'preflight_needs_review', at: '2026-08-15T10:00:00.000Z' },
      caseIssues: [{
        id: 'issue-1',
        caseId: 'case-1',
        caseTitle: 'Invite a teammate',
        type: 'automation_unresolved',
        status: 'unresolved',
        attempts: 3,
        error: 'Selector #invite-old did not match the captured page.',
        failedStep: { action: 'click', selector: '#invite-old' },
        availableActions: ['review_manually'],
        recoveryPolicy: {
          outcome: 'STOP_REDUNDANT',
          reason: 'same_failure_and_action_already_attempted',
          budget: { usedAttempts: 3, maxAttempts: 3 },
        },
      }],
      blockedIssue: { caseId: 'case-1' },
    },
    recoveryAttempts: [{
      attemptId: 'attempt-1',
      sequence: 1,
      caseId: 'case-1',
      phase: 'preflight',
      mechanism: 'targeted_auto_fix',
      decision: 'STOP_REDUNDANT',
      observation: {
        error: 'Selector #invite-old did not match the captured page.',
        failedStep: { action: 'click', selector: '#invite-old' },
      },
      classification: { type: 'automation', decision: 'HEAL' },
      result: { status: 'failed' },
      startedAt: '2026-08-15T09:59:00.000Z',
      completedAt: '2026-08-15T10:00:00.000Z',
    }],
    analysis: { status: 'ready', sourceSummaries: [], gaps: [], coverageIntent: [] },
    reconnaissance: { status: 'ready', routes: [], browserEvidence: [] },
    updatedAt: '2026-08-15T10:00:00.000Z',
  };
}

const escalationEvent = {
  phase: 'preflight_needs_review',
  label: 'Recovery needs review',
  message: 'The bounded recovery did not resolve this case.',
  semanticMoment: 'escalation',
  caseId: 'case-1',
  caseTitle: 'Invite a teammate',
  recoveryDecision: 'STOP_REDUNDANT',
  recoveryMechanism: 'targeted_auto_fix',
  recoveryResult: 'AUTOMATION_UNRESOLVED',
  attemptCount: 3,
  at: '2026-08-15T10:00:01.000Z',
};

test('semantic commentary packets contain bounded structured evidence only', () => {
  const packet = buildTestDesignCommentaryPacket({ intake: intakeFixture(), event: escalationEvent });
  assert.equal(packet.semanticMoment, 'escalation');
  assert.equal(packet.caseId, 'case-1');
  assert.ok(packet.facts.length <= 12);
  assert.ok(packet.facts.some(fact => fact.id === 'policy_decision' && fact.text === 'STOP_REDUNDANT'));
  assert.equal(JSON.stringify(packet).includes('conversation'), false);
});

test('routine progress avoids an LLM commentary request', async () => {
  let calls = 0;
  const service = createTestDesignCommentaryService({ generate: async () => { calls += 1; } });
  const result = await service.describe({
    intake: intakeFixture(),
    event: { phase: 'running_preflight', message: 'Running 1 of 7', completedCases: 1, totalCases: 7 },
  });
  assert.equal(result, null);
  assert.equal(calls, 0);
  assert.equal(service.accounting().deterministicEvents, 1);
});

test('recovery start uses recorded facts without spending an LLM call', async () => {
  let calls = 0;
  const service = createTestDesignCommentaryService({ generate: async () => { calls += 1; } });
  const result = await service.describe({
    intake: intakeFixture(),
    event: { ...escalationEvent, semanticMoment: 'recovery_started', phase: 'repairing_preflight' },
  });
  assert.equal(calls, 0);
  assert.equal(result.llmUsed, false);
  assert.match(result.message, /bounded correction/i);
});

test('observation and decision moments are interpreted without flooding chat', async () => {
  let calls = 0;
  const service = createTestDesignCommentaryService({
    generate: async prompt => {
      calls += 1;
      const evidenceIds = prompt.includes('important_observation')
        ? ['case', 'failure']
        : ['case', 'policy_decision'];
      return { response: { text: () => JSON.stringify({
        message: prompt.includes('important_observation')
          ? 'The captured failure shows that the prepared selector did not match the recorded page evidence.'
          : 'The recovery policy permits the bounded selector correction for this unresolved automation failure.',
        evidenceIds,
      }) } };
    },
  });
  const observation = await service.describe({
    intake: intakeFixture(),
    event: { ...escalationEvent, semanticMoment: 'important_observation' },
  });
  const decision = await service.describe({
    intake: intakeFixture(),
    event: { ...escalationEvent, semanticMoment: 'meaningful_decision' },
  });
  assert.equal(calls, 2);
  assert.equal(observation.llmUsed, true);
  assert.equal(decision.llmUsed, true);
  assert.equal(observation.surfaceInChat, false);
  assert.equal(decision.surfaceInChat, false);
});

test('semantic recovery commentary uses the LLM once with the bounded fact packet', async () => {
  let calls = 0;
  let prompt = '';
  const service = createTestDesignCommentaryService({
    generate: async value => {
      calls += 1;
      prompt = value;
      return { response: { text: () => JSON.stringify({
        message: 'The same selector correction produced the recorded failure, so recovery stopped and QA review is required.',
        evidenceIds: ['case', 'failure', 'policy_decision'],
      }) } };
    },
  });
  const first = await service.describe({ intake: intakeFixture(), event: escalationEvent });
  const second = await service.describe({ intake: intakeFixture(), event: escalationEvent });
  assert.equal(first.llmUsed, true);
  assert.equal(first.surfaceInChat, true);
  assert.equal(second.message, first.message);
  assert.equal(calls, 1);
  assert.match(prompt, /Do not invent selectors, counts, causes/);
  assert.match(prompt, /Preserve relevant details/);
  assert.doesNotMatch(prompt, /concise|40-70 words maximum/);
  assert.equal(service.accounting().deduplicatedRequests, 1);
});

test('grounded commentary is preserved whole without a forced character cap', async () => {
  const message = `The recorded issue and next action are clear. ${'The supplied evidence remains available to QA. '.repeat(130)}`;
  const service = createTestDesignCommentaryService({
    generate: async () => ({ response: { text: () => JSON.stringify({ message, evidenceIds: ['case', 'failure'] }) } }),
  });
  const result = await service.describe({ intake: intakeFixture(), event: escalationEvent });
  assert.equal(result.llmUsed, true);
  assert.equal(result.message.length, message.trim().length);
  assert.ok(result.message.length > 4000);
  assert.ok(result.message.includes('available to QA'));
});

test('unsupported model claims fall back to grounded deterministic commentary', async () => {
  const service = createTestDesignCommentaryService({
    generate: async () => ({ response: { text: () => JSON.stringify({
      message: 'Selector #fabricated-control failed 99 times because the product is broken.',
      evidenceIds: ['case'],
    }) } }),
  });
  const result = await service.describe({ intake: intakeFixture(), event: escalationEvent });
  assert.equal(result.llmUsed, false);
  assert.doesNotMatch(result.message, /fabricated-control|99/);
  assert.match(result.message, /redundant attempt was stopped/i);
  assert.equal(service.accounting().invalidModelResponses, 1);
});

test('functional and exhausted recovery commentary asks for review rather than mutation', () => {
  const packet = buildTestDesignCommentaryPacket({ intake: intakeFixture(), event: escalationEvent });
  assert.match(deterministicTestDesignCommentary(packet), /redundant attempt was stopped/i);
  const functional = intakeFixture();
  functional.preflight.caseIssues[0] = {
    ...functional.preflight.caseIssues[0],
    type: 'functional_defect',
    classification: { type: 'functional', decision: 'BUG_REPORT' },
    recoveryPolicy: { outcome: 'ESCALATE', reason: 'application_defect_requires_review' },
  };
  const functionalPacket = buildTestDesignCommentaryPacket({
    intake: functional,
    event: { ...escalationEvent, recoveryDecision: 'ESCALATE' },
  });
  assert.match(deterministicTestDesignCommentary(functionalPacket), /cannot be changed safely by automation/i);
});

test('semantic commentary updates the existing activity without duplicating it', () => {
  const intake = intakeFixture();
  const first = projectTestDesignActivityEvent({ intake, event: escalationEvent });
  const update = projectTestDesignActivityEvent({
    intake,
    event: {
      ...escalationEvent,
      commentary: {
        kind: 'escalation',
        message: 'Recovery stopped because the same correction already failed.',
        evidence: { factIds: ['policy_decision'] },
        llmUsed: true,
        surfaceInChat: true,
      },
    },
  });
  const merged = reduceTestDesignActivityTimeline(first, update);
  const preflightRows = merged.activities.filter(activity => activity.type === 'preflight_validation');
  assert.equal(preflightRows.length, 1);
  assert.equal(preflightRows[0].commentary.llmUsed, true);
  assert.match(preflightRows[0].commentary.message, /same correction/);
});

test('frontend removes stale Auto Fix copy and retains the activity live region', () => {
  const app = fs.readFileSync(new URL('../../public/assets/js/app.js', import.meta.url), 'utf8');
  const activity = fs.readFileSync(new URL('../../public/assets/js/features/test-design-activity.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /Auto-fix available/);
  assert.doesNotMatch(app, /Approve automatic fix/);
  assert.match(activity, /aria-live="polite"/);
  assert.match(activity, /test-design-commentary/);
  assert.doesNotMatch(activity, /Commentary evidence/);
  assert.doesNotMatch(activity, /<summary>Evidence<\/summary>/);
});
