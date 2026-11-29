import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController,provideHttpClientTesting } from '@angular/common/http/testing';
import { MembershipManagement } from './membership-management';
describe('Invitations and ownership',()=>{
  afterEach(()=>TestBed.inject(HttpTestingController).verify());
  function setup(){
    TestBed.configureTestingModule({imports:[MembershipManagement],providers:[provideHttpClient(),provideHttpClientTesting()]});
    const fixture=TestBed.createComponent(MembershipManagement);
    fixture.componentRef.setInput('organization','org');fixture.componentRef.setInput('session',{csrfHeaderName:'X-CSRF-TOKEN',csrfToken:'token'});
    return {app:fixture.componentInstance,http:TestBed.inject(HttpTestingController)};
  }
  it('shows a newly created invitation token only in the one-time link',async()=>{
    const {app,http}=setup();const task=app.invite(new Event('submit'),'qa@example.test');
    const request=http.expectOne('/api/organizations/org/invitations');
    expect(request.request.headers.get('X-CSRF-TOKEN')).toBe('token');
    request.flush({id:'invitation',token:'a'.repeat(43)});await Promise.resolve();
    http.expectOne('/api/organizations/org/membership-management').flush({members:[],invitations:[],canManageRoles:true});
    await task;expect(app.inviteLink()).toContain('/accept-invitation#'+'a'.repeat(43));
  });
  it('sends the expected role and surfaces last-owner conflicts',async()=>{
    const {app,http}=setup();const task=app.role(new Event('submit'),'member','OWNER','MEMBER');
    const request=http.expectOne('/api/organizations/org/members/member/role');
    expect(request.request.body).toEqual({expectedRole:'OWNER',role:'MEMBER'});
    request.flush({}, {status:409,statusText:'Conflict'});await task;
    expect(app.error()).toContain('last owner');
  });
});
