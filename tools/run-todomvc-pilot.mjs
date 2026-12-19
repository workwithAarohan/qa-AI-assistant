import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const revision = 'ff43b02e59dfa604386bb382034b2cd07c2bcd8a';
const upstream = `https://raw.githubusercontent.com/tastejs/todomvc/${revision}`;
const base = process.env.AEGIS_WORKSPACE_URL || 'http://127.0.0.1:4200';
if (!process.env.AEGIS_DEV_SSO_PASSWORD) throw new Error('Set AEGIS_DEV_SSO_PASSWORD');
const directory = resolve('control-plane/.local-run/todomvc-pilot');
const { chromium } = await import(process.env.AEGIS_PLAYWRIGHT_PATH || 'playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.AEGIS_CHROMIUM_PATH });
const servers = [];
let worker, credential, reviewer;
const org = '00000000-0000-0000-0000-000000000011';
const project = '00000000-0000-0000-0000-000000000021';
const root = `/api/organizations/${org}/projects/${project}`;
const started = Date.now();
const report = { source: `https://github.com/tastejs/todomvc/tree/${revision}/examples/javascript-es6`, revision,
  startedAt: new Date().toISOString(), runs: [], limitations: [
    'One task lifecycle and two deliberately injected regressions; this is not broad defect-detection accuracy.',
    'Author and reviewer accounts are distinct, but both are operated by the same agent; no independent human QA validation.',
    'Setup uses authenticated APIs. Run queueing and evidence inspection are verified through the UI.',
    'Run evidence contains step status and duration, without captured actual text or a screenshot at failure.',
    'Editing by double-click and other keyboard keys remain outside the supported action set.',
  ] };
const save = () => writeFile(directory + '/results.json', JSON.stringify(report, null, 2));
async function get(page, path) {
  const response = await page.request.get(base + path);
  assert.equal(response.ok(), true, `GET ${path}: ${response.status()}`);
  return response.json();
}
async function post(page, path, data) {
  const session = await get(page, '/api/session');
  const response = await page.request.post(base + path, { data, headers: { [session.csrfHeaderName]: session.csrfToken } });
  assert.equal(response.ok(), true, `POST ${path}: ${response.status()}`);
  return response.json();
}
async function login(username) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  page.setDefaultTimeout(20000);
  await page.goto(base + '/console');
  const signIn = page.getByRole('link', { name: 'Sign in', exact: true });
  await signIn.waitFor();
  assert.equal(await signIn.getAttribute('href'), '/oauth2/authorization/aegis');
  await signIn.click();
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(process.env.AEGIS_DEV_SSO_PASSWORD);
  await page.locator('#kc-login').click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
  return page;
}
async function serve(variant) {
  const files = new Set(['index.html', 'app.bundle.js', 'app.css', 'base.js']);
  const server = http.createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    const file = path === '/' ? 'index.html' : path.slice(1);
    if (!files.has(file)) { response.writeHead(404); response.end(); return; }
    try {
      let body = await readFile(directory + '/vendor/' + file);
      if (file === 'index.html' && variant !== 'baseline') {
        const regression = variant === 'creation'
          ? 'document.addEventListener("change",e=>{if(e.target.matches(".new-todo")){e.stopImmediatePropagation();}},true);'
          : 'document.addEventListener("click",e=>{if(e.target.matches(".todo-list .toggle")){e.preventDefault();e.stopImmediatePropagation();}},true);';
        body = Buffer.from(body.toString().replace('</body>', `<script>${regression}</script></body>`));
      }
      response.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
      response.end(body);
    } catch { response.writeHead(500); response.end(); }
  });
  // Fixed loopback ports keep the versioned environment configurations reproducible.
  const port = { baseline: 4101, completion: 4102, creation: 4103 }[variant];
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  servers.push(server);
  return `http://127.0.0.1:${port}`;
}

try {
  await mkdir(directory + '/vendor', { recursive: true });
  try {
    const prior = JSON.parse(await readFile(directory + '/results.json', 'utf8'));
    if (prior.runs?.some(run => run.variant === 'persistence' && run.status === 'PASSED') && !prior.summary) {
      await writeFile(directory + '/initial-missed-regression.json', JSON.stringify(prior, null, 2));
    }
    if (prior.runs?.some(run => run.variant === 'healthy' && run.status === 'FAILED')) {
      await writeFile(directory + '/reload-discovery.json', JSON.stringify(prior, null, 2));
    }
    if (prior.runs?.some(run => run.variant === 'baseline' && run.status === 'FAILED')) {
      await writeFile(directory + '/generic-contract-mismatch.json', JSON.stringify(prior, null, 2));
    }
    const initial = JSON.parse(await readFile(directory + '/initial-missed-regression.json', 'utf8'));
    report.initialTrial = { evidenceFile: 'initial-missed-regression.json', planId: initial.plan.id,
      missedRegression: 'Persistence: same-document navigation did not reload the application.',
      runs: initial.runs.map(run => ({ id: run.id, variant: run.variant, status: run.status })) };
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  // Retain the exact upstream baseline bytes. Only the two regression responses are modified.
  for (const file of ['index.html', 'app.bundle.js', 'app.css', 'base.js']) {
    const body = execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', '--max-time', '30', `${upstream}/examples/javascript-es6/dist/${file}`]);
    await writeFile(directory + '/vendor/' + file, body);
  }
  for (const file of ['app-spec.md', 'license.md']) {
    await writeFile(directory + '/' + file, execFileSync('curl', ['-fsSL', '--max-time', '30', `${upstream}/${file}`]));
  }
  await writeFile(directory + '/upstream-readme.md', execFileSync('curl', ['-fsSL', '--max-time', '30', `${upstream}/examples/javascript-es6/README.md`]));
  report.contractResolution = {
    genericSpec: `https://github.com/tastejs/todomvc/blob/${revision}/app-spec.md`,
    implementationReadme: `https://github.com/tastejs/todomvc/blob/${revision}/examples/javascript-es6/README.md`,
    finding: 'The generic specification requires persistence; this implementation explicitly documents in-memory storage. Reload data loss is documented behavior, not an established unexpected defect.',
    coverageRevision: 'The implementation-scoped definition excludes cross-document persistence and tests creation, completion, and in-session filtering. Earlier definitions, plans, and runs are retained.',
  };
  const origins = {};
  for (const variant of ['baseline', 'completion', 'creation']) origins[variant] = await serve(variant);
  const diagnostic = await browser.newPage();
  await diagnostic.goto(origins.baseline);
  await diagnostic.locator('.new-todo').fill('Write pilot evidence');
  await diagnostic.locator('.new-todo').press('Enter');
  await diagnostic.locator('.todo-list label').waitFor();
  await diagnostic.locator('.todo-list .toggle').click();
  await diagnostic.locator('.filters a[href="#/completed"]').click();
  report.directBrowserCheck = { beforeReload: await diagnostic.locator('.todo-list label').allTextContents(),
    storageKeys: await diagnostic.evaluate(() => Object.keys(localStorage)) };
  await diagnostic.screenshot({ path: directory + '/upstream-before-reload.png', fullPage: true });
  await diagnostic.reload();
  await diagnostic.locator('.new-todo').waitFor();
  report.directBrowserCheck.afterReload = await diagnostic.locator('.todo-list label').allTextContents();
  report.directBrowserCheck.documentedInMemoryBehaviorConfirmed = report.directBrowserCheck.beforeReload.length === 1 && report.directBrowserCheck.afterReload.length === 0;
  await diagnostic.screenshot({ path: directory + '/upstream-after-reload.png', fullPage: true });
  await diagnostic.close();
  const author = await login('alice');
  reviewer = await login('bob');
  let setup;
  try { setup = JSON.parse(await readFile(directory + '/setup.json', 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; setup = {}; }
  if (!setup.applicationId) {
    const app = await post(reviewer, root + '/applications', { name: '[Pilot] TodoMVC ES6' });
    setup.applicationId = app.id;
    await writeFile(directory + '/setup.json', JSON.stringify(setup));
  }
  const appRoot = root + `/applications/${setup.applicationId}`;
  const pools = await get(reviewer, root + '/runner-pools');
  const pool = pools.find(item => item.name === 'TodoMVC pilot runner') || await post(reviewer, root + '/runner-pools', { name: 'TodoMVC pilot runner', mode: 'HOSTED' });
  setup.environments = [];
  for (const [variant, origin] of Object.entries(origins)) {
    const name = { baseline: 'Upstream baseline', completion: 'Seeded completion regression', creation: 'Seeded task-creation regression' }[variant];
    const env = (await get(reviewer, appRoot + '/environments')).find(item => item.name === name) || await post(reviewer, appRoot + '/environments', {
      name, classification: 'DEVELOPMENT', configuration: { targetUrl: origin + '/', allowedOrigins: [origin], secretReferences: [], runnerPoolId: pool.id },
    });
    for (const permission of ['RUN_REQUEST', 'RUN_CANCEL_OWN']) await post(reviewer, appRoot + `/environments/${env.id}/grants`, {
      userId: '00000000-0000-0000-0000-000000000002', teamId: null, permission,
    });
    setup.environments.push({ ...env, variant, origin });
  }
  const library = appRoot + '/library';
  const sourceReference = `https://github.com/tastejs/todomvc/blob/${revision}/examples/javascript-es6/README.md`;
  const definition = {
    featureName: 'Task lifecycle', title: 'Enter creates tasks; completion and filters preserve in-session state',
    objective: 'Validate task creation, completion, and routing using the generic behavior specification together with the implementation-specific in-memory storage contract.',
    preconditions: ['A fresh browser context with no existing tasks.', 'The JavaScript ES6 TodoMVC application is running.', 'The implementation README explicitly documents in-memory storage; persistence across document reload is excluded.'],
    expectedResults: [
      '.todo-list label displays "Write pilot evidence" after Enter creates a task.',
      '.todo-count displays "0 items left" after marking the task complete.',
      'The completed filter displays "Write pilot evidence" in .todo-list li.completed label.',
      'The active filter displays "Review pilot evidence" in .todo-list li:not(.completed) label.',
      'The active filter uses the /#/active URL.',
    ], dependencies: [], priority: 'high', sourceReference,
  };
  const drafts = await get(author, library + '/drafts');
  let draft = drafts.find(item => item.definition.sourceReference === sourceReference);
  const previous = drafts.find(item => item.definition.sourceReference === report.contractResolution.genericSpec);
  if (!draft) draft = await post(author, library + '/drafts', { definition, targetCaseId: previous?.publishedCaseId, baseVersion: previous?.publishedVersion });
  if (!draft.publishedCaseId) {
    if (!draft.submitted) draft = await post(author, library + `/drafts/${draft.id}/submit`, { revision: draft.revision });
    const decision = await post(reviewer, library + `/drafts/${draft.id}/review`, {
      revision: draft.revision, definitionHash: draft.definitionHash, decision: 'PUBLISHED',
      note: 'Agent-operated reviewer resolved the contract conflict: this implementation explicitly documents in-memory storage. Creation, completion and in-session filtering remain required; cross-document persistence is excluded. Prior plans become outdated through the new definition version. This is not independent human review.',
    });
    draft.publishedCaseId = decision.caseId; draft.publishedVersion = decision.version;
  }
  const planRoot = library + `/cases/${draft.publishedCaseId}/plans`;
  let plan = (await get(reviewer, planRoot)).find(item => item.decision === 'APPROVED' && !item.stale && item.definitionVersion === draft.publishedVersion);
  if (!plan) {
    const step = (action, selector, value, expectedResult = null) => ({ action, selector, value, expectedResult, secretReference: '' });
    plan = await post(author, planRoot, { definitionVersion: draft.publishedVersion, definitionHash: draft.definitionHash, steps: [
      step('navigate', '', '/'), step('fill', '.new-todo', 'Write pilot evidence'), step('press', '.new-todo', 'Enter'),
      step('assertText', '.todo-list label', 'Write pilot evidence', 1), step('click', '.todo-list .toggle', ''),
      step('assertText', '.todo-count', '0 items left', 2), step('click', '.filters a[href="#/completed"]', ''),
      step('assertText', '.todo-list li.completed label', 'Write pilot evidence', 3),
      step('fill', '.new-todo', 'Review pilot evidence'), step('press', '.new-todo', 'Enter'),
      step('click', '.filters a[href="#/active"]', ''), step('assertText', '.todo-list li:not(.completed) label', 'Review pilot evidence', 4),
      step('assertUrl', '', '/#/active', 5),
    ] });
    plan = await post(reviewer, planRoot + `/${plan.id}/review`, { planHash: plan.planHash, decision: 'APPROVED',
      note: 'Agent-operated reviewer checked exact task text, Enter submission, completion count, completed and active filtering, and route URL against the implementation-scoped definition. Earlier contract mismatch and plan-coverage findings are preserved in the report.' });
  }
  setup.planId = plan.id;
  await writeFile(directory + '/setup.json', JSON.stringify(setup, null, 2));
  report.applicationId = setup.applicationId;
  report.workspacePath = `/workspace/${org}/${project}/${setup.applicationId}`;
  report.definition = { caseId: draft.publishedCaseId, version: draft.publishedVersion, hash: draft.definitionHash, ...definition };
  report.contractResolution.definitionVersion = draft.publishedVersion;
  report.plan = { id: plan.id, version: plan.version, definitionVersion: plan.definitionVersion, hash: plan.planHash, steps: plan.steps };
  report.environments = setup.environments;
  report.automatedSetupMs = Date.now() - started;
  credential = await post(reviewer, root + `/runner-pools/${pool.id}/credentials`, {});
  const tokenPath = directory + '/runner.token';
  await writeFile(tokenPath, credential.token, { mode: 0o600 });
  const env = { ...process.env, AEGIS_RUNNER_API: 'http://127.0.0.1:8080', AEGIS_RUNNER_TOKEN_FILE: tokenPath,
    AEGIS_WORKER_ALLOWED_ORIGINS: Object.values(origins).join(',') };
  for (const name of ['AEGIS_DEV_SSO_PASSWORD', 'AEGIS_DEV_KEYCLOAK_ADMIN_PASSWORD', 'AEGIS_OIDC_CLIENT_SECRET', 'AEGIS_RUNNER_TOKEN', 'AEGIS_RUNNER_ONCE']) delete env[name];
  worker = spawn(process.execPath, ['scripts/enterprise-execution/worker.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  worker.stdout.on('data', data => process.stdout.write(data));
  worker.stderr.on('data', data => process.stderr.write(data));

  // Queue each run from the actual reviewed-plan UI, then inspect its persisted run ID.
  await reviewer.goto(base + report.workspacePath + '/tests');
  await reviewer.getByRole('button', { name: definition.title, exact: true }).click();
  await reviewer.getByRole('button', { name: 'Preparation & plans', exact: true }).click();
  const selectedPlan = reviewer.locator('app-test-preparation > section > article').filter({
    has: reviewer.getByRole('heading', { name: `Plan ${plan.version} · Definition ${plan.definitionVersion}`, exact: true }),
  });
  await selectedPlan.getByRole('button', { name: 'Run & history', exact: true }).click();
  const panel = selectedPlan.getByRole('region', { name: 'Execution runs' });
  for (const variant of ['baseline', 'baseline', 'baseline', 'creation', 'completion']) {
    const environment = setup.environments.find(item => item.variant === variant);
    await panel.getByLabel('Execution environment', { exact: true }).selectOption(environment.id);
    const queued = reviewer.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === appRoot + '/runs');
    await panel.getByRole('button', { name: 'Queue run', exact: true }).click();
    const response = await queued;
    assert.equal(response.ok(), true, `Queue failed: ${response.status()}`);
    const runId = (await response.json()).id;
    let run;
    const deadline = Date.now() + 45000;
    do {
      run = (await get(reviewer, appRoot + '/runs')).find(item => item.id === runId);
      if (run && !['QUEUED', 'RUNNING'].includes(run.status)) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    } while (Date.now() < deadline);
    assert.ok(run, 'Requested run is persisted');
    report.runs.push({ ...run, variant, evidence: run.result ? JSON.parse(run.result) : null });
    await save();
    assert.ok(['PASSED', 'FAILED'].includes(run.status), `${variant} must produce a functional outcome, not an infrastructure error`);
    if (variant === 'baseline') assert.equal(run.status, 'PASSED', 'Implementation-scoped baseline outcome');
    assert.equal(run.planId, plan.id);
    assert.equal(run.configurationVersion, 1);
    if (variant !== 'baseline') {
      assert.equal(run.status, 'FAILED', `${variant} outcome`);
      assert.equal(report.runs.at(-1).evidence.steps.find(item => item.status === 'FAILED')?.step, variant === 'completion' ? 6 : 4);
    }
    console.log(`${variant}: ${run.status} (${run.id})`);
  }
  await reviewer.goto(base + report.workspacePath + '/runs');
  await reviewer.getByRole('heading', { name: 'Application execution history', exact: true }).waitFor();
  await reviewer.getByRole('button', { name: 'Refresh runs', exact: true }).and(reviewer.locator(':enabled')).waitFor();
  await reviewer.screenshot({ path: directory + '/execution-history.png', fullPage: true });
  report.finishedAt = new Date().toISOString();
  report.totalAutomatedMs = Date.now() - started;
  const baseline = report.runs.filter(run => run.variant === 'baseline');
  report.summary = { baselinePasses: baseline.filter(run => run.status === 'PASSED').length,
    baselineFailures: baseline.filter(run => run.status === 'FAILED').length, baselineRuns: baseline.length,
    seededRegressionsCaught: report.runs.filter(run => run.variant !== 'baseline' && run.status === 'FAILED').length,
    seededRegressionsRun: 2, unexpectedUpstreamDefectsEstablished: 0,
    falseFailuresObserved: baseline.filter(run => run.status !== 'PASSED').length,
    earlierGenericContractMismatchesRetained: true };
  await save();
  console.log('Pilot complete. Report: control-plane/.local-run/todomvc-pilot/results.json');
} catch (error) {
  report.error = error.message;
  await save().catch(() => {});
  throw error;
} finally {
  worker?.kill('SIGTERM');
  if (credential && reviewer) {
    const session = await get(reviewer, '/api/session').catch(() => null);
    if (session) {
      const revoked = await reviewer.request.delete(base + root + `/runner-credentials/${credential.id}`, { headers: { [session.csrfHeaderName]: session.csrfToken } });
      report.runnerCredential = { id: credential.id, revoked: revoked.ok() };
      await save();
    }
    await unlink(directory + '/runner.token').catch(() => {});
  }
  for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await browser.close();
}
