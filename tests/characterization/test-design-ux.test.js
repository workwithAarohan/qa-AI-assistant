import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  compactStageNavigationMarkup,
  deriveTestDesignProcessState,
  deriveTestDesignWorkspaceView,
  testDesignStateSummaryMarkup,
} from '../../public/assets/js/features/test-design-workspace.js';
import { failTestDesignActivity, testDesignActivityMarkup } from '../../public/assets/js/features/test-design-activity.js';

const UI_SOURCE = fs.readFileSync(new URL('../../public/assets/js/features/ui-testing.js', import.meta.url), 'utf8');
const ACTIVITY_SOURCE = fs.readFileSync(new URL('../../public/assets/js/features/test-design-activity.js', import.meta.url), 'utf8');
const APP_SOURCE = fs.readFileSync(new URL('../../public/assets/js/app.js', import.meta.url), 'utf8');
const STYLES = fs.readFileSync(new URL('../../public/assets/styles/app.css', import.meta.url), 'utf8')
  + fs.readFileSync(new URL('../../public/assets/styles/chat-readability.css', import.meta.url), 'utf8');

function candidate(id, status) {
  const passed = status === 'passed';
  const knownDefect = status === 'known_defect';
  const excluded = status === 'excluded';
  return {
    id,
    selected: true,
    compilation: { status: 'passed' },
    preflight: {
      status: passed ? 'passed' : 'failed',
      issue: passed ? null : { status: 'resolved', type: 'functional_defect' },
    },
    decision: knownDefect ? { type: 'known_defect' } : excluded ? { type: 'exclude' } : null,
    finalScope: { included: passed },
  };
}

function lifecycleSession() {
  return {
    id: 'session-1',
    title: 'Team Invitation',
    goal: 'Validate team invitations and pending access.',
    status: 'active',
    planId: 'plan-1',
    draftCases: Array.from({ length: 9 }, (_, index) => ({ id: `case-${index + 1}`, selected: true })),
    candidateCases: [
      ...Array.from({ length: 3 }, (_, index) => candidate(`case-${index + 1}`, 'passed')),
      ...Array.from({ length: 4 }, (_, index) => candidate(`case-${index + 4}`, 'known_defect')),
      ...Array.from({ length: 2 }, (_, index) => candidate(`case-${index + 8}`, 'excluded')),
    ],
    promotedDraftCaseIds: [],
    artifacts: [{ id: 'source-1' }, { id: 'source-2' }],
  };
}

function readyPlan() {
  return {
    id: 'plan-1',
    preparationStatus: 'ready',
    items: Array.from({ length: 3 }, (_, index) => ({ id: `item-${index}`, steps: Array.from({ length: index + 3 }, () => ({})) })),
  };
}

function timeline(status = 'completed', type = 'preflight_validation') {
  const activity = {
    activityId: `activity-${type}`,
    type,
    status,
    title: type === 'gap_analysis' ? 'Identifying Gaps' : 'Preflight Validation',
    summary: status === 'waiting' ? 'Two requirements need QA input.' : status === 'failed' ? 'Analysis failed safely.' : 'Validation completed.',
    commentary: { message: 'The recorded evidence determines the next action.' },
    evidence: { issueCount: status === 'waiting' ? 2 : 0 },
  };
  return { activities: [activity], currentActivityId: activity.activityId, commentary: [activity.commentary] };
}

test('1 Test Design header remains compact and precedes workflow content', () => {
  const header = UI_SOURCE.indexOf('session-detail-head');
  const activity = UI_SOURCE.indexOf('${activityTimelineHostMarkup()}', header);
  assert.ok(header >= 0 && activity > header);
  assert.match(UI_SOURCE, /session-head-actions/);
});

test('preparation-complete automatically hands approved cases to the application runner', () => {
  const preparationCard = APP_SOURCE.slice(APP_SOURCE.indexOf(": status === 'preparation_complete'"), APP_SOURCE.indexOf(': (() => {\n      const activity', APP_SOURCE.indexOf(": status === 'preparation_complete'")));
  assert.match(preparationCard, /Starting automatic run/);
  assert.doesNotMatch(preparationCard, /Approve &amp; run/);
  assert.match(UI_SOURCE, /checkedCaseIds\.length \? checkedCaseIds : state\.designIntake\.selectedCaseIds \|\| \[\]/);
});

test('process summary is rendered in chat and all agent process history is grouped together', () => {
  assert.doesNotMatch(UI_SOURCE, /processSummaryMarkup\(session\.processSummary\)/);
  assert.match(APP_SOURCE, /function renderProcessSummaryMessage/);
  assert.match(APP_SOURCE, /All process updates/);
  assert.match(APP_SOURCE, /summarizedMessages = new Set/);
  assert.match(APP_SOURCE, /Steps to reproduce/);
  assert.match(APP_SOURCE, /new Set\(\['converted', 'superseded'\]\)/);
});

test('automatic execution opens restored Test Designs on Run and progress renders preserve workspace scroll', () => {
  assert.match(UI_SOURCE, /automaticRunExists && sessionStageEnabled\('run', session\)[\s\S]*?\? 'run'/);
  assert.match(UI_SOURCE, /const preservedScrollTop = workspaceScroll\?\.scrollTop \|\| 0/);
  assert.match(UI_SOURCE, /workspaceScroll\.scrollTop = preservedScrollTop/);
});

test('2 current-state summary is placed before collapsible Agent Activity and stages', () => {
  const render = UI_SOURCE.slice(UI_SOURCE.indexOf('host.innerHTML = `<div class="session-detail-head"'));
  assert.ok(render.indexOf('${stateSummaryHostMarkup()}') < render.indexOf('${activityTimelineHostMarkup()}'));
  assert.ok(render.indexOf('${stateSummaryHostMarkup()}') < render.indexOf('${compactStageNavigationMarkup'));
});

test('3 current-state summary is derived from semantic records', () => {
  const view = deriveTestDesignWorkspaceView({ session: lifecycleSession(), plan: readyPlan(), stage: 'plan' });
  assert.equal(view.headline, '3 tests are ready');
  assert.equal(view.counts.totalSteps, 12);
});

test('4 visible state has at most one primary action', () => {
  const view = deriveTestDesignWorkspaceView({ session: lifecycleSession(), stage: 'cases' });
  const html = testDesignStateSummaryMarkup(view);
  assert.equal((html.match(/class="btn primary"/g) || []).length, 1);
  assert.match(html, /Create test plan/);
});

test('5 Context answers what AEGIS knows', () => {
  assert.match(UI_SOURCE, /<h3>What AEGIS knows<\/h3>/);
  assert.match(UI_SOURCE, /Feature goal, target, and private source material/);
});

test('6 Cases use compact review-first expandable editors', () => {
  assert.match(UI_SOURCE, /<details>[\s\S]*?<summary>[\s\S]*?draft-case-editor/);
  assert.match(UI_SOURCE, /Scan the selected scope/);
});

test('7 nine-to-three lifecycle dimensions remain explicit and non-additive', () => {
  const view = deriveTestDesignWorkspaceView({ session: lifecycleSession(), plan: readyPlan(), stage: 'plan' });
  assert.deepEqual(view.counts, {
    ...view.counts,
    proposed: 9,
    selected: 9,
    compiled: 9,
    validationPassed: 3,
    validationFailed: 6,
    needsReview: 6,
    knownDefect: 4,
    excluded: 2,
    finalRunnable: 3,
  });
  const html = testDesignStateSummaryMarkup(view);
  assert.match(html, /Candidate scope/);
  assert.match(html, /Final runnable/);
  assert.match(html, /4 known defects · 2 excluded/);
});

test('intake review counts only unresolved cases and keeps exclusions separate', () => {
  const cases = Array.from({ length: 7 }, (_, index) => ({ id: `case-${index + 1}`, selected: true }));
  const intake = {
    id: 'intake-1',
    status: 'preflight_blocked',
    proposedCases: cases,
    selectedCaseIds: cases.map(item => item.id),
    candidateCases: cases.map((item, index) => ({
      id: item.id,
      selected: true,
      compilation: { status: index < 4 ? 'passed' : 'failed' },
      preflight: { status: index < 2 ? 'passed' : 'failed' },
      decision: index > 2 ? { type: 'exclude' } : null,
      finalScope: { included: index < 2 },
    })),
    preflight: {
      status: 'needs_review',
      preparedPlans: cases.slice(0, 4).map(item => ({ draftCaseId: item.id })),
      caseResults: [
        { caseId: 'case-1', status: 'passed' },
        { caseId: 'case-2', status: 'passed' },
      ],
      caseIssues: [{ caseId: 'case-3', status: 'unresolved' }],
      excludedDefects: [],
    },
  };
  const view = deriveTestDesignWorkspaceView({ intake, stage: 'cases' });
  assert.equal(view.counts.proposed, 7);
  assert.equal(view.counts.selected, 7);
  assert.equal(view.counts.compiled, 4);
  assert.equal(view.counts.validationPassed, 2);
  assert.equal(view.counts.needsReview, 1);
  assert.equal(view.counts.excluded, 4);
});

test('8 ready Plan describes exact runnable scope and ordered steps', () => {
  const view = deriveTestDesignWorkspaceView({ session: lifecycleSession(), plan: readyPlan(), stage: 'plan' });
  assert.equal(view.metrics.find(item => item.label === 'Runnable tests').value, 3);
  assert.equal(view.metrics.find(item => item.label === 'Total steps').value, 12);
});

test('9 automatic execution becomes the primary current state', () => {
  const run = { planId: 'plan-1', status: 'running', total: 3, completed: 2, executionMode: 'automatic_after_approval' };
  const view = deriveTestDesignWorkspaceView({ session: lifecycleSession(), plan: readyPlan(), run, stage: 'plan' });
  assert.equal(view.headline, 'The approved plan is running');
  assert.equal(view.action.action, 'open-live-execution');
});

test('10 completed execution keeps Run again explicit and secondary', () => {
  const run = { planId: 'plan-1', status: 'passed', summary: { total: 3, passed: 3, failed: 0, healed: 0 } };
  const view = deriveTestDesignWorkspaceView({ session: lifecycleSession(), plan: readyPlan(), run, stage: 'run' });
  assert.equal(view.secondaryActions[0].label, 'Run again');
  assert.equal((testDesignStateSummaryMarkup(view).match(/class="btn primary"/g) || []).length, 1);
});

test('11 promotion remains explicit and optional', () => {
  const view = deriveTestDesignWorkspaceView({ session: lifecycleSession(), plan: readyPlan(), stage: 'promote' });
  assert.equal(view.eyebrow, 'Optional reuse');
  assert.equal(view.action.label, 'Promote selected');
});

test('12 intake and canonical design share current-state then activity hierarchy', () => {
  const intake = { id: 'intake-1', proposedCases: [{ id: 'one' }], selectedCaseIds: ['one'] };
  const view = deriveTestDesignWorkspaceView({ intake, timeline: timeline('waiting', 'gap_analysis') });
  assert.equal(view.mode, 'intake');
  assert.equal(view.eyebrow, 'Waiting for your decision');
  assert.match(UI_SOURCE, /design-intake-placeholder[\s\S]*stateSummaryHostMarkup\(\)[\s\S]*activityTimelineHostMarkup\(\)/);
});

test('13 waiting state clearly requests a user decision', () => {
  const view = deriveTestDesignWorkspaceView({ session: lifecycleSession(), timeline: timeline('waiting'), stage: 'plan' });
  assert.equal(view.tone, 'waiting');
  assert.equal(view.eyebrow, 'Waiting for your decision');
});

test('14 system failure is visually and semantically distinct', () => {
  const view = deriveTestDesignWorkspaceView({ session: lifecycleSession(), timeline: timeline('failed', 'gap_analysis') });
  assert.equal(view.tone, 'failed');
  assert.equal(view.eyebrow, 'Needs attention');
});

test('15 validation decision provides a specific action', () => {
  const view = deriveTestDesignWorkspaceView({ session: lifecycleSession(), timeline: timeline('waiting'), stage: 'plan' });
  assert.equal(view.action.label, 'Review validation');
  assert.notEqual(view.action.label, 'Continue');
});

test('16 activity steps do not expose technical evidence drawers', () => {
  const html = testDesignActivityMarkup(timeline('failed'));
  assert.doesNotMatch(html, /<summary>Evidence<\/summary>/);
});

test('17 empty states explain the next meaningful condition', () => {
  assert.match(UI_SOURCE, /No execution evidence yet/);
  assert.match(UI_SOURCE, /No plan is available/);
  assert.match(UI_SOURCE, /Working with AEGIS/);
});

test('18 responsive rules prevent primary workflow overflow', () => {
  assert.match(STYLES, /@media\(max-width:760px\).*test-design-state-summary/);
  assert.match(STYLES, /session-stage-strip\.compact.*overflow-x:auto/);
  assert.match(STYLES, /draft-case-editor\{grid-template-columns:1fr\}/);
});

test('Test Design activity centers changed progress and preserves workspace scrolling', () => {
  assert.match(UI_SOURCE, /scrollContainer\.scrollTo\(\{ top: Math\.max\(0, targetTop\), behavior: 'auto' \}\)/);
  assert.match(UI_SOURCE, /list\.scrollTo\(\{[\s\S]*currentRect\.top - listRect\.top/);
  assert.match(UI_SOURCE, /focusRequest !== state\.activityFocusRequest/);
  assert.match(UI_SOURCE, /scrollTop \+ nextAnchor\.getBoundingClientRect\(\)\.top - anchorTop/);
  assert.match(UI_SOURCE, /previousActivityFocusId === state\.activityFocusId/);
  assert.match(UI_SOURCE, /testDesignActivityHasStarted\(timeline\)/);
  assert.match(UI_SOURCE, /notifyProcessState\(\)\s*\{\s*onProcessState\(deriveTestDesignProcessState\(/);
  assert.match(UI_SOURCE, /closest\?\.\('\#workspace-scroll, \.test-design-activity-list'\)/);
});

test('intake workflow updates its existing card and preserves case-list position', () => {
  const render = APP_SOURCE.slice(APP_SOURCE.indexOf('function renderDesignIntakeWorkflow'));
  assert.match(render, /const existingWorkflow = messages\.querySelector\(workflowSelector\)/);
  assert.match(render, /existingWorkflow\.innerHTML = card\.innerHTML/);
  assert.match(render, /nextCaseList\.scrollTop = caseListScrollTop/);
  assert.match(STYLES, /intake-case-review-scroll\s*\{\s*max-height:\s*min\(68vh,\s*620px\)/);
  assert.match(UI_SOURCE, /host\.dataset\.testDesignIntakeId === intakeId[\s\S]*?renderActivityTimeline\(\);\s*return;/);
});

test('case preparation progress updates in place without refreshing chat or activity markup', () => {
  assert.match(UI_SOURCE, /if \(isOlderEntityState\(state\.designIntake, data\)\) return true;/);
  assert.match(UI_SOURCE, /activityTimeline: data\.activityTimeline \|\| priorTimeline/);
  assert.match(UI_SOURCE, /function updateActivityProgress\(timeline\)/);
  assert.match(UI_SOURCE, /updateIntakePreparationCount\(state\.designIntake\);\s*applyActivityTimelineUpdate\(priorTimeline\);\s*return true;/);
  assert.match(UI_SOURCE, /host\.matches\('\.assistant-activity'\) \? host : host\.querySelector\('\.assistant-activity'\)/);
  assert.match(APP_SOURCE, /if \(options\.activityOnly\)[\s\S]*?workflow\?\.classList\.contains\('assistant-activity'\)[\s\S]*?if \(label\) label\.textContent = activity\.label;[\s\S]*?else showAssistantActivity\(activity\.label/);
  assert.match(UI_SOURCE, /canPatchTestDesignPreparation\(priorTimeline, state\.designIntake\.activityTimeline\)/);
  assert.match(UI_SOURCE, /updateActivityProgress\(timeline\);\s*updateStateSummaryProgress\(\)/);
  assert.match(APP_SOURCE, /The browser steps are ready\. I’m starting the application checks automatically now\./);
  assert.match(UI_SOURCE, /const previousTimeline = state\.designIntake\.activityTimeline;[\s\S]*?applyActivityTimelineUpdate\(previousTimeline\)/);
});

test('process indicator follows canonical intake status over a stale activity step', () => {
  const staleTimeline = timeline('waiting', 'proposal_review');
  assert.equal(deriveTestDesignProcessState({ intake: { status: 'preflighting' }, timeline: staleTimeline }), 'running');
  assert.equal(deriveTestDesignProcessState({ intake: { status: 'preflight_blocked' }, timeline: staleTimeline }), 'waiting');
  assert.equal(deriveTestDesignProcessState({ intake: { status: 'preparation_complete' }, timeline: timeline('running') }), 'waiting');
  assert.equal(deriveTestDesignProcessState({ intake: { status: 'failed' }, timeline: staleTimeline }), 'failed');
  assert.equal(deriveTestDesignProcessState({ run: { status: 'success' }, timeline: timeline('running') }), 'idle');
  assert.match(APP_SOURCE, /state === 'idle' && testDesignProcessState !== 'idle'/);
});

test('an intake operation error stops elapsed time and becomes a visible terminal process state', () => {
  const runningTimeline = {
    currentActivityId: 'analysis-step',
    activities: [{ activityId: 'analysis-step', title: 'Preparation', status: 'running', summary: 'Reading sources.' }],
    processTimer: { startedAt: '2026-10-20T10:00:00.000Z', stoppedAt: null, running: true },
  };
  const failedTimeline = failTestDesignActivity(runningTimeline, 'Analysis could not finish.', '2026-10-20T10:00:12.000Z');
  assert.equal(failedTimeline.activities[0].status, 'failed');
  assert.equal(failedTimeline.activities[0].summary, 'Analysis could not finish.');
  assert.deepEqual(failedTimeline.processTimer, {
    startedAt: '2026-10-20T10:00:00.000Z', stoppedAt: '2026-10-20T10:00:12.000Z', running: false,
  });
  assert.equal(deriveTestDesignProcessState({
    intake: { status: 'analyzing', transientProcessError: true }, timeline: failedTimeline,
  }), 'failed');
  assert.match(UI_SOURCE, /activityTimeline: failTestDesignActivity\([\s\S]*?renderActivityTimeline\(\)/);
  assert.match(UI_SOURCE, /transientProcessError: false/);
});

test('historical execution does not replace the current Cases action', () => {
  const session = {
    id: 'session-1', planId: null, status: 'active',
    draftCases: [{ id: 'case-1', title: 'Case 1', selected: true }],
    initialAutoRun: { planId: 'old-plan', runId: 'old-run', status: 'running' },
  };
  const run = { id: 'old-run', planId: 'old-plan', status: 'running' };
  const view = deriveTestDesignWorkspaceView({ session, run, stage: 'cases' });
  assert.equal(view.action.action, 'create-session-plan');
  assert.equal(deriveTestDesignProcessState({ session, run }), 'idle');
});

test('starting UI case generation replaces the layer picker with live progress without rebuilding chat history', () => {
  assert.match(UI_SOURCE, /status: 'generating_cases',[\s\S]*?activityTimeline: startTestDesignCaseGeneration\(state\.designIntake\.activityTimeline\)/);
  assert.match(UI_SOURCE, /onDesignIntake\(state\.designIntake, \{ passive: true, workflowOnly: true \}\);\s*renderActivityTimeline\(\);\s*sendCommand\('update_design_intake_strategy'/);
  assert.match(UI_SOURCE, /activityOnly: data\.persistent !== true && data\.phase !== 'generating_cases',[\s\S]*?workflowOnly: data\.phase === 'generating_cases'/);
  assert.match(APP_SOURCE, /if \(options\.workflowOnly\)\s*\{\s*if \(activeDesignIntake\?\.id === intake\?\.id\) activeDesignIntake = intake;\s*if \(activeDesignIntake\?\.id === intake\?\.id\) renderDesignIntakeWorkflow\(intake\);\s*return;\s*\}/);
  assert.match(APP_SOURCE, /generating_cases: \['Preparing proposals', 'AEGIS is generating risk-ranked cases from confirmed facts\.'\]/);
});

test('elapsed timer starts for restored active timelines and continues ticking', () => {
  assert.match(UI_SOURCE, /function syncActivityTimer\(\)[\s\S]*?setInterval\(\(\) => updateTestDesignActivityTimers\(\), 1000\)/);
  assert.match(UI_SOURCE, /function activityTimelineHostMarkup\(\)[\s\S]*?syncActivityTimer\(\)/);
  assert.match(UI_SOURCE, /function renderActivityTimeline\(\)[\s\S]*?syncActivityTimer\(\)/);
  assert.match(ACTIVITY_SOURCE, /updateTestDesignActivityTimers\(root = document\)/);
  assert.match(ACTIVITY_SOURCE, /processTimer:\s*\{[\s\S]*?stoppedAt:\s*null,[\s\S]*?running:\s*true/);
});

test('initial intake submission immediately starts and renders Preparation activity', () => {
  assert.match(APP_SOURCE, /uiTesting\?\.beginIntakeAnalysis\?\.\(designIntakeId\)/);
  assert.match(UI_SOURCE, /function beginIntakeAnalysis\(intakeId\)[\s\S]*?status: 'analyzing',[\s\S]*?startTestDesignPreparation\([\s\S]*?renderActivityTimeline\(\)/);
  assert.match(UI_SOURCE, /function uploadIntakeFiles[\s\S]*?current\?\.status === 'analyzing'[\s\S]*?activityTimeline: current\.activityTimeline/);
});

test('inactive intake activity remains hidden after incremental state updates', () => {
  assert.match(ACTIVITY_SOURCE, /if \(!testDesignActivityHasStarted\(timeline\)\)\s*\{\s*host\.innerHTML = '';/);
  assert.match(UI_SOURCE, /if \(!testDesignActivityHasStarted\(timeline\)\)\s*\{\s*state\.activityFocusId = null;/);
});

test('running activity uses a rotating ring with reduced-motion support', () => {
  assert.match(ACTIVITY_SOURCE, /stroke-dasharray="34 16"/);
  assert.match(STYLES, /test-design-activity-item\.running \.test-design-activity-icon[^\n]*animation:spin/);
  assert.match(STYLES, /prefers-reduced-motion:reduce\)[^\n]*test-design-activity-item\.running \.test-design-activity-icon[^\n]*animation:none/);
});

test('assistant chat layout does not inject viewport-height whitespace', () => {
  const appSource = fs.readFileSync(new URL('../../public/assets/js/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(appSource, /space\.className = 'assistant-context-reset-space'/);
  assert.match(STYLES, /\.assistant-context-reset-space\{display:none!important\}/);
  assert.match(STYLES, /\.assistant-intake-start\{min-height:0\}/);
});

test('19 stage and state controls expose accessible semantics', () => {
  const stages = [['context', 'Context'], ['cases', 'Cases'], ['plan', 'Plan']];
  const html = compactStageNavigationMarkup(stages, 'cases', stage => stage !== 'plan');
  assert.match(html, /aria-label="Test Design stages"/);
  assert.match(html, /aria-current="step"/);
  assert.match(html, /data-stage="plan"[^>]*disabled/);
  assert.match(testDesignStateSummaryMarkup(deriveTestDesignWorkspaceView({ session: lifecycleSession(), stage: 'cases' })), /aria-labelledby="test-design-state-title"/);
});

test('20 reduced-motion support preserves readable activity status', () => {
  assert.match(STYLES, /@media\(prefers-reduced-motion:reduce\)/);
  assert.match(STYLES, /test-design-activity-item\.running .*animation:none/);
});
