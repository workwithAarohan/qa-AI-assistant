import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController,provideHttpClientTesting } from '@angular/common/http/testing';
import { InvitationAcceptance,PENDING_INVITATION } from './invitation-acceptance';
describe('Invitation acceptance',()=>{
  afterEach(()=>{TestBed.inject(HttpTestingController).verify();sessionStorage.removeItem(PENDING_INVITATION);history.replaceState(null,'','/');});
  function setup(fragment:string){
    history.replaceState(null,'','/accept-invitation#'+fragment);
    TestBed.configureTestingModule({imports:[InvitationAcceptance],providers:[provideHttpClient(),provideHttpClientTesting()]});
    return {app:TestBed.runInInjectionContext(()=>new InvitationAcceptance()),http:TestBed.inject(HttpTestingController)};
  }
  it('keeps the token out of requests and URL while redirecting to login',async()=>{
    const {app,http}=setup('a'.repeat(43));const load=app.ngOnInit();
    expect(location.hash).toBe('');expect(sessionStorage.getItem(PENDING_INVITATION)).toBe('a'.repeat(43));
    http.expectOne('/api/invitations/session').flush({}, {status:401,statusText:'Unauthorized'});await load;
    expect(app.signInRequired()).toBe(true);
  });
  it('accepts with CSRF and only the token, never a client-selected email',async()=>{
    const {app,http}=setup('a'.repeat(43));const load=app.ngOnInit();
    http.expectOne('/api/invitations/session').flush({email:'qa@example.test',csrfHeaderName:'X-CSRF-TOKEN',csrfToken:'csrf'});await load;
    const task=app.accept();const request=http.expectOne('/api/invitations/accept');
    expect(request.request.body).toEqual({token:'a'.repeat(43)});expect(request.request.headers.get('X-CSRF-TOKEN')).toBe('csrf');
    request.flush({}, {status:400,statusText:'Unavailable'});await task;
    expect(app.error()).toContain('could not be accepted');
  });
  it('rejects malformed fragments without a request',async()=>{
    const {app}=setup('%zz');await app.ngOnInit();expect(app.error()).toContain('invalid');
  });
  it('keeps the invitation and offers sign-in again when acceptance encounters an expired session',async()=>{
    const {app,http}=setup('a'.repeat(43));const load=app.ngOnInit();
    http.expectOne('/api/invitations/session').flush({email:'qa@example.test',csrfHeaderName:'X-CSRF-TOKEN',csrfToken:'csrf'});await load;
    const task=app.accept();http.expectOne('/api/invitations/accept').flush({}, {status:403,statusText:'Forbidden'});
    await new Promise(resolve=>setTimeout(resolve,0));
    http.expectOne('/api/invitations/session').flush({}, {status:401,statusText:'Unauthorized'});await task;
    expect(app.signInRequired()).toBe(true);expect(app.email()).toBe('');
    expect(sessionStorage.getItem(PENDING_INVITATION)).toBe('a'.repeat(43));
    http.expectNone('/api/invitations/accept');
  });
});
