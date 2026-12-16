import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const baseURL = process.env.AEGIS_WORKSPACE_URL || 'http://127.0.0.1:4200';
const password = process.env.AEGIS_LOCAL_PASSWORD;
if (!password) throw new Error('Set AEGIS_LOCAL_PASSWORD to the local-development login password.');
const browser = await chromium.launch({ headless: true });
try {
  for (const [username, organization, project, application, environment] of [
    ['alice', 'Acme', 'Payments', 'Checkout', 'Production'],
    ['bob', 'Northwind', 'Customer Portal', 'Portal', 'Staging'],
  ]) {
    const context = await browser.newContext();
    context.setDefaultTimeout(15_000);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(baseURL);
    await page.getByRole('link', { name: 'Sign in', exact: true }).click();
    await page.getByLabel('Username').fill(username);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('button', {name:'Sign out',exact:true}).waitFor();
    async function resources(path){const response=await page.request.get(baseURL+path);assert.equal(response.ok(),true);return response.json();}
    const org=(await resources('/api/organizations')).find(item=>item.name===organization);assert.ok(org);
    const selectedProject=(await resources(`/api/organizations/${org.id}/projects`)).find(item=>item.name===project);assert.ok(selectedProject);
    const selectedApplication=(await resources(`/api/organizations/${org.id}/projects/${selectedProject.id}/applications`)).find(item=>item.name===application);assert.ok(selectedApplication);
    await page.goto(`${baseURL}/workspace/${org.id}/${selectedProject.id}/${selectedApplication.id}/tests`);
    await page.getByRole('navigation',{name:'Application navigation'}).waitFor();
    const targets=await resources(`/api/organizations/${org.id}/projects/${selectedProject.id}/applications/${selectedApplication.id}/environments`);
    assert.ok(targets.some(item=>item.name===environment));
    assert.equal(await page.locator('body').innerText().then(text => text.includes('Restricted App')), false);
    if (username === 'bob') {
      const response = await page.request.get(`${baseURL}/api/organizations/00000000-0000-0000-0000-000000000011/projects`);
      assert.equal(response.status(), 404);
    }
    if (process.env.AEGIS_SCREENSHOT_PATH && username === 'alice') {
      await page.screenshot({ path: process.env.AEGIS_SCREENSHOT_PATH, fullPage: true });
    }
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('link', { name: 'Sign in', exact: true }).waitFor();
    assert.equal((await page.request.get(`${baseURL}/api/organizations`)).status(), 401);
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`${username}: login, scoped catalog, environments and logout passed`);
  }
} finally {
  await browser.close();
}
