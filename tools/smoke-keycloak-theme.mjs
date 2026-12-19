import assert from 'node:assert/strict';
const { chromium } = await import(process.env.AEGIS_PLAYWRIGHT_PATH || 'playwright');

const base = process.env.AEGIS_WORKSPACE_URL || 'http://127.0.0.1:4200';
const password = process.env.AEGIS_DEV_SSO_PASSWORD;
if (!password) throw new Error('Set AEGIS_DEV_SSO_PASSWORD from infra/keycloak/.env');
const browser = await chromium.launch({ headless: true, executablePath: process.env.AEGIS_CHROMIUM_PATH });
try {
  for (const scenario of [
    { viewport: { width: 1440, height: 1000 }, colorScheme: 'light' },
    { viewport: { width: 375, height: 812 }, colorScheme: 'light' },
    { viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' },
    { viewport: { width: 375, height: 812 }, colorScheme: 'dark' },
  ]) {
    const context = await browser.newContext(scenario);
    const page = await context.newPage();
    const failures = [];
    page.on('response', response => {
      if (response.url().includes('/resources/') && response.status() >= 400) failures.push(response.url());
    });
    // Exercise the public entry point so a generated provider chooser cannot regress.
    await page.goto(base + '/login');
    await page.locator('#username').waitFor();
    const state = new URL(page.url()).searchParams.get('state');
    assert.ok(state, 'Application starts OIDC with state');
    assert.match(new URL(page.url()).pathname, /\/realms\/aegis-dev\//);
    assert.equal(await page.locator('#kc-header-wrapper').innerText(), 'AEGIS');
    assert.equal(await page.locator('#kc-page-title').innerText(), 'Sign in to your workspace');
    await page.getByText('Your quality workspace', { exact: true }).waitFor();
    const dark = scenario.colorScheme === 'dark';
    assert.equal(await page.locator('html').getAttribute('data-theme'), scenario.colorScheme);
    assert.equal(await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor), dark ? 'rgb(16, 19, 28)' : 'rgb(246, 247, 251)');
    assert.equal(await page.locator('#kc-login').evaluate(el => getComputedStyle(el).backgroundColor), dark ? 'rgb(181, 155, 255)' : 'rgb(101, 68, 199)');
    const appearance = page.getByLabel('Appearance', { exact: true });
    await appearance.selectOption(dark ? 'light' : 'dark');
    assert.equal(await page.locator('html').getAttribute('data-theme'), dark ? 'light' : 'dark');
    await page.reload();
    assert.equal(await page.locator('html').getAttribute('data-theme'), dark ? 'light' : 'dark', 'Explicit appearance persists');
    await appearance.selectOption('system');
    await page.emulateMedia({ colorScheme: dark ? 'light' : 'dark' });
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, dark ? 'light' : 'dark');
    assert.equal(await page.locator('html').getAttribute('data-theme'), dark ? 'light' : 'dark', 'System appearance tracks OS changes');
    await page.emulateMedia({ colorScheme: scenario.colorScheme });
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, scenario.colorScheme);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'No horizontal overflow');
    const action = new URL(await page.locator('#kc-form-login').getAttribute('action'));
    assert.match(action.pathname, /\/login-actions\/authenticate$/);
    assert.ok(action.searchParams.get('session_code'), 'Keycloak owns the form session');
    await page.locator('#username').fill('alice');
    await page.locator('#password').fill('incorrect-theme-smoke-password');
    await page.locator('#kc-login').click();
    await page.locator('#input-error').waitFor();
    assert.equal(await page.locator('#password').getAttribute('aria-invalid'), 'true');
    await page.locator('#username').fill('alice');
    await page.locator('#password').fill(password);
    const callback = page.waitForRequest(request => {
      const url = new URL(request.url());
      return url.origin === new URL(base).origin && url.pathname === '/login/oauth2/code/aegis';
    });
    await page.locator('#kc-login').click();
    const callbackUrl = new URL((await callback).url());
    assert.ok(callbackUrl.searchParams.get('code'), 'Authorization code returned');
    assert.equal(callbackUrl.searchParams.get('state'), state, 'OIDC state preserved');
    await page.waitForURL(url => url.origin === new URL(base).origin && !url.pathname.startsWith('/login/'));
    assert.deepEqual(failures, [], 'Theme resources load successfully');
    await context.close();
  }
  console.log('AEGIS theme: direct /login, desktop/mobile light/dark, saved/system appearance, resources, validation and authorization-code callback passed.');
} finally {
  await browser.close();
}
