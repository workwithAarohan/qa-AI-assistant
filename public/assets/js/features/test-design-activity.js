const TERMINAL = new Set(['completed', 'failed', 'skipped']);

function timelineIsComplete(timeline) {
  const activities = (timeline?.activities || []).filter(activity => !activity.parentActivityId);
  return activities.length > 0 && activities.every(activity => TERMINAL.has(activity.status));
}

export function testDesignActivityHasStarted(timeline) {
  return (timeline?.activities || []).some(activity =>
    ['running', 'completed', 'failed'].includes(activity.status)
  );
}

export function startTestDesignPreparation(timeline, at = new Date().toISOString()) {
  if (!timeline?.activities?.length) return timeline;
  const message = 'I’m reading the requirements and test data to understand what the feature should do.';
  const activities = timeline.activities.map(activity => activity.type !== 'preparation' ? activity : {
    ...activity,
    status: 'running',
    startedAt: activity.startedAt || at,
    completedAt: null,
    updatedAt: at,
    requiresUser: false,
    summary: message,
    commentary: { ...activity.commentary, message, timestamp: at },
  });
  const current = activities.find(activity => activity.type === 'preparation');
  return {
    ...timeline,
    activities,
    currentActivityId: current?.activityId || timeline.currentActivityId,
    processTimer: {
      ...(timeline.processTimer || {}),
      startedAt: timeline.processTimer?.startedAt || at,
      stoppedAt: null,
      running: true,
    },
    commentary: activities.map(activity => activity.commentary).filter(Boolean),
    updatedAt: at,
  };
}

export function startTestDesignCaseGeneration(timeline, at = new Date().toISOString()) {
  if (!timeline?.activities?.length) return timeline;
  const completedTypes = new Set(['preparation', 'browser_context', 'gap_analysis', 'test_strategy']);
  const activities = timeline.activities.map(activity => {
    if (completedTypes.has(activity.type)) {
      return {
        ...activity,
        status: 'completed',
        completedAt: activity.completedAt || at,
        updatedAt: at,
        requiresUser: false,
        collapsedByDefault: true,
      };
    }
    if (activity.type === 'test_generation') {
      const message = 'I’m drafting cases for the confirmed actions, including their expected results.';
      return {
        ...activity,
        status: 'running',
        startedAt: activity.startedAt || at,
        completedAt: null,
        updatedAt: at,
        requiresUser: false,
        collapsedByDefault: false,
        summary: message,
        commentary: { ...activity.commentary, message, timestamp: at },
      };
    }
    return activity;
  });
  const current = activities.find(activity => activity.type === 'test_generation');
  return {
    ...timeline,
    activities,
    currentActivityId: current?.activityId || timeline.currentActivityId,
    processTimer: {
      ...(timeline.processTimer || {}),
      startedAt: timeline.processTimer?.startedAt || at,
      stoppedAt: null,
      running: true,
    },
    commentary: activities.map(activity => activity.commentary).filter(Boolean),
    updatedAt: at,
  };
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
  const firstRunningEvent = previous.status === 'pending' && next.status === 'running';
  if (!firstRunningEvent && !isNewer(next, previous)) return structuredClone(previous);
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
  if (status === 'running') return '<circle cx="12" cy="12" r="8" stroke-dasharray="34 16"/>';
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

function elapsedText(milliseconds) {
  const seconds = Math.max(0, Math.floor(Number(milliseconds || 0) / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function timerMarkup(timer) {
  if (!timer?.startedAt) return '';
  return `<small class="test-design-activity-elapsed">Elapsed <time data-process-elapsed data-started-at="${escapeHtml(timer.startedAt)}" data-stopped-at="${escapeHtml(timer.stoppedAt || '')}">${elapsedText((Date.parse(timer.stoppedAt || new Date().toISOString()) - Date.parse(timer.startedAt)) || 0)}</time></small>`;
}

function childMarkup(activity) {
  return `<li class="test-design-activity-child ${escapeHtml(activity.status)}">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">${statusIcon(activity.status)}</svg>
    <div><strong>${escapeHtml(activity.title)}</strong><p>${escapeHtml(activity.summary)}</p></div>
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
        <div class="test-design-activity-summary-meta"><small>${completeCount} of ${topLevel.length} complete</small>${timerMarkup(timeline.processTimer)}</div>
      </summary>
      <div class="test-design-activity-content">
        ${commentary ? `<div class="test-design-commentary ${escapeHtml(current?.status || '')}" role="status" aria-live="polite" aria-atomic="true">
          <span>${escapeHtml(current?.status === 'waiting' ? 'Waiting for you' : current?.status === 'failed' ? 'Needs attention' : `Current · ${current?.title || 'Activity'}`)}</span>
          <p>${escapeHtml(commentary.message)}</p>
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

export function updateTestDesignActivityTimers(root = document) {
  const now = Date.now();
  root.querySelectorAll('[data-process-elapsed]').forEach(timer => {
    const startedAt = Date.parse(timer.dataset.startedAt || '');
    if (!Number.isFinite(startedAt)) return;
    const stoppedAt = Date.parse(timer.dataset.stoppedAt || '');
    const elapsed = Math.max(0, (Number.isFinite(stoppedAt) ? stoppedAt : now) - startedAt);
    timer.textContent = elapsedText(elapsed);
  });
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
