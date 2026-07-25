import { esc, actionAttrs } from '../dom.js';

function date(value) {
  if (!value) return 'Not available';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? 'Not available' : parsed.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function duration(value) {
  if (!Number.isFinite(Number(value))) return 'Not recorded';
  const seconds = Math.round(Number(value) / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function empty(title, detail) {
  return `<div class="quiet-empty"><strong>${esc(title)}</strong><span>${esc(detail)}</span></div>`;
}

function metric(label, value, detail = '') {
  return `<div class="quality-metric"><strong>${esc(value)}</strong><span>${esc(label)}</span>${detail ? `<small>${esc(detail)}</small>` : ''}</div>`;
}

function renderOverview(data) {
  const host = document.getElementById('overview-content');
  if (!host) return;
  const latest = data.metrics.latestExecution;
  host.innerHTML = `
    <div class="quality-metrics">
      ${metric('Reusable assets', data.metrics.reusableAssets)}
      ${metric('Verified assets', data.metrics.verifiedAssets)}
      ${metric('Steps ready', data.metrics.readyAssets)}
      ${metric('Active designs', data.metrics.activeDesigns)}
      ${metric('Needs attention', data.metrics.requiringReview)}
    </div>
    <div class="overview-grid">
      <section class="overview-section attention-section">
        <div class="section-heading"><div><span class="eyebrow">Attention queue</span><h2>Work requiring a decision</h2></div><span class="count-label">${data.attentionItems.length}</span></div>
        <div class="attention-list">${data.attentionItems.length ? data.attentionItems.map(item => `
          <button class="attention-row ${esc(item.tone)}" ${actionAttrs('openQualityTarget', [item.target])}>
            <span class="attention-dot"></span><span><strong>${esc(item.title)}</strong><small>${esc(item.detail)}</small></span><i>›</i>
          </button>`).join('') : empty('Nothing is waiting for review', 'The latest recorded state has no failures, pending heals, or incomplete preparation.')}</div>
      </section>
      <section class="overview-section">
        <div class="section-heading"><div><span class="eyebrow">Latest execution</span><h2>${esc(latest?.name || 'No execution recorded')}</h2></div>${latest ? `<button class="text-command" ${actionAttrs('openQualityTarget', [{ workspace:'executions', executionTab:'history', entityType:'execution', entityId:latest.id }])}>View evidence</button>` : ''}</div>
        ${latest ? `<div class="latest-execution ${esc(latest.status)}">
          <span class="state-pill ${latest.status === 'success' ? 'verified' : 'review_required'}">${latest.status === 'success' ? 'Passed' : 'Failed'}</span>
          <div><strong>${latest.summary.cleanPassed} clean passed</strong><span>${latest.summary.failed} failed · ${latest.summary.healed} healed</span></div>
          <small>${esc(date(latest.completedAt))}</small>
        </div>` : empty('No execution evidence yet', 'Run a reusable Test Asset or a prepared Test Design plan.')}
      </section>
    </div>
    <section class="overview-section capability-section">
      <div class="section-heading"><div><span class="eyebrow">Capability map</span><h2>Configured quality capabilities</h2></div></div>
      <div class="capability-grid">${data.capabilities.map(item => `<div class="capability-item ${esc(item.status)}"><span>${item.status === 'available' ? '●' : '○'}</span><strong>${esc(item.label)}</strong><small>${item.status === 'available' ? `${item.assetCount || 0} reusable assets` : 'Not configured'}</small></div>`).join('')}</div>
    </section>
    <div class="overview-grid">
      <section class="overview-section">
        <div class="section-heading"><div><span class="eyebrow">Recent executions</span><h2>Latest evidence</h2></div><button class="text-command" ${actionAttrs('openQualityTarget', [{ workspace:'executions', executionTab:'history' }])}>View all</button></div>
        <div class="compact-record-list">${data.recentExecutions.length ? data.recentExecutions.map(run => `<button ${actionAttrs('openQualityTarget', [{ workspace:'executions', executionTab:'history', entityType:'execution', entityId:run.id }])}><span class="history-status ${esc(run.status)}"></span><span><strong>${esc(run.name)}</strong><small>${esc(date(run.completedAt))}</small></span><i>${esc(duration(run.durationMs))}</i></button>`).join('') : empty('No recent executions', 'Execution history will appear here.')}</div>
      </section>
      <section class="overview-section">
        <div class="section-heading"><div><span class="eyebrow">Active designs</span><h2>Requirements-driven work</h2></div><button class="text-command" ${actionAttrs('openQualityTarget', [{ workspace:'test_design' }])}>View all</button></div>
        <div class="compact-record-list">${data.activeDesigns.length ? data.activeDesigns.map(design => `<button ${actionAttrs('openQualityTarget', [{ workspace:'test_design', entityType:'design', entityId:design.id }])}><span class="history-status neutral"></span><span><strong>${esc(design.title)}</strong><small>${esc(String(design.status).replace(/_/g, ' '))}</small></span><i>${design.cases} cases</i></button>`).join('') : empty('No active test designs', 'Create one when a feature is not yet represented by reusable assets.')}</div>
      </section>
    </div>`;
}

function distribution(label, value, total, tone) {
  const width = total ? Math.round((value / total) * 100) : 0;
  return `<div class="distribution-row"><span>${esc(label)}</span><div><i class="${esc(tone)}" style="width:${width}%"></i></div><strong>${value}</strong></div>`;
}

function trendMarkup(points) {
  const recent = points.slice(-8);
  if (!recent.length) return '';
  const max = Math.max(1, ...recent.map(point => point.cleanPassed + point.healed + point.failed));
  return `<div class="outcome-trend" aria-label="Execution outcome trend">${recent.map(point => {
    const total = point.cleanPassed + point.healed + point.failed;
    const height = Math.max(8, Math.round((total / max) * 48));
    const cleanHeight = total ? Math.round((point.cleanPassed / total) * height) : 0;
    const healedHeight = total ? Math.round((point.healed / total) * height) : 0;
    const failedHeight = Math.max(0, height - cleanHeight - healedHeight);
    return `<div title="${esc(`${point.date}: ${point.cleanPassed} clean, ${point.healed} healed, ${point.failed} failed`)}"><span style="height:${height}px"><i class="failed" style="height:${failedHeight}px"></i><i class="healed" style="height:${healedHeight}px"></i><i class="passed" style="height:${cleanHeight}px"></i></span><small>${esc(point.date.slice(5))}</small></div>`;
  }).join('')}</div>`;
}

function renderInsights(data) {
  const host = document.getElementById('quality-insights-content');
  if (!host) return;
  const outcomeTotal = data.outcomes.cleanPassed + data.outcomes.healed + data.outcomes.failed;
  const lifecycleTotal = data.lifecycle.draft + data.lifecycle.verified + data.lifecycle.reviewRequired;
  host.innerHTML = `
    <div class="insight-evidence-note ${data.evidence.sufficientForTrends ? 'sufficient' : ''}">
      <strong>${data.evidence.runs} applicable run${data.evidence.runs === 1 ? '' : 's'}</strong>
      <span>${data.evidence.sufficientForTrends ? 'Enough recorded evidence for trend conclusions.' : 'Insufficient data for percentile or trend conclusions. Counts remain factual.'}</span>
    </div>
    <div class="insights-grid">
      <section class="insight-card">
        <div class="section-heading"><div><span class="eyebrow">Execution outcomes</span><h2>Clean, healed, and failed</h2></div><button class="text-command" ${actionAttrs('askInsight', ['execution outcomes'])}>Ask AEGIS</button></div>
        ${distribution('Clean passed', data.outcomes.cleanPassed, outcomeTotal, 'passed')}
        ${distribution('Healed passed', data.outcomes.healed, outcomeTotal, 'healed')}
        ${distribution('Failed', data.outcomes.failed, outcomeTotal, 'failed')}
        ${data.evidence.sufficientForTrends ? `${trendMarkup(data.outcomes.trend)}<div class="trend-caption">${data.outcomes.trend.length} recorded execution day${data.outcomes.trend.length === 1 ? '' : 's'} in range</div>` : '<div class="insufficient">Insufficient data for a trend conclusion</div>'}
      </section>
      <section class="insight-card">
        <div class="section-heading"><div><span class="eyebrow">Asset lifecycle</span><h2>Reusable coverage health</h2></div><button class="text-command" ${actionAttrs('askInsight', ['asset lifecycle and readiness'])}>Ask AEGIS</button></div>
        ${distribution('Verified', data.lifecycle.verified, lifecycleTotal, 'passed')}
        ${distribution('Draft', data.lifecycle.draft, lifecycleTotal, 'neutral')}
        ${distribution('Review required', data.lifecycle.reviewRequired, lifecycleTotal, 'healed')}
        <div class="insight-inline"><span>${data.readiness.ready} ready</span><span>${data.readiness.needsPreparation} need preparation</span></div>
      </section>
      <section class="insight-card">
        <div class="section-heading"><div><span class="eyebrow">Execution duration</span><h2>Run time</h2></div></div>
        <div class="duration-metric"><strong>${esc(duration(data.duration.averageMs))}</strong><span>Average across ${data.duration.samples} recorded run${data.duration.samples === 1 ? '' : 's'}</span></div>
        ${data.duration.sufficientForPercentiles ? `<div class="insight-inline"><span>P50 ${esc(duration(data.duration.p50Ms))}</span><span>P95 ${esc(duration(data.duration.p95Ms))}</span></div>` : '<div class="insufficient">At least five timed runs are required for percentiles</div>'}
      </section>
      <section class="insight-card">
        <div class="section-heading"><div><span class="eyebrow">Healing</span><h2>Repairs requiring trust</h2></div><button class="text-command" ${actionAttrs('askInsight', ['healing frequency and pending approvals'])}>Ask AEGIS</button></div>
        <div class="duration-metric"><strong>${data.healing.total}</strong><span>Healed scenarios in this range</span></div>
        <div class="insight-inline"><span>${data.healing.pendingApprovals} pending QA approval</span></div>
      </section>
    </div>
    <div class="insights-grid wide">
      <section class="insight-card">
        <div class="section-heading"><div><span class="eyebrow">Recurring failures</span><h2>Scenarios failing repeatedly</h2></div><button class="text-command" ${actionAttrs('askInsight', ['recurring failures'])}>Ask AEGIS</button></div>
        <div class="insight-list">${data.recurringFailures.length ? data.recurringFailures.map(item => `<div><span><strong>${esc(item.name)}</strong><small>${esc(item.feature)} · Last ${esc(date(item.lastFailureAt))}</small></span><b>${item.failures} failure${item.failures === 1 ? '' : 's'}</b></div>`).join('') : empty('No recurring failures in range', 'There is no repeated failed-scenario evidence for this period.')}</div>
      </section>
      <section class="insight-card">
        <div class="section-heading"><div><span class="eyebrow">Coverage gaps</span><h2>Features needing reusable coverage</h2></div><button class="text-command" ${actionAttrs('askInsight', ['documented coverage gaps'])}>Ask AEGIS</button></div>
        <div class="insight-list">${data.coverageGaps.length ? data.coverageGaps.map(item => `<div><span><strong>${esc(item.featureName)}</strong><small>${esc(item.reason)}</small></span><b>${item.verified}/${item.assets} verified</b></div>`).join('') : empty('No recorded coverage gaps', 'Every documented feature has ready, verified reusable coverage.')}</div>
      </section>
      <section class="insight-card">
        <div class="section-heading"><div><span class="eyebrow">Stale assets</span><h2>Never run or inactive for 30 days</h2></div><button class="text-command" ${actionAttrs('askInsight', ['stale test assets'])}>Ask AEGIS</button></div>
        <div class="insight-list">${data.staleAssets.length ? data.staleAssets.slice(0, 10).map(item => `<div><span><strong>${esc(item.title)}</strong><small>${esc(item.reason)}</small></span><button class="text-command" ${actionAttrs('openQualityTarget', [{ workspace:'test_assets', entityType:'test_asset', entityId:item.id }])}>Open</button></div>`).join('') : empty('No stale assets', 'Every reusable asset has run in the last 30 days.')}</div>
      </section>
      <section class="insight-card">
        <div class="section-heading"><div><span class="eyebrow">Failure classification</span><h2>Recorded failure categories</h2></div><button class="text-command" ${actionAttrs('askInsight', ['failure classification distribution'])}>Ask AEGIS</button></div>
        <div class="insight-list">${data.failureClassifications.length ? data.failureClassifications.map(item => `<div><span><strong>${esc(String(item.classification).replace(/_/g, ' '))}</strong><small>Classification stored with execution evidence</small></span><b>${item.count}</b></div>`).join('') : empty('No classified failures in range', 'Failure categories appear only when recorded by execution evidence.')}</div>
      </section>
    </div>`;
}

export function initQualityWorkspace({ getApp, onError }) {
  let overview = null;
  let insights = null;

  async function request(path) {
    const response = await fetch(path);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
    return payload;
  }

  async function loadOverview(force = false) {
    const app = getApp();
    if (!app) return;
    if (!force && overview?.appId === app.id) return renderOverview(overview);
    try {
      overview = await request(`/api/apps/${encodeURIComponent(app.id)}/quality-overview`);
      renderOverview(overview);
    } catch (error) { onError(error); }
  }

  async function loadInsights(force = false) {
    const app = getApp();
    if (!app) return;
    const range = document.getElementById('insights-range')?.value || '30d';
    if (!force && insights?.appId === app.id && insights.range === range) return renderInsights(insights);
    try {
      insights = await request(`/api/apps/${encodeURIComponent(app.id)}/quality-insights?range=${encodeURIComponent(range)}`);
      renderInsights(insights);
    } catch (error) { onError(error); }
  }

  document.getElementById('insights-range')?.addEventListener('change', () => loadInsights(true));

  return {
    loadOverview,
    loadInsights,
    reset() {
      overview = null;
      insights = null;
    },
  };
}
