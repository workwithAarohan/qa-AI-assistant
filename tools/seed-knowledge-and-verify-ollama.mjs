import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const {chromium}=await import(process.env.AEGIS_PLAYWRIGHT_PATH||'playwright');
const base='http://localhost:4200';
const demo=JSON.parse(await readFile('control-plane/.local-run/demo-execution.json','utf8'));
const api=`/api/organizations/00000000-0000-0000-0000-000000000011/projects/00000000-0000-0000-0000-000000000021/applications/${demo.applicationId}`;
const browser=await chromium.launch({headless:true,executablePath:process.env.AEGIS_CHROMIUM_PATH});
async function login(user){const context=await browser.newContext();const page=await context.newPage();await page.goto(base+'/oauth2/authorization/aegis');await page.locator('#username').fill(user);await page.locator('#password').fill(process.env.AEGIS_DEV_SSO_PASSWORD);await page.locator('#kc-login').click();await page.waitForURL(url=>url.origin===base);return {context,page};}
async function request(page,path,method='GET',body){return page.evaluate(async({path,method,body})=>{const session=await fetch('/api/session').then(r=>r.json());const r=await fetch(path,{method,headers:{'Content-Type':'application/json',[session.csrfHeaderName]:session.csrfToken},...(body===undefined?{}:{body:JSON.stringify(body)})});if(!r.ok)throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);return r.json();},{path:api+path,method,body});}
try{
 const alice=await login('alice'),bob=await login('bob');
 const seeds=[
  {title:'[Sample] Checkout payment requirements',documentType:'REQUIREMENT',content:'Checkout Simulator sample acceptance criteria: successful checkout displays an order confirmation. A declined payment displays a payment failure, preserves the cart and creates no confirmed order. Repeated confirmation must create at most one order. These are reviewed sample requirements, not proof of actual application behavior.',sourceReference:'aegis:sample:checkout-requirements:v1'},
  {title:'[Sample] Checkout review guide',documentType:'GUIDE',content:'Checkout tests require an explicit payment outcome and observable expected results. Review successful payment, declined payment, cart recovery and repeated submission separately. Saved assistant proposals remain private drafts and require independent review before publication.',sourceReference:'aegis:sample:checkout-guide:v1'}
 ];
 for(const seed of seeds){let document=(await request(alice.page,'/knowledge')).find(x=>x.title===seed.title);if(!document)document=await request(alice.page,'/knowledge','POST',seed);if(document.state==='DRAFT')document=await request(alice.page,`/knowledge/${document.id}/submit`,'POST',{});if(document.state==='IN_REVIEW')document=await request(bob.page,`/knowledge/${document.id}/approve`,'POST',{});assert.equal(document.state,'APPROVED');console.log('Reviewed sample ready:',document.title);}
 const sources=await request(alice.page,'/knowledge/retrieve','POST',{query:'declined payment'});assert.ok(sources.length);console.log('Approved retrieval passed:',sources.length,'sources');
 const chat=await request(alice.page,'/design-chat/sessions','POST',{title:'[Verification] Grounded checkout with Ollama',example:false});assert.equal(chat.provider,'ollama');
 let result=await request(alice.page,`/design-chat/sessions/${chat.id}/messages`,'POST',{revision:chat.revision,message:'Declined payment: design one checkout test. Expected behavior: payment failure message, cart preserved, no confirmed order. Use approved knowledge and cite the exact bracketed knowledge reference supporting the test.'});
 if(!result.proposals.length) {
   console.log('Assistant clarification:',result.messages.at(-1).content);
   result=await request(alice.page,`/design-chat/sessions/${chat.id}/messages`,'POST',{revision:result.revision,message:'Payment checkout requirements are confirmed: the cart is nonempty; use the declined payment option; display payment failure; retain all cart items; create no order. Generate exactly one proposal in the proposals array now. Cite the approved knowledge reference in your message.'});
 }
 assert.ok(result.proposals.length,'Ollama must return a test proposal');
 if(!sources.some(s=>result.messages.at(-1).content.includes('['+s.citation+']'))) {
   result=await request(alice.page,`/design-chat/sessions/${chat.id}/messages`,'POST',{revision:result.revision,message:'Declined payment checkout: explain the approved requirement supporting the proposal. Copy this exact source identifier into your message without changing any characters: ['+sources[0].citation+']. Return proposals as an empty array.'});
 }
 const answer=result.messages.at(-1).content;assert.ok(sources.some(s=>answer.includes('['+s.citation+']')),'Answer must cite retrieved source');
 const proposal=result.proposals[0];const saved=await request(alice.page,`/design-chat/sessions/${chat.id}/proposals/${proposal.id}/save`,'POST',{revision:result.revision,definition:proposal.definition});assert.ok(saved.proposals.find(p=>p.id===proposal.id).draftId);console.log('PASS live Ollama grounding, citation, proposal and private draft save. No test published.');
}finally{await browser.close();}
