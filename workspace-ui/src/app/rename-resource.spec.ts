import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting,HttpTestingController } from '@angular/common/http/testing';
import { RenameResource } from './rename-resource';

describe('Versioned renaming',()=>{
  afterEach(()=>TestBed.inject(HttpTestingController).verify());
  function setup(){
    TestBed.configureTestingModule({imports:[RenameResource],providers:[provideHttpClient(),provideHttpClientTesting()]});
    const fixture=TestBed.createComponent(RenameResource);
    fixture.componentRef.setInput('resource',{id:'p',name:'Payments',revision:4});
    fixture.componentRef.setInput('endpoint','/api/organizations/acme/projects/p');
    fixture.componentRef.setInput('kind','Project');
    fixture.componentRef.setInput('session',{csrfHeaderName:'X-CSRF-TOKEN',csrfToken:'token'});
    return {app:fixture.componentInstance,http:TestBed.inject(HttpTestingController)};
  }
  it('blocks stale retries instead of overwriting newer state',async()=>{
    const {app,http}=setup();app.allowed.set(true);
    const save=app.save(new Event('submit'),'Renamed');
    const request=http.expectOne('/api/organizations/acme/projects/p');
    expect(request.request.body).toEqual({name:'Renamed',revision:4});
    expect(request.request.headers.get('X-CSRF-TOKEN')).toBe('token');
    request.flush({}, {status:409,statusText:'Conflict'});await save;
    expect(app.conflicted()).toBe(true);
    await app.save(new Event('submit'),'Overwrite');
    expect(app.error()).toContain('Reload');
  });
  it('removes rename authority when access is revoked',async()=>{
    const {app,http}=setup();app.allowed.set(true);
    const save=app.save(new Event('submit'),'Renamed');
    http.expectOne('/api/organizations/acme/projects/p').flush({}, {status:403,statusText:'Forbidden'});await save;
    expect(app.allowed()).toBe(false);
  });
  it('does not offer renaming to a viewer',async()=>{
    const {app,http}=setup();const load=app.ngOnInit();
    http.expectOne('/api/organizations/acme/projects/p/administration').flush({canAdminister:false});await load;
    await app.save(new Event('submit'),'Unauthorized');expect(app.allowed()).toBe(false);
  });
});
