function normalizeApiConsoleStep(index, raw = {}) {
  const detail = raw.detail || {};
  const meta = detail.meta || {};
  const checks = raw.checks || detail.checks || [];
  const assertions = raw.assertions || meta.assertions || {
    total: checks.length,
    passed: checks.filter(c => c.pass).length,
    failed: checks.filter(c => c.pass === false).length,
  };
  const status = raw.status === 'success' || raw.status === 'pass' ? 'pass'
    : raw.status === 'failed' || raw.status === 'fail' ? 'fail'
    : raw.status || 'running';
  return {
    index,
    status,
    title: raw.title || raw.target || detail.name || `API check ${index + 1}`,
    method: raw.method || meta.method || 'CHECK',
    endpoint: raw.endpoint || meta.endpoint || '',
    expectedStatus: raw.expectedStatus ?? meta.expectedStatus ?? '—',
    actualStatus: raw.actualStatus ?? meta.actualStatus ?? (status === 'running' ? '—' : ''),
    duration: raw.duration ?? meta.duration,
    assertions,
    checks,
    message: raw.message || detail.message || '',
    request: raw.request ?? meta.request ?? null,
    response: raw.response ?? meta.response ?? null,
  };
}

function apiStatusText(step) {
  if (step.status === 'running') return 'running';
  if (step.actualStatus !== '' && step.actualStatus !== undefined && step.actualStatus !== null) return step.actualStatus;
  return step.status;
}

function formatJson(value) {
  if (value === undefined || value === null || value === '') return 'No payload captured';
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export { normalizeApiConsoleStep, apiStatusText, formatJson };
