const RANGE_DAYS = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  all: null,
};

function timestamp(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function runSummary(run) {
  const summary = run.summary || {};
  const results = run.results || [];
  const passed = summary.passed ?? results.filter(result => ['pass', 'passed', 'success'].includes(result.status)).length;
  const failed = summary.failed ?? results.filter(result => ['fail', 'failed', 'error'].includes(result.status)).length;
  const healed = summary.healed ?? results.filter(result => Number(result.healCount) > 0).length;
  return {
    total: summary.total ?? results.length,
    passed,
    cleanPassed: Math.max(0, passed - healed),
    failed,
    skipped: summary.skipped ?? 0,
    healed,
  };
}

function runName(run) {
  if (run.planName) return run.planName;
  const results = run.results || [];
  if (results.length === 1) return results[0].scenarioName || results[0].scenarioId || 'Single test execution';
  return results.length ? `UI test execution: ${results.length} tests` : `Execution ${String(run.id || '').slice(0, 8)}`;
}

function outcome(run) {
  const summary = runSummary(run);
  return summary.failed > 0 || ['failed', 'error'].includes(run.status) ? 'failed' : 'success';
}

function target(workspace, entityType, entityId, extra = {}) {
  return { workspace, entityType, entityId, ...extra };
}

function asExecution(run) {
  return {
    id: run.id,
    name: runName(run),
    status: outcome(run),
    summary: runSummary(run),
    durationMs: run.durationMs ?? null,
    completedAt: run.completedAt || run.createdAt || null,
  };
}

function buildOverview({ repository, appId }) {
  const library = repository.getLibrary(appId);
  const sessions = repository.listSessions(appId);
  const runs = repository.listRuns(appId, { limit: 200 });
  const latestRun = runs[0] || null;
  const activeDesigns = sessions.filter(session => session.status === 'active');
  const needsPreparation = library.testCases.filter(testCase => testCase.stepReadiness !== 'ready');
  const pendingHeals = library.testCases.filter(testCase => testCase.status === 'review_required');
  const failedRuns = runs.filter(run => outcome(run) === 'failed').slice(0, 5);

  const attentionItems = [
    ...failedRuns.map(run => ({
      id: `run:${run.id}`,
      type: 'failed_execution',
      tone: 'danger',
      title: runName(run),
      detail: `${runSummary(run).failed} failed scenario${runSummary(run).failed === 1 ? '' : 's'} require review.`,
      target: target('executions', 'execution', run.id, { executionTab: 'history' }),
    })),
    ...pendingHeals.slice(0, 5).map(testCase => ({
      id: `heal:${testCase.id}`,
      type: 'healed_steps',
      tone: 'warning',
      title: testCase.title,
      detail: 'Healed browser steps are waiting for QA approval.',
      target: target('test_assets', 'test_asset', testCase.id),
    })),
    ...needsPreparation.slice(0, 5).map(testCase => ({
      id: `prepare:${testCase.id}`,
      type: 'needs_preparation',
      tone: 'neutral',
      title: testCase.title,
      detail: 'Browser steps must be prepared and reviewed before execution.',
      target: target('test_assets', 'test_asset', testCase.id),
    })),
    ...activeDesigns.filter(session => session.analysisStatus !== 'ready').slice(0, 5).map(session => ({
      id: `design:${session.id}`,
      type: 'incomplete_design',
      tone: 'neutral',
      title: session.title,
      detail: session.analysisStatus === 'needs_clarification'
        ? 'The design needs requirement clarification.'
        : 'The test design has not reached a reviewed case set.',
      target: target('test_design', 'design', session.id),
    })),
  ].slice(0, 12);

  return {
    appId,
    generatedAt: new Date().toISOString(),
    status: attentionItems.some(item => item.tone === 'danger') ? 'attention' : attentionItems.length ? 'review' : 'stable',
    metrics: {
      reusableAssets: library.testCases.length,
      verifiedAssets: library.testCases.filter(testCase => testCase.status === 'verified').length,
      readyAssets: library.testCases.filter(testCase => testCase.stepReadiness === 'ready').length,
      activeDesigns: activeDesigns.length,
      requiringReview: attentionItems.length,
      latestExecution: latestRun ? asExecution(latestRun) : null,
    },
    attentionItems,
    capabilities: [
      { id: 'ui', label: 'UI testing', status: 'available', assetCount: library.testCases.filter(item => (item.type || 'ui') === 'ui').length },
      { id: 'api', label: 'API testing', status: 'not_configured' },
      { id: 'data', label: 'Data validation', status: 'not_configured' },
      { id: 'performance', label: 'Performance', status: 'not_configured' },
      { id: 'accessibility', label: 'Accessibility', status: 'not_configured' },
      { id: 'security', label: 'Security', status: 'not_configured' },
    ],
    recentExecutions: runs.slice(0, 5).map(asExecution),
    activeDesigns: activeDesigns.slice(0, 5).map(session => ({
      id: session.id,
      title: session.title,
      status: session.analysisStatus,
      cases: session.draftCases?.length || 0,
      updatedAt: session.updatedAt,
    })),
  };
}

function groupTrend(runs) {
  const days = new Map();
  for (const run of [...runs].reverse()) {
    const value = run.completedAt || run.createdAt;
    if (!value) continue;
    const date = new Date(value).toISOString().slice(0, 10);
    const point = days.get(date) || { date, runs: 0, cleanPassed: 0, healed: 0, failed: 0 };
    const summary = runSummary(run);
    point.runs += 1;
    point.cleanPassed += summary.cleanPassed;
    point.healed += summary.healed;
    point.failed += summary.failed;
    days.set(date, point);
  }
  return [...days.values()];
}

function percentile(values, percent) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((percent / 100) * sorted.length) - 1)];
}

function buildInsights({ repository, appId, range = '30d', now = Date.now() }) {
  const normalizedRange = Object.hasOwn(RANGE_DAYS, range) ? range : '30d';
  const cutoff = RANGE_DAYS[normalizedRange] == null ? 0 : now - RANGE_DAYS[normalizedRange] * 86400000;
  const library = repository.getLibrary(appId);
  const allRuns = repository.listRuns(appId, { limit: 5000 });
  const runs = allRuns.filter(run => timestamp(run.completedAt || run.createdAt) >= cutoff);
  const sufficientRuns = runs.length >= 5;
  const totals = runs.reduce((acc, run) => {
    const summary = runSummary(run);
    acc.cleanPassed += summary.cleanPassed;
    acc.healed += summary.healed;
    acc.failed += summary.failed;
    return acc;
  }, { cleanPassed: 0, healed: 0, failed: 0 });

  const recurring = new Map();
  const classifications = new Map();
  for (const run of runs) {
    for (const result of run.results || []) {
      const failed = ['fail', 'failed', 'error'].includes(result.status) || !!result.error;
      if (!failed) continue;
      const key = result.testCaseId || result.scenarioId || result.scenarioName || 'unknown';
      const entry = recurring.get(key) || {
        id: key,
        name: result.scenarioName || result.scenarioId || 'Unknown scenario',
        feature: result.featureName || result.featureId || result.layer || 'UI',
        failures: 0,
        lastFailureAt: null,
      };
      entry.failures += 1;
      const failedAt = run.completedAt || run.createdAt || null;
      if (timestamp(failedAt) > timestamp(entry.lastFailureAt)) entry.lastFailureAt = failedAt;
      recurring.set(key, entry);
      const rawClassification = result.failure?.classification || result.classification || result.healing?.classification || 'unknown';
      const classification = typeof rawClassification === 'object'
        ? rawClassification.type || rawClassification.category || rawClassification.id || 'unknown'
        : rawClassification;
      classifications.set(classification, (classifications.get(classification) || 0) + 1);
    }
  }

  const durations = runs.map(run => Number(run.durationMs)).filter(value => Number.isFinite(value) && value >= 0);
  const staleCutoff = now - 30 * 86400000;
  const staleAssets = library.testCases.filter(testCase => !testCase.lastRunAt || timestamp(testCase.lastRunAt) < staleCutoff);
  const casesByFeature = new Map();
  for (const testCase of library.testCases) {
    if (!casesByFeature.has(testCase.featureId)) casesByFeature.set(testCase.featureId, []);
    casesByFeature.get(testCase.featureId).push(testCase);
  }
  const coverageGaps = library.features.map(feature => {
    const cases = casesByFeature.get(feature.id) || [];
    const ready = cases.filter(testCase => testCase.stepReadiness === 'ready').length;
    const verified = cases.filter(testCase => testCase.status === 'verified').length;
    if (cases.length && ready === cases.length && verified > 0) return null;
    return {
      featureId: feature.id,
      featureName: feature.name,
      assets: cases.length,
      ready,
      verified,
      reason: !cases.length ? 'No reusable assets' : ready < cases.length ? 'Preparation incomplete' : 'No verified coverage',
    };
  }).filter(Boolean);

  return {
    appId,
    range: normalizedRange,
    generatedAt: new Date(now).toISOString(),
    evidence: { runs: runs.length, assets: library.testCases.length, sufficientForTrends: sufficientRuns },
    outcomes: { ...totals, trend: groupTrend(runs), sufficientForConclusion: sufficientRuns },
    lifecycle: {
      draft: library.testCases.filter(testCase => testCase.status === 'draft').length,
      verified: library.testCases.filter(testCase => testCase.status === 'verified').length,
      reviewRequired: library.testCases.filter(testCase => testCase.status === 'review_required').length,
    },
    readiness: {
      ready: library.testCases.filter(testCase => testCase.stepReadiness === 'ready').length,
      needsPreparation: library.testCases.filter(testCase => testCase.stepReadiness !== 'ready').length,
    },
    recurringFailures: [...recurring.values()].filter(item => item.failures > 1).sort((a, b) => b.failures - a.failures || timestamp(b.lastFailureAt) - timestamp(a.lastFailureAt)).slice(0, 10),
    failureClassifications: [...classifications.entries()].map(([classification, count]) => ({ classification, count })).sort((a, b) => b.count - a.count),
    healing: {
      total: totals.healed,
      pendingApprovals: library.testCases.filter(testCase => testCase.status === 'review_required').length,
    },
    duration: {
      samples: durations.length,
      averageMs: durations.length ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length) : null,
      p50Ms: sufficientRuns ? percentile(durations, 50) : null,
      p95Ms: sufficientRuns ? percentile(durations, 95) : null,
      sufficientForPercentiles: sufficientRuns && durations.length >= 5,
    },
    staleAssets: staleAssets.map(testCase => ({
      id: testCase.id,
      title: testCase.title,
      featureId: testCase.featureId,
      lastRunAt: testCase.lastRunAt,
      reason: testCase.lastRunAt ? 'Not run in 30 days' : 'Never run',
    })),
    coverageGaps,
  };
}

export function createQualityService({ repository }) {
  if (!repository) throw new Error('Quality service requires a UI test repository.');
  return {
    overview(appId) {
      return buildOverview({ repository, appId });
    },
    insights(appId, range = '30d') {
      return buildInsights({ repository, appId, range });
    },
  };
}

export { buildInsights, buildOverview, runName, runSummary };
