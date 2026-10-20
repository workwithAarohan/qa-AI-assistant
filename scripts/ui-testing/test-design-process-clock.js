const ACTIVE_STATUSES = new Set([
  'analyzing', 'generating_cases', 'preflighting', 'preparing_plan', 'certifying', 'converting',
]);

export function advanceTestDesignProcessClock(clock, fromStatus, toStatus, at) {
  const timestamp = Date.parse(at);
  const validAt = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : new Date().toISOString();
  const wasRunning = ACTIVE_STATUSES.has(fromStatus);
  const isRunning = ACTIVE_STATUSES.has(toStatus);
  const previous = clock || { startedAt: null, elapsedMs: 0, segmentStartedAt: null, stoppedAt: null, running: false };
  let elapsedMs = Math.max(0, Number(previous.elapsedMs) || 0);
  let startedAt = previous.startedAt || null;
  let segmentStartedAt = previous.segmentStartedAt || null;

  if (!startedAt && isRunning) startedAt = validAt;
  if (wasRunning && !isRunning && segmentStartedAt) {
    const segment = Date.parse(segmentStartedAt);
    if (Number.isFinite(segment)) elapsedMs += Math.max(0, timestamp - segment);
    segmentStartedAt = null;
  } else if (!wasRunning && isRunning) {
    segmentStartedAt = validAt;
  }

  return {
    startedAt,
    elapsedMs,
    segmentStartedAt,
    stoppedAt: isRunning ? null : startedAt ? validAt : null,
    running: isRunning,
  };
}

export function processClockElapsedMs(clock, nowMs = Date.now()) {
  const accumulated = Math.max(0, Number(clock?.elapsedMs) || 0);
  if (!clock?.running || !clock.segmentStartedAt) return accumulated;
  const segment = Date.parse(clock.segmentStartedAt);
  return accumulated + (Number.isFinite(segment) ? Math.max(0, nowMs - segment) : 0);
}
