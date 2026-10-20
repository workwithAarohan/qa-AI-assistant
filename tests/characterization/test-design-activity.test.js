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
  canPatchTestDesignPreparation,
  mergeTestDesignActivityTimeline,
  startTestDesignPreparation,
  startTestDesignCaseGeneration,
  testDesignActivityHasStarted,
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

test('preparation is visibly running while an identified analysis is still in progress', () => {
  const intake = analyzedIntake({
    status: 'analyzing',
    analysis: { ...analyzedIntake().analysis, status: 'analyzing' },
  });
  const preparation = byType(projectTestDesignActivity({ intake }), 'preparation');
  assert.equal(preparation.status, 'running');
  assert.match(preparation.summary, /reading the requirements and test data/i);
});

test('submitting initial context starts Preparation and its elapsed timer immediately', () => {
  const initial = projectTestDesignActivity({ intake: analyzedIntake({
    status: 'collecting_context',
    analysis: { ...analyzedIntake().analysis, id: null, status: 'not_started' },
  }) });
  const started = startTestDesignPreparation(initial, AT);
  assert.equal(byType(started, 'preparation').status, 'running');
  assert.equal(started.currentActivityId, byType(started, 'preparation').activityId);
  assert.equal(started.processTimer.running, true);
  assert.equal(started.processTimer.startedAt, AT);
  assert.equal(started.processTimer.stoppedAt, null);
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
  assert.match(generation.commentary.message, /confirmed actions.*expected results/i);
});

test('case generation remains active until the complete proposal is ready', () => {
  const intake = analyzedIntake({
    status: 'generating_cases',
    analysis: { ...analyzedIntake().analysis, testDesignReview: { status: 'unavailable', scopeHash: 'review-scope' } },
  });
  const timeline = projectTestDesignActivity({ intake });
  assert.equal(byType(timeline, 'test_generation').status, 'running');
  assert.equal(byType(timeline, 'test_design_review').status, 'pending');
  assert.match(byType(timeline, 'test_design_review').summary, /optional review checks coverage and overlap/i);
});

test('generation event completes requirements and strategy before cases start', () => {
  const intake = analyzedIntake({ status: 'awaiting_layer_selection' });
  const timeline = projectTestDesignActivityEvent({ intake, event: { phase: 'generating_cases', at: LATER } });
  assert.equal(byType(timeline, 'gap_analysis').status, 'completed');
  assert.equal(byType(timeline, 'test_strategy').status, 'completed');
  assert.equal(byType(timeline, 'test_generation').status, 'running');
  assert.equal(byType(timeline, 'test_design_review').status, 'pending');
});

test('clicking Generate UI cases completes gap and strategy steps and focuses generation immediately', () => {
  const initial = projectTestDesignActivity({ intake: analyzedIntake({ status: 'awaiting_layer_selection' }) });
  const started = startTestDesignCaseGeneration(initial, LATER);
  assert.equal(byType(started, 'preparation').status, 'completed');
  assert.equal(byType(started, 'browser_context').status, 'completed');
  assert.equal(byType(started, 'gap_analysis').status, 'completed');
  assert.equal(byType(started, 'test_strategy').status, 'completed');
  assert.equal(byType(started, 'test_generation').status, 'running');
  assert.equal(started.currentActivityId, byType(started, 'test_generation').activityId);
  assert.equal(started.processTimer.running, true);
  assert.equal(started.processTimer.stoppedAt, null);
});

test('running activities render a circular loading indicator instead of a play icon', () => {
  const html = testDesignActivityMarkup({
    activities: [{ activityId: 'running-1', type: 'gap_analysis', status: 'running', title: 'Identifying Gaps', summary: 'Checking requirements.' }],
    currentActivityId: 'running-1',
  });
  assert.match(html, /<circle cx="12" cy="12" r="8" stroke-dasharray="34 16"\/>/);
  assert.doesNotMatch(html, /m8 5 11 7-11 7z/);
});

test('case approval completes Review and Approval and advances focus to test preparation', () => {
  const intake = analyzedIntake({
    status: 'preflighting',
    analysis: { ...analyzedIntake().analysis, proposalStatus: 'confirmed' },
    preflight: {
      id: 'preflight-1',
      status: 'queued',
      totalCases: 3,
      preparationProgress: { totalCases: 3, completedPreparations: 0 },
    },
  });
  const timeline = projectTestDesignActivity({ intake });
  assert.equal(byType(timeline, 'proposal_review').status, 'completed');
  assert.equal(byType(timeline, 'case_preparation').status, 'running');
  assert.equal(timeline.currentActivityId, byType(timeline, 'case_preparation').activityId);
});

test('unavailable design review is skipped only after case generation finishes', () => {
  const intake = analyzedIntake({ status: 'generating_cases' });
  const timeline = projectTestDesignActivityEvent({
    intake,
    event: { phase: 'test_design_review_unavailable', at: LATER },
  });
  assert.equal(byType(timeline, 'test_generation').status, 'completed');
  assert.equal(byType(timeline, 'test_design_review').status, 'skipped');
});

test('9 existing evidence is associated with its activity', () => {
  const timeline = projectTestDesignActivity({ intake: analyzedIntake() });
  const browser = byType(timeline, 'browser_context');
  assert.equal(browser.evidence.routeCount, 1);
  assert.deepEqual(browser.evidence.evidenceIds, ['browser:team']);
});

test('activity panel keeps technical evidence out of the visible step list and shows elapsed time', () => {
  const session = automaticSession();
  const timeline = projectTestDesignActivity({ session, run: runningRun() });
  const markup = testDesignActivityMarkup(timeline);
  assert.match(markup, /data-process-elapsed/);
  assert.match(markup, /Elapsed/);
  assert.doesNotMatch(markup, /<summary>Evidence<\/summary>|Commentary evidence|failureFingerprint/);
  assert.equal(timeline.processTimer.running, true);
  assert.equal(timeline.processTimer.startedAt, AT);
});

test('elapsed time falls back to the earliest recorded activity start and is prominent in the header', () => {
  const timeline = projectTestDesignActivity({ intake: analyzedIntake() });
  const markup = testDesignActivityMarkup(timeline);
  assert.equal(timeline.processTimer.startedAt, AT);
  assert.match(markup, /class="test-design-activity-elapsed"/);
  assert.match(markup, /Elapsed/);
});

test('legacy active timelines keep ticking when they do not have an accumulated process clock', () => {
  const timeline = {
    activities: [{ activityId: 'legacy-running', type: 'preparation', status: 'running', title: 'Preparation', summary: 'Working.', commentary: { message: 'Working.' } }],
    currentActivityId: 'legacy-running',
    processTimer: { startedAt: AT, stoppedAt: null, running: true },
  };
  const markup = testDesignActivityMarkup(timeline);
  assert.match(markup, /data-running="true"/);
  assert.match(markup, new RegExp(`data-segment-started-at="${AT}"`));
});

test('elapsed process time freezes when the automatic run completes', () => {
  const session = automaticSession({
    initialAutoRun: { ...automaticSession().initialAutoRun, status: 'completed', completedAt: LATER },
  });
  const timeline = projectTestDesignActivity({
    session,
    run: runningRun({ status: 'success', completed: 3, completedAt: LATER }),
  });
  assert.equal(timeline.processTimer.running, false);
  assert.equal(timeline.processTimer.stoppedAt, LATER);
});

test('persisted process clock stays paused even if a live activity event is stale', () => {
  const intake = analyzedIntake({
    status: 'awaiting_answers',
    processClock: {
      startedAt: AT,
      elapsedMs: 30_000,
      segmentStartedAt: null,
      stoppedAt: LATER,
      running: false,
    },
  });
  const timeline = projectTestDesignActivityEvent({
    intake,
    event: { phase: 'preparing', at: '2026-08-14T10:05:00.000Z', message: 'A delayed activity update.' },
  });
  assert.equal(timeline.processTimer.running, false);
  assert.equal(timeline.processTimer.elapsedMs, 30_000);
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

test('Test Strategy remains active while the user chooses which layer to generate', () => {
  const timeline = projectTestDesignActivity({ intake: analyzedIntake({ status: 'awaiting_layer_selection' }) });
  const strategy = byType(timeline, 'test_strategy');
  assert.equal(strategy.status, 'running');
  assert.equal(strategy.requiresUser, true);
  assert.match(strategy.summary, /waiting for you to choose/i);
});

test('new approved designs omit the redundant certification approval activities', () => {
  const session = {
    ...automaticSession(),
    executionApproval: { id: 'approval-1', status: 'approved', proposalRevision: 2 },
  };
  const timeline = projectTestDesignActivity({ session, run: runningRun() });
  assert.equal(timeline.activities.some(activity => activity.type === 'validation_approval'), false);
  assert.equal(timeline.activities.some(activity => activity.type === 'certification'), false);
  assert.equal(byType(timeline, 'automatic_execution').title, 'Automatic application run');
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

test('activity stays hidden before work starts and appears once a step starts or completes', () => {
  assert.equal(testDesignActivityHasStarted({ activities: [{ status: 'pending' }, { status: 'waiting' }] }), false);
  assert.equal(testDesignActivityHasStarted({ activities: [{ status: 'waiting' }, { status: 'skipped' }] }), false);
  assert.equal(testDesignActivityHasStarted({ activities: [{ status: 'running' }] }), true);
  assert.equal(testDesignActivityHasStarted({ activities: [{ status: 'completed' }] }), true);
});

test('a new intake waiting for files has no visible activity timer', () => {
  const timeline = projectTestDesignActivity({
    intake: { id: 'intake-new', status: 'awaiting_context', createdAt: AT },
  });
  assert.equal(timeline.processTimer, null);
  assert.equal(testDesignActivityHasStarted(timeline), false);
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

test('preparation progress counts completed attempts while prepared plans remain a separate measure', () => {
  const intake = analyzedIntake({
    status: 'preflighting',
    preflight: {
      id: 'preflight-1',
      status: 'preparing',
      completedCases: 4,
      totalCases: 7,
      preparedPlans: Array.from({ length: 4 }, (_, index) => ({ draftCaseId: `case-${index + 1}` })),
      caseIssues: [{ id: 'issue-1', caseId: 'case-5', type: 'preparation_error', status: 'unresolved' }],
      preparationProgress: {
        completedCases: 4,
        completedPreparations: 5,
        totalCases: 7,
        currentCaseId: 'case-6',
      },
    },
  });
  const activity = byType(projectTestDesignActivity({ intake }), 'case_preparation');
  assert.deepEqual(activity.progress, { current: 5, total: 7 });
  assert.equal(activity.evidence.compiledCount, 4);
});

test('preparation activity events use the same processed-case count as persisted progress', () => {
  const timeline = projectTestDesignActivityEvent({
    intake: analyzedIntake({ status: 'preflighting' }),
    event: {
      phase: 'preparing_preflight',
      completedCases: 4,
      preparedCases: 4,
      completedPreparations: 7,
      totalCases: 7,
      message: 'Preparing test cases.',
    },
  });
  assert.deepEqual(byType(timeline, 'case_preparation').progress, { current: 7, total: 7 });
});

test('first live preparation event activates the step despite a newer pending snapshot timestamp', () => {
  const intake = analyzedIntake({ status: 'awaiting_layer_selection' });
  const snapshot = projectTestDesignActivity({ intake });
  const newerSnapshot = {
    ...snapshot,
    activities: snapshot.activities.map(activity => activity.type === 'case_preparation'
      ? { ...activity, updatedAt: '2026-08-14T10:10:00.000Z' }
      : activity),
  };
  const event = projectTestDesignActivityEvent({
    intake,
    event: { phase: 'preparing_preflight', message: 'Compiling browser steps.', completedPreparations: 0, totalCases: 3, at: LATER },
  });
  const merged = mergeTestDesignActivityTimeline(newerSnapshot, event);
  assert.equal(byType(merged, 'case_preparation').status, 'running');
  assert.equal(merged.currentActivityId, byType(merged, 'case_preparation').activityId);
});

test('preparation event respects approval and resumes elapsed time', () => {
  const intake = analyzedIntake({ status: 'waiting_for_confirmation' });
  const premature = projectTestDesignActivityEvent({
    intake,
    event: { phase: 'preparing_preflight', at: LATER, completedPreparations: 0, totalCases: 3 },
  });
  assert.equal(byType(premature, 'proposal_review').status, 'waiting');
  const event = projectTestDesignActivityEvent({
    intake: analyzedIntake({ status: 'preflighting', preflight: {
      id: 'preflight-1', status: 'preparing', startedAt: AT, totalCases: 3,
      preparationProgress: { completedPreparations: 0, totalCases: 3 },
    } }),
    event: { phase: 'preparing_preflight', at: LATER, completedPreparations: 0, totalCases: 3 },
  });
  assert.equal(byType(event, 'proposal_review').status, 'completed');
  assert.equal(byType(event, 'case_preparation').status, 'running');
  assert.equal(event.currentActivityId, byType(event, 'case_preparation').activityId);
  assert.equal(event.processTimer.running, true);
  assert.equal(event.processTimer.stoppedAt, null);
});

test('preparation progress patches in place while stage transitions require a redraw', () => {
  const intake = analyzedIntake({ status: 'preflighting', preflight: {
    id: 'preflight-1', status: 'preparing', startedAt: AT, totalCases: 3,
    preparationProgress: { completedPreparations: 0, totalCases: 3 },
  } });
  const before = projectTestDesignActivity({ intake });
  const progress = projectTestDesignActivity({ intake: {
    ...intake,
    preflight: { ...intake.preflight, preparationProgress: { completedPreparations: 1, totalCases: 3 } },
  } });
  assert.equal(canPatchTestDesignPreparation(before, progress), true);
  assert.equal(byType(progress, 'case_preparation').progress.current, 1);
  const failed = projectTestDesignActivity({ intake: {
    ...intake,
    status: 'preflight_blocked',
    preflight: { ...intake.preflight, status: 'needs_review', caseIssues: [{ id: 'issue-1', type: 'preparation_error' }] },
  } });
  assert.equal(canPatchTestDesignPreparation(progress, failed), false);
});

test('merged timeline keeps current activity and timer aligned with accepted step statuses', () => {
  const intake = analyzedIntake({ status: 'preflighting', preflight: {
    id: 'preflight-1', status: 'preparing', startedAt: AT, totalCases: 3,
    preparationProgress: { completedPreparations: 1, totalCases: 3 },
  } });
  const current = projectTestDesignActivity({ intake });
  const stale = projectTestDesignActivity({ intake: analyzedIntake({ status: 'waiting_for_confirmation' }) });
  stale.updatedAt = AT;
  stale.activities = stale.activities.map(activity => ({ ...activity, updatedAt: AT }));
  const merged = mergeTestDesignActivityTimeline(current, stale);
  assert.equal(merged.currentActivityId, byType(merged, 'case_preparation').activityId);
  assert.equal(merged.processTimer.running, true);
  assert.equal(merged.processTimer.stoppedAt, null);
});

test('new preflight attempt resets preparation progress and status', () => {
  const intake = analyzedIntake({ status: 'preflight_blocked', preflight: {
    id: 'preflight-1', status: 'needs_review', startedAt: AT, totalCases: 3,
    preparationProgress: { completedPreparations: 3, totalCases: 3 },
    caseIssues: [{ id: 'issue-1', type: 'preparation_error' }],
  } });
  const previous = projectTestDesignActivity({ intake });
  const restarted = projectTestDesignActivity({ intake: {
    ...intake,
    status: 'preflighting',
    updatedAt: '2026-08-14T10:02:00.000Z',
    preflight: { id: 'preflight-2', status: 'preparing', startedAt: '2026-08-14T10:02:00.000Z', totalCases: 3,
      preparationProgress: { completedPreparations: 0, totalCases: 3 }, caseIssues: [] },
  } });
  const merged = mergeTestDesignActivityTimeline(previous, restarted);
  assert.equal(merged.preflightId, 'preflight-2');
  assert.equal(byType(merged, 'case_preparation').status, 'running');
  assert.equal(byType(merged, 'case_preparation').progress.current, 0);
});

test('a previous plan run does not make a new case proposal look active', () => {
  const session = automaticSession({ planId: null });
  const timeline = projectTestDesignActivity({ session, run: runningRun() });
  assert.equal(byType(timeline, 'automatic_execution').status, 'pending');
  assert.equal(byType(timeline, 'execution_results').status, 'pending');
  assert.equal(timeline.runId, null);
  assert.equal(timeline.processTimer.running, false);
});
