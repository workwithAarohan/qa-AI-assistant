const TERMINAL = new Set(['completed', 'failed', 'skipped']);

function timelineIsComplete(timeline) {
  const activities = (timeline?.activities || []).filter(activity => !activity.parentActivityId);
  return activities.length > 0 && activities.every(activity => TERMINAL.has(activity.status));
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isNewer(next, previous) {
  if (!previous) return true;
  if (!next?.updatedAt) return false;
  if (!previous?.updatedAt) return true;
  return Date.parse(next.updatedAt) >= Date.parse(previous.updatedAt);
}

function mergeActivity(previous, next) {
  if (!previous) return structuredClone(next);
  if (!isNewer(next, previous)) return structuredClone(previous);
  const lateRegression = TERMINAL.has(previous.status)
    && !TERMINAL.has(next.status)
    && (!next.startedAt || !previous.completedAt || Date.parse(next.startedAt) <= Date.parse(previous.completedAt));
  if (lateRegression) return structuredClone(previous);
  const merged = { ...structuredClone(previous), ...structuredClone(next) };
  if (previous.progress && next.progress && previous.progress.total === next.progress.total) {
    merged.progress.current = Math.max(previous.progress.current, next.progress.current);
  }
  return merged;
}

export function mergeTestDesignActivityTimeline(previous, update, limit = 24) {
  if (!update) return previous ? structuredClone(previous) : null;
  const incoming = Array.isArray(update.activities) ? update.activities : [update];
  const existing = Array.isArray(previous?.activities) ? previous.activities : [];
  const byId = new Map(existing.map(activity => [activity.activityId, structuredClone(activity)]));
  for (const activity of incoming) {
    if (!activity?.activityId) continue;
    byId.set(activity.activityId, mergeActivity(byId.get(activity.activityId), activity));
  }
  const incomingOrder = new Map(incoming.map((activity, index) => [activity.activityId, index]));
  const previousOrder = new Map(existing.map((activity, index) => [activity.activityId, index + incoming.length]));
  const activities = [...byId.values()]
    .sort((left, right) => (incomingOrder.get(left.activityId) ?? previousOrder.get(left.activityId) ?? 9999)
      - (incomingOrder.get(right.activityId) ?? previousOrder.get(right.activityId) ?? 9999))
    .slice(-limit);
  return {
    ...structuredClone(previous || {}),
    ...structuredClone(update),
    activities,
    commentary: activities.map(activity => activity.commentary).filter(Boolean),
  };
}

function statusIcon(status) {
  if (status === 'completed') return '<path d="m5 12 4 4L19 6"/>';
  if (status === 'failed') return '<path d="M12 8v5M12 17h.01"/><circle cx="12" cy="12" r="9"/>';
  if (status === 'waiting') return '<path d="M12 7v5l3 2"/><circle cx="12" cy="12" r="9"/>';
  if (status === 'skipped') return '<path d="m8 7 5 5-5 5M14 7l5 5-5 5"/>';
  if (status === 'running') return '<path d="m8 5 11 7-11 7z"/>';
  return '<circle cx="12" cy="12" r="8"/>';
}

function progressMarkup(activity) {
  if (!activity.progress?.total) return '';
  const current = Math.min(activity.progress.current || 0, activity.progress.total);
  const percent = Math.round((current / activity.progress.total) * 100);
  return `<div class="test-design-activity-progress" aria-label="${current} of ${activity.progress.total} complete">
    <span style="width:${percent}%"></span><small>${current} / ${activity.progress.total}</small>
  </div>`;
}

function evidenceMarkup(activity) {
  if (!activity.evidence && !activity.details) return '';
  const evidence = activity.evidence ? JSON.stringify(activity.evidence, null, 2) : '';
  const details = activity.details ? JSON.stringify(activity.details, null, 2) : '';
  return `<details class="test-design-activity-evidence"><summary>Evidence</summary>
    ${evidence ? `<pre>${escapeHtml(evidence)}</pre>` : ''}
    ${details ? `<pre>${escapeHtml(details)}</pre>` : ''}
  </details>`;
}

function commentaryEvidenceMarkup(commentary) {
  const facts = commentary?.evidence?.packet?.facts;
  if (!Array.isArray(facts) || !facts.length) return '';
  return `<details class="test-design-commentary-evidence"><summary>Commentary evidence</summary><ul>${facts
    .map(fact => `<li><strong>${escapeHtml(String(fact.id || '').replace(/_/g, ' '))}</strong><span>${escapeHtml(fact.text)}</span></li>`)
    .join('')}</ul></details>`;
}

function childMarkup(activity) {
  return `<li class="test-design-activity-child ${escapeHtml(activity.status)}">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">${statusIcon(activity.status)}</svg>
    <div><strong>${escapeHtml(activity.title)}</strong><p>${escapeHtml(activity.summary)}</p>${evidenceMarkup(activity)}</div>
    <span>${escapeHtml(activity.status)}</span>
  </li>`;
}

function activityMarkup(activity, children, currentId, openIds) {
  const current = activity.activityId === currentId;
  const expanded = current || activity.status === 'waiting' || activity.status === 'failed' || openIds.has(activity.activityId);
  const body = `<div class="test-design-activity-body">
    <p>${escapeHtml(activity.summary)}</p>
    ${progressMarkup(activity)}
    ${children.length ? `<ol class="test-design-activity-children">${children.map(childMarkup).join('')}</ol>` : ''}
    ${evidenceMarkup(activity)}
  </div>`;
  return `<li class="test-design-activity-item ${escapeHtml(activity.status)} ${current ? 'current' : ''}" data-test-design-activity-id="${escapeHtml(activity.activityId)}" ${current ? 'aria-current="step"' : ''}>
    <svg class="test-design-activity-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">${statusIcon(activity.status)}</svg>
    <details ${expanded ? 'open' : ''}>
      <summary><span>${escapeHtml(activity.title)}</span><small>${escapeHtml(activity.status)}</small></summary>
      ${body}
    </details>
  </li>`;
}

export function testDesignActivityMarkup(timeline, { openIds = new Set(), expanded = null } = {}) {
  const activities = timeline?.activities || [];
  if (!activities.length) return '';
  const complete = timelineIsComplete(timeline);
  const isExpanded = expanded ?? !complete;
  const childrenByParent = new Map();
  for (const activity of activities.filter(item => item.parentActivityId)) {
    const children = childrenByParent.get(activity.parentActivityId) || [];
    children.push(activity);
    childrenByParent.set(activity.parentActivityId, children);
  }
  const topLevel = activities.filter(activity => !activity.parentActivityId);
  const current = activities.find(activity => activity.activityId === timeline.currentActivityId) || null;
  const commentary = current?.commentary || timeline.commentary?.find(item => item.activityId === timeline.currentActivityId) || null;
  const completeCount = topLevel.filter(activity => activity.status === 'completed').length;
  const currentLabel = current
    ? `${current.status === 'waiting' ? 'Waiting' : current.status === 'failed' ? 'Needs attention' : current.status === 'running' ? 'In progress' : 'Latest'} · ${current.title}`
    : `${completeCount} of ${topLevel.length} complete`;
  return `<section class="test-design-activity" aria-labelledby="test-design-activity-title">
    <details class="test-design-activity-disclosure" data-test-design-activity-disclosure ${isExpanded ? 'open' : ''}>
      <summary class="test-design-activity-summary">
        <div><span>Agent activity</span><h3 id="test-design-activity-title">Test Design progress</h3></div>
        <div class="test-design-activity-summary-state ${escapeHtml(current?.status || 'completed')}" data-test-design-current-activity>${escapeHtml(currentLabel)}</div>
        <small>${completeCount} of ${topLevel.length} complete</small>
      </summary>
      <div class="test-design-activity-content">
        ${commentary ? `<div class="test-design-commentary ${escapeHtml(current?.status || '')}" role="status" aria-live="polite" aria-atomic="true">
          <span>${escapeHtml(current?.status === 'waiting' ? 'Waiting for you' : current?.status === 'failed' ? 'Needs attention' : `Current · ${current?.title || 'Activity'}`)}</span>
          <p>${escapeHtml(commentary.message)}</p>
          ${commentaryEvidenceMarkup(commentary)}
        </div>` : ''}
        <ol class="test-design-activity-list">${topLevel.map(activity => activityMarkup(
          activity,
          childrenByParent.get(activity.activityId) || [],
          timeline.currentActivityId,
          openIds,
        )).join('')}</ol>
      </div>
    </details>
  </section>`;
}

export function renderTestDesignActivity(host, timeline) {
  if (!host) return;
  const complete = timelineIsComplete(timeline);
  const previousComplete = host.dataset.testDesignComplete === 'true';
  const previousDisclosure = host.querySelector('[data-test-design-activity-disclosure]');
  const expanded = previousDisclosure
    ? (complete !== previousComplete ? !complete : previousDisclosure.open)
    : !complete;
  host.dataset.testDesignComplete = String(complete);
  const openIds = new Set([...host.querySelectorAll('[data-test-design-activity-id] > details[open]')]
    .map(details => details.parentElement?.dataset.testDesignActivityId)
    .filter(Boolean));
  host.innerHTML = testDesignActivityMarkup(timeline, { openIds, expanded });
}
