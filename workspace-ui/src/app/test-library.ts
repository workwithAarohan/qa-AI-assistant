import { TestPreparation } from './test-preparation';
import { Component, DestroyRef, inject, input, signal, OnInit } from '@angular/core';
import { HttpClient,HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom,Observable } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Session } from './catalog-api';
import { prepareLegacyLibrary,ImportPreview } from '../../../shared/library-migration.js';
export interface Definition {featureName:string;title:string;objective:string;preconditions:string[];expectedResults:string[];dependencies:string[];priority:string;sourceReference:string|null;}
export interface Draft {id:string;authorId:string;revision:number;submitted:boolean;targetCaseId:string|null;baseVersion:number;publishedCaseId:string|null;publishedVersion:number|null;definition:Definition;definitionHash:string;unresolvedDependencies:string[];}
interface Published {caseId:string;version:number;definition:Definition;definitionHash:string;authorId:string;reviewerId:string;status:string;stepReadiness:string;createdAt:string;}
interface Review {id:string;draftId:string;revision:number;decision:string;note:string;definitionHash:string;createdAt:string;}
interface Editor {draft:Draft|null;definition:Definition;targetCaseId:string|null;baseVersion:number;}
@Component({
  selector:'app-test-library',imports:[TestPreparation],
  template:`
  <section aria-labelledby="test-library-title">
    <h2 id="test-library-title">Test Library</h2><p>Reviewed definitions are shared here. Execution verification and browser-step preparation remain separate.</p>
    @if(error()){<p role="alert">{{error()}}</p>}@if(notice()){<p role="status">{{notice()}}</p>}
    <button type="button" (click)="refresh()" [disabled]="busy()">Reload library</button>
    @if(capabilities().canAuthor){<button type="button" (click)="newDraft()" [disabled]="busy()">New private draft</button>}
    <div class="cases">@for(item of library();track item.caseId){<article>
      <h3>{{item.definition.title}}</h3><p>{{item.definition.featureName}} · Version {{item.version}} · {{item.definition.priority}}</p><p>{{item.definition.objective}}</p>
      <strong>Expected results</strong><ul>@for(result of item.definition.expectedResults;track $index){<li>{{result}}</li>}</ul>
      <details><summary>Preconditions and required tests</summary><ul>@for(condition of item.definition.preconditions;track $index){<li>{{condition}}</li>} @empty {<li>No preconditions recorded.</li>}</ul><ul>@for(dependency of item.definition.dependencies;track dependency){<li>{{dependencyName(dependency)}}</li>} @empty {<li>No required tests.</li>}</ul></details>
      <p>Definition reviewed · Execution not verified · {{item.stepReadiness==='prepared'?'Prepared':'Needs preparation'}}</p>
      @if(capabilities().canAuthor){<button type="button" [disabled]="busy()" (click)="amend(item)">Propose new version</button>}
      <button type="button" [disabled]="busy()" (click)="history(item.caseId)">Version history</button>
      <button type="button" [disabled]="busy()" [attr.aria-expanded]="preparingCaseId()===item.caseId" (click)="preparingCaseId.set(preparingCaseId()===item.caseId?null:item.caseId)">Preparation & plans</button>
      @if(preparingCaseId()===item.caseId){<app-test-preparation [organization]="organization()" [project]="project()" [application]="application()" [session]="session()" [testCase]="item" [canAuthor]="capabilities().canAuthor" [canReview]="capabilities().canReview" (changed)="refreshReadiness()" />}
    </article>} @empty {<p>No shared definitions in this application.</p>}</div>
    @if(versions().length){<h3>Immutable version history</h3><ul>@for(item of versions();track item.version){<li>Version {{item.version}} · {{item.definition.title}} · {{item.createdAt}} · {{item.definitionHash}}<details><summary>Inspect this version</summary><p>{{item.definition.featureName}} · {{item.definition.priority}}</p><p>{{item.definition.objective}}</p><strong>Preconditions</strong><ul>@for(condition of item.definition.preconditions;track $index){<li>{{condition}}</li>}</ul><strong>Expected results</strong><ul>@for(result of item.definition.expectedResults;track $index){<li>{{result}}</li>}</ul><strong>Required tests</strong><ul>@for(dependency of item.definition.dependencies;track dependency){<li>{{dependencyName(dependency)}} · {{dependency}}</li>}</ul>@if(item.definition.sourceReference){<p>Source: {{item.definition.sourceReference}}</p>}</details></li>}</ul>}
    @if(editor();as current){
      <h3>{{current.draft?'Edit private draft':'New private draft'}}</h3>
      <form (submit)="save($event,feature.value,title.value,objective.value,preconditions.value,expected.value,dependencies,priority.value)">
        <label for="case-feature">Feature name</label><input id="case-feature" #feature required maxlength="120" [value]="current.definition.featureName" [disabled]="busy()">
        <label for="case-title">Test title</label><input id="case-title" #title required maxlength="200" [value]="current.definition.title" [disabled]="busy()">
        <label for="case-objective">Test objective</label><textarea id="case-objective" #objective required maxlength="4000" [value]="current.definition.objective" [disabled]="busy()"></textarea>
        <label for="case-preconditions">Preconditions, one per line</label><textarea id="case-preconditions" #preconditions [value]="current.definition.preconditions.join('\n')" [disabled]="busy()"></textarea>
        <label for="case-expected">Expected results, one per line</label><textarea id="case-expected" #expected required [value]="current.definition.expectedResults.join('\n')" [disabled]="busy()"></textarea>
        <label for="case-dependencies">Required tests</label><select id="case-dependencies" #dependencies multiple [disabled]="busy()">@for(item of library();track item.caseId){<option [value]="item.caseId" [selected]="current.definition.dependencies.includes(item.caseId)">{{item.definition.title}}</option>}</select>
        <label for="case-priority">Priority</label><select id="case-priority" #priority [disabled]="busy()">@for(item of priorities;track item){<option [value]="item" [selected]="item===current.definition.priority">{{item}}</option>}</select>
        @if(current.definition.sourceReference){<p>Source provenance: {{current.definition.sourceReference}}</p>}
        <button type="submit" [disabled]="busy() || conflict() || !capabilities().canAuthor">Save private draft</button>
      </form>
    }
    <h3>Private drafts and submitted reviews</h3><p>Only authors see unsubmitted drafts. Reviewers see submitted snapshots, and authors cannot approve their own definitions.</p>
    @for(draft of drafts();track draft.id){<article>
      <h4>{{draft.definition.title}}</h4><p>Revision {{draft.revision}} · {{draft.publishedVersion?'Published':draft.submitted?'Awaiting review':'Private draft'}}</p><p>{{draft.definition.objective}}</p>
      <ul>@for(result of draft.definition.expectedResults;track $index){<li>{{result}}</li>}</ul>
      <p>{{draft.definition.featureName}} · {{draft.definition.priority}}</p><strong>Preconditions</strong><ul>@for(condition of draft.definition.preconditions;track $index){<li>{{condition}}</li>} @empty {<li>No preconditions recorded.</li>}</ul><strong>Required tests</strong><ul>@for(dependency of draft.definition.dependencies;track dependency){<li>{{dependencyName(dependency)}} · {{dependency}}</li>} @empty {<li>No required tests.</li>}</ul>
      <p>Snapshot hash: {{draft.definitionHash}}</p>@if(draft.definition.sourceReference){<p>Source: {{draft.definition.sourceReference}}</p>}
      @if(draft.authorId===session().userId && !draft.publishedVersion && capabilities().canAuthor){
        <button type="button" [disabled]="busy()" (click)="edit(draft)">Edit draft</button>
        <button type="button" [disabled]="busy() || draft.submitted || !!draft.unresolvedDependencies.length" (click)="submit(draft)">Submit for review</button>
        @if(draft.unresolvedDependencies.length){
          <form (submit)="resolve($event,draft)"><p>Map every legacy dependency before submitting.</p>
            @for(dependency of draft.unresolvedDependencies;track dependency){<label [for]="'mapping-'+draft.id+'-'+$index">{{dependency}}</label><select [id]="'mapping-'+draft.id+'-'+$index" [name]="dependency" required [disabled]="busy()"><option value="">Choose a published test</option>@for(item of library();track item.caseId){<option [value]="item.caseId">{{item.definition.title}} · {{item.caseId}}</option>}</select>}
            <button type="submit" [disabled]="busy()">Save dependency mapping</button>
          </form>
        }
      }
      @if(draft.submitted && draft.authorId!==session().userId && capabilities().canReview){
        <form (submit)="review($event,draft,'PUBLISHED',note.value)"><label [for]="'review-note-'+draft.id">Review note for {{draft.definition.title}}</label><textarea [id]="'review-note-'+draft.id" #note required maxlength="2000" [disabled]="busy()"></textarea><button type="submit" [disabled]="busy()">Publish definition</button><button type="button" [disabled]="busy()" (click)="requestChanges(draft,note.value)">Request changes</button></form>
      }
    </article>} @empty {<p>No drafts visible to your account.</p>}
    @if(reviews().length){<h3>Review decisions</h3><ul>@for(item of reviews();track item.id){<li>{{item.decision}} · Revision {{item.revision}} · {{item.note}} · {{item.createdAt}}</li>}</ul>}
    @if(capabilities().canAuthor){
      <h3>Prepare reviewed legacy import</h3><p>The existing app remains authoritative. Imports create private drafts only; historical Verified/Ready labels and cached execution steps are not promoted.</p>
      <label for="legacy-source-app">Source application ID</label><input id="legacy-source-app" #sourceApp placeholder="testapp or dataapp" [disabled]="busy()">
      <label for="legacy-library-file">Legacy library JSON</label><input id="legacy-library-file" type="file" accept="application/json,.json" (change)="selectFile($event)" [disabled]="busy()">
      <button type="button" [disabled]="busy()" (click)="preview(sourceApp.value)">Preview import</button>
      @if(importPreview();as preview){<p>{{preview.summary.total}} cases · {{preview.summary.importable}} importable · {{preview.summary.blocked}} blocked. Source SHA-256: {{preview.sourceDigest}}</p>
        @for(item of preview.cases;track $index){<div><label><input type="checkbox" [checked]="selectedImports().has($index)" [disabled]="busy() || !item.importable" (change)="selectImport($index,$event)">{{item.definition.title || item.legacyId}}</label><p>{{item.issues.join(' ')}}</p>@if(item.unresolvedDependencies.length){<p>Requires dependency mapping: {{item.unresolvedDependencies.join(', ')}}</p>}</div>}
        <button type="button" [disabled]="busy() || !selectedImports().size" (click)="importSelected()">Prepare selected private drafts</button>
      }
    }
  </section>`,
  styles:`section{margin:28px 0;padding:24px;border:1px solid #dce3eb;background:white;border-radius:12px}article{border-top:1px solid #dce3eb;padding:16px 0}form{display:flex;flex-direction:column;gap:8px;margin:16px 0}input,textarea,select,button{padding:10px;border:1px solid #cbd5e1;border-radius:6px;margin:4px}textarea{min-height:65px}p,li{font-size:13px;line-height:1.7;overflow-wrap:anywhere}h4{font-size:16px}`,
})
export class TestLibrary implements OnInit {
  readonly organization=input.required<string>();readonly project=input.required<string>();readonly application=input.required<string>();readonly session=input.required<Session>();
  async refreshReadiness(){try{const items=await this.read(this.http.get<Published[]>(this.base()));this.library.set(items);}catch{this.error.set('Plan saved. Reload the library to refresh preparation status.');}}
  readonly preparingCaseId=signal<string|null>(null);
  readonly library=signal<Published[]>([]);readonly drafts=signal<Draft[]>([]);readonly reviews=signal<Review[]>([]);readonly versions=signal<Published[]>([]);
  readonly capabilities=signal({canAuthor:false,canReview:false});readonly editor=signal<Editor|null>(null);readonly error=signal('');readonly notice=signal('');readonly busy=signal(false);readonly conflict=signal(false);
  readonly importPreview=signal<ImportPreview|null>(null);readonly selectedImports=signal(new Set<number>());readonly priorities=['low','medium','high','critical'];
  private file:File|null=null;private readonly http=inject(HttpClient);private readonly destroy=inject(DestroyRef);
  private base(){return `/api/organizations/${encodeURIComponent(this.organization())}/projects/${encodeURIComponent(this.project())}/applications/${encodeURIComponent(this.application())}/library`;}
  private read<T>(request:Observable<T>){return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroy)));}
  private headers(){const session=this.session();return {[session.csrfHeaderName]:session.csrfToken};}
  dependencyName(id:string){return this.library().find(item=>item.caseId===id)?.definition.title || id;}
  ngOnInit(){void this.refresh();}
  private async load(){const [library,drafts,reviews,capabilities]=await Promise.all([this.read(this.http.get<Published[]>(this.base())),this.read(this.http.get<Draft[]>(this.base()+'/drafts')),this.read(this.http.get<Review[]>(this.base()+'/reviews')),this.read(this.http.get<{canAuthor:boolean;canReview:boolean}>(this.base()+'/capabilities'))]);this.library.set(library);this.drafts.set(drafts);this.reviews.set(reviews);this.capabilities.set(capabilities);}
  async refresh(){if(this.busy())return;this.busy.set(true);this.error.set('');try{await this.load();this.editor.set(null);this.versions.set([]);this.conflict.set(false);}catch(error){this.fail(error);}finally{this.busy.set(false);}}
  private fail(error:unknown){if(this.destroy.destroyed)return;
    if(error instanceof HttpErrorResponse && error.status===409){this.conflict.set(true);this.error.set('Definition or review changed. Reload the library before retrying.');}
    else if(error instanceof HttpErrorResponse && [401,403,404].includes(error.status)){this.library.set([]);this.drafts.set([]);this.reviews.set([]);this.versions.set([]);this.editor.set(null);this.capabilities.set({canAuthor:false,canReview:false});this.importPreview.set(null);this.error.set('Your access changed or this resource is unavailable. Reload the workspace.');}
    else this.error.set('The operation could not be completed. Check required fields, dependency mappings and the current review state.');
  }
  private async mutate<T>(request:Observable<T>,after?:(result:T)=>void){if(this.busy()||this.conflict())return;this.busy.set(true);this.error.set('');this.notice.set('');try{const result=await this.read(request);if(this.destroy.destroyed)return;after?.(result);this.notice.set('Change saved and audited.');try{await this.load();}catch(error){this.fail(error);this.notice.set('Change saved; library refresh failed.');}}catch(error){this.fail(error);}finally{this.busy.set(false);}}
  newDraft(){this.editor.set({draft:null,targetCaseId:null,baseVersion:0,definition:{featureName:'',title:'',objective:'',preconditions:[],expectedResults:[],dependencies:[],priority:'medium',sourceReference:null}});}
  amend(item:Published){this.editor.set({draft:null,targetCaseId:item.caseId,baseVersion:item.version,definition:item.definition});}
  edit(draft:Draft){this.editor.set({draft,targetCaseId:draft.targetCaseId,baseVersion:draft.baseVersion,definition:draft.definition});}
  save(event:Event,featureName:string,title:string,objective:string,preconditions:string,expectedResults:string,dependencies:HTMLSelectElement,priority:string){event.preventDefault();const current=this.editor();if(!current||!this.capabilities().canAuthor)return;const lines=(value:string)=>value.split('\n').map(item=>item.trim()).filter(Boolean);
    const definition={featureName,title,objective,preconditions:lines(preconditions),expectedResults:lines(expectedResults),dependencies:Array.from(dependencies.selectedOptions).map(option=>option.value),priority,sourceReference:current.definition.sourceReference};
    const body={definition,targetCaseId:current.targetCaseId,baseVersion:current.baseVersion,revision:current.draft?.revision};
    const request=current.draft?this.http.put<Draft>(this.base()+'/drafts/'+current.draft.id,body,{headers:this.headers()}):this.http.post<Draft>(this.base()+'/drafts',body,{headers:this.headers()});
    return this.mutate(request,result=>this.edit(result));
  }
  submit(draft:Draft){return this.mutate(this.http.post<Draft>(this.base()+'/drafts/'+draft.id+'/submit',{revision:draft.revision},{headers:this.headers()}),result=>{if(this.editor()?.draft?.id===result.id)this.editor.set(null);});}
  review(event:Event,draft:Draft,decision:string,note:string){event.preventDefault();return this.decide(draft,decision,note);}
  requestChanges(draft:Draft,note:string){return this.decide(draft,'CHANGES_REQUESTED',note);}
  private decide(draft:Draft,decision:string,note:string){if(!note.trim()){this.error.set('Add a review note.');return;}return this.mutate(this.http.post(this.base()+'/drafts/'+draft.id+'/review',{revision:draft.revision,definitionHash:draft.definitionHash,decision,note},{headers:this.headers()}));}
  resolve(event:Event,draft:Draft){event.preventDefault();const values=new FormData(event.target as HTMLFormElement);const mapping=Object.fromEntries(draft.unresolvedDependencies.map(id=>[id,values.get(id)]));return this.mutate(this.http.post<Draft>(this.base()+'/drafts/'+draft.id+'/resolve-dependencies',{revision:draft.revision,mapping},{headers:this.headers()}),result=>{if(this.editor()?.draft?.id===result.id)this.edit(result);});}
  async history(id:string){if(this.busy())return;this.busy.set(true);try{this.versions.set(await this.read(this.http.get<Published[]>(this.base()+'/cases/'+id+'/versions')));}catch(error){this.fail(error);}finally{this.busy.set(false);}}
  selectFile(event:Event){this.file=(event.target as HTMLInputElement).files?.[0]||null;this.importPreview.set(null);this.selectedImports.set(new Set());}
  async preview(sourceAppId:string){if(this.busy())return;if(!this.file||this.file.size>5*1024*1024){this.error.set('Choose a legacy library JSON file up to 5 MiB.');return;}this.busy.set(true);this.error.set('');try{const bytes=await this.file.arrayBuffer();const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(value=>value.toString(16).padStart(2,'0')).join('');const result=prepareLegacyLibrary(JSON.parse(new TextDecoder().decode(bytes)),{sourceAppId,sourceDigest:digest});if(this.destroy.destroyed)return;this.importPreview.set(result);this.selectedImports.set(new Set());}catch(error){this.error.set(error instanceof Error?error.message:'Preview could not be prepared.');}finally{this.busy.set(false);}}
  selectImport(index:number,event:Event){this.selectedImports.update(items=>{const next=new Set(items);if((event.target as HTMLInputElement).checked)next.add(index);else next.delete(index);return next;});}
  async importSelected(){const preview=this.importPreview();if(this.busy()||!preview)return;const selected=[...this.selectedImports()].map(index=>preview.cases[index]).filter(item=>item?.importable);if(!selected.length||selected.length>100){this.error.set('Select 1 to 100 importable cases.');return;}this.busy.set(true);this.error.set('');let prepared=0;
    try{for(const item of selected){await this.read(this.http.post<Draft>(this.base()+'/drafts',{definition:item.definition,unresolvedDependencies:item.unresolvedDependencies},{headers:this.headers()}));prepared++;}this.selectedImports.set(new Set());await this.load();this.notice.set(`Prepared ${prepared} private drafts. Nothing was published and the source library is unchanged.`);}
    catch(error){this.fail(error);this.notice.set(`Prepared ${prepared} private drafts before stopping. Reload to review them; source files are unchanged.`);}
    finally{this.busy.set(false);}
  }
}
