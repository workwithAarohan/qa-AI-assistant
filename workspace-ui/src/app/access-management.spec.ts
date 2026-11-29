import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController,provideHttpClientTesting } from '@angular/common/http/testing';
import { AccessManagement } from './access-management';
describe('Team and project access',()=>{
  afterEach(()=>TestBed.inject(HttpTestingController).verify());
  function setup(){
    TestBed.configureTestingModule({imports:[AccessManagement],providers:[provideHttpClient(),provideHttpClientTesting()]});
    const fixture=TestBed.createComponent(AccessManagement);
    fixture.componentRef.setInput('organization','org');
    fixture.componentRef.setInput('session',{csrfHeaderName:'X-CSRF-TOKEN',csrfToken:'token'});
    return {app:fixture.componentInstance,http:TestBed.inject(HttpTestingController)};
  }
  it('scopes team grants and includes CSRF',async()=>{
    const {app,http}=setup();const task=app.grant(new Event('submit'),'project','team:qa','VIEWER');
    const request=http.expectOne('/api/organizations/org/access/project-roles');
    expect(request.request.headers.get('X-CSRF-TOKEN')).toBe('token');
    expect(request.request.body).toEqual({projectId:'project',userId:null,teamId:'qa',role:'VIEWER'});
    request.flush({changed:true});await Promise.resolve();
    http.expectOne('/api/organizations/org/access').flush({members:[],teams:[],projects:[],memberships:[],bindings:[]});
    await task;expect(app.notice()).toContain('saved');
  });
  it('clears cached assignments after permission revocation',async()=>{
    const {app,http}=setup();app.directory.set({members:[],teams:[],projects:[],memberships:[],bindings:[]});
    const task=app.revoke('binding');
    http.expectOne('/api/organizations/org/access/project-roles/binding').flush({}, {status:403,statusText:'Forbidden'});
    await task;expect(app.directory()).toBeNull();expect(app.error()).toContain('access changed');
  });
  it('distinguishes successful mutation from failed refresh',async()=>{
    const {app,http}=setup();const task=app.addMember(new Event('submit'),'team','person');
    http.expectOne('/api/organizations/org/access/teams/team/members/person').flush({changed:true});await Promise.resolve();
    http.expectOne('/api/organizations/org/access').flush({}, {status:503,statusText:'Unavailable'});
    await task;expect(app.notice()).toContain('saved');expect(app.error()).toContain('Change saved');
  });
});
