import assert from 'node:assert/strict';
const { chromium } = await import(process.env.AEGIS_PLAYWRIGHT_PATH || 'playwright');
const base=process.env.AEGIS_WORKSPACE_URL||'http://127.0.0.1:4200';
const password=process.env.AEGIS_DEV_SSO_PASSWORD;
if(!password)throw new Error('Set AEGIS_DEV_SSO_PASSWORD from infra/keycloak/.env');
const browser=await chromium.launch({headless:true});
const contexts=[];
async function page(){const context=await browser.newContext();contexts.push(context);context.setDefaultTimeout(20000);return context.newPage();}
async function login(page,username){
  await page.goto(base+'/oauth2/authorization/aegis');
  await page.locator('#username').fill(username);await page.locator('#password').fill(password);await page.locator('#kc-login').click();
  await page.waitForURL(url=>url.origin===new URL(base).origin);
}
try{
  const admin=await page();await login(admin,'bob');
  await admin.getByLabel('Organization',{exact:true}).selectOption({label:'Northwind'});
  await admin.getByRole('button',{name:'Organization administration',exact:true}).click();
  await admin.getByLabel('New project name',{exact:true}).fill('OIDC Workspace');
  await admin.getByRole('button',{name:'Create project',exact:true}).click();
  await admin.getByRole('region',{name:'Workspace selection',exact:true}).getByLabel('Project',{exact:true}).selectOption({label:'OIDC Workspace'});
  await admin.getByLabel('New application name',{exact:true}).fill('Checkout Service');
  await admin.getByRole('button',{name:'Create application',exact:true}).click();
  await admin.getByLabel('Pool name',{exact:true}).fill('Private QA');
  await admin.getByLabel('Pool mode',{exact:true}).selectOption('PRIVATE');
  await admin.getByRole('button',{name:'Register pool',exact:true}).click();
  await admin.getByLabel('Environment name',{exact:true}).fill('Production');
  await admin.getByLabel('Classification',{exact:true}).selectOption('PRODUCTION');
  await admin.getByLabel('Target URL',{exact:true}).fill('https://checkout.example.test/login');
  await admin.getByLabel('Allowed origins, one per line',{exact:true}).fill('https://checkout.example.test');
  await admin.getByLabel('Secret references, one per line',{exact:true}).fill('secret://00000000-0000-0000-0000-000000000012/login');
  await admin.getByLabel('Runner pool',{exact:true}).selectOption({label:'Private QA · PRIVATE'});
  await admin.getByRole('button',{name:'Create environment',exact:true}).click();
  await admin.getByText(/Version 1 · https:\/\/checkout.example.test\/login/).waitFor();
  await admin.getByLabel('Target URL',{exact:true}).fill('https://checkout.example.test/login-v2');
  await admin.getByRole('button',{name:'Save configuration version',exact:true}).click();
  await admin.getByText(/Version 2 · https:\/\/checkout.example.test\/login-v2/).waitFor();
  await admin.getByLabel('Invite email address',{exact:true}).fill('newmember@example.test');
  await admin.getByRole('button',{name:'Create invitation link',exact:true}).click();
  const link=await admin.locator('#invitation-link').inputValue();assert.match(link,/\/accept-invitation#[A-Za-z0-9_-]{43}$/);
  const recipient=await page();await recipient.goto(link);
  await recipient.getByRole('link',{name:'Sign in',exact:true}).waitFor();
  await login(recipient,'newmember');
  await recipient.getByRole('button',{name:'Accept invitation',exact:true}).click();
  await recipient.getByRole('heading',{name:'Applications and environments',exact:true}).waitFor();
  await recipient.getByLabel('Organization',{exact:true}).selectOption({label:'Northwind'});
  await recipient.getByRole('heading',{name:'No projects available',exact:true}).waitFor();
  await recipient.goto(link);
  await recipient.getByRole('button',{name:'Accept invitation',exact:true}).click();
  await recipient.getByRole('alert').filter({hasText:'Invitation could not be accepted'}).waitFor();
  console.log('Real Keycloak authorization-code login, application/environment versioning, invitation acceptance and replay rejection passed.');
}finally{for(const context of contexts)await context.close();await browser.close();}
