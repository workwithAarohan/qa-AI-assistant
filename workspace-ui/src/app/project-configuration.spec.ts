import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController,provideHttpClientTesting } from '@angular/common/http/testing';
import { ProjectConfiguration } from './project-configuration';
describe('Environment configuration',()=>{
  afterEach(()=>TestBed.inject(HttpTestingController).verify());
  function setup(){
    TestBed.configureTestingModule({imports:[ProjectConfiguration],providers:[provideHttpClient(),provideHttpClientTesting()]});
    const fixture=TestBed.createComponent(ProjectConfiguration);
    fixture.componentRef.setInput('organization','org');fixture.componentRef.setInput('project','project');fixture.componentRef.setInput('session',{csrfHeaderName:'X-CSRF-TOKEN',csrfToken:'csrf'});
    return {fixture,app:fixture.componentInstance,http:TestBed.inject(HttpTestingController)};
  }
  it('does not fetch configuration for a non administrator',async()=>{
    const {app,http}=setup();const task=app.ngOnInit();http.expectOne('/api/organizations/org/projects/project/administration').flush({canAdminister:false});await task;expect(app.allowed()).toBe(false);
  });
  it('sends exact revision and blocks retries after a configuration conflict',async()=>{
    const {app,http}=setup();app.applicationId.set('app');app.environmentId.set('env');
    app.settings.set({environment:{id:'env',name:'Production',classification:'PRODUCTION',revision:7},configuration:null,history:[],canConfigure:true});
    const task=app.save(new Event('submit'),'Production','PRODUCTION','https://example.test','https://example.test','','');
    const request=http.expectOne('/api/organizations/org/projects/project/applications/app/environments/env/settings');
    expect(request.request.body.revision).toBe(7);expect(request.request.headers.get('X-CSRF-TOKEN')).toBe('csrf');
    expect(request.request.body.configuration.secretReferences).toEqual([]);
    request.flush({}, {status:409,statusText:'Conflict'});await task;expect(app.conflict()).toBe(true);
    await app.save(new Event('submit'),'Overwrite','PRODUCTION','https://example.test','https://example.test','','');
  });
  it('does not submit a save without configuration permission',async()=>{
    const {app}=setup();app.applicationId.set('app');app.environmentId.set('env');
    app.settings.set({environment:{id:'env',name:'Production',classification:'PRODUCTION',revision:1},configuration:null,history:[],canConfigure:false});
    await app.save(new Event('submit'),'Denied','PRODUCTION','https://example.test','https://example.test','','');
  });
  it('opens environment creation on demand and cancels without saving',async()=>{
    const {fixture,app,http}=setup();fixture.detectChanges();
    http.expectOne('/api/organizations/org/projects/project/administration').flush({canAdminister:false});await fixture.whenStable();
    app.allowed.set(true);app.applications.set([{id:'app',name:'Checkout'}]);app.applicationId.set('app');
    fixture.detectChanges();
    const page=fixture.nativeElement as HTMLElement;
    expect(page.querySelector('#environment-name')).toBeNull();
    const create=Array.from(page.querySelectorAll('button')).find(button=>button.textContent?.includes('New environment'))!;
    create.click();fixture.detectChanges();
    expect(page.querySelector('#environment-name')).not.toBeNull();
    expect(page.querySelector<HTMLDetailsElement>('.editor-panel details')?.open).toBe(false);
    Array.from(page.querySelectorAll<HTMLButtonElement>('.editor-panel button')).find(button=>button.textContent?.trim()==='Cancel')!.click();
    fixture.detectChanges();expect(page.querySelector('#environment-name')).toBeNull();
  });
  it('keeps the existing classification fixed while editing an environment',async()=>{
    const {fixture,app,http}=setup();fixture.detectChanges();http.expectOne('/api/organizations/org/projects/project/administration').flush({canAdminister:false});await fixture.whenStable();
    app.allowed.set(true);app.applications.set([{id:'app',name:'Checkout'}]);app.applicationId.set('app');app.environmentId.set('env');
    app.settings.set({environment:{id:'env',name:'Live',classification:'PRODUCTION',revision:1},configuration:null,history:[],canConfigure:true});
    app.environmentEditor.set(true);fixture.detectChanges();
    const classification=fixture.nativeElement.querySelector('#environment-classification') as HTMLSelectElement;
    expect(classification.disabled).toBe(true);expect(classification.value).toBe('PRODUCTION');
  });

});
