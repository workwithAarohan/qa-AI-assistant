import assert from 'node:assert/strict';
const { chromium } = await import(process.env.AEGIS_PLAYWRIGHT_PATH || 'playwright');
const base = process.env.AEGIS_WORKSPACE_URL || 'http://127.0.0.1:4200';
const sso = process.env.AEGIS_SSO_URL || 'http://127.0.0.1:8180';
const password = process.env.AEGIS_DEV_SSO_PASSWORD;
if (!password) throw new Error('Set AEGIS_DEV_SSO_PASSWORD from infra/keycloak/.env');
const workspace = process.env.AEGIS_AUTH_TEST_WORKSPACE || '/workspace/00000000-0000-0000-0000-000000000011/00000000-0000-0000-0000-000000000021/00000000-0000-0000-0000-000000000041';
const browser = await chromium.launch({ headless: true, executablePath: process.env.AEGIS_CHROMIUM_PATH });
const errors = [];
async function newPage(options = {}) {
  const context = await browser.newContext(options);
  context.setDefaultTimeout(20000);
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  return { context, page };
}
async function enterCredentials(page) {
  await page.locator('#username').fill('bob');
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
}
async function returnTo(page, destination) {
  await page.waitForURL(url => url.origin === new URL(base).origin && url.pathname + url.search + url.hash === destination);
}
async function resumeSignIn(page, destination) {
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  const step = await Promise.race([
    page.locator('#username').waitFor().then(() => 'credentials'),
    returnTo(page, destination).then(() => 'returned'),
  ]);
  if (step === 'credentials') await enterCredentials(page);
  await returnTo(page, destination);
}
try {
  for (const mode of ['dark', 'light', 'system']) {
    const colorScheme = mode === 'dark' ? 'light' : 'dark';
    const { context, page } = await newPage({
      colorScheme,
      storageState: { cookies: [], origins: [{ origin: new URL(sso).origin,
        localStorage: [{ name: 'aegis.theme', value: mode === 'dark' ? 'light' : 'dark' }] }] },
    });
    await page.goto(base + '/console');
    await page.getByRole('link', { name: 'Sign in', exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Sign in', exact: true }).getAttribute('href'), '/oauth2/authorization/aegis');
    await page.getByLabel('Appearance', { exact: true }).selectOption(mode);
    await page.getByRole('link', { name: 'Sign in', exact: true }).click();
    await page.locator('#username').waitFor();
    await page.getByLabel('Appearance', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Appearance', { exact: true }).inputValue(), mode, 'Workspace mode overrides the previous login preference');
    assert.equal(await page.locator('html').getAttribute('data-theme'), mode === 'system' ? colorScheme : mode);
    await page.locator('#username').fill('bob');
    await page.locator('#password').fill('incorrect-continuity-check');
    await page.locator('#kc-login').click();
    await page.locator('#input-error').waitFor();
    await page.getByLabel('Appearance', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Appearance', { exact: true }).inputValue(), mode, 'Mode survives validation');
    await enterCredentials(page);
    await returnTo(page, '/console');
    await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
    assert.equal(await page.getByLabel('Appearance', { exact: true }).inputValue(), mode);
    await context.close();
  }

  const { context, page } = await newPage();
  const destination = workspace + '/tests?view=drafts#definition';
  await page.goto(base + destination);
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await enterCredentials(page);
  await returnTo(page, destination);
  await page.locator('app-test-library').waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('aegis.returnTo')), null);

  const runs = workspace + '/runs?view=history#evidence';
  await page.goto(base + runs);
  await page.getByRole('button', { name: 'Refresh runs', exact: true }).and(page.locator(':enabled')).waitFor();
  await context.clearCookies({ name: 'JSESSIONID' });
  await page.getByRole('button', { name: 'Refresh runs', exact: true }).click();
  await page.getByRole('link', { name: 'Sign in', exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname + new URL(page.url()).search + new URL(page.url()).hash, runs, 'Expiry keeps the destination');
  assert.equal(await page.locator('app-execution-runs').count(), 0, 'Expired workspace data is removed');
  await resumeSignIn(page, runs);
  await page.getByRole('button', { name: 'Refresh runs', exact: true }).waitFor();

  assert.equal((await context.request.post(base + '/logout', { data: {} })).status(), 403, 'Logout requires CSRF');
  assert.equal((await context.request.get(base + '/api/session')).status(), 200);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('link', { name: 'Sign in', exact: true }).waitFor();
  assert.equal((await context.request.get(base + '/api/session')).status(), 401, 'Application session ended');
  await resumeSignIn(page, '/console');
  await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
  await context.clearCookies({ name: 'JSESSIONID' });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('link', { name: 'Sign in', exact: true }).waitFor();
  assert.equal((await context.request.get(base + '/api/session')).status(), 401, 'Expired logout recovers after CSRF failure');
  await context.close();

  const invitation = await newPage();
  // A syntactically valid placeholder exercises navigation without creating or accepting an invitation.
  const token = 'a'.repeat(43);
  const requests = [];
  invitation.page.on('request', request => requests.push(request.url()));
  await invitation.page.goto(base + '/accept-invitation#' + token);
  await invitation.page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await enterCredentials(invitation.page);
  await returnTo(invitation.page, '/accept-invitation');
  await invitation.page.getByRole('button', { name: 'Accept invitation', exact: true }).waitFor();
  assert.equal(await invitation.page.evaluate(() => sessionStorage.getItem('aegis.pending-invitation')), token);
  assert.ok(requests.every(url => !url.includes(token)), 'Invitation token stays out of network URLs');
  await invitation.context.close();
  assert.deepEqual(errors, []);
  console.log('Passed: workspace-to-login appearance, validation, exact test and execution return URLs, missing-session recovery, CSRF-protected logout, expired logout, and invitation return. No application records changed.');
} finally {
  await browser.close();
}
