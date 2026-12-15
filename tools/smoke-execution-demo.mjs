import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const {chromium}=await import(process.env.AEGIS_PLAYWRIGHT_PATH || 'playwright');
const demo=JSON.parse(await readFile('control-plane/.local-run/demo-execution.json','utf8'));
const base='http://localhost:4200';
const browser=await chromium.launch({headless:true,...(process.env.AEGIS_CHROMIUM_PATH?{executablePath:process.env.AEGIS_CHROMIUM_PATH}:{})});
try{
 const page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(45000);const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.goto(base+'/oauth2/authorization/aegis');await page.locator('#username').fill('bob');await page.locator('#password').fill(process.env.AEGIS_DEV_SSO_PASSWORD);await page.locator('#kc-login').click();await page.locator('h1').filter({hasText:'Test Library'}).waitFor();
 await page.getByLabel('Organization',{exact:true}).selectOption({label:'Acme'});await page.getByLabel('Project',{exact:true}).selectOption({label:'Payments'});await page.getByLabel('Application',{exact:true}).selectOption({label:demo.applicationName});
 await page.getByRole('button',{name:'Sandbox card payment displays confirmation',exact:true}).click();await page.getByRole('button',{name:'Preparation & plans',exact:true}).click();await page.getByRole('button',{name:'Run & history',exact:true}).click();
 const panel=page.getByRole('region',{name:'Execution runs'});
 await panel.getByLabel('Execution environment',{exact:true}).selectOption({label:'Healthy checkout'});await panel.getByRole('button',{name:'Queue run',exact:true}).click();await panel.locator('article strong').filter({hasText:/^PASSED$/}).first().waitFor();
 await panel.getByLabel('Execution environment',{exact:true}).selectOption({label:'Seeded regression'});await panel.getByRole('button',{name:'Queue run',exact:true}).click();await panel.locator('article strong').filter({hasText:/^FAILED$/}).first().waitFor();
 const path=`/api/organizations/00000000-0000-0000-0000-000000000011/projects/00000000-0000-0000-0000-000000000021/applications/${demo.applicationId}/runs`;
 const response=await page.request.get(base+path);assert.equal(response.ok(),true);const runs=await response.json();assert.ok(runs.some(run=>run.status==='PASSED'));assert.ok(runs.some(run=>run.status==='FAILED'));for(const run of runs.filter(run=>['PASSED','FAILED'].includes(run.status))){assert.equal(run.planId,demo.planId);assert.equal(run.configurationVersion,1);assert.equal(JSON.parse(run.result).steps.length,3);}
 await panel.locator('details').first().locator('summary').click();await panel.screenshot({path:process.env.AEGIS_EXECUTION_SCREENSHOT || '/tmp/aegis-execution-runs.png'});assert.deepEqual(errors,[]);
 console.log('Verified through the UI: healthy environment PASSED, seeded regression FAILED; exact versions and all three step outcomes persisted.');
}finally{await browser.close();}
