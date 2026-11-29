import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import { runSteps } from '../../scripts/executor.js';
import { run as runUiScenario } from '../../scripts/runners/ui-runner.js';

const fixtures = {
  '/healthy': '<div id="result">Login successful</div>',
  '/broken': '<div id="result">Login failed<span hidden>Login successful</span></div>',
  '/delayed': '<div id="result">Processing</div><script>setTimeout(() => document.querySelector("#result").textContent = "Login successful", 1800)</script>',
  '/quoted': '<div id="result">Invitation sent to "QA"</div>',
  '/wrong-role': '<select id="role"><option selected>Admin</option><option>Viewer</option></select>',
};

for (const runner of ['executor', 'ui-runner']) {
  test(`${runner} detects injected defects and accepts valid outcomes`, async t => {
    const server = http.createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(fixtures[request.url] || 'Not found');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const browser = runner === 'executor' ? await chromium.launch({ headless: true }) : null;
    if (browser) t.after(() => browser.close());
    for (const action of ['assertText', 'expect']) {
      for (const fixture of [
        { path: '/healthy', value: 'Login successful' },
        { path: '/broken', value: 'Login successful', failure: /Login failed/ },
        { path: '/delayed', value: 'Login successful' },
        { path: '/quoted', value: 'Invitation sent to "QA"' },
        { path: '/wrong-role', selector: '#role', value: 'Viewer', failure: /Admin/ },
      ]) {
        await t.test(`${action} ${fixture.path}`, async () => {
          const steps = [
            { action: 'navigate', value: fixture.path },
            { action, selector: fixture.selector || '#result', value: fixture.value },
          ];
          const result = runner === 'executor'
            ? await runSteps(steps, { browser, baseUrl })
            : await runUiScenario({ id: 'outcome', name: 'Outcome' }, { steps, baseUrl, headless: true });
          assert.equal(result.status, runner === 'executor'
            ? (fixture.failure ? 'failed' : 'success') : (fixture.failure ? 'fail' : 'pass'));
          if (fixture.failure) {
            const error = result.error || result.steps.find(step => step.status === 'fail')?.error;
            assert.match(error, fixture.failure);
          }
        });
      }
    }
  });
}
