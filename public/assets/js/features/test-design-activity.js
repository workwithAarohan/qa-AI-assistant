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
  if (!previous) return structuredClone(update);
  const previousRevision = Number(previous.proposalRevision || 0);
  const nextRevision = Number(update.proposalRevision || 0);
  if (nextRevision && previousRevision && nextRevision < previousRevision) return structuredClone(previous);
  const newLifecycle = (previous.analysisId && update.analysisId && previous.analysisId !== update.analysisId)
    || (nextRevision && previousRevision && nextRevision !== previousRevision)
    || (previous.preflightId && update.preflightId && previous.preflightId !== update.preflightId)
    || (previous.certificationId && update.certificationId && previous.certificationId !== update.certificationId)
    || (previous.runId && update.runId && previous.runId !== update.runId);
  if (newLifecycle) {
    return isNewer(update, previous) ? structuredClone(update) : structuredClone(previous);
  }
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
  const topLevel = activities.filter(activity => !activity.parentActivityId);
  const current = ['running', 'waiting', 'failed', 'pending']
    .map(status => topLevel.find(activity => activity.status === status))
    .find(Boolean);
  const running = Number.isFinite(Number(update.processTimer?.elapsedMs))
    ? update.processTimer.running === true
    : activities.some(activity => activity.status === 'running');
  const startedAt = previous.processTimer?.startedAt || update.processTimer?.startedAt || null;
  return {
    ...structuredClone(previous),
    ...structuredClone(update),
    activities,
    commentary: activities.map(activity => activity.commentary).filter(Boolean),
    currentActivityId: current?.activityId || null,
    updatedAt: isNewer(update, previous) ? update.updatedAt : previous.updatedAt,
    processTimer: startedAt ? {
      ...(previous.processTimer || {}),
      ...(update.processTimer || {}),
      startedAt,
      stoppedAt: running ? null : update.processTimer?.stoppedAt || previous.processTimer?.stoppedAt || update.updatedAt || null,
      running,
      segmentStartedAt: running
        ? update.processTimer?.segmentStartedAt || previous.processTimer?.segmentStartedAt || update.updatedAt
        : null,
      elapsedMs: Number.isFinite(Number(update.processTimer?.elapsedMs))
        ? Number(update.processTimer.elapsedMs)
        : Number(previous.processTimer?.elapsedMs) || undefined,
    } : null,
  };
}

export function canPatchTestDesignPreparation(previous, next) {
  if (!previous?.activities || !next?.activities || previous.currentActivityId !== next.currentActivityId) return false;
  const current = next.activities.find(activity => activity.activityId === next.currentActivityId);
  if (current?.type !== 'case_preparation' || current.status !== 'running') return false;
  if (previous.processTimer?.startedAt !== next.processTimer?.startedAt
    || previous.processTimer?.running !== next.processTimer?.running
    || previous.processTimer?.stoppedAt !== next.processTimer?.stoppedAt) return false;
  if (previous.activities.length !== next.activities.length) return false;
  const prior = new Map(previous.activities.map(activity => [activity.activityId, activity]));
  return next.activities.every(activity => {
    const before = prior.get(activity.activityId);
    if (!before || before.status !== activity.status || before.title !== activity.title) return false;
    if (activity.activityId === next.currentActivityId) {
      return before.progress?.total === activity.progress?.total;
    }
    return before.summary === activity.summary
      && before.commentary?.message === activity.commentary?.message;
  });
}

export function failTestDesignActivity(timeline, message, at = new Date().toISOString()) {
  if (!timeline?.activities?.length) return timeline;
  const current = timeline.activities.find(activity => activity.activityId === timeline.currentActivityId);
  if (!current) return timeline;
  const failureMessage = message || 'This step could not finish. Review the error and try again.';
  const activities = timeline.activities.map(activity => activity.activityId !== current.activityId ? activity : {
    ...activity,
    status: 'failed',
    completedAt: at,
    updatedAt: at,
    requiresUser: true,
    summary: failureMessage,
    commentary: { ...activity.commentary, message: failureMessage, timestamp: at },
  });
  return {
    ...timeline,
    activities,
    commentary: activities.map(activity => activity.commentary).filter(Boolean),
    processTimer: timeline.processTimer?.startedAt
      ? { ...timeline.processTimer, stoppedAt: at, running: false }
      : null,
    updatedAt: at,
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
  const legacyElapsed = Math.max(0, Date.parse(timer.stoppedAt || new Date().toISOString()) - Date.parse(timer.startedAt));
  const hasAccumulatedTime = timer.elapsedMs !== undefined && timer.elapsedMs !== null && Number.isFinite(Number(timer.elapsedMs));
  const elapsed = hasAccumulatedTime ? Number(timer.elapsedMs) : timer.running ? 0 : legacyElapsed;
  const segmentStartedAt = timer.segmentStartedAt || (timer.running && !hasAccumulatedTime ? timer.startedAt : '');
  return `<small class="test-design-activity-elapsed">Elapsed <time data-process-elapsed data-started-at="${escapeHtml(timer.startedAt)}" data-stopped-at="${escapeHtml(timer.stoppedAt || '')}" data-elapsed-ms="${elapsed}" data-segment-started-at="${escapeHtml(segmentStartedAt)}" data-running="${timer.running === true}">${elapsedText(elapsed)}</time></small>`;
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
    const segmentStartedAt = Date.parse(timer.dataset.segmentStartedAt || '');
    const base = Number(timer.dataset.elapsedMs) || 0;
    const elapsed = timer.dataset.running === 'true' && Number.isFinite(segmentStartedAt)
      ? base + Math.max(0, now - segmentStartedAt)
      : base;
    timer.textContent = elapsedText(elapsed);
  });
}

export function renderTestDesignActivity(host, timeline) {
  if (!host) return;
  if (!testDesignActivityHasStarted(timeline)) {
    host.innerHTML = '';
    host.dataset.testDesignComplete = 'false';
    return;
  }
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
