import { Component, DestroyRef, inject, input, output, signal, OnInit, OnChanges, SimpleChanges } from '@angular/core';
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
  templateUrl:'./project-configuration.html',
  styleUrl:'./settings-surface.css',
})
export class ProjectConfiguration implements OnInit, OnChanges {
  readonly initialApplication=input('');
  ngOnChanges(changes:SimpleChanges){if(changes['initialApplication'] && this.allowed() && !this.busy() && this.applications().some(item=>item.id===this.initialApplication()))void this.selectApplication(this.initialApplication());}
  readonly organization=input.required<string>();readonly project=input.required<string>();readonly session=input.required<Session>();readonly changed=output<void>();
  readonly view=signal<'applications'|'runners'>('applications');readonly environmentEditor=signal(false);
  newEnvironment(){if(this.busy())return;void this.selectEnvironment('');this.environmentEditor.set(true);}
  readonly allowed=signal(false);readonly busy=signal(false);readonly error=signal('');readonly notice=signal('');readonly conflict=signal(false);
  readonly applications=signal<NamedResource[]>([]);readonly environments=signal<EnvironmentResource[]>([]);readonly pools=signal<Pool[]>([]);
  readonly applicationId=signal('');readonly environmentId=signal('');readonly settings=signal<Settings|null>(null);readonly grants=signal<Grant[]>([]);
  readonly subjects=signal<{members:NamedResource[];teams:NamedResource[]}>({members:[],teams:[]});
  readonly runnerCredential=signal<{id:string;token:string}|null>(null);
  enrollRunner(pool:string){return this.mutate(this.http.post<{id:string;token:string}>(this.base()+'/runner-pools/'+pool+'/credentials',{},{headers:this.headers()}),async credential=>{this.runnerCredential.set(credential);});}
  revokeRunner(){const credential=this.runnerCredential();if(!credential)return;return this.mutate(this.http.delete(this.base()+'/runner-credentials/'+credential.id,{headers:this.headers()}),async()=>{this.runnerCredential.set(null);});}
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
    if(this.initialApplication() && this.applications().some(item=>item.id===this.initialApplication()))await this.selectApplication(this.initialApplication());
  }
  async selectApplication(id:string){
    if(this.busy())return;this.environmentEditor.set(false);this.applicationId.set(id);this.environmentId.set('');this.settings.set(null);this.grants.set([]);this.environments.set([]);this.error.set('');this.conflict.set(false);
    if(!id)return;this.busy.set(true);try{await this.loadEnvironments();}catch(error){this.fail(error);}finally{this.busy.set(false);}
  }
  private async loadEnvironments(){this.environments.set(await this.read(this.http.get<EnvironmentResource[]>(this.appBase()+'/environments')));}
  private async loadSettings(){const [settings,grants]=await Promise.all([this.read(this.http.get<Settings>(this.envBase()+'/settings')),this.read(this.http.get<Grant[]>(this.envBase()+'/grants'))]);this.settings.set(settings);this.grants.set(grants);}
  async selectEnvironment(id:string){
    if(this.busy())return;this.environmentEditor.set(false);this.environmentId.set(id);this.settings.set(null);this.grants.set([]);this.error.set('');this.conflict.set(false);
    if(!id)return;this.busy.set(true);try{await this.loadSettings();}catch(error){this.fail(error);}finally{this.busy.set(false);}
  }
  private fail(error:unknown){
    if(this.destroy.destroyed)return;
    if(error instanceof HttpErrorResponse && error.status===409){this.conflict.set(true);this.error.set('Configuration changed. Reload before saving again.');}
    else if(error instanceof HttpErrorResponse && [401,403,404].includes(error.status)){this.allowed.set(false);this.runnerCredential.set(null);this.settings.set(null);this.grants.set([]);this.error.set('Your access changed or the resource is unavailable. Reload the workspace.');}
    else if(error instanceof HttpErrorResponse && error.status===400)this.error.set('Check the name, target URL, allowed origins and organization-scoped secret references.');
    else this.error.set('The change could not be confirmed. Reload before trying again.');
  }
  private async mutate<T>(request:Observable<T>,after:(result:T)=>Promise<void>){
    if(this.busy())return;this.busy.set(true);this.error.set('');this.notice.set('');
    try{const result=await this.read(request);if(this.destroy.destroyed)return;this.notice.set('Change saved and audited.');this.changed.emit();try{await after(result);}catch{this.error.set('Change saved; reload to see the current configuration.');}}
    catch(error){this.fail(error);}finally{this.busy.set(false);}
  }
  private finishCreation(event:Event){const form=event.target;if(form instanceof HTMLFormElement){form.reset();const panel=form.closest('details');if(panel){panel.open=false;panel.querySelector('summary')?.focus();}}}
  createApplication(event:Event,name:string){event.preventDefault();return this.mutate(this.http.post<NamedResource>(this.base()+'/applications',{name},{headers:this.headers()}),async result=>{this.finishCreation(event);this.applications.update(items=>[...items,result]);this.applicationId.set(result.id);this.environmentId.set('');this.environments.set([]);this.settings.set(null);});}
  renameApplication(event:Event,name:string){event.preventDefault();const current=this.selectedApplication();if(!current||current.revision===undefined)return;return this.mutate(this.http.patch<NamedResource>(this.appBase(),{name,revision:current.revision},{headers:this.headers()}),async result=>{this.applications.update(items=>items.map(item=>item.id===result.id?result:item));});}
  createPool(event:Event,name:string,mode:string){event.preventDefault();return this.mutate(this.http.post<Pool>(this.base()+'/runner-pools',{name,mode},{headers:this.headers()}),async result=>{this.finishCreation(event);this.pools.update(items=>[...items,result]);});}
  save(event:Event,name:string,classification:string,targetUrl:string,origins:string,secrets:string,pool:string){
    event.preventDefault();if(this.conflict()||!this.applicationId()||(this.environmentId()&&!this.settings()?.canConfigure))return;
    const lines=(value:string)=>value.split('\n').map(item=>item.trim()).filter(Boolean);
    const body={name,classification,revision:this.settings()?.environment.revision,configuration:{targetUrl,allowedOrigins:lines(origins),secretReferences:lines(secrets),runnerPoolId:pool||null}};
    const request=this.environmentId()?this.http.put<EnvironmentResource>(this.envBase()+'/settings',body,{headers:this.headers()}):this.http.post<EnvironmentResource>(this.appBase()+'/environments',body,{headers:this.headers()});
    return this.mutate(request,async result=>{this.environmentEditor.set(false);this.environmentId.set(result.id);await this.loadEnvironments();await this.loadSettings();});
  }
  grant(event:Event,subject:string,permission:string){event.preventDefault();const [kind,id]=subject.split(':');if(!id)return;return this.mutate(this.http.post(this.envBase()+'/grants',{userId:kind==='user'?id:null,teamId:kind==='team'?id:null,permission},{headers:this.headers()}),async()=>this.loadSettings());}
  revoke(id:string){return this.mutate(this.http.delete(this.envBase()+'/grants/'+encodeURIComponent(id),{headers:this.headers()}),async()=>this.loadSettings());}
}
