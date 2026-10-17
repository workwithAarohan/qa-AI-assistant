import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activityIsCurrent,
  activityNeedsAttention,
  projectTestDesignActivity,
  projectTestDesignActivityEvent,
  reduceTestDesignActivityTimeline,
} from '../../scripts/ui-testing/test-design-activity.js';
import {
  mergeTestDesignActivityTimeline,
  testDesignActivityMarkup,
} from '../../public/assets/js/features/test-design-activity.js';

const AT = '2026-08-14T10:00:00.000Z';
const LATER = '2026-08-14T10:01:00.000Z';

function proposal(index) {
  return {
    id: `case-${index}`,
    title: `Case ${index}`,
    objective: `Exercise case ${index}.`,
    expectedResults: [`Case ${index} passes.`],
    priority: index <= 2 ? 'critical' : index <= 5 ? 'high' : 'low',
    selected: true,
  };
}

function candidate(testCase, { included = true, preflight = 'passed', compilation = 'passed', decision = null } = {}) {
  return {
    id: testCase.id,
    originalProposal: testCase,
    currentProposal: testCase,
    selected: true,
    compilation: { status: compilation, planHash: `plan-${testCase.id}` },
    preflight: {
      status: preflight,
      result: { caseId: testCase.id, status: preflight },
      issue: preflight === 'passed' ? null : { id: `issue-${testCase.id}`, status: decision ? 'resolved' : 'open' },
    },
    decision: decision ? { type: decision } : null,
    finalScope: { included, reason: included ? 'preflight_passed' : decision || 'not_ready' },
  };
}

function analyzedIntake(overrides = {}) {
  const cases = Array.from({ length: 3 }, (_, index) => proposal(index + 1));
  return {
    id: 'intake-1',
    status: 'waiting_for_confirmation',
    artifactIds: ['source-1', 'source-2'],
    createdAt: AT,
    updatedAt: LATER,
    analysis: {
      id: 'analysis-1',
      status: 'ready',
      analyzedAt: LATER,
      proposalStatus: 'pending',
      sourceSummaries: [{ id: 'source-1' }, { id: 'source-2' }],
      gaps: [],
      coverageIntent: ['Invite a teammate', 'Reject invalid email', 'Track pending member'],
      proposedCases: cases,
    },
    reconnaissance: {
      status: 'ready',
      browserContextAvailable: true,
      inspectedAt: LATER,
      routes: [{ requestedUrl: '/team', ok: true }],
      browserEvidence: [{ id: 'browser:team' }],
    },
    proposedCases: cases,
    selectedCaseIds: cases.map(item => item.id),
    candidateCases: cases.map(item => candidate(item)),
    recoveryAttempts: [],
    ...overrides,
  };
}

function completedCertification(cases) {
  return {
    id: 'cert-1',
    status: 'completed',
    proposalRevision: 2,
    completedCases: cases.length,
    totalCases: cases.length,
    caseResults: cases.map(item => ({ caseId: item.id, status: 'passed' })),
    startedAt: AT,
    completedAt: LATER,
    updatedAt: LATER,
  };
}

function automaticSession(overrides = {}) {
  const cases = Array.from({ length: 3 }, (_, index) => proposal(index + 1));
  return {
    id: 'session-1',
    status: 'active',
    planId: 'plan-1',
    createdAt: AT,
    updatedAt: LATER,
    analysis: {
      id: 'analysis-1',
      status: 'ready',
      analyzedAt: AT,
      proposalStatus: 'approved',
      sourceSummaries: [{ id: 'source-1' }],
      gaps: [],
      coverageIntent: cases.map(item => item.title),
      proposedCases: cases,
    },
    draftCases: cases,
    finalIncludedCaseIds: cases.map(item => item.id),
    candidateCases: cases.map(item => candidate(item)),
    certification: completedCertification(cases),
    initialAutoRun: {
      claimId: 'claim-1',
      runId: 'run-1',
      planId: 'plan-1',
      mode: 'automatic_after_approval',
      status: 'running',
      claimedAt: AT,
      launchedAt: AT,
    },
    recoveryAttempts: [],
    ...overrides,
  };
}

function runningRun(overrides = {}) {
  return {
    id: 'run-1',
    planId: 'plan-1',
    status: 'running',
    executionMode: 'automatic_after_approval',
    completed: 1,
    total: 3,
    startedAt: AT,
    ...overrides,
  };
}

function byType(timeline, type) {
  return timeline.activities.find(activity => activity.type === type);
}

test('1 activity projection normalizes the Test Design lifecycle', () => {
  const timeline = projectTestDesignActivity({ intake: analyzedIntake() });
  assert.equal(timeline.schemaVersion, 1);
  assert.equal(timeline.entity.type, 'intake');
  assert.ok(byType(timeline, 'preparation'));
  assert.ok(byType(timeline, 'test_generation'));
});

test('2 activity identities are stable for repeated projections', () => {
  const input = analyzedIntake();
  const first = projectTestDesignActivity({ intake: input });
  const second = projectTestDesignActivity({ intake: input });
  assert.deepEqual(first.activities.map(item => item.activityId), second.activities.map(item => item.activityId));
});

test('3 duplicate replay does not duplicate activities', () => {
  const projected = projectTestDesignActivity({ intake: analyzedIntake() });
  const replayed = reduceTestDesignActivityTimeline(projected, projected);
  assert.equal(replayed.activities.length, projected.activities.length);
  assert.equal(new Set(replayed.activities.map(item => item.activityId)).size, replayed.activities.length);
});

test('4 incremental progress updates one activity monotonically', () => {
  const projected = projectTestDesignActivity({ session: automaticSession(), run: runningRun() });
  const execution = byType(projected, 'automatic_execution');
  const updated = reduceTestDesignActivityTimeline(projected, {
    ...execution,
    progress: { current: 2, total: 3 },
    updatedAt: LATER,
  });
  assert.equal(byType(updated, 'automatic_execution').progress.current, 2);
  assert.equal(updated.activities.length, projected.activities.length);
});

test('5 completed activities are marked collapsed by default', () => {
  const timeline = projectTestDesignActivity({ intake: analyzedIntake() });
  assert.equal(byType(timeline, 'preparation').status, 'completed');
  assert.equal(byType(timeline, 'preparation').collapsedByDefault, true);
});

test('6 unresolved requirements project a waiting-for-user activity', () => {
  const intake = analyzedIntake({
    status: 'awaiting_answers',
    draftGapAnswers: {},
    analysis: {
      ...analyzedIntake().analysis,
      status: 'awaiting_gap_resolution',
      gaps: [{ id: 'gap-1', blocking: true, evidenceIds: ['requirement:R1'] }],
    },
  });
  const gap = byType(projectTestDesignActivity({ intake }), 'gap_analysis');
  assert.equal(gap.status, 'waiting');
  assert.equal(gap.requiresUser, true);
  assert.equal(activityNeedsAttention(gap), true);
});

test('7 analysis failure projects a safe failed activity', () => {
  const intake = analyzedIntake({
    status: 'failed',
    analysis: { ...analyzedIntake().analysis, status: 'failed', error: 'Invalid evidence reference.' },
  });
  const timeline = projectTestDesignActivity({ intake });
  assert.equal(byType(timeline, 'preparation').status, 'failed');
  assert.doesNotMatch(byType(timeline, 'preparation').summary, /stack|prompt/i);
});

test('8 commentary explains action and purpose without an LLM call', () => {
  const intake = analyzedIntake({ status: 'generating_cases', proposedCases: [], analysis: { ...analyzedIntake().analysis, proposedCases: [] } });
  const generation = byType(projectTestDesignActivity({ intake }), 'test_generation');
  assert.equal(generation.status, 'running');
  assert.match(generation.commentary.message, /confirmed evidence/i);
});

test('9 existing evidence is associated with its activity', () => {
  const timeline = projectTestDesignActivity({ intake: analyzedIntake() });
  const browser = byType(timeline, 'browser_context');
  assert.equal(browser.evidence.routeCount, 1);
  assert.deepEqual(browser.evidence.evidenceIds, ['browser:team']);
});

test('10 recovery attempts are bounded children of a real workflow activity', () => {
  const intake = analyzedIntake({
    recoveryAttempts: [{
      attemptId: 'attempt-1',
      sequence: 1,
      caseId: 'case-1',
      phase: 'preflight',
      mechanism: 'targeted_auto_fix',
      startedAt: AT,
      completedAt: LATER,
      observation: { error: 'Selector missing' },
      classification: { type: 'automation', confidence: 'high' },
      decision: 'REPAIR',
      action: { type: 'selector_repair', strategy: 'live_dom' },
      result: { status: 'success' },
    }],
  });
  const timeline = projectTestDesignActivity({ intake });
  const recovery = byType(timeline, 'recovery');
  const attempt = byType(timeline, 'recovery_attempt');
  assert.equal(attempt.parentActivityId, recovery.activityId);
  assert.deepEqual(recovery.childActivityIds, [attempt.activityId]);
});

test('11 reconnect replay preserves terminal state against a late event', () => {
  const projected = projectTestDesignActivity({ intake: analyzedIntake() });
  const completed = byType(projected, 'test_generation');
  const replayed = reduceTestDesignActivityTimeline(projected, {
    ...completed,
    status: 'running',
    startedAt: AT,
    completedAt: null,
    updatedAt: LATER,
  });
  assert.equal(byType(replayed, 'test_generation').status, 'completed');
});

test('12 Phase 11 automatic execution appears as the current activity', () => {
  const timeline = projectTestDesignActivity({ session: automaticSession(), run: runningRun() });
  const execution = byType(timeline, 'automatic_execution');
  assert.equal(execution.status, 'running');
  assert.equal(execution.progress.current, 1);
  assert.equal(activityIsCurrent(execution, timeline), true);
});

test('13 redundant recovery is narrated from ledger evidence', () => {
  const intake = analyzedIntake({
    recoveryAttempts: [{
      attemptId: 'attempt-stop', sequence: 1, caseId: 'case-1', phase: 'preflight', mechanism: 'targeted_auto_fix',
      startedAt: AT, completedAt: LATER, observation: { error: 'Selector missing' },
      classification: { type: 'automation', confidence: 'high' }, decision: 'STOP_REDUNDANT',
      action: { type: 'selector_repair', strategy: 'live_dom' }, result: { status: 'failed' },
    }],
  });
  const recovery = byType(projectTestDesignActivity({ intake }), 'recovery');
  assert.equal(recovery.status, 'waiting');
  assert.match(recovery.commentary.message, /already attempted/i);
});

test('14 proposal approval is explicit and waiting until QA acts', () => {
  const review = byType(projectTestDesignActivity({ intake: analyzedIntake() }), 'proposal_review');
  assert.equal(review.status, 'waiting');
  assert.match(review.commentary.message, /will not start until/i);
});

test('15 activity projection preserves 9 proposed to 3 runnable semantics', () => {
  const cases = Array.from({ length: 9 }, (_, index) => proposal(index + 1));
  const records = cases.map((testCase, index) => candidate(testCase, index < 3
    ? { included: true }
    : index < 7
      ? { included: false, preflight: 'failed', decision: 'known_defect' }
      : { included: false, preflight: 'failed', decision: 'exclude' }));
  const intake = analyzedIntake({
    status: 'validation_complete',
    proposedCases: cases,
    selectedCaseIds: cases.map(item => item.id),
    candidateCases: records,
    preflight: {
      id: 'preflight-1', status: 'passed', completedCases: 9, totalCases: 9,
      caseResults: records.map(record => record.preflight.result), caseIssues: [], preparedPlans: [],
      selectorCorrections: [], excludedDefects: [], completedAt: LATER,
    },
  });
  const before = JSON.stringify(intake.candidateCases);
  const timeline = projectTestDesignActivity({ intake });
  assert.equal(JSON.stringify(intake.candidateCases), before);
  assert.equal(byType(timeline, 'test_generation').evidence.candidateCount, 9);
  assert.equal(records.filter(record => record.finalScope.included).length, 3);
});

test('16 frontend renders a structured activity timeline', () => {
  const html = testDesignActivityMarkup(projectTestDesignActivity({ intake: analyzedIntake() }));
  assert.match(html, /Test Design progress/);
  assert.match(html, /Preparing Test Cases/);
});

test('frontend keeps activity expanded while the overall workflow is still running', () => {
  const timeline = projectTestDesignActivity({ session: automaticSession(), run: runningRun() });
  const html = testDesignActivityMarkup(timeline);
  assert.match(html, /<details class="test-design-activity-disclosure"[^>]*open/);
  assert.match(html, /data-test-design-current-activity[^>]*>In progress/);
});

test('frontend collapses activity only after every top-level workflow step is terminal', () => {
  const timeline = projectTestDesignActivity({ session: automaticSession(), run: runningRun() });
  timeline.activities = timeline.activities.map(activity => activity.parentActivityId
    ? activity
    : { ...activity, status: 'completed' });
  timeline.currentActivityId = null;
  const html = testDesignActivityMarkup(timeline);
  assert.doesNotMatch(html, /<details class="test-design-activity-disclosure"[^>]*open/);
});

test('17 frontend marks the running activity as current', () => {
  const html = testDesignActivityMarkup(projectTestDesignActivity({ session: automaticSession(), run: runningRun() }));
  assert.match(html, /class="test-design-activity-item running current"/);
  assert.match(html, /aria-current="step"/);
});

test('18 completed frontend activity is collapsed by default', () => {
  const timeline = projectTestDesignActivity({ intake: analyzedIntake() });
  const html = testDesignActivityMarkup(timeline);
  const preparation = byType(timeline, 'preparation');
  const row = html.slice(html.indexOf(`data-test-design-activity-id="${preparation.activityId}"`));
  assert.doesNotMatch(row.slice(0, 300), /<details open>/);
});

test('19 manually expanded completed activity remains open on render', () => {
  const timeline = projectTestDesignActivity({ intake: analyzedIntake() });
  const preparation = byType(timeline, 'preparation');
  const html = testDesignActivityMarkup(timeline, { openIds: new Set([preparation.activityId]) });
  const row = html.slice(html.indexOf(`data-test-design-activity-id="${preparation.activityId}"`));
  assert.match(row.slice(0, 300), /<details open>/);
});

test('20 waiting frontend state is named and not conveyed by color alone', () => {
  const intake = analyzedIntake({ status: 'waiting_for_confirmation' });
  const html = testDesignActivityMarkup(projectTestDesignActivity({ intake }));
  assert.match(html, /Waiting for you/);
  assert.match(html, />waiting</);
});

test('21 failed frontend state exposes a visible status label', () => {
  const intake = analyzedIntake({ status: 'failed', analysis: { ...analyzedIntake().analysis, status: 'failed' } });
  const html = testDesignActivityMarkup(projectTestDesignActivity({ intake }));
  assert.match(html, /Needs attention/);
  assert.match(html, />failed</);
});

test('22 frontend commentary is separate from timeline rows', () => {
  const html = testDesignActivityMarkup(projectTestDesignActivity({ session: automaticSession(), run: runningRun() }));
  assert.match(html, /class="test-design-commentary running"/);
  assert.match(html, /class="test-design-activity-list"/);
});

test('23 frontend progress merge updates without adding a row', () => {
  const timeline = projectTestDesignActivity({ session: automaticSession(), run: runningRun() });
  const execution = byType(timeline, 'automatic_execution');
  const merged = mergeTestDesignActivityTimeline(timeline, {
    ...execution,
    progress: { current: 2, total: 3 },
    updatedAt: LATER,
  });
  assert.equal(byType(merged, 'automatic_execution').progress.current, 2);
  assert.equal(merged.activities.length, timeline.activities.length);
});

test('24 frontend duplicate event handling preserves unique IDs', () => {
  const timeline = projectTestDesignActivity({ intake: analyzedIntake() });
  const replayed = mergeTestDesignActivityTimeline(timeline, timeline);
  assert.equal(new Set(replayed.activities.map(item => item.activityId)).size, replayed.activities.length);
});

test('25 frontend exposes live-region and expandable-control semantics', () => {
  const html = testDesignActivityMarkup(projectTestDesignActivity({ session: automaticSession(), run: runningRun() }));
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /aria-atomic="true"/);
  assert.match(html, /<details/);
  assert.match(html, /<summary/);
});

test('live activity event overlays persisted state without changing the owner', () => {
  const intake = analyzedIntake({ status: 'preflighting' });
  const timeline = projectTestDesignActivityEvent({
    intake,
    event: {
      phase: 'running_preflight', message: 'Checking case 2.', completedCases: 1, totalCases: 3, at: LATER,
    },
  });
  assert.equal(byType(timeline, 'preflight_validation').status, 'running');
  assert.equal(byType(timeline, 'preflight_validation').progress.current, 1);
  assert.equal(intake.status, 'preflighting');
});
