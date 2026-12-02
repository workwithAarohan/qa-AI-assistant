import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareLegacyLibrary } from '../../shared/library-migration.js';
const sourceDigest='a'.repeat(64);
function fixture(){return {features:[{id:'login',name:'Login',appId:'testapp'}],testCases:[{id:'login__valid',appId:'testapp',featureId:'login',title:'Successful login',objective:'Verify login result',expectedResults:['Welcome'],preconditions:[],dependencies:[],status:'verified',stepReadiness:'ready',version:6,definitionHash:'old-hash',steps:[{action:'click'}]}]};}
test('reviewed import preserves provenance and never imports verification or cached steps',()=>{
 const input=fixture();const original=JSON.stringify(input);const result=prepareLegacyLibrary(input,{sourceAppId:'testapp',sourceDigest});
 assert.equal(result.summary.importable,1);assert.equal(result.cases[0].previousState.status,'verified');
 assert.equal(result.cases[0].definition.status,undefined);assert.equal(result.cases[0].definition.steps,undefined);
 assert.match(result.cases[0].definition.sourceReference,/sha256=aaaaaaaa/);assert.equal(JSON.stringify(input),original);
});
test('dependencies remain explicit and malformed source relationships block import',()=>{
 const input=fixture();input.testCases.push({...input.testCases[0],id:'login__other',dependencies:['login__valid']});
 let result=prepareLegacyLibrary(input,{sourceAppId:'testapp',sourceDigest});
 assert.deepEqual(result.cases[1].unresolvedDependencies,['login__valid']);assert.deepEqual(result.cases[1].definition.dependencies,[]);
 input.testCases[0].dependencies=['login__other'];result=prepareLegacyLibrary(input,{sourceAppId:'testapp',sourceDigest});assert.equal(result.summary.blocked,2);
});
test('empty expected results, duplicate IDs and foreign application records cannot silently import',()=>{
 const input=fixture();input.testCases.push({...input.testCases[0],expectedResults:[],appId:'other'});
 const result=prepareLegacyLibrary(input,{sourceAppId:'testapp',sourceDigest});assert.equal(result.summary.blocked,2);
 assert.ok(result.cases[1].issues.some(issue=>issue.includes('expected results')));
});
