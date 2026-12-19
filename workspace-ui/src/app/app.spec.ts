import {TestBed} from '@angular/core/testing';
import {provideHttpClient} from '@angular/common/http';
import {HttpTestingController,provideHttpClientTesting} from '@angular/common/http/testing';
import {WorkspaceCatalog} from './workspace-catalog';
const session={userId:'alice',subject:'alice',csrfHeaderName:'X-CSRF-TOKEN',csrfToken:'test-token'};
describe('Workspace catalog access',()=>{
 let http:HttpTestingController;
 beforeEach(()=>{TestBed.configureTestingModule({providers:[provideHttpClient(),provideHttpClientTesting()]});http=TestBed.inject(HttpTestingController);});
 afterEach(()=>http.verify());
 it('marks an expired session without requesting tenant data',async()=>{const app=TestBed.inject(WorkspaceCatalog);const load=app.initialize();http.expectOne('/api/session').flush({},{status:401,statusText:'Unauthorized'});await load;expect(app.signInRequired()).toBe(true);expect(app.organizations()).toEqual([]);});
 it('ignores a slow response from the previously selected organization',async()=>{const app=TestBed.inject(WorkspaceCatalog);const first=app.selectOrganization('acme');const old=http.expectOne('/api/organizations/acme/projects');const second=app.selectOrganization('northwind');http.expectOne('/api/organizations/northwind/projects').flush([{id:'new',name:'New project'}]);await second;old.flush([{id:'old',name:'Old project'}]);await first;expect(app.organizationId()).toBe('northwind');expect(app.projects()).toEqual([{id:'new',name:'New project'}]);});
 it('distinguishes denied access from an empty workspace and clears stale child data',async()=>{const app=TestBed.inject(WorkspaceCatalog);app.environments.set([{id:'secret',name:'Old environment',classification:'STAGING'}]);const task=app.selectOrganization('restricted');http.expectOne('/api/organizations/restricted/projects').flush({},{status:404,statusText:'Not found'});await task;expect(app.environments()).toEqual([]);expect(app.error()).toContain('does not have access');});
 it('uses session CSRF for logout and clears workspace data',async()=>{const app=TestBed.inject(WorkspaceCatalog);app.session.set(session);app.organizations.set([{id:'acme',name:'Acme'}]);const task=app.logout();const request=http.expectOne('/logout');expect(request.request.headers.get('X-CSRF-TOKEN')).toBe('test-token');request.flush('',{status:204,statusText:'No content'});await task;expect(app.session()).toBeNull();expect(app.organizations()).toEqual([]);});
 it('treats logout CSRF failure as expiry only when a safe session check confirms it',async()=>{const app=TestBed.inject(WorkspaceCatalog);app.session.set(session);const task=app.logout();http.expectOne('/logout').flush({},{status:403,statusText:'Forbidden'});await new Promise(resolve=>setTimeout(resolve,0));http.expectOne('/api/session').flush({},{status:401,statusText:'Unauthorized'});await task;expect(app.session()).toBeNull();expect(app.signInRequired()).toBe(true);http.expectNone('/logout');});
});
