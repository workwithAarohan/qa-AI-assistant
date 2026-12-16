import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const {chromium}=await import(process.env.AEGIS_PLAYWRIGHT_PATH || 'playwright');
const base=process.env.AEGIS_WORKSPACE_URL || 'http://localhost:4200';
assert.ok(['localhost','127.0.0.1'].includes(new URL(base).hostname),'Demo seeding requires a local development workspace');
assert.ok(process.env.AEGIS_DEV_SSO_PASSWORD,'Load the local development SSO environment first');
const demo=JSON.parse(await readFile('control-plane/.local-run/demo-execution.json','utf8'));
const path=`/api/organizations/00000000-0000-0000-0000-000000000011/projects/00000000-0000-0000-0000-000000000021/applications/${demo.applicationId}/design-chat/sessions`;
const browser=await chromium.launch({headless:true,...(process.env.AEGIS_CHROMIUM_PATH?{executablePath:process.env.AEGIS_CHROMIUM_PATH}:{})});
try{for(const username of ['bob','alice']){
 const context=await browser.newContext();const page=await context.newPage();await page.goto(base+'/oauth2/authorization/aegis');await page.locator('#username').fill(username);await page.locator('#password').fill(process.env.AEGIS_DEV_SSO_PASSWORD);await page.locator('#kc-login').click();await page.getByRole('button',{name:'Sign out',exact:true}).waitFor();
 const response=await page.evaluate(async path=>{const session=await fetch('/api/session').then(r=>r.json());const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json',[session.csrfHeaderName]:session.csrfToken},body:JSON.stringify({title:'Checkout coverage · sample',example:true})});return {status:response.status,body:await response.json()};},path);
 assert.equal(response.status,200);assert.equal(response.body.provider,'demo');assert.ok(response.body.proposals.length>=3);console.log(`Ready: ${username} has a private checkout conversation with sample proposals.`);await context.close();
}}finally{await browser.close();}
