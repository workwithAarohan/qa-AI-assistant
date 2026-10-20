const PASS_STATUSES = new Set(['success', 'pass', 'passed', 'completed']);
const ACTIVE_RUN_STATUSES = new Set(['running', 'starting', 'launching']);

export function deriveTestDesignProcessState({ intake = null, session = null, run = null, timeline = null } = {}) {
  if (session && (!session.planId || run?.planId !== session.planId)) run = null;
  if (intake?.transientProcessError) return 'failed';
  const status = String(intake?.status || run?.status || session?.run?.status || '').toLowerCase();
  if (intake) {
    if (['analyzing', 'reconnaissance', 'generating_cases', 'preparing_plan', 'preflighting', 'certifying', 'converting'].includes(status)) return 'running';
    if (['awaiting_answers', 'awaiting_layer_selection', 'waiting_for_confirmation', 'reviewing_cases', 'preflight_blocked', 'preparation_complete', 'validation_complete', 'awaiting_repair_review'].includes(status)) return 'waiting';
    if (['failed', 'certification_blocked', 'environment_blocked'].includes(status)) return 'failed';
  } else {
    if (ACTIVE_RUN_STATUSES.has(status)) return 'running';
    if (['failed', 'failure', 'error'].includes(status)) return 'failed';
    if (['success', 'pass', 'passed', 'completed'].includes(status)) return 'idle';
  }
  const current = timeline?.activities?.find(item => item.activityId === timeline.currentActivityId);
  return ['running', 'waiting', 'failed'].includes(current?.status) ? current.status : 'idle';
}

function countBy(items, predicate) {
  return (Array.isArray(items) ? items : []).filter(predicate).length;
}

function activity(timeline, type) {
  return timeline?.activities?.find(item => item.type === type) || null;
}

function candidateCounts(owner, plan, run, timeline) {
  const preflightState = owner?.preflight;
  const records = Array.isArray(owner?.candidateCases) ? owner.candidateCases : [];
  const intakePreflight = Array.isArray(owner?.proposedCases) ? preflightState : null;
  const draftCases = Array.isArray(owner?.draftCases) ? owner.draftCases : [];
  const proposalCases = Array.isArray(owner?.proposedCases) ? owner.proposedCases : [];
  const cases = records.length ? records : proposalCases.length ? proposalCases : draftCases;
  const generation = activity(timeline, 'test_generation');
  const review = activity(timeline, 'proposal_review');
  const preparation = activity(timeline, 'case_preparation');
  const preflight = activity(timeline, 'preflight_validation');
  const proposed = records.length || generation?.evidence?.candidateCount || cases.length;
  const selected = Array.isArray(owner?.selectedCaseIds)
    ? owner.selectedCaseIds.length
    : records.length
      ? countBy(records, record => record.selected
        || record.compilation?.status !== 'not_started'
        || record.preflight?.status !== 'not_started')
    : review?.evidence?.selectedCount
      ?? countBy(cases, testCase => testCase.selected !== false);
  const preparedIds = new Set((intakePreflight?.preparedPlans || [])
    .map(item => String(item.draftCaseId || item.scenario || ''))
    .filter(Boolean));
  const compiled = intakePreflight
    ? preparedIds.size
    : records.length
      ? countBy(records, record => record.compilation?.status === 'passed')
    : preparation?.evidence?.compiledCount
      ?? countBy(plan?.items, item => Array.isArray(item.steps) && item.steps.length > 0);
  const passedIds = new Set((intakePreflight?.caseResults || [])
    .filter(result => result.status === 'passed')
    .map(result => String(result.caseId)));
  const unresolvedIssueIds = new Set((intakePreflight?.caseIssues || [])
    .filter(issue => issue.status !== 'resolved')
    .map(issue => String(issue.caseId)));
  const validationPassed = intakePreflight
    ? passedIds.size
    : records.length
      ? countBy(records, record => record.preflight?.status === 'passed')
    : preflight?.evidence?.passedCount || 0;
  const validationFailed = intakePreflight
    ? unresolvedIssueIds.size
    : records.length
      ? countBy(records, record => record.preflight?.status === 'failed')
    : preflight?.evidence?.issueCount || 0;
  const knownDefect = records.length
    ? countBy(records, record => record.decision?.type === 'known_defect')
    : preflight?.evidence?.knownDefectCount || 0;
  const excluded = records.length
    ? countBy(records, record => record.decision?.type === 'exclude')
    : 0;
  const finalRunnable = records.length
    ? countBy(records, record => record.finalScope?.included
      && record.compilation?.status === 'passed'
      && record.preflight?.status === 'passed')
    : plan?.preparationStatus === 'ready' ? plan.items?.length || 0 : 0;
  const summary = run?.summary || {};
  return {
    proposed,
    selected,
    compiled,
    validationPassed,
    validationFailed,
    needsReview: validationFailed,
    knownDefect,
    excluded,
    finalRunnable,
    privateCases: Math.max(0, draftCases.length - (owner?.promotedDraftCaseIds?.length || 0)),
    promoted: owner?.promotedDraftCaseIds?.length || 0,
    totalSteps: (plan?.items || []).reduce((total, item) => total + (item.steps?.length || 0), 0),
    runTotal: run?.total || summary.total || run?.results?.length || plan?.items?.length || 0,
    runCompleted: run?.completed ?? (run && !ACTIVE_RUN_STATUSES.has(String(run.status).toLowerCase())
      ? run?.total || summary.total || run?.results?.length || 0
      : run?.results?.length || 0),
    passed: summary.passed || countBy(run?.results, result => PASS_STATUSES.has(String(result.status).toLowerCase())),
    failed: summary.failed || countBy(run?.results, result => !PASS_STATUSES.has(String(result.status).toLowerCase())),
    healed: summary.healed || countBy(run?.results, result => Number(result.healCount) > 0),
  };
}

function metric(label, value, tone = '') {
  return { label, value: Number(value) || 0, tone };
}

function decisionAction(action, label, options = {}) {
  return { action, label, ...options };
}

export function deriveTestDesignWorkspaceView({
  intake = null,
  session = null,
  plan = null,
  run = null,
  timeline = null,
  stage = 'context',
} = {}) {
  if (session && (!session.planId || run?.planId !== session.planId)) run = null;
  const owner = intake || session;
  const counts = candidateCounts(owner, plan, run, timeline);
  if (session && stage === 'cases' && session.draftCases?.length) {
    counts.selected = countBy(session.draftCases, testCase => testCase.selected !== false);
  }
  const current = timeline?.activities?.find(item => item.activityId === timeline.currentActivityId) || null;
  const runStatus = String(run?.status || '').toLowerCase();
  const runActive = ACTIVE_RUN_STATUSES.has(runStatus);
  const runComplete = !!run && !runActive;
  const primary = { tone: 'neutral', eyebrow: 'Current state', headline: 'Define what should be tested', description: 'Add the feature goal and supporting sources so AEGIS can establish reliable coverage.', metrics: [], action: null, secondaryActions: [] };

  if (intake) {
    primary.eyebrow = current?.status === 'waiting' ? 'Waiting for your decision' : 'Design intake';
    primary.headline = current?.status === 'waiting'
      ? current.summary
      : current?.status === 'failed' ? 'The intake needs attention' : current?.title || 'Understanding the feature';
    primary.description = current?.commentary?.message || current?.summary
      || 'Use the attached AEGIS conversation to describe the feature and review each decision.';
    primary.tone = current?.status || 'neutral';
    primary.metrics = counts.proposed ? [
      metric('Proposed', counts.proposed),
      metric('Selected', counts.selected),
      metric('Prepared', counts.compiled),
      metric('Runnable', counts.finalRunnable, 'success'),
      metric('Need review', counts.needsReview, counts.needsReview ? 'warning' : ''),
    ] : [];
    return { mode: 'intake', counts, currentActivity: current, ...primary };
  }

  if (!session) return { mode: 'empty', counts, currentActivity: null, ...primary };

  if (runActive) {
    return {
      mode: 'session', counts, currentActivity: current, tone: 'running', eyebrow: 'Execution in progress',
      headline: 'The approved plan is running',
      description: `${counts.runCompleted} of ${counts.runTotal} tests complete. Execution continues if you leave this workspace.`,
      metrics: [metric('Total', counts.runTotal), metric('Complete', counts.runCompleted), metric('Running', Math.max(0, counts.runTotal - counts.runCompleted), 'active')],
      action: decisionAction('open-live-execution', 'View live execution'),
      secondaryActions: [],
    };
  }

  if (runComplete && stage !== 'promote') {
    return {
      mode: 'session', counts, currentActivity: current, tone: counts.failed ? 'failed' : 'completed', eyebrow: 'Execution complete',
      headline: counts.failed ? `${counts.failed} test${counts.failed === 1 ? '' : 's'} need review` : 'The approved run passed',
      description: counts.failed ? 'Review the captured scenario evidence before deciding what to reuse.' : 'The result and immutable plan are ready for review.',
      metrics: [metric('Passed', counts.passed, 'success'), metric('Failed', counts.failed, counts.failed ? 'danger' : ''), metric('Healed', counts.healed, counts.healed ? 'warning' : '')],
      action: decisionAction('open-live-execution', 'Review results'),
      secondaryActions: [decisionAction('session-plan-primary', 'Run again')],
    };
  }

  if (stage === 'promote') {
    return {
      mode: 'session', counts, currentActivity: current, tone: 'neutral', eyebrow: 'Optional reuse',
      headline: counts.privateCases ? `${counts.privateCases} case${counts.privateCases === 1 ? '' : 's'} remain private` : 'All selected cases are reusable',
      description: 'Cases remain private to this Test Design until you explicitly promote them into Test Library.',
      metrics: [metric('Private', counts.privateCases), metric('Promoted', counts.promoted, 'success')],
      action: counts.privateCases ? decisionAction('promote-drafts', 'Promote selected') : null,
      secondaryActions: [decisionAction('session-stage', 'Back to results', { stage: 'run' })],
    };
  }

  if (current?.status === 'waiting' || current?.status === 'failed') {
    const validation = current.type === 'preflight_validation' || current.type === 'case_preparation';
    return {
      mode: 'session', counts, currentActivity: current, tone: current.status,
      eyebrow: current.status === 'waiting' ? 'Waiting for your decision' : 'Needs attention',
      headline: current.summary,
      description: current.commentary?.message || 'Review the recorded evidence to decide the next safe action.',
      metrics: validation ? [metric('Validation passed', counts.validationPassed, 'success'), metric('Need review', counts.needsReview, 'warning'), metric('Final runnable', counts.finalRunnable)] : [],
      action: validation ? decisionAction('session-stage', 'Review validation', { stage: 'plan' }) : decisionAction('discuss-session', 'Resolve with AEGIS'),
      secondaryActions: [],
    };
  }

  if (stage === 'cases') {
    return {
      mode: 'session', counts, currentActivity: current, tone: 'neutral', eyebrow: 'Candidate scope',
      headline: `${counts.proposed} test case${counts.proposed === 1 ? '' : 's'} proposed`,
      description: 'Review the selected coverage and expected outcomes before creating the executable plan.',
      metrics: [metric('Proposed', counts.proposed), metric('Selected', counts.selected), metric('Runnable', counts.finalRunnable, 'success')],
      action: decisionAction('create-session-plan', 'Create test plan'),
      secondaryActions: [decisionAction('save-draft-cases', 'Save edits')],
    };
  }

  if (stage === 'plan') {
    const ready = plan?.preparationStatus === 'ready';
    const autoRunStatus = String(session.initialAutoRun?.status || '').toLowerCase();
    const autoRunActive = ['claimed', 'launching', 'running'].includes(autoRunStatus);
    const manualRunAvailable = ready && !run && !session.initialAutoRun;
    return {
      mode: 'session', counts, currentActivity: current, tone: autoRunActive ? 'running' : ready ? 'completed' : 'running', eyebrow: autoRunActive ? 'Automatic application run' : 'Executable scope',
      headline: autoRunActive ? 'AEGIS is running the approved tests' : ready ? `${counts.finalRunnable || plan?.items?.length || 0} tests are ready` : 'Preparing executable browser steps',
      description: autoRunActive
        ? 'The approved tests are running in the application now. Open Run to follow progress and review results.'
        : ready
          ? `${counts.totalSteps} ordered browser steps are ready. After approval, AEGIS runs them in the application and reports results in Run.`
          : 'AEGIS is validating selectors and expected outcomes before execution.',
      metrics: [metric('Runnable tests', counts.finalRunnable || plan?.items?.length || 0, 'success'), metric('Total steps', counts.totalSteps), metric('Ordered', plan?.items?.length || 0)],
      action: autoRunActive
        ? decisionAction('session-stage', 'View run', { stage: 'run' })
        : manualRunAvailable
          ? decisionAction('session-plan-primary', 'Run plan')
          : ready ? null : decisionAction('session-plan-primary', 'Prepare plan', { disabled: plan?.preparationStatus === 'preparing' }),
      secondaryActions: [decisionAction('session-stage', 'Modify cases', { stage: 'cases' })],
    };
  }

  const sourceCount = session.artifacts?.length || 0;
  const contextAvailable = !!session.goal && !/^untitled\b/i.test(session.title || '');
  return {
    mode: 'session', counts, currentActivity: current, tone: contextAvailable ? 'completed' : 'waiting', eyebrow: 'Feature context',
    headline: contextAvailable ? 'AEGIS has the feature context' : 'The feature context is incomplete',
    description: contextAvailable ? 'Review the goal, target feature, and private source material below.' : 'Add a meaningful title and observable testing goal to continue.',
    metrics: [metric('Sources', sourceCount), metric('Cases', counts.proposed), metric('Plan ready', plan?.preparationStatus === 'ready' ? 1 : 0, plan?.preparationStatus === 'ready' ? 'success' : '')],
    action: null,
    secondaryActions: [],
  };
}

function attrs(action) {
  if (!action) return '';
  return `data-ui-action="${action.action}"${action.stage ? ` data-stage="${action.stage}"` : ''}${action.disabled ? ' disabled' : ''}`;
}

export function testDesignStateSummaryMarkup(view, escapeHtml = value => String(value ?? '')) {
  if (!view || view.mode === 'empty') return '';
  const metrics = view.metrics?.length
    ? `<dl class="test-design-state-metrics">${view.metrics.map(item => `<div class="${escapeHtml(item.tone || '')}"><dt>${escapeHtml(item.label)}</dt><dd>${escapeHtml(item.value)}</dd></div>`).join('')}</dl>`
    : '';
  const actions = [view.action, ...(view.secondaryActions || [])].filter(Boolean);
  const lifecycle = view.counts?.proposed && (view.counts.compiled || view.counts.validationPassed || view.counts.needsReview || view.counts.finalRunnable)
    ? `<div class="test-design-scope-lifecycle" aria-label="Test case lifecycle">
        ${[
          ['Candidate scope', view.counts.proposed],
          ['Selected', view.counts.selected],
          ['Prepared', view.counts.compiled],
          ['Validation passed', view.counts.validationPassed],
          ['Needs review', view.counts.needsReview],
          ['Final runnable', view.counts.finalRunnable],
        ].map(([label, value]) => `<span><small>${escapeHtml(label)}</small><strong>${escapeHtml(value)}</strong></span>`).join('')}
        ${(view.counts.knownDefect || view.counts.excluded) ? `<p>${escapeHtml(view.counts.knownDefect)} known defect${view.counts.knownDefect === 1 ? '' : 's'} · ${escapeHtml(view.counts.excluded)} excluded</p>` : ''}
      </div>`
    : '';
  return `<section class="test-design-state-summary ${escapeHtml(view.tone || '')}" aria-labelledby="test-design-state-title">
    <div class="test-design-state-copy"><span>${escapeHtml(view.eyebrow)}</span><h3 id="test-design-state-title">${escapeHtml(view.headline)}</h3><p>${escapeHtml(view.description)}</p></div>
    ${metrics}
    ${lifecycle}
    ${actions.length ? `<div class="test-design-state-actions">${actions.map((action, index) => `<button class="btn ${index === 0 ? 'primary' : 'ghost'}" ${attrs(action)}>${escapeHtml(action.label)}</button>`).join('')}</div>` : ''}
  </section>`;
}

export function compactStageNavigationMarkup(stages, activeStage, enabled, escapeHtml = value => String(value ?? '')) {
  const activeIndex = stages.findIndex(([id]) => id === activeStage);
  return `<nav class="session-stage-strip compact" aria-label="Test Design stages">${stages.map(([id, label], index) => {
    const available = enabled(id);
    const state = index < activeIndex && available ? 'complete' : index === activeIndex ? 'active' : '';
    return `<button type="button" data-ui-action="session-stage" data-stage="${escapeHtml(id)}" class="${state}" ${available ? '' : 'disabled'} ${index === activeIndex ? 'aria-current="step"' : ''}><i>${index + 1}</i><span>${escapeHtml(label)}</span></button>`;
  }).join('')}</nav>`;
}
