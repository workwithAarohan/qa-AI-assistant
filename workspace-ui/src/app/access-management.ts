import { Component, DestroyRef, inject, input, output, signal, OnInit } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom, Observable } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NamedResource, Session } from './catalog-api';
export interface AccessDirectory {
  members: NamedResource[]; teams: NamedResource[]; projects: NamedResource[];
  memberships: {team_id:string;user_id:string}[];
  bindings: {id:string;project_id:string;user_id:string|null;team_id:string|null;role:string}[];
}
@Component({
  selector:'app-access-management',
  template:`
    <section aria-labelledby="access-title">
      <h3 id="access-title">Teams and project access</h3>
      <p>Manage access for existing organization members. Project roles do not grant environment execution access.</p>
      @if (error()) {<p role="alert">{{error()}}</p>}
      @if (notice()) {<p role="status">{{notice()}}</p>}
      <button type="button" (click)="refresh()" [disabled]="busy()">Reload access</button>
      @if (directory(); as data) {
        <form (submit)="createTeam($event, teamName.value)">
          <label for="new-team-name">Team name</label><input id="new-team-name" #teamName required maxlength="120" [disabled]="busy()">
          <button type="submit" [disabled]="busy()">Create team</button>
        </form>
        <form (submit)="addMember($event, team.value, person.value)">
          <label for="roster-team">Team</label><select id="roster-team" #team required [disabled]="busy()"><option value="">Choose team</option>@for(item of data.teams;track item.id){<option [value]="item.id">{{item.name}}</option>}</select>
          <label for="roster-person">Member</label><select id="roster-person" #person required [disabled]="busy()"><option value="">Choose member</option>@for(item of data.members;track item.id){<option [value]="item.id">{{item.name}}</option>}</select>
          <button type="submit" [disabled]="busy()">Add to team</button>
        </form>
        <ul aria-label="Team memberships">@for(member of data.memberships;track member.team_id+':'+member.user_id){
          <li>{{name(data.teams,member.team_id)}} · {{name(data.members,member.user_id)}}
            <button type="button" [disabled]="busy()" (click)="removeMember(member.team_id,member.user_id)">Remove from team</button></li>
        } @empty {<li>No team memberships.</li>}</ul>
        <form (submit)="grant($event,project.value,subject.value,role.value)">
          <label for="grant-project">Project</label><select id="grant-project" #project required [disabled]="busy()"><option value="">Choose project</option>@for(item of data.projects;track item.id){<option [value]="item.id">{{item.name}}</option>}</select>
          <label for="grant-subject">User or team</label><select id="grant-subject" #subject required [disabled]="busy()"><option value="">Choose user or team</option>@for(item of data.members;track item.id){<option [value]="'user:'+item.id">User · {{item.name}}</option>}@for(item of data.teams;track item.id){<option [value]="'team:'+item.id">Team · {{item.name}}</option>}</select>
          <label for="grant-role">Project role</label><select id="grant-role" #role [disabled]="busy()">@for(item of roles;track item){<option [value]="item">{{item}}</option>}</select>
          <button type="submit" [disabled]="busy()">Grant project role</button>
        </form>
        <ul aria-label="Project role assignments">@for(binding of data.bindings;track binding.id){
          <li>{{name(data.projects,binding.project_id)}} · {{binding.user_id ? name(data.members,binding.user_id) : name(data.teams,binding.team_id!)}} · {{binding.role}}
            <button type="button" [disabled]="busy()" (click)="revoke(binding.id)">Revoke role</button></li>
        } @empty {<li>No project roles assigned.</li>}</ul>
      }
      @if(busy()){<p role="status">Updating access…</p>}
    </section>`,
  styles:`section{margin:24px 0;border-top:1px solid #dce3eb;padding-top:16px}form{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin:18px 0}input,select,button{padding:9px;border:1px solid #cbd5e1;border-radius:6px}li,p{font-size:13px;line-height:1.8}li{margin:8px 0}li button{margin-left:12px}`,
})
export class AccessManagement implements OnInit {
  readonly organization=input.required<string>(); readonly session=input.required<Session>(); readonly changed=output<void>();
  readonly directory=signal<AccessDirectory|null>(null);readonly busy=signal(false);readonly error=signal('');readonly notice=signal('');
  readonly roles=['VIEWER','AUTHOR','EXECUTOR','REVIEWER','ADMINISTRATOR'];
  private readonly http=inject(HttpClient);private readonly destroy=inject(DestroyRef);
  private base(){return `/api/organizations/${encodeURIComponent(this.organization())}/access`;}
  private read<T>(request:Observable<T>){return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroy)));}
  private headers(){const session=this.session();return {[session.csrfHeaderName]:session.csrfToken};}
  name(items:NamedResource[],id:string){return items.find(item=>item.id===id)?.name || 'Unavailable member or resource';}
  ngOnInit(){void this.refresh();}
  async refresh(){
    if(this.busy())return;this.busy.set(true);this.error.set('');
    try{this.directory.set(await this.read(this.http.get<AccessDirectory>(this.base())));}
    catch(error){if(!this.destroy.destroyed){this.directory.set(null);this.failure(error);}}
    finally{this.busy.set(false);}
  }
  private async mutate(request:Observable<unknown>){
    if(this.busy())return;this.busy.set(true);this.error.set('');this.notice.set('');
    try{
      await this.read(request);if(this.destroy.destroyed)return;
      this.changed.emit();this.notice.set('Access change saved.');
      try{this.directory.set(await this.read(this.http.get<AccessDirectory>(this.base())));}
      catch(error){if(!this.destroy.destroyed){this.directory.set(null);this.error.set('Change saved; reload access to see the current assignments.');}}
    }catch(error){if(!this.destroy.destroyed)this.failure(error);}
    finally{this.busy.set(false);}
  }
  private failure(error:unknown){
    if(error instanceof HttpErrorResponse && [401,403,404].includes(error.status)){
      this.directory.set(null);this.error.set('Your access changed or the resource is unavailable. Reload the workspace.');
    }else this.error.set('The access change could not be confirmed. Reload access before trying again.');
  }
  createTeam(event:Event,name:string){event.preventDefault();if(!name.trim())return;return this.mutate(this.http.post(this.base()+'/teams',{name:name.trim()},{headers:this.headers()}));}
  addMember(event:Event,team:string,person:string){event.preventDefault();if(!team||!person)return;return this.mutate(this.http.put(`${this.base()}/teams/${encodeURIComponent(team)}/members/${encodeURIComponent(person)}`,{},{headers:this.headers()}));}
  removeMember(team:string,person:string){return this.mutate(this.http.delete(`${this.base()}/teams/${encodeURIComponent(team)}/members/${encodeURIComponent(person)}`,{headers:this.headers()}));}
  grant(event:Event,project:string,subject:string,role:string){
    event.preventDefault();if(!project||!subject)return;
    const [kind,id]=subject.split(':');
    return this.mutate(this.http.post(this.base()+'/project-roles',{projectId:project,userId:kind==='user'?id:null,teamId:kind==='team'?id:null,role},{headers:this.headers()}));
  }
  revoke(binding:string){return this.mutate(this.http.delete(`${this.base()}/project-roles/${encodeURIComponent(binding)}`,{headers:this.headers()}));}
}
