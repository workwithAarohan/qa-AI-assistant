function text(value) {
  return String(value ?? '').trim();
}

function selectedCases(intake) {
  const selected = new Set((intake?.selectedCaseIds || []).map(String));
  return (intake?.proposedCases || []).filter(testCase => selected.has(String(testCase.id)));
}

function readableStep(step) {
  const action = text(step?.action || step?.type || 'Check');
  const selector = text(step?.selector);
  const value = text(step?.value || step?.text || step?.url);
  const expected = text(step?.expected || step?.expectedText || step?.assertion);
  return [
    `${action}${selector ? ` ${selector}` : ''}${value ? ` with ${value}` : ''}`,
    expected ? `Expected result: ${expected}` : '',
  ].filter(Boolean).join('. ');
}

function elapsedMs(clock) {
  const accumulated = Math.max(0, Number(clock?.elapsedMs) || 0);
  if (!clock?.running || !clock.segmentStartedAt) return accumulated;
  const segment = Date.parse(clock.segmentStartedAt);
  return accumulated + (Number.isFinite(segment) ? Math.max(0, Date.now() - segment) : 0);
}

function issueRecords(intake, cases, run = null) {
  const records = [
    ...(intake?.preflight?.caseIssues || []),
    ...(intake?.preflight?.excludedDefects || []),
    ...(intake?.certification?.caseResults || []).filter(result => result.status !== 'passed'),
    ...(run?.results || []).filter(result => result.status !== 'passed' && result.status !== 'success'),
  ];
  const seen = new Set();
  return records.map(issue => {
    const caseId = String(issue.caseId || issue.draftCaseId || '');
    const runCaseId = String(issue.draftCaseId || issue.testCaseId || issue.scenarioId || '');
    const identity = caseId || runCaseId;
    const testCase = cases.find(candidate => String(candidate.id) === identity);
    const prepared = [
      ...(intake?.certification?.preparedPlans || []),
      ...(intake?.preflight?.preparedPlans || []),
    ].find(plan => String(plan.draftCaseId || plan.scenario) === caseId);
    const classification = text(issue.classification?.type || issue.classification || issue.type || 'needs_review');
    const failure = issue.failure || {};
    const normalizedClassification = text(failure.classification?.type || issue.classification?.type || issue.classification || classification);
    const key = `${identity}:${normalizedClassification}:${text(failure.error || issue.error || issue.message)}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const functional = normalizedClassification === 'functional_defect'
      || (issue.classification?.type === 'functional' && issue.classification?.decision === 'BUG_REPORT')
      || (failure.classification?.type === 'functional' && failure.classification?.decision === 'BUG_REPORT')
      || issue.decision === 'known_defect';
    const planItem = (run?.planSnapshot?.items || []).find(item =>
      String(item.draftCaseId || item.testCaseId || item.scenarioId) === identity);
    const steps = prepared?.steps || planItem?.steps || testCase?.steps || issue.steps || [];
    return {
      caseId: identity || null,
      caseTitle: text(issue.caseTitle || issue.scenarioName || testCase?.title || identity || 'Test case issue'),
      classification: normalizedClassification,
      functionalDefect: functional,
      description: text(failure.error || issue.error || issue.message || issue.classification?.reason || 'This case needs review.'),
      failedStep: (failure.step || issue.failedStep) ? readableStep(failure.step || issue.failedStep) : null,
      reproductionSteps: functional ? steps.map(readableStep).filter(Boolean) : [],
      reproductionUnavailable: functional && !steps.some(step => readableStep(step)),
    };
  }).filter(Boolean);
}

export function buildTestDesignProcessSummary(intake, { generatedAt = new Date().toISOString(), run = null, conversation = null } = {}) {
  if (!intake) return null;
  const cases = selectedCases(intake);
  const prepared = intake.certification?.preparedPlans?.length
    || intake.preflight?.preparedPlans?.length || run?.planSnapshot?.items?.length || 0;
  const passed = run
    ? Number(run.summary?.passed) || 0
    : (intake.certification?.caseResults || []).filter(result => result.status === 'passed').length;
  const issues = issueRecords(intake, cases, run);
  const sourceCount = (intake.artifactIds || []).length;
  const allMessages = conversation || intake.conversation || [];
  const updates = allMessages
    .filter(message => message.role === 'agent')
    .filter(message => message.kind !== 'process_summary')
    .map(message => ({ id: message.id, at: message.at || null, text: String(message.text || '') }))
    .filter(message => message.text.trim());
  const outcome = run
    ? `${passed} of ${cases.length} approved cases passed in the automatic application run${run.summary?.failed ? `; ${run.summary.failed} failed` : ''}${run.summary?.skipped ? `; ${run.summary.skipped} were skipped` : ''}.`
    : intake.certification?.status === 'completed'
      ? `${passed} of ${cases.length} approved cases passed the application check.`
      : `${passed} of ${cases.length} approved cases passed before the process stopped.`;
  const issueSummary = issues.length
    ? `${issues.length} issue${issues.length === 1 ? '' : 's'} were recorded for QA review.`
    : 'No test or application issues were recorded during execution.';
  const featureDescription = text(intake.analysis?.featureSummary || intake.goal || intake.title || 'The feature description was not recorded.');
  const overview = [
    `Feature: ${featureDescription}`,
    `AEGIS reviewed ${sourceCount} attached source${sourceCount === 1 ? '' : 's'} and proposed ${intake.proposedCases?.length || 0} test cases. QA selected ${cases.length}; browser steps were prepared for ${prepared}.`,
    `${outcome} ${issueSummary}`,
    'The process updates below retain the full recorded commentary. Functional defects include the prepared reproduction steps when those steps were available.',
  ].join('\n\n');
  return {
    schemaVersion: 1,
    generatedAt,
    outcome: run ? ['success', 'passed', 'pass'].includes(String(run.status).toLowerCase()) ? 'completed' : 'incomplete'
      : intake.certification?.status === 'completed' ? 'completed' : 'incomplete',
    activeElapsedMs: elapsedMs(intake.processClock),
    counts: {
      proposed: intake.proposedCases?.length || 0,
      selected: cases.length,
      prepared,
      passed,
      issues: issues.length,
    },
    overview,
    issues,
    updates,
  };
}
