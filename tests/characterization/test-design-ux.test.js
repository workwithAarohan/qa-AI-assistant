import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  compactStageNavigationMarkup,
  deriveTestDesignWorkspaceView,
  testDesignStateSummaryMarkup,
} from '../../public/assets/js/features/test-design-workspace.js';
import { testDesignActivityMarkup } from '../../public/assets/js/features/test-design-activity.js';

const UI_SOURCE = fs.readFileSync(new URL('../../public/assets/js/features/ui-testing.js', import.meta.url), 'utf8');
const STYLES = fs.readFileSync(new URL('../../public/assets/styles/app.css', import.meta.url), 'utf8');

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
  const run = { status: 'running', total: 3, completed: 2, executionMode: 'automatic_after_approval' };
  const view = deriveTestDesignWorkspaceView({ session: lifecycleSession(), plan: readyPlan(), run, stage: 'plan' });
  assert.equal(view.headline, 'The approved plan is running');
  assert.equal(view.action.action, 'open-live-execution');
});

test('10 completed execution keeps Run again explicit and secondary', () => {
  const run = { status: 'passed', summary: { total: 3, passed: 3, failed: 0, healed: 0 } };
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

test('16 technical evidence remains expandable', () => {
  const html = testDesignActivityMarkup(timeline('failed'));
  assert.match(html, /<details class="test-design-activity-evidence"><summary>Evidence<\/summary>/);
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
  assert.match(UI_SOURCE, /scrollContainer\.scrollTo\(\{ top: Math\.max\(0, targetTop\), behavior: 'smooth' \}\)/);
  assert.match(UI_SOURCE, /scrollTop \+ nextAnchor\.getBoundingClientRect\(\)\.top - anchorTop/);
  assert.match(UI_SOURCE, /state\.sessionRun\?\.status \|\| state\.activeSession\?\.run\?\.status/);
  assert.match(UI_SOURCE, /closest\?\.\('\#workspace-scroll, \.test-design-activity-list'\)/);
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
