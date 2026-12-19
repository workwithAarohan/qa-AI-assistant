import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const {chromium}=await import(process.env.AEGIS_PLAYWRIGHT_PATH||'playwright');
const demo={applicationId:'app'};
const base=process.env.AEGIS_WORKSPACE_URL||'http://localhost:4300';
const browser=await chromium.launch({headless:true,executablePath:process.env.AEGIS_CHROMIUM_PATH});
const page=await browser.newPage({viewport:{width:1440,height:1000}});
try {
 await page.route('**/workspace/**',async r=>r.fulfill({contentType:'text/html',body:await readFile('/private/tmp/aegis-ui-redesign/workspace-ui/dist/aegis-workspace/browser/index.html','utf8')}));
 await page.route('**/api/**',r=>{
   const path=new URL(r.request().url()).pathname;
   let json=[];
   if(path==='/api/session')json={userId:'author',subject:'fixture',csrfHeaderName:'X-CSRF-TOKEN',csrfToken:'fixture'};
   else if(path==='/api/organizations')json=[{id:'00000000-0000-0000-0000-000000000011',name:'Acme'}];
   else if(path.endsWith('/projects'))json=[{id:'00000000-0000-0000-0000-000000000021',name:'Payments'}];
   else if(path.endsWith('/applications'))json=[{id:'app',name:'Checkout Simulator'}];
   else if(path.endsWith('/capabilities'))json={canAuthor:true,canReview:true};
   else if(path.endsWith('/administration'))json={canAdminister:true};
   return r.fulfill({json});
 });
 // Fixtures are intercepted in the browser; no application data is written.
 await page.goto(`${base}/workspace/00000000-0000-0000-0000-000000000011/00000000-0000-0000-0000-000000000021/${demo.applicationId}/knowledge`);
 await page.getByRole('button',{name:'+ Add document',exact:true}).click();
 const modal=page.getByRole('dialog');await modal.waitFor();
 const background=await modal.evaluate(el=>getComputedStyle(el).backgroundColor);assert.notEqual(background,'rgba(0, 0, 0, 0)');
 await page.screenshot({path:'/tmp/aegis-knowledge-dark.png'});
 await modal.getByRole('button',{name:'Cancel',exact:true}).press('Escape');await modal.waitFor({state:'hidden'});
 await page.getByLabel('Appearance',{exact:true}).selectOption('light');
 await page.getByRole('button',{name:'+ Add document',exact:true}).click();await modal.waitFor();await page.screenshot({path:'/tmp/aegis-knowledge-light.png'});
 await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await page.screenshot({path:'/tmp/aegis-knowledge-mobile.png'});
 console.log('PASS Knowledge modal: opaque surface, Escape, light/dark render, mobile overflow. Browser fixtures only.');
}finally{await browser.close();}
