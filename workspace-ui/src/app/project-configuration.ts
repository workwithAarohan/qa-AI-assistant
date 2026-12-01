import { Component, DestroyRef, inject, input, output, signal, OnInit } from '@angular/core';
import { HttpClient,HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom,Observable } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NamedResource,Session,EnvironmentResource } from './catalog-api';
interface Pool extends NamedResource {mode:string}
interface Version {id:string;version:number;targetUrl:string;allowedOrigins:string[];secretReferences:string[];runnerPoolId:string|null;createdBy:string;createdAt:string}
interface Settings {environment:EnvironmentResource & {revision:number};configuration:Version|null;history:Version[];canConfigure:boolean}
interface Grant {id:string;user_id:string|null;team_id:string|null;permission:string}
@Component({
  selector:'app-project-configuration',
  template:`
  @if(allowed()){
    <section aria-labelledby="configuration-title">
      <h2 id="configuration-title">Application and environment management</h2>
      @if(error()){<p role="alert">{{error()}}</p>}
      @if(notice()){<p role="status">{{notice()}}</p>}
      <form (submit)="createApplication($event,newApp.value)"><label for="new-application">New application name</label><input id="new-application" #newApp required maxlength="120" [disabled]="busy()"><button [disabled]="busy()">Create application</button></form>
      <label for="managed-app">Manage application</label><select id="managed-app" #app [value]="applicationId()" (change)="selectApplication(app.value)" [disabled]="busy()"><option value="">Choose application</option>@for(item of applications();track item.id){<option [value]="item.id">{{item.name}}</option>}</select>
      @if(selectedApplication();as current){
        <form (submit)="renameApplication($event,appName.value)"><label for="application-name">Application name</label><input id="application-name" #appName [value]="current.name" required maxlength="120" [disabled]="busy()"><button [disabled]="busy()">Save application name</button></form>
        <label for="managed-environment">Manage environment</label><select id="managed-environment" #environment [value]="environmentId()" (change)="selectEnvironment(environment.value)" [disabled]="busy()"><option value="">Create new environment</option>@for(item of environments();track item.id){<option [value]="item.id">{{item.name}}</option>}</select>
        <form (submit)="save($event,envName.value,classification.value,target.value,origins.value,secrets.value,pool.value)">
          <label for="environment-name">Environment name</label><input id="environment-name" #envName [value]="settings()?.environment?.name || ''" required maxlength="120" [disabled]="busy()">
          <label for="environment-classification">Classification</label><select id="environment-classification" #classification [disabled]="busy() || !!environmentId()"><option value="DEVELOPMENT" [selected]="settings()?.environment?.classification==='DEVELOPMENT'">Development</option><option value="STAGING" [selected]="settings()?.environment?.classification==='STAGING'">Staging</option><option value="PRODUCTION" [selected]="settings()?.environment?.classification==='PRODUCTION'">Production</option></select>
          <p>Classification is fixed after creation. Production cannot be relabeled as staging.</p>
          <label for="environment-url">Target URL</label><input id="environment-url" #target type="url" [value]="settings()?.configuration?.targetUrl || ''" required [disabled]="busy()">
          <label for="allowed-origins">Allowed origins, one per line</label><textarea id="allowed-origins" #origins [value]="settings()?.configuration?.allowedOrigins?.join('\n') || ''" required [disabled]="busy()"></textarea>
          <label for="secret-references">Secret references, one per line</label><textarea id="secret-references" #secrets [value]="settings()?.configuration?.secretReferences?.join('\n') || ''" [disabled]="busy()"></textarea>
          <p>Use secret://{{organization()}}/reference-name. Secret resolution is not connected yet; do not enter secret values.</p>
          <label for="assigned-pool">Runner pool</label><select id="assigned-pool" #pool [value]="settings()?.configuration?.runnerPoolId || ''" [disabled]="busy()"><option value="">Not assigned</option>@for(item of pools();track item.id){<option [value]="item.id">{{item.name}} · {{item.mode}}</option>}</select>
          @if(environmentId() && !settings()?.canConfigure){<p>An explicit environment configuration grant is required before saving.</p>}
          <button [disabled]="busy() || conflict() || (!!environmentId() && !settings()?.canConfigure)">{{environmentId()?'Save configuration version':'Create environment'}}</button>
        </form>
        @if(environmentId()){
          <button type="button" [disabled]="busy()" (click)="selectEnvironment(environmentId())">Reload environment</button>
          <h3>Configuration history</h3><ul>@for(version of settings()?.history || [];track version.id){<li>Version {{version.version}} · {{version.targetUrl}} · {{version.createdAt}} · By {{version.createdBy}}</li>} @empty {<li>No configuration versions saved.</li>}</ul>
          <h3>Environment permissions</h3><p>Execution also requires the project Executor role. Configuration permission does not permit execution.</p>
          <form (submit)="grant($event,subject.value,permission.value)">
            <label for="environment-subject">Member or team</label><select id="environment-subject" #subject required [disabled]="busy()"><option value="">Choose member or team</option>@for(item of subjects().members;track item.id){<option [value]="'user:'+item.id">User · {{item.name}}</option>}@for(item of subjects().teams;track item.id){<option [value]="'team:'+item.id">Team · {{item.name}}</option>}</select>
            <label for="environment-permission">Permission</label><select id="environment-permission" #permission [disabled]="busy()">@for(item of permissions;track item){<option [value]="item">{{item}}</option>}</select><button [disabled]="busy()">Grant permission</button>
          </form>
          <ul>@for(item of grants();track item.id){<li>{{subjectName(item)}} · {{item.permission}} <button type="button" [disabled]="busy()" (click)="revoke(item.id)">Revoke permission</button></li>} @empty {<li>No permissions assigned.</li>}</ul>
        }
      }
      <h3>Runner pools</h3><p>Register logical pools for configuration. Worker connection and job dispatch come in the execution milestone.</p>
      <form (submit)="createPool($event,poolName.value,poolMode.value)"><label for="pool-name">Pool name</label><input id="pool-name" #poolName required maxlength="120" [disabled]="busy()"><label for="pool-mode">Pool mode</label><select id="pool-mode" #poolMode [disabled]="busy()"><option value="HOSTED">Hosted</option><option value="PRIVATE">Private</option></select><button [disabled]="busy()">Register pool</button></form>
      <ul>@for(item of pools();track item.id){<li>{{item.name}} · {{item.mode}} · No workers connected</li>}</ul>
    </section>
  } @else if(error()){<p role="alert">{{error()}}</p>}
  `,
  styles:`section{margin:24px 0;padding:24px;border:1px solid #dce3eb;border-radius:12px;background:white}form{display:flex;flex-direction:column;gap:9px;margin:20px 0}input,textarea,select,button{padding:10px;border:1px solid #cbd5e1;border-radius:6px}textarea{min-height:70px}p,li{font-size:13px;line-height:1.7}li{overflow-wrap:anywhere}`,
})
export class ProjectConfiguration implements OnInit {
  readonly organization=input.required<string>();readonly project=input.required<string>();readonly session=input.required<Session>();readonly changed=output<void>();
  readonly allowed=signal(false);readonly busy=signal(false);readonly error=signal('');readonly notice=signal('');readonly conflict=signal(false);
  readonly applications=signal<NamedResource[]>([]);readonly environments=signal<EnvironmentResource[]>([]);readonly pools=signal<Pool[]>([]);
  readonly applicationId=signal('');readonly environmentId=signal('');readonly settings=signal<Settings|null>(null);readonly grants=signal<Grant[]>([]);
  readonly subjects=signal<{members:NamedResource[];teams:NamedResource[]}>({members:[],teams:[]});
  readonly permissions=['RUN_REQUEST','ENVIRONMENT_CONFIGURE','RUN_CANCEL_OWN','RUN_CANCEL_ANY'];
  private readonly http=inject(HttpClient);private readonly destroy=inject(DestroyRef);
  private base(){return `/api/organizations/${encodeURIComponent(this.organization())}/projects/${encodeURIComponent(this.project())}`;}
  private appBase(){return `${this.base()}/applications/${encodeURIComponent(this.applicationId())}`;}
  private envBase(){return `${this.appBase()}/environments/${encodeURIComponent(this.environmentId())}`;}
  private headers(){const session=this.session();return {[session.csrfHeaderName]:session.csrfToken};}
  private read<T>(request:Observable<T>){return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroy)));}
  selectedApplication(){return this.applications().find(item=>item.id===this.applicationId());}
  subjectName(grant:Grant){return (grant.user_id?this.subjects().members.find(item=>item.id===grant.user_id):this.subjects().teams.find(item=>item.id===grant.team_id))?.name || 'Unavailable subject';}
  async ngOnInit(){
    this.busy.set(true);
    try{
      const capability=await this.read(this.http.get<{canAdminister:boolean}>(this.base()+'/administration'));
      this.allowed.set(capability.canAdminister);
      if(capability.canAdminister){const [apps,pools,subjects]=await Promise.all([this.read(this.http.get<NamedResource[]>(this.base()+'/applications')),this.read(this.http.get<Pool[]>(this.base()+'/runner-pools')),this.read(this.http.get<{members:NamedResource[];teams:NamedResource[]}>(this.base()+'/environment-subjects'))]);this.applications.set(apps);this.pools.set(pools);this.subjects.set(subjects);}
    }catch(error){this.fail(error);}finally{this.busy.set(false);}
  }
  async selectApplication(id:string){
    if(this.busy())return;this.applicationId.set(id);this.environmentId.set('');this.settings.set(null);this.grants.set([]);this.environments.set([]);this.error.set('');this.conflict.set(false);
    if(!id)return;this.busy.set(true);try{await this.loadEnvironments();}catch(error){this.fail(error);}finally{this.busy.set(false);}
  }
  private async loadEnvironments(){this.environments.set(await this.read(this.http.get<EnvironmentResource[]>(this.appBase()+'/environments')));}
  private async loadSettings(){const [settings,grants]=await Promise.all([this.read(this.http.get<Settings>(this.envBase()+'/settings')),this.read(this.http.get<Grant[]>(this.envBase()+'/grants'))]);this.settings.set(settings);this.grants.set(grants);}
  async selectEnvironment(id:string){
    if(this.busy())return;this.environmentId.set(id);this.settings.set(null);this.grants.set([]);this.error.set('');this.conflict.set(false);
    if(!id)return;this.busy.set(true);try{await this.loadSettings();}catch(error){this.fail(error);}finally{this.busy.set(false);}
  }
  private fail(error:unknown){
    if(this.destroy.destroyed)return;
    if(error instanceof HttpErrorResponse && error.status===409){this.conflict.set(true);this.error.set('Configuration changed. Reload before saving again.');}
    else if(error instanceof HttpErrorResponse && [401,403,404].includes(error.status)){this.allowed.set(false);this.settings.set(null);this.grants.set([]);this.error.set('Your access changed or the resource is unavailable. Reload the workspace.');}
    else if(error instanceof HttpErrorResponse && error.status===400)this.error.set('Check the name, target URL, allowed origins and organization-scoped secret references.');
    else this.error.set('The change could not be confirmed. Reload before trying again.');
  }
  private async mutate<T>(request:Observable<T>,after:(result:T)=>Promise<void>){
    if(this.busy())return;this.busy.set(true);this.error.set('');this.notice.set('');
    try{const result=await this.read(request);if(this.destroy.destroyed)return;this.notice.set('Change saved and audited.');this.changed.emit();try{await after(result);}catch{this.error.set('Change saved; reload to see the current configuration.');}}
    catch(error){this.fail(error);}finally{this.busy.set(false);}
  }
  createApplication(event:Event,name:string){event.preventDefault();return this.mutate(this.http.post<NamedResource>(this.base()+'/applications',{name},{headers:this.headers()}),async result=>{this.applications.update(items=>[...items,result]);this.applicationId.set(result.id);this.environmentId.set('');this.environments.set([]);this.settings.set(null);});}
  renameApplication(event:Event,name:string){event.preventDefault();const current=this.selectedApplication();if(!current||current.revision===undefined)return;return this.mutate(this.http.patch<NamedResource>(this.appBase(),{name,revision:current.revision},{headers:this.headers()}),async result=>{this.applications.update(items=>items.map(item=>item.id===result.id?result:item));});}
  createPool(event:Event,name:string,mode:string){event.preventDefault();return this.mutate(this.http.post<Pool>(this.base()+'/runner-pools',{name,mode},{headers:this.headers()}),async result=>{this.pools.update(items=>[...items,result]);});}
  save(event:Event,name:string,classification:string,targetUrl:string,origins:string,secrets:string,pool:string){
    event.preventDefault();if(this.conflict()||!this.applicationId()||(this.environmentId()&&!this.settings()?.canConfigure))return;
    const lines=(value:string)=>value.split('\n').map(item=>item.trim()).filter(Boolean);
    const body={name,classification,revision:this.settings()?.environment.revision,configuration:{targetUrl,allowedOrigins:lines(origins),secretReferences:lines(secrets),runnerPoolId:pool||null}};
    const request=this.environmentId()?this.http.put<EnvironmentResource>(this.envBase()+'/settings',body,{headers:this.headers()}):this.http.post<EnvironmentResource>(this.appBase()+'/environments',body,{headers:this.headers()});
    return this.mutate(request,async result=>{this.environmentId.set(result.id);await this.loadEnvironments();await this.loadSettings();});
  }
  grant(event:Event,subject:string,permission:string){event.preventDefault();const [kind,id]=subject.split(':');if(!id)return;return this.mutate(this.http.post(this.envBase()+'/grants',{userId:kind==='user'?id:null,teamId:kind==='team'?id:null,permission},{headers:this.headers()}),async()=>this.loadSettings());}
  revoke(id:string){return this.mutate(this.http.delete(this.envBase()+'/grants/'+encodeURIComponent(id),{headers:this.headers()}),async()=>this.loadSettings());}
}
