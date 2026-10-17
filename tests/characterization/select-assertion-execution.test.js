import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';

import { runSteps } from '../../scripts/executor.js';
import { run as runUiScenario } from '../../scripts/runners/ui-runner.js';

const pageHtml = fs.readFileSync(new URL('../../public/team-access.html', import.meta.url), 'utf8');

async function startFixtureServer() {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(pageHtml);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

const selectedValueSteps = [
  { action: 'navigate', value: '/' },
  { action: 'expectText', selector: '#team-heading', value: 'Team access' },
  { action: 'expect', selector: '#invite-role option:checked', value: 'Viewer' },
  { action: 'assertText', selector: '#invite-role', value: 'Viewer' },
  { action: 'assertText', selector: '#invite-role option:checked', value: 'Viewer' },
];

test('canonical executor asserts new and cached dropdown steps through the parent select', async t => {
  const fixture = await startFixtureServer();
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await fixture.close();
  });

  const result = await runSteps(selectedValueSteps, {
    browser,
    baseUrl: fixture.baseUrl,
  });

  assert.equal(result.status, 'success', result.error);
  assert.equal(result.results.length, selectedValueSteps.length);
});

test('UI runner asserts new and cached dropdown steps through the parent select', async t => {
  const fixture = await startFixtureServer();
  t.after(() => fixture.close());

  const result = await runUiScenario({ id: 'selected-role', name: 'Selected role' }, {
    steps: selectedValueSteps,
    baseUrl: fixture.baseUrl,
    headless: true,
  });

  assert.equal(result.status, 'pass', result.steps.find(step => step.status === 'fail')?.error);
  assert.equal(result.summary.passed, selectedValueSteps.length);
});
