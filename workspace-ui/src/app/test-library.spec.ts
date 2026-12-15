import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController,provideHttpClientTesting } from '@angular/common/http/testing';
import { TestLibrary,Draft } from './test-library';
import { prepareLegacyLibrary } from '../../../shared/library-migration.js';
const base='/api/organizations/org/projects/project/applications/app/library';
const draft:Draft={id:'draft',authorId:'author',revision:7,submitted:true,targetCaseId:null,baseVersion:0,publishedCaseId:null,publishedVersion:null,definition:{featureName:'Login',title:'Valid login',objective:'Verify login',preconditions:[],expectedResults:['Welcome'],dependencies:[],priority:'high',sourceReference:null},definitionHash:'exact-hash',unresolvedDependencies:[]};
describe('Versioned Test Library',()=>{
  afterEach(()=>TestBed.inject(HttpTestingController).verify());
  function setup(){
    TestBed.configureTestingModule({imports:[TestLibrary],providers:[provideHttpClient(),provideHttpClientTesting()]});
    const fixture=TestBed.createComponent(TestLibrary);fixture.componentRef.setInput('organization','org');fixture.componentRef.setInput('project','project');fixture.componentRef.setInput('application','app');fixture.componentRef.setInput('session',{userId:'reviewer',csrfHeaderName:'X-CSRF-TOKEN',csrfToken:'csrf'});
    return {fixture,app:fixture.componentInstance,http:TestBed.inject(HttpTestingController)};
  }
  it('binds review to the displayed revision and hash and blocks stale retries',async()=>{
    const {app,http}=setup();const task=app.review(new Event('submit'),draft,'PUBLISHED','Expected behavior reviewed');
    const request=http.expectOne(base+'/drafts/draft/review');expect(request.request.headers.get('X-CSRF-TOKEN')).toBe('csrf');
    expect(request.request.body).toEqual({revision:7,definitionHash:'exact-hash',decision:'PUBLISHED',note:'Expected behavior reviewed'});
    request.flush({}, {status:409,statusText:'Conflict'});await task;
    expect(app.conflict()).toBe(true);await app.review(new Event('submit'),draft,'PUBLISHED','Retry');
  });
  it('clears private state and edit controls when access is revoked',async()=>{
    const {app,http}=setup();app.drafts.set([draft]);app.editor.set({draft,definition:draft.definition,targetCaseId:null,baseVersion:0});
    const task=app.submit(draft);http.expectOne(base+'/drafts/draft/submit').flush({}, {status:403,statusText:'Forbidden'});await task;
    expect(app.drafts()).toEqual([]);expect(app.editor()).toBeNull();expect(app.capabilities().canAuthor).toBe(false);
  });
  it('prepares private import drafts without claiming execution verification',async()=>{
    const {app,http}=setup();
    app.importPreview.set(prepareLegacyLibrary({features:[{id:'login',name:'Login'}],testCases:[{id:'case',featureId:'login',title:'Imported case',objective:'Verify behavior',expectedResults:['Expected outcome'],status:'verified',stepReadiness:'ready'}]},{sourceAppId:'testapp',sourceDigest:'a'.repeat(64)}));
    app.selectedImports.set(new Set([0]));const task=app.importSelected();const request=http.expectOne(base+'/drafts');
    expect(request.request.body.definition.status).toBeUndefined();expect(request.request.body.definition.steps).toBeUndefined();
    expect(request.request.body.definition.sourceReference).toContain('legacy://testapp/case');
    request.flush({...draft,submitted:false});await Promise.resolve();
    http.expectOne(base).flush([]);http.expectOne(base+'/drafts').flush([draft]);http.expectOne(base+'/reviews').flush([]);http.expectOne(base+'/capabilities').flush({canAuthor:true,canReview:false});await task;
    expect(app.notice()).toContain('Nothing was published');expect(app.library()).toEqual([]);
  });
  it('searches published tests and opens details without exposing an editor',async()=>{
    const {fixture,app,http}=setup();fixture.detectChanges();
    const published={caseId:'case',version:1,definition:draft.definition,definitionHash:'hash',authorId:'author',reviewerId:'reviewer',status:'draft',stepReadiness:'prepared',createdAt:'today'};
    http.expectOne(base).flush([published]);http.expectOne(base+'/drafts').flush([]);http.expectOne(base+'/reviews').flush([]);http.expectOne(base+'/capabilities').flush({canAuthor:true,canReview:true});await new Promise(resolve=>setTimeout(resolve,0));await fixture.whenStable();fixture.detectChanges();
    const page=fixture.nativeElement as HTMLElement;expect(page.querySelector('#case-title')).toBeNull();
    const search=page.querySelector('input[type=search]') as HTMLInputElement;search.value='missing';search.dispatchEvent(new Event('input'));fixture.detectChanges();expect(page.textContent).toContain('No matching tests');
    search.value='Valid login';search.dispatchEvent(new Event('input'));fixture.detectChanges();(page.querySelector('.test-title') as HTMLButtonElement).click();fixture.detectChanges();expect(page.querySelector('[aria-label="Selected test details"]')).not.toBeNull();expect(page.querySelector('#case-title')).toBeNull();
    app.readiness.set('needs_preparation');expect(app.filteredLibrary()).toEqual([]);
  });

});
