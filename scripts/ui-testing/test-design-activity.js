import { normalizeRecoveryAttempts } from './recovery-attempt-ledger.js';

export const TEST_DESIGN_ACTIVITY_SCHEMA_VERSION = 1;
export const TEST_DESIGN_ACTIVITY_LIMIT = 24;

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'skipped']);
const ACTIVE_STATUSES = new Set(['running', 'waiting', 'failed']);

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function boundedList(values, limit = 8) {
  return Array.isArray(values) ? clone(values.slice(0, limit)) : [];
}

function duration(startedAt, completedAt) {
  if (!startedAt || !completedAt) return null;
  const value = Date.parse(completedAt) - Date.parse(startedAt);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function statusFromResult(value) {
  const status = String(value || '').toLowerCase();
  if (['success', 'pass', 'passed', 'completed'].includes(status)) return 'completed';
  if (['failed', 'failure', 'error', 'launch_failed', 'interrupted', 'blocked'].includes(status)) return 'failed';
  if (['running', 'starting', 'launching', 'claimed', 'queued', 'preparing'].includes(status)) return 'running';
  return 'pending';
}

function currentSessionExecution(session, run) {
  const planId = session?.planId;
  if (!planId) return { claim: null, run: null };
  const claim = session.initialAutoRun?.planId && session.initialAutoRun.planId !== planId
    ? null : session.initialAutoRun || null;
  return { claim, run: run?.planId === planId ? run : null };
}

function commentaryKind(status) {
  return ({
    pending: 'progress',
    running: 'progress',
    completed: 'completed',
    failed: 'failed',
    waiting: 'blocked',
    skipped: 'observation',
  })[status] || 'observation';
}

function activityId(scopeId, type, childId = null) {
  return `test-design:${scopeId}:${type}${childId ? `:${childId}` : ''}`;
}

function makeActivity(scope, input) {
  const id = activityId(scope.id, input.type, input.childId);
  const status = input.status || 'pending';
  const progress = input.progress && number(input.progress.total) > 0
    ? {
        current: Math.min(number(input.progress.current), number(input.progress.total)),
        total: number(input.progress.total),
      }
    : null;
  const commentary = {
    commentaryId: `commentary:${id}`,
    activityId: id,
    kind: input.commentaryKind || commentaryKind(status),
    message: input.commentary || input.summary || input.title,
    timestamp: input.updatedAt || input.completedAt || input.startedAt || null,
    evidence: input.commentaryEvidence ? clone(input.commentaryEvidence) : null,
  };
  return {
    schemaVersion: TEST_DESIGN_ACTIVITY_SCHEMA_VERSION,
    activityId: id,
    entityType: scope.type,
    entityId: scope.id,
    type: input.type,
    status,
    title: input.title,
    summary: input.summary || commentary.message,
    startedAt: input.startedAt || null,
    completedAt: input.completedAt || null,
    updatedAt: input.updatedAt || input.completedAt || input.startedAt || null,
    durationMs: duration(input.startedAt, input.completedAt),
    progress,
    details: input.details ? clone(input.details) : null,
    evidence: input.evidence ? clone(input.evidence) : null,
    parentActivityId: input.parentActivityId || null,
    childActivityIds: [],
    requiresUser: status === 'waiting' || input.requiresUser === true,
    collapsedByDefault: status === 'completed' || status === 'skipped',
    commentary,
  };
}

function proposalCases(owner) {
  return owner?.proposedCases?.length
    ? owner.proposedCases
    : owner?.analysis?.proposedCases?.length
      ? owner.analysis.proposedCases
      : owner?.draftCases || [];
}

function selectedCases(owner, cases) {
  const selected = new Set((owner?.selectedCaseIds || owner?.finalIncludedCaseIds || []).map(String));
  if (!selected.size) return cases.filter(testCase => testCase.selected !== false);
  return cases.filter(testCase => selected.has(String(testCase.id)));
}

function sourceCount(owner) {
  return owner?.analysis?.sourceSummaries?.length || owner?.artifactIds?.length || 0;
}

function preparationActivity(scope, owner) {
  const analysis = owner?.analysis || {};
  const sourceTotal = sourceCount(owner);
  const failed = analysis.status === 'failed' || owner?.status === 'failed';
  const running = owner?.status === 'analyzing'
    && (!analysis.id || analysis.status === 'analyzing');
  const completed = !!analysis.id && !['not_started', 'analyzing', 'failed', 'stale'].includes(String(analysis.status));
  const status = failed ? 'failed' : completed ? 'completed' : running ? 'running' : 'waiting';
  const summary = failed
    ? 'I could not confidently read the supplied files, so I stopped before creating test cases.'
    : completed
      ? `I read ${sourceTotal} source${sourceTotal === 1 ? '' : 's'} and pulled out the feature behavior and test data.`
      : running
        ? 'I’m reading the requirements and test data to understand what the feature should do.'
        : 'Waiting for feature context or supporting files.';
  return makeActivity(scope, {
    type: 'preparation',
    status,
    title: 'Preparation',
    summary,
    commentary: status === 'completed'
      ? `${summary} The application context is next.`
      : status === 'waiting'
        ? 'Add a feature description or supporting files so preparation can begin.'
        : summary,
    startedAt: owner?.createdAt,
    completedAt: completed ? analysis.analyzedAt || owner?.updatedAt : null,
    updatedAt: analysis.analyzedAt || owner?.updatedAt,
    evidence: { sourceCount: sourceTotal },
    requiresUser: status === 'waiting',
  });
}

function browserActivity(scope, owner, { session = false } = {}) {
  const reconnaissance = owner?.reconnaissance || {};
  const rawStatus = String(reconnaissance.status || 'not_started');
  const routes = reconnaissance.routes || [];
  const inspected = routes.filter(route => route.ok).length;
  const hasProposal = proposalCases(owner).length > 0;
  let status = 'pending';
  if (['inspecting', 'running'].includes(rawStatus)) status = 'running';
  else if (['ready', 'documents_only'].includes(rawStatus)) status = 'completed';
  else if (rawStatus === 'blocked') status = 'failed';
  else if (session && hasProposal) status = 'skipped';
  const summary = status === 'running'
    ? `Inspecting ${routes.length || 'the documented'} application route${routes.length === 1 ? '' : 's'}.`
    : status === 'completed'
      ? reconnaissance.browserContextAvailable === false
        ? 'I could not open the application page, so I’m using the documents and will call out where that limits confidence.'
        : `I opened ${inspected} relevant application page${inspected === 1 ? '' : 's'} and checked which controls are actually available.`
      : status === 'failed'
        ? 'The documented application context could not be inspected safely.'
        : status === 'skipped'
          ? 'The application pages were not inspected for this saved design.'
          : 'After reading the files, I’ll open the documented pages and check their current controls.';
  return makeActivity(scope, {
    type: 'browser_context',
    status,
    title: 'Browser Context Search',
    summary,
    commentary: status === 'running'
      ? `${summary} This confirms which controls and states are available to the proposed tests.`
      : summary,
    startedAt: reconnaissance.startedAt || null,
    completedAt: ['completed', 'skipped'].includes(status) ? reconnaissance.inspectedAt || owner?.updatedAt : null,
    updatedAt: reconnaissance.inspectedAt || owner?.updatedAt,
    evidence: {
      routeCount: routes.length,
      inspectedRouteCount: inspected,
      routes: boundedList(routes.map(route => route.requestedUrl || route.url).filter(Boolean), 5),
      browserContextAvailable: reconnaissance.browserContextAvailable ?? null,
      evidenceIds: boundedList((reconnaissance.browserEvidence || []).map(item => item.id).filter(Boolean)),
    },
  });
}

function gapActivity(scope, owner) {
  const analysis = owner?.analysis || {};
  const gaps = analysis.gaps || [];
  const unresolved = gaps.filter(gap => gap.blocking !== false && !gap.selectedOptionId
    && !owner?.draftGapAnswers?.[gap.id]);
  const waiting = owner?.status === 'awaiting_answers' || analysis.status === 'awaiting_gap_resolution';
  const failed = analysis.status === 'failed';
  const completed = !!analysis.id && !failed && !waiting
    && !['not_started', 'analyzing'].includes(String(analysis.status));
  const status = failed ? 'failed' : waiting ? 'waiting' : completed ? 'completed'
    : owner?.status === 'analyzing' ? 'running' : 'pending';
  const summary = waiting
    ? `${unresolved.length || gaps.length} detail${(unresolved.length || gaps.length) === 1 ? '' : 's'} need your answer before I can write reliable checks.`
    : completed
      ? gaps.length
        ? `${gaps.length} requirement gap${gaps.length === 1 ? '' : 's'} resolved or bounded.`
        : 'The requirements are clear enough to propose test cases.'
      : failed
        ? 'I could not determine whether any requirement details are missing.'
        : status === 'running' ? 'I’m checking whether the requirements leave any user-visible behavior unclear.' : 'I’ll check for missing behavior details after reading the sources.';
  return makeActivity(scope, {
    type: 'gap_analysis',
    status,
    title: 'Identifying Gaps',
    summary,
    commentary: waiting
      ? `${summary} Test generation is paused so the system does not invent expected behavior.`
      : summary,
    startedAt: analysis.startedAt || null,
    completedAt: completed ? analysis.analyzedAt || owner?.updatedAt : null,
    updatedAt: analysis.analyzedAt || owner?.updatedAt,
    evidence: {
      gapCount: gaps.length,
      unresolvedCount: unresolved.length,
      evidenceIds: boundedList(gaps.flatMap(gap => gap.evidenceIds || [])),
    },
    requiresUser: waiting,
  });
}

function strategyActivity(scope, owner, cases) {
  const analysis = owner?.analysis || {};
  const hasStrategy = (analysis.coverageIntent || []).length > 0 || cases.length > 0;
  const waitingForLayerChoice = owner?.status === 'awaiting_layer_selection';
  const strategyReady = ['generating_cases', 'waiting_for_confirmation', 'reviewing_cases', 'preflighting', 'preparation_complete', 'validation_complete', 'preparing_plan', 'certifying', 'converting', 'converted'].includes(owner?.status)
    || analysis.status === 'ready';
  const running = waitingForLayerChoice || owner?.status === 'generating_cases' && !cases.length;
  const status = waitingForLayerChoice ? 'running' : strategyReady && hasStrategy ? 'completed' : running ? 'running' : 'pending';
  const coverage = analysis.coverageIntent || [];
  const summary = waitingForLayerChoice
    ? 'The requirements and candidate coverage are mapped. I’m waiting for you to choose which runnable testing layer to generate.'
    : hasStrategy
      ? `I mapped ${coverage.length || cases.length} confirmed behavior${(coverage.length || cases.length) === 1 ? '' : 's'} to specific user actions and outcomes.`
    : running ? 'I’m turning the confirmed requirements into distinct user flows to test.' : 'I’ll map the confirmed behavior to test cases next.';
  return makeActivity(scope, {
    type: 'test_strategy',
    status,
    title: 'Test Strategy',
    summary,
    commentary: running
      ? `${summary} Only grounded behavior will enter the proposal.`
      : summary,
    completedAt: hasStrategy && !waitingForLayerChoice ? owner?.updatedAt : null,
    updatedAt: owner?.updatedAt,
    evidence: { coverageCount: coverage.length || cases.length },
    requiresUser: waitingForLayerChoice,
  });
}

function generationActivity(scope, owner, cases) {
  const running = owner?.status === 'generating_cases';
  const completed = cases.length > 0
    && owner?.status !== 'generating_cases'
    && owner?.analysis?.status === 'ready';
  const failed = owner?.analysis?.status === 'failed';
  const status = failed ? 'failed' : completed ? 'completed' : running ? 'running' : 'pending';
  const riskCounts = cases.reduce((counts, testCase) => {
    const risk = testCase.priority || 'medium';
    counts[risk] = (counts[risk] || 0) + 1;
    return counts;
  }, {});
  const summary = completed
    ? `I drafted ${cases.length} test case${cases.length === 1 ? '' : 's'} from the confirmed user flows.`
    : running ? 'I’m drafting cases for the confirmed actions, including their expected results.'
      : failed ? 'I could not create a usable test proposal from the available information.' : 'I’ll draft the test cases after the requirements are confirmed.';
  return makeActivity(scope, {
    type: 'test_generation',
    status,
    title: 'Generating Test Cases',
    summary,
    commentary: completed ? `${summary} QA can review and edit the selected scope next.` : summary,
    completedAt: completed ? owner?.updatedAt : null,
    updatedAt: owner?.updatedAt,
    evidence: { candidateCount: cases.length, riskCounts },
  });
}

function testDesignReviewActivity(scope, owner) {
  const review = owner?.analysis?.testDesignReview || null;
  const generationComplete = owner?.analysis?.status === 'ready'
    && owner?.status !== 'generating_cases'
    && proposalCases(owner).length > 0;
  const running = review?.status === 'running';
  const status = review?.status === 'completed'
    ? 'completed'
    : generationComplete && ['failed', 'unavailable', 'stale'].includes(review?.status) && review?.scopeHash
      ? 'skipped'
      : running ? 'running' : 'pending';
  const summary = status === 'completed'
    ? `Reviewed ${review.findings?.length || 0} advisory coverage finding${review.findings?.length === 1 ? '' : 's'}.`
    : status === 'skipped'
      ? 'The optional review of coverage and overlap was unavailable; the generated proposal remains available for your review.'
      : status === 'running'
        ? 'Checking whether the proposed cases cover the important behavior without unnecessary duplication.'
        : 'After case generation, this optional review checks coverage and overlap. It does not run tests or change the cases.';
  return makeActivity(scope, {
    type: 'test_design_review',
    status,
    title: 'Design Review',
    summary,
    commentary: summary,
    completedAt: status === 'completed' ? review.reviewedAt || owner?.updatedAt : null,
    updatedAt: review?.reviewedAt || owner?.updatedAt,
    evidence: {
      reviewStatus: review?.status || 'unavailable',
      findingCount: review?.findings?.length || 0,
      scopeHash: review?.scopeHash || null,
    },
  });
}

function proposalReviewActivity(scope, owner, cases) {
  const approved = ['approved', 'confirmed'].includes(owner?.analysis?.proposalStatus)
    || !!owner?.preflight || !!owner?.certification || owner?.status === 'converted';
  const waiting = cases.length > 0 && ['waiting_for_confirmation', 'reviewing_cases'].includes(owner?.status);
  const status = approved ? 'completed' : waiting ? 'waiting' : 'pending';
  const selected = selectedCases(owner, cases).length;
  const summary = approved
    ? `${selected || cases.length} candidate case${(selected || cases.length) === 1 ? '' : 's'} approved for validation.`
    : waiting ? `${cases.length} candidate case${cases.length === 1 ? '' : 's'} await QA approval.`
      : 'Proposal review begins after test-case generation.';
  return makeActivity(scope, {
    type: 'proposal_review',
    status,
    title: 'Review and Approval',
    summary,
    commentary: waiting
      ? `${summary} Validation will not start until the selection is approved.`
      : summary,
    completedAt: approved ? owner?.updatedAt : null,
    updatedAt: owner?.updatedAt,
    evidence: { candidateCount: cases.length, selectedCount: selected },
    requiresUser: waiting,
  });
}

function casePreparationActivity(scope, owner, selected) {
  const preflight = owner?.preflight;
  const records = owner?.candidateCases || [];
  const selectedIds = new Set(selected.map(testCase => String(testCase.id)));
  const relevant = records.filter(record => selectedIds.has(String(record.id)));
  const preparedIds = new Set((preflight?.preparedPlans || [])
    .map(plan => String(plan.draftCaseId || plan.scenario || ''))
    .filter(Boolean));
  const compiled = preflight
    ? preparedIds.size
    : relevant.filter(record => record.compilation?.status === 'passed').length;
  const compilationFailures = preflight
    ? (preflight.caseIssues || []).filter(issue => issue.status !== 'resolved'
      && ['preparation_error', 'selector_issue', 'automation_unresolved'].includes(issue.type))
    : relevant.filter(record => record.compilation?.status === 'failed');
  const preparationProgress = preflight?.preparationProgress;
  const total = preparationProgress?.totalCases || preflight?.totalCases || selected.length;
  const storedProcessed = preparationProgress?.completedPreparations
    ?? preparationProgress?.completedCases
    ?? compiled;
  const processed = ['prepared', 'passed', 'needs_review'].includes(preflight?.status)
    ? Math.max(storedProcessed, total)
    : storedProcessed;
  const running = !!preflight && (
    ['queued', 'preparing'].includes(preflight.status)
    || preflight.status === 'running' && processed < total
  ) || owner?.status === 'preflighting' && preflight?.activity?.phase === 'preparing_preflight';
  const completed = !running && (
    (!!preflight && processed >= total
      && ['running', 'prepared', 'passed', 'needs_review', 'blocked'].includes(preflight.status))
    || (!!owner?.certification && relevant.length > 0 && compiled === relevant.length)
  );
  const failed = compilationFailures.length > 0 && !running;
  const status = failed ? 'failed' : completed ? 'completed' : running ? 'running' : 'pending';
  const summary = failed
    ? `${compilationFailures.length} case${compilationFailures.length === 1 ? '' : 's'} need attention because I couldn’t match every step to a control on the page. The other prepared cases are kept.`
    : completed ? `I prepared browser actions and expected-result checks for ${compiled} of ${total} selected case${total === 1 ? '' : 's'}.`
      : running ? `I’m matching each selected case’s actions and expected results to controls on the application page (${processed} of ${total}).`
        : 'After you approve the cases, I’ll prepare the browser actions and checks for each one.';
  return makeActivity(scope, {
    type: 'case_preparation',
    status,
    title: 'Preparing Test Cases',
    summary,
    commentary: running
      ? `${summary} The application run starts during certification, after approval.`
      : summary,
    startedAt: preflight?.startedAt,
    completedAt: completed ? preflight?.updatedAt || owner?.updatedAt : null,
    updatedAt: preflight?.activity?.at || preflight?.updatedAt || owner?.updatedAt,
    progress: {
      current: processed,
      total,
    },
    evidence: {
      selectedCount: selected.length,
      compiledCount: compiled,
      failedCaseIds: boundedList(compilationFailures.map(record => record.id)),
    },
  });
}

function preflightActivity(scope, owner, selected) {
  const preflight = owner?.preflight;
  const unresolved = (preflight?.caseIssues || []).filter(issue => issue.status !== 'resolved');
  let status = 'pending';
  if (preflight) {
    const executionProgress = preflight.executionProgress || {};
    const executionStarted = !!executionProgress.currentCaseId || Number(executionProgress.completedCases || 0) > 0;
    if (preflight.status === 'running' && executionStarted) status = 'running';
    if (owner?.status === 'preflighting' && executionStarted) status = 'running';
    if (['prepared', 'passed', 'validation_complete'].includes(preflight.status)
      || ['preparation_complete', 'validation_complete'].includes(owner?.status)) status = 'completed';
    if (['needs_review', 'blocked'].includes(preflight.status) || owner?.status === 'preflight_blocked') status = 'waiting';
    if (preflight.blockedIssue?.type === 'environment_error' && !preflight.blockedIssue?.caseId) status = 'failed';
  }
  if (!preflight && owner?.certification && owner?.candidateCases?.length) {
    const included = owner.candidateCases.filter(record => record.finalScope?.included);
    if (included.length && included.every(record => record.preflight?.status === 'passed')) status = 'completed';
  }
  const passed = new Set((preflight?.caseResults || [])
    .filter(result => result.status === 'passed')
    .map(result => String(result.caseId))).size;
  const total = preflight?.executionProgress?.totalCases || preflight?.totalCases || selected.length;
  const summary = status === 'running'
      ? preflight?.mode === 'compile_only'
        ? `I’m checking that the browser actions and expected results are valid for ${total} case${total === 1 ? '' : 's'}. No application tests have run yet.`
        : `I’m checking ${total} case${total === 1 ? '' : 's'} against a clean starting state before final approval.`
    : status === 'completed'
      ? preflight?.mode === 'compile_only'
        ? `The browser actions and expected-result checks are ready for ${preflight.preparedPlans?.length || 0} case${(preflight.preparedPlans?.length || 0) === 1 ? '' : 's'}. The application has not been tested yet.`
        : `${passed} case${passed === 1 ? '' : 's'} passed the clean-start application check.`
      : status === 'waiting'
        ? `${unresolved.length || 1} case${(unresolved.length || 1) === 1 ? '' : 's'} need a decision before final verification. Passed cases are kept.`
        : status === 'failed' ? 'I could not check the cases because the application test environment was unavailable.'
          : 'After I prepare the browser actions, I’ll check them against a clean application state.';
  return makeActivity(scope, {
    type: 'preflight_validation',
    status,
    title: preflight?.mode === 'compile_only' ? 'Browser Step Check' : 'Clean-start Application Check',
    summary,
    commentary: status === 'running'
      ? `${summary} I’ll keep completed cases while checking the rest.`
      : status === 'waiting'
        ? `${summary} Choose an action on the case shown in chat to continue.`
        : summary,
    startedAt: preflight?.startedAt,
    completedAt: status === 'completed' ? preflight?.completedAt || preflight?.updatedAt : null,
    updatedAt: preflight?.activity?.at || preflight?.updatedAt,
    progress: {
      current: preflight?.executionProgress?.completedCases ?? preflight?.completedCases ?? passed,
      total,
    },
    evidence: {
      passedCount: passed,
      issueCount: unresolved.length,
      issueIds: boundedList(unresolved.map(issue => issue.id || issue.caseId)),
      selectorCorrectionCount: preflight?.selectorCorrections?.length || 0,
      knownDefectCount: preflight?.excludedDefects?.length || 0,
    },
    requiresUser: status === 'waiting',
  });
}

function validationApprovalActivity(scope, owner, selected) {
  const certification = owner?.certification;
  const waiting = ['preparation_complete', 'validation_complete'].includes(owner?.status) && !certification;
  const completed = !!certification || owner?.status === 'converted';
  const status = completed ? 'completed' : waiting ? 'waiting' : 'pending';
  const summary = completed
    ? `${selected.length} validated case${selected.length === 1 ? '' : 's'} approved for certification.`
    : waiting ? 'Select Approve & create to run the approved tests in the application and save the Test Design.'
      : 'Certification approval follows browser-step preparation.';
  return makeActivity(scope, {
    type: 'validation_approval',
    status,
    title: 'Certification Approval',
    summary,
    commentary: waiting
      ? `${summary} The application has not been run yet.`
      : summary,
    completedAt: completed ? certification?.startedAt || owner?.updatedAt : null,
    updatedAt: certification?.startedAt || owner?.updatedAt,
    evidence: { runnableCount: selected.length },
    requiresUser: waiting,
  });
}

function certificationActivity(scope, owner, selected) {
  const certification = owner?.certification;
  let status = 'pending';
  if (certification) {
    if (['queued', 'preparing', 'running', 'repairing', 'final_sweep', 'converting'].includes(certification.status)) status = 'running';
    else if (certification.status === 'awaiting_repair_review') status = 'waiting';
    else if (certification.status === 'completed') status = 'completed';
    else if (['blocked', 'interrupted'].includes(certification.status)) status = 'failed';
  }
  const total = certification?.totalCases || selected.length;
  const current = certification?.completedCases || 0;
  const summary = status === 'running'
      ? certification?.status === 'final_sweep'
      ? `I’m running the final clean-state check for ${total} approved case${total === 1 ? '' : 's'}.`
      : `I’m running ${total} approved case${total === 1 ? '' : 's'} in the application now.`
    : status === 'completed' ? `All ${total} approved case${total === 1 ? '' : 's'} passed the final application check.`
      : status === 'waiting' ? 'An automation repair passed and requires QA approval.'
        : status === 'failed' ? 'Certification stopped with evidence that requires QA review.'
          : 'Certification starts after validation approval.';
  return makeActivity(scope, {
    type: 'certification',
    status,
    title: 'Certification',
    summary,
    commentary: status === 'running'
      ? `${summary} The authoritative result will determine whether the Test Design is created.`
      : status === 'waiting' ? `${summary} The agent is waiting for the repair decision.` : summary,
    startedAt: certification?.startedAt,
    completedAt: certification?.completedAt,
    updatedAt: certification?.activity?.at || certification?.updatedAt || certification?.completedAt,
    progress: { current, total },
    evidence: {
      certificationId: certification?.id || null,
      cycle: certification?.cycle || 0,
      maxCycles: certification?.maxCycles || 0,
      approvedRepairCount: certification?.approvedRepairs?.length || 0,
    },
    requiresUser: status === 'waiting',
  });
}

function automaticExecutionActivity(scope, session, run, intake = null) {
  const execution = currentSessionExecution(session, run);
  const claim = execution.claim;
  run = execution.run;
  const applicable = !!claim || run?.executionMode === 'automatic_after_approval'
    || session?.executionApproval?.status === 'approved'
    || intake?.analysis?.proposalStatus === 'confirmed'
      && ['preparation_complete', 'converting'].includes(intake.status);
  const status = applicable
    ? run?.status || claim?.status
      ? statusFromResult(run?.status || claim?.status)
      : session?.executionApproval?.status === 'approved'
        || intake?.analysis?.proposalStatus === 'confirmed' && ['preparation_complete', 'converting'].includes(intake.status)
        ? 'running' : 'pending'
    : scope.type === 'intake' ? 'skipped' : 'pending';
  const total = run?.total || run?.summary?.total || session?.finalIncludedCaseIds?.length || intake?.selectedCaseIds?.length || 0;
  const current = run?.completed ?? (TERMINAL_STATUSES.has(status) ? total : 0);
  const summary = status === 'running'
    ? `I’m running your approved tests in the application (${current} of ${total} complete).`
    : status === 'completed' ? 'The automatic application run is complete. Open Run to see each result.'
      : status === 'failed' ? 'The automatic application run stopped. Open Run to see what happened.'
      : (session?.executionApproval?.status === 'approved' || intake?.analysis?.proposalStatus === 'confirmed') && !claim
        ? 'The approved browser steps are ready. I’m creating the Test Design and starting the application run automatically.'
        : applicable ? 'Your approved tests are queued to run in the application.' : scope.type === 'intake'
        ? 'The approved cases were checked during certification; a separate application run was not started.'
        : 'Run this plan when you are ready.';
  return makeActivity(scope, {
    type: 'automatic_execution',
    status,
    title: session?.executionApproval?.status === 'approved' || intake?.analysis?.proposalStatus === 'confirmed'
      ? 'Automatic application run'
      : scope.type === 'intake' ? 'Post-certification execution' : 'On-demand Execution',
    summary,
    commentary: status === 'running'
      ? 'Certification is complete and the approved executable plan is now running automatically.'
      : summary,
    startedAt: run?.startedAt || claim?.launchedAt || claim?.claimedAt,
    completedAt: run?.completedAt || claim?.completedAt || claim?.failedAt,
    updatedAt: run?.completedAt || claim?.completedAt || claim?.failedAt || claim?.launchedAt,
    progress: { current, total },
    evidence: {
      runId: run?.id || claim?.runId || null,
      planId: run?.planId || claim?.planId || null,
      executionMode: run?.executionMode || claim?.mode || null,
    },
  });
}

function executionResultsActivity(scope, session, run) {
  const current = currentSessionExecution(session, run);
  const claim = current.claim;
  run = current.run;
  const status = run
    ? statusFromResult(run.status)
    : claim?.status === 'launch_failed' || claim?.status === 'interrupted' ? 'failed' : 'pending';
  const summary = run?.summary || {};
  const message = status === 'running'
    ? 'Execution results are being collected.'
    : status === 'completed'
      ? `${summary.passed || 0} passed, ${summary.failed || 0} failed, and ${summary.healed || 0} healed.`
      : status === 'failed'
        ? run?.error || claim?.error || `${summary.failed || 0} test case${summary.failed === 1 ? '' : 's'} failed.`
        : 'Execution results will appear after the initial approved run.';
  return makeActivity(scope, {
    type: 'execution_results',
    status,
    title: 'Execution Results',
    summary: message,
    commentary: status === 'failed'
      ? `${message} The captured result is available for QA review.`
      : message,
    startedAt: run?.startedAt,
    completedAt: run?.completedAt,
    updatedAt: run?.completedAt || run?.startedAt,
    evidence: {
      runId: run?.id || claim?.runId || null,
      summary: run?.summary ? clone(run.summary) : null,
      durationMs: run?.durationMs ?? null,
    },
    requiresUser: status === 'failed',
  });
}

function recoveryActivities(scope, owner, activities) {
  const attempts = normalizeRecoveryAttempts(owner?.recoveryAttempts || []);
  if (!attempts.length) return [];
  const latest = attempts.at(-1);
  const success = attempts.some(attempt => ['success', 'pass', 'passed'].includes(String(attempt.result?.status).toLowerCase()));
  const active = attempts.some(attempt => !attempt.completedAt);
  const stopped = ['STOP_REDUNDANT', 'STOP_EXHAUSTED', 'ESCALATE'].includes(latest.decision);
  const status = active ? 'running' : success ? 'completed' : stopped ? 'waiting' : 'failed';
  const parentType = attempts.some(attempt => String(attempt.phase).includes('runtime'))
    ? 'automatic_execution'
    : attempts.some(attempt => String(attempt.phase).includes('certification')) ? 'certification' : 'preflight_validation';
  const parent = activities.find(activity => activity.type === parentType);
  const summary = success
    ? `${attempts.length} recovery attempt${attempts.length === 1 ? '' : 's'} recorded; the latest recoverable failure was validated.`
    : stopped
      ? `Recovery stopped after ${attempts.length} attempt${attempts.length === 1 ? '' : 's'} because no safe new action remained.`
      : `Recovery has ${attempts.length} recorded attempt${attempts.length === 1 ? '' : 's'}.`;
  const recovery = makeActivity(scope, {
    type: 'recovery',
    status,
    title: 'Recovery',
    summary,
    commentary: stopped && latest.decision === 'STOP_REDUNDANT'
      ? 'Recovery stopped because this action was already attempted for the same failure.'
      : summary,
    startedAt: attempts[0].startedAt,
    completedAt: status === 'completed' ? latest.completedAt : null,
    updatedAt: latest.completedAt || latest.startedAt,
    parentActivityId: parent?.activityId || null,
    evidence: {
      attemptCount: attempts.length,
      mechanisms: [...new Set(attempts.map(attempt => attempt.mechanism).filter(Boolean))],
      latestDecision: latest.decision || null,
    },
    requiresUser: status === 'waiting',
  });
  const children = attempts.slice(-8).map(attempt => {
    const attemptStatus = !attempt.completedAt ? 'running'
      : ['success', 'pass', 'passed'].includes(String(attempt.result?.status).toLowerCase()) ? 'completed' : 'failed';
    const mechanism = String(attempt.mechanism || 'recovery').replace(/_/g, ' ');
    const attemptSummary = attemptStatus === 'completed'
      ? `${mechanism} recovered the failed step and the result was validated.`
      : attemptStatus === 'running' ? `${mechanism} is evaluating the current failure.`
        : `${mechanism} did not resolve the recorded failure.`;
    return makeActivity(scope, {
      type: 'recovery_attempt',
      childId: attempt.attemptId,
      status: attemptStatus,
      title: `Recovery attempt ${attempt.sequence || ''}`.trim(),
      summary: attemptSummary,
      commentary: attemptSummary,
      startedAt: attempt.startedAt,
      completedAt: attempt.completedAt,
      updatedAt: attempt.completedAt || attempt.startedAt,
      parentActivityId: recovery.activityId,
      evidence: {
        caseId: attempt.caseId,
        mechanism: attempt.mechanism,
        decision: attempt.decision,
        failureFingerprint: attempt.failureFingerprint,
        actionFingerprint: attempt.actionFingerprint,
        result: attempt.result,
      },
    });
  });
  recovery.childActivityIds = children.map(child => child.activityId);
  return [recovery, ...children];
}

function currentActivityId(activities) {
  const topLevel = activities.filter(activity => !activity.parentActivityId);
  return topLevel.find(activity => activity.status === 'running')?.activityId
    || topLevel.find(activity => activity.status === 'waiting')?.activityId
    || topLevel.find(activity => activity.status === 'failed')?.activityId
    || topLevel.find(activity => activity.status === 'pending')?.activityId
    || null;
}

export function projectTestDesignActivity({ intake = null, session = null, plan = null, run = null } = {}) {
  const owner = intake || session;
  if (!owner?.id) {
    return {
      schemaVersion: TEST_DESIGN_ACTIVITY_SCHEMA_VERSION,
      entity: { type: 'none', id: null },
      activities: [],
      commentary: [],
      currentActivityId: null,
      updatedAt: null,
    };
  }
  const scope = { type: intake ? 'intake' : 'session', id: owner.id };
  const currentExecution = currentSessionExecution(session, run);
  const cases = proposalCases(owner);
  const selected = selectedCases(owner, cases);
  const activities = [
    preparationActivity(scope, owner),
    browserActivity(scope, owner, { session: !intake }),
    gapActivity(scope, owner),
    strategyActivity(scope, owner, cases),
    generationActivity(scope, owner, cases),
    testDesignReviewActivity(scope, owner),
    proposalReviewActivity(scope, owner, cases),
    casePreparationActivity(scope, owner, selected),
    preflightActivity(scope, owner, selected),
    ...(!session?.executionApproval
      && !(intake && !owner.certification
        && owner.analysis?.proposalStatus === 'confirmed'
        && ['preparation_complete', 'converting'].includes(owner.status)) ? [
      validationApprovalActivity(scope, owner, selected),
      certificationActivity(scope, owner, selected),
    ] : []),
    automaticExecutionActivity(scope, session, run, intake),
    executionResultsActivity(scope, session, run),
  ];
  activities.push(...recoveryActivities(scope, owner, activities));
  const bounded = activities.slice(0, TEST_DESIGN_ACTIVITY_LIMIT);
  const currentId = currentActivityId(bounded);
  const recordedProcessStart = [
    owner.certification?.startedAt,
    owner.preflight?.startedAt,
    owner.analysis?.startedAt,
    currentExecution.claim?.claimedAt,
    currentExecution.run?.startedAt,
    ...activities
      .filter(activity => ['running', 'completed', 'failed'].includes(activity.status))
      .map(activity => activity.startedAt),
  ].filter(Boolean).sort((left, right) => Date.parse(left) - Date.parse(right))[0] || null;
  const timerStart = owner.processClock?.startedAt || (intake ? recordedProcessStart : (
    currentExecution.claim?.claimedAt || currentExecution.run?.startedAt || recordedProcessStart
  ));
  const processIsRunning = activities.some(activity => activity.status === 'running');
  const timerStop = processIsRunning ? null : activities
    .filter(activity => activity.status !== 'pending' && activity.updatedAt)
    .map(activity => activity.updatedAt)
    .sort()
    .at(-1) || null;
  return {
    schemaVersion: TEST_DESIGN_ACTIVITY_SCHEMA_VERSION,
    entity: scope,
    activities: bounded,
    commentary: bounded.map(activity => activity.commentary),
    currentActivityId: currentId,
    updatedAt: bounded.map(activity => activity.updatedAt).filter(Boolean).sort().at(-1) || owner.updatedAt || null,
    analysisId: owner.analysis?.id || null,
    proposalRevision: owner.proposalRevision || 0,
    preflightId: owner.preflight?.id || null,
    certificationId: owner.certification?.id || null,
    planId: plan?.id || session?.planId || null,
    runId: currentExecution.run?.id || currentExecution.claim?.runId || null,
    processTimer: timerStart ? {
      startedAt: timerStart,
      stoppedAt: owner.processClock?.stoppedAt || timerStop,
      running: owner.processClock ? owner.processClock.running : processIsRunning,
      elapsedMs: owner.processClock?.elapsedMs,
      segmentStartedAt: owner.processClock?.segmentStartedAt || null,
    } : null,
  };
}

const EVENT_ACTIVITY_TYPES = Object.freeze({
  analyzing: 'preparation',
  reading_files: 'preparation',
  understanding_requirements: 'preparation',
  inspecting_application: 'browser_context',
  checking_requirements: 'gap_analysis',
  generating_cases: 'test_generation',
  reviewing_test_design: 'test_design_review',
  test_design_review_completed: 'test_design_review',
  test_design_review_unavailable: 'test_design_review',
  refining_cases: 'proposal_review',
  queued: 'case_preparation',
  preparing: 'case_preparation',
  preparing_steps: 'case_preparation',
  preparing_preflight: 'case_preparation',
  prepared: 'case_preparation',
  preflighting: 'preflight_validation',
  running_preflight: 'preflight_validation',
  preflight_blocked: 'preflight_validation',
  preflight_needs_review: 'preflight_validation',
  preflight_passed: 'preflight_validation',
  repairing_preflight: 'recovery',
  retrying_preflight_case: 'recovery',
  recovery_completed: 'recovery',
  running: 'certification',
  repairing: 'recovery',
  final_sweep: 'certification',
  awaiting_repair_review: 'certification',
  blocked: 'certification',
  converting: 'certification',
  completed: 'certification',
});

export function projectTestDesignActivityEvent({ intake = null, session = null, plan = null, run = null, event = null } = {}) {
  const owner = intake || session;
  const timeline = projectTestDesignActivity({ intake, session, plan, run });
  if (!event?.phase || !timeline.entity.id) return timeline;
  const type = EVENT_ACTIVITY_TYPES[event.phase];
  const activity = timeline.activities.find(candidate => candidate.type === type);
  if (!activity) return timeline;
  const completeBefore = {
    checking_requirements: ['preparation', 'browser_context'],
    generating_cases: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy'],
    reviewing_test_design: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation'],
    test_design_review_completed: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation'],
    test_design_review_unavailable: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation'],
    queued: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation', 'test_design_review', 'proposal_review'],
    preparing: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation', 'test_design_review', 'proposal_review'],
    preparing_steps: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation', 'test_design_review', 'proposal_review'],
    preparing_preflight: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation', 'test_design_review', 'proposal_review'],
    prepared: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation', 'test_design_review', 'proposal_review'],
    preflighting: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation', 'test_design_review', 'proposal_review', 'case_preparation'],
    running: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation', 'test_design_review', 'proposal_review', 'case_preparation', 'preflight_validation', 'validation_approval'],
    final_sweep: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation', 'test_design_review', 'proposal_review', 'case_preparation', 'preflight_validation', 'validation_approval'],
    converting: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation', 'test_design_review', 'proposal_review', 'case_preparation', 'preflight_validation', 'validation_approval', 'certification'],
    completed: ['preparation', 'browser_context', 'gap_analysis', 'test_strategy', 'test_generation', 'test_design_review', 'proposal_review', 'case_preparation', 'preflight_validation', 'validation_approval', 'certification'],
  }[event.phase] || [];
  const completedAt = event.at || timeline.updatedAt || null;
  for (const priorType of completeBefore) {
    const prior = timeline.activities.find(candidate => candidate.type === priorType);
    if (!prior || prior.activityId === activity.activityId || ['failed', 'waiting', 'skipped'].includes(prior.status)) continue;
    prior.status = 'completed';
    prior.completedAt = prior.completedAt || completedAt;
    prior.updatedAt = completedAt || prior.updatedAt;
    prior.collapsedByDefault = true;
  }
  const terminal = ['completed', 'prepared', 'preflight_passed', 'recovery_completed', 'test_design_review_completed', 'test_design_review_unavailable'].includes(event.phase);
  const waiting = ['preflight_blocked', 'preflight_needs_review', 'awaiting_repair_review'].includes(event.phase);
  const failed = event.phase === 'blocked';
  const skipped = event.phase === 'test_design_review_unavailable';
  const commentaryMessage = event.commentary?.message || event.message || event.label || activity.commentary.message;
  activity.status = failed ? 'failed' : waiting ? 'waiting' : skipped ? 'skipped' : terminal ? 'completed' : 'running';
  activity.summary = event.message || event.label || activity.summary;
  activity.updatedAt = event.at || timeline.updatedAt || null;
  activity.completedAt = terminal ? activity.updatedAt : null;
  const completed = type === 'case_preparation'
    ? event.completedPreparations ?? event.preparationProgress?.completedPreparations ?? event.completedCases
    : event.completedCases;
  const total = event.totalCases || event.preparationProgress?.totalCases;
  activity.progress = number(total) > 0
    ? { current: Math.min(number(completed), number(total)), total: number(total) }
    : activity.progress;
  activity.requiresUser = waiting || failed;
  activity.collapsedByDefault = terminal;
  activity.semanticMoment = event.semanticMoment || null;
  if (event.evidence) activity.evidence = { ...(activity.evidence || {}), ...clone(event.evidence) };
  activity.commentary = {
    ...activity.commentary,
    kind: event.commentary?.kind || event.semanticMoment || commentaryKind(activity.status),
    message: commentaryMessage,
    timestamp: activity.updatedAt,
    evidence: event.commentary?.evidence || activity.commentary.evidence || null,
    llmUsed: event.commentary?.llmUsed === true,
    surfaceInChat: event.commentary?.surfaceInChat === true,
  };
  timeline.currentActivityId = currentActivityId(timeline.activities);
  timeline.commentary = timeline.activities.map(candidate => candidate.commentary);
  timeline.updatedAt = activity.updatedAt;
  const running = owner.processClock
    ? owner.processClock.running === true
    : timeline.activities.some(candidate => candidate.status === 'running');
  const startedAt = timeline.processTimer?.startedAt || activity.startedAt || (running ? activity.updatedAt : null);
  timeline.processTimer = startedAt ? {
    ...(timeline.processTimer || {}),
    startedAt,
    stoppedAt: running ? null : owner.processClock?.stoppedAt || activity.updatedAt || timeline.processTimer?.stoppedAt || null,
    running,
    segmentStartedAt: running ? timeline.processTimer?.segmentStartedAt || activity.updatedAt : null,
  } : null;
  return timeline;
}

function newer(next, previous) {
  if (!previous) return true;
  if (!next?.updatedAt) return false;
  if (!previous?.updatedAt) return true;
  return Date.parse(next.updatedAt) >= Date.parse(previous.updatedAt);
}

function mergeActivity(previous, next) {
  if (!previous) return clone(next);
  if (!newer(next, previous)) return clone(previous);
  const attemptedTerminalRegression = TERMINAL_STATUSES.has(previous.status)
    && !TERMINAL_STATUSES.has(next.status)
    && (!next.startedAt || !previous.completedAt || Date.parse(next.startedAt) <= Date.parse(previous.completedAt));
  if (attemptedTerminalRegression) return clone(previous);
  const merged = { ...clone(previous), ...clone(next) };
  if (previous.progress && next.progress && next.progress.total === previous.progress.total) {
    merged.progress.current = Math.max(previous.progress.current, next.progress.current);
  }
  return merged;
}

export function reduceTestDesignActivityTimeline(previous, update, { limit = TEST_DESIGN_ACTIVITY_LIMIT } = {}) {
  if (!update) return clone(previous);
  const incoming = Array.isArray(update.activities) ? update.activities : [update];
  const prior = Array.isArray(previous?.activities) ? previous.activities : [];
  const byId = new Map(prior.map(activity => [activity.activityId, clone(activity)]));
  for (const activity of incoming) {
    if (!activity?.activityId) continue;
    byId.set(activity.activityId, mergeActivity(byId.get(activity.activityId), activity));
  }
  const incomingOrder = new Map(incoming.map((activity, index) => [activity.activityId, index]));
  const priorOrder = new Map(prior.map((activity, index) => [activity.activityId, index + incoming.length]));
  const activities = [...byId.values()]
    .sort((left, right) => (incomingOrder.get(left.activityId) ?? priorOrder.get(left.activityId) ?? 9999)
      - (incomingOrder.get(right.activityId) ?? priorOrder.get(right.activityId) ?? 9999))
    .slice(-limit);
  return {
    schemaVersion: TEST_DESIGN_ACTIVITY_SCHEMA_VERSION,
    entity: clone(update.entity || previous?.entity || { type: 'none', id: null }),
    activities,
    commentary: activities.map(activity => activity.commentary).filter(Boolean),
    currentActivityId: update.currentActivityId ?? currentActivityId(activities),
    updatedAt: update.updatedAt || previous?.updatedAt || null,
    planId: update.planId || previous?.planId || null,
    runId: update.runId || previous?.runId || null,
  };
}

export function activityNeedsAttention(activity) {
  return !!activity && (activity.status === 'waiting' || activity.status === 'failed' || activity.requiresUser === true);
}

export function activityIsTerminal(activity) {
  return !!activity && TERMINAL_STATUSES.has(activity.status);
}

export function activityIsCurrent(activity, timeline) {
  return !!activity && activity.activityId === timeline?.currentActivityId && ACTIVE_STATUSES.has(activity.status);
}
