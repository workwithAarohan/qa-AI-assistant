// Explicit local-only sample data. Uses normal authorization, CSRF, and review APIs.
// Run after the workspace starts; AEGIS_DEV_SSO_PASSWORD must be set locally.
import assert from 'node:assert/strict';
const {chromium}=await import(process.env.AEGIS_PLAYWRIGHT_PATH || 'playwright');
const password=process.env.AEGIS_DEV_SSO_PASSWORD;
if(!password)throw Error('Set AEGIS_DEV_SSO_PASSWORD from infra/keycloak/.env');
const base='http://localhost:4200';
const org='00000000-0000-0000-0000-000000000011',project='00000000-0000-0000-0000-000000000021',app='00000000-0000-0000-0000-000000000041';
const root=`/api/organizations/${org}/projects/${project}/applications/${app}/library`;
const browser=await chromium.launch({headless:true,...(process.env.AEGIS_CHROMIUM_PATH?{executablePath:process.env.AEGIS_CHROMIUM_PATH}:{})});
async function login(name){const context=await browser.newContext();const page=await context.newPage();await page.goto(base+'/oauth2/authorization/aegis');await page.locator('#username').fill(name);await page.locator('#password').fill(password);await page.locator('#kc-login').click();await page.getByRole('heading',{name:'Applications and environments',exact:true}).waitFor();return page;}
async function get(page,path){const r=await page.request.get(base+path);assert.equal(r.ok(),true,`GET ${path}: ${r.status()}`);return r.json();}
async function post(page,path,data){const session=await get(page,'/api/session');const r=await page.request.post(base+path,{data,headers:{[session.csrfHeaderName]:session.csrfToken}});assert.equal(r.ok(),true,`POST ${path}: ${r.status()} ${await r.text()}`);return r.json();}
const samples=[
 {key:'successful-payment',title:'[Sample] Successful card payment',feature:'Card payments',objective:'A valid payment creates a confirmation without duplicate charges.',preconditions:['Use a sandbox payment provider and its approved test card.','The cart contains one available product.'],expected:'#payment-status displays "Payment successful"',selector:'#payment-status',text:'Payment successful',path:'/checkout',action:'#pay-now',state:'APPROVED'},
 {key:'declined-payment',title:'[Sample] Declined card preserves the cart',feature:'Card payments',objective:'A declined payment explains the failure and lets the customer retry.',preconditions:['Use a sandbox card configured to decline.','The cart contains one available product.'],expected:'#payment-error displays "Payment declined"',selector:'#payment-error',text:'Payment declined',path:'/checkout',action:'#pay-now',state:'AWAITING_REVIEW'},
 {key:'empty-cart',title:'[Sample] Empty cart blocks checkout',feature:'Shopping cart',objective:'Customers see an empty-cart message before attempting checkout.',preconditions:['The customer has no items in their cart.'],expected:'#cart-empty displays "Your cart is empty"',selector:'#cart-empty',text:'Your cart is empty',path:'/cart',state:'CHANGES_REQUESTED'},
 {key:'receipt',title:'[Sample] Payment receipt shows order confirmation',feature:'Receipts',objective:'A completed payment produces a receipt linked to the order.',preconditions:['A sandbox order has a successful payment.'],expected:'#receipt-status displays "Order confirmed"',state:'PUBLISHED'},
 {key:'duplicate-submit',title:'[Sample] Repeated submit creates one payment',feature:'Card payments',objective:'Repeated clicks while a payment is pending do not create duplicate charges.',preconditions:['The sandbox provider can delay a response.'],expected:'Exactly one payment is recorded for the order.',state:'SUBMITTED'},
 {key:'expired-card',title:'[Sample] Expired card shows validation feedback',feature:'Card validation',objective:'An expired card produces clear feedback before a payment is sent.',preconditions:['Use expired sandbox card details.'],expected:'#expiry-error displays "Card has expired"',state:'PRIVATE'}
];
try{
 const alice=await login('alice'),bob=await login('bob');
 for(const item of samples){
  const source=`sample://aegis-checkout/v1/${item.key}`;
  const existing=(await get(alice,root+'/drafts')).find(d=>d.definition.sourceReference===source);
  // Existing sample records may have been changed by a user; never overwrite or re-review them.
  if(existing){console.log(`${item.title}: already present, preserved`);continue;}
  const definition={featureName:item.feature,title:item.title,objective:item.objective+' Sample scenario: selectors are illustrative and have not been verified against a running application.',preconditions:item.preconditions,expectedResults:[item.expected],dependencies:[],priority:'high',sourceReference:source};
  let draft=await post(alice,root+'/drafts',{definition});
  if(item.state==='PRIVATE'){console.log(`${item.title}: private draft`);continue;}
  draft=await post(alice,root+`/drafts/${draft.id}/submit`,{revision:draft.revision});
  if(item.state==='SUBMITTED'){console.log(`${item.title}: definition awaiting review`);continue;}
  const published=await post(bob,root+`/drafts/${draft.id}/review`,{revision:draft.revision,definitionHash:draft.definitionHash,decision:'PUBLISHED',note:'Sample data setup: illustrative requirement reviewed for workflow demonstration; no application verification performed.'});
  if(item.state!=='PUBLISHED'){
   const steps=[{action:'navigate',selector:'',value:item.path,secretReference:'',expectedResult:null}];
   if(item.action)steps.push({action:'click',selector:item.action,value:'',secretReference:'',expectedResult:null});
   steps.push({action:'assertText',selector:item.selector,value:item.text,secretReference:'',expectedResult:1});
   const path=root+`/cases/${published.caseId}/plans`;
   const plan=await post(alice,path,{definitionVersion:published.version,definitionHash:draft.definitionHash,steps});
   if(item.state!=='AWAITING_REVIEW')await post(bob,path+`/${plan.id}/review`,{planHash:plan.planHash,decision:item.state,note:item.state==='APPROVED'?'Sample workflow approval only. Illustrative selectors require verification against the target application before execution.':'Sample review: add a check that checkout is disabled as well as the empty-cart message.'});
  }
  console.log(`${item.title}: ${item.state}`);
 }
 const library=await get(bob,root);const count=library.filter(x=>x.definition.sourceReference?.startsWith('sample://aegis-checkout/v1/')).length;
 assert.equal(count,4);console.log('Verified 4 published sample definitions; additional submitted and private drafts are available to their permitted users.');
}finally{await browser.close();}
