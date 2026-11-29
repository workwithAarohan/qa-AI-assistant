import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Administration } from './administration';

describe('Organization administration', () => {
  afterEach(() => TestBed.inject(HttpTestingController).verify());
  function setup() {
    TestBed.configureTestingModule({imports:[Administration],providers:[provideHttpClient(),provideHttpClientTesting()]});
    const fixture=TestBed.createComponent(Administration);
    fixture.componentRef.setInput('organization','acme');
    fixture.componentRef.setInput('session',{csrfHeaderName:'X-CSRF-TOKEN',csrfToken:'token'});
    return {app:fixture.componentInstance,http:TestBed.inject(HttpTestingController)};
  }
  it('does not fetch audit evidence for a non administrator',async () => {
    const {app,http}=setup(); const load=app.ngOnInit();
    http.expectOne('/api/organizations/acme/administration').flush({canAdminister:false});
    await load;
    expect(app.allowed()).toBe(false);
    expect(app.error()).toContain('administrator');
  });
  it('submits CSRF and preserves successful creation when history refresh fails',async () => {
    const {app,http}=setup();
    const create=app.create(new Event('submit'),'Payments');
    const request=http.expectOne('/api/organizations/acme/projects');
    expect(request.request.headers.get('X-CSRF-TOKEN')).toBe('token');
    request.flush({id:'project',name:'Payments'});
    await Promise.resolve();
    http.expectOne('/api/organizations/acme/audit-events').flush({}, {status:500,statusText:'Error'});
    await create;
    expect(app.notice()).toContain('created');
    expect(app.error()).toContain('history');
  });
});
