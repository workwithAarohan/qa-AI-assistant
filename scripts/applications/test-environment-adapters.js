const DEFAULT_TIMEOUT_MS = 5000;

function withTimeout(timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

function isolatedBrowserAdapter(app, { fetchImpl, timeoutMs }) {
  return {
    id: 'isolated-browser',
    version: 1,
    strategy: 'browser_context',
    async healthCheck() {
      const timeout = withTimeout(timeoutMs);
      try {
        const response = await fetchImpl(app.baseUrl, {
          method: 'GET',
          redirect: 'follow',
          signal: timeout.signal,
        });
        if (!response.ok) {
          throw new Error(`Application health check returned HTTP ${response.status}.`);
        }
        return { ok: true, status: response.status, url: response.url || app.baseUrl };
      } catch (error) {
        throw new Error(`Application environment is unavailable: ${error.message}`);
      } finally {
        timeout.clear();
      }
    },
    async reset() {
      return { strategy: 'fresh_browser_context' };
    },
    async seed({ testDataRows = [] } = {}) {
      return { seeded: false, testDataRows: testDataRows.length };
    },
    async cleanup() {
      return { cleaned: true };
    },
  };
}

function dataAppMockAdapter(app, { fetchImpl, timeoutMs }) {
  const browser = isolatedBrowserAdapter(app, { fetchImpl, timeoutMs });
  return {
    ...browser,
    id: 'dataapp-mock-browser',
    version: 1,
    strategy: 'deterministic_mock_api_and_browser_context',
    async healthCheck() {
      await browser.healthCheck();
      const timeout = withTimeout(timeoutMs);
      try {
        const endpoint = new URL('/api/dataapp/employees', app.baseUrl);
        const response = await fetchImpl(endpoint, { signal: timeout.signal });
        if (!response.ok) {
          throw new Error(`DataApp fixture endpoint returned HTTP ${response.status}.`);
        }
        const rows = await response.json();
        if (!Array.isArray(rows) || !rows.length) {
          throw new Error('DataApp fixture endpoint returned no deterministic rows.');
        }
        return { ok: true, fixtureRows: rows.length, url: endpoint.href };
      } catch (error) {
        throw new Error(`DataApp test environment is unavailable: ${error.message}`);
      } finally {
        timeout.clear();
      }
    },
    async reset() {
      return {
        strategy: 'fresh_browser_context',
        fixtureStrategy: 'immutable_mock_api',
      };
    },
  };
}

export function createTestEnvironmentAdapterRegistry({
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required.');

  function resolve(app) {
    const adapterId = app?.testEnvironment?.adapter;
    if (!adapterId) return null;
    if (adapterId === 'isolated-browser') {
      return isolatedBrowserAdapter(app, { fetchImpl, timeoutMs });
    }
    if (adapterId === 'dataapp-mock-browser') {
      return dataAppMockAdapter(app, { fetchImpl, timeoutMs });
    }
    return null;
  }

  return { resolve };
}
