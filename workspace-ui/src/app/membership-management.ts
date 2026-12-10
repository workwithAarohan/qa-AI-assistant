import { Component, DestroyRef, inject, input, output, signal, OnInit } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom, Observable } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Session } from './catalog-api';
interface MembershipDirectory {
  canManageRoles:boolean;
  members:{id:string;name:string;role:string;active:boolean}[];
  invitations:{id:string;email:string;status:string;expiresAt:string}[];
}
@Component({
  selector:'app-membership-management',
  template:`
    <section aria-labelledby="members-title">
      <h3 id="members-title">Invitations and organization roles</h3>
      @if(error()){<p role="alert">{{error()}}</p>}
      @if(notice()){<p role="status">{{notice()}}</p>}
      <button type="button" (click)="refresh()" [disabled]="busy()">Reload memberships</button>
      @if(directory();as data){
        <details class="create-panel" #invitePanel><summary>＋ Invite person</summary><form (submit)="invite($event,email.value)">
          <label for="invite-email">Invite email address</label><input id="invite-email" #email type="email" required maxlength="254" [disabled]="busy()">
          <button type="submit" [disabled]="busy()">Create invitation link</button>
          <p>Invitations expire after seven days and add members without project access. Share the link with the recipient; AEGIS does not send email here.</p>
        <button type="button" [disabled]="busy()" (click)="invitePanel.open=false">Cancel</button></form></details>
        @if(inviteLink()){
          <label for="invitation-link">Copy this link now; it is shown only for this session.</label>
          <input id="invitation-link" readonly [value]="inviteLink()">
          <button type="button" (click)="inviteLink.set('')">Hide link</button>
        }
        <ul aria-label="Invitations">@for(item of data.invitations;track item.id){
          <li>{{item.email}} · {{item.status}} · Expires {{item.expiresAt}}
            @if(item.status==='PENDING'){<button type="button" [disabled]="busy()" (click)="revoke(item.id)">Revoke invitation</button>}
          </li>
        } @empty {<li>No invitations.</li>}</ul>
        <p>Only owners can change organization roles. To transfer ownership, promote another owner before demoting the current owner.</p>
        <ul aria-label="Organization members">@for(member of data.members;track member.id){
          <li>{{member.name}} · {{member.role}} · {{member.active?'Active':'Suspended'}}
            @if(data.canManageRoles && member.active){
              <details class="secondary-panel"><summary>Change role</summary><form (submit)="role($event,member.id,member.role,desired.value)">
                <label [for]="'member-role-'+member.id">Role for {{member.name}}</label>
                <select [id]="'member-role-'+member.id" #desired [disabled]="busy()">
                  @for(item of roles;track item){<option [value]="item" [selected]="item===member.role">{{item}}</option>}
                </select><button type="submit" [disabled]="busy()">Save organization role</button>
              </form></details>
            }
          </li>
        }</ul>
      }
    </section>`,
  styleUrl:'./settings-surface.css',
})
export class MembershipManagement implements OnInit {
  readonly organization=input.required<string>(); readonly session=input.required<Session>();readonly changed=output<void>();
  readonly directory=signal<MembershipDirectory|null>(null);readonly inviteLink=signal('');readonly busy=signal(false);readonly error=signal('');readonly notice=signal('');
  readonly roles=['MEMBER','ADMINISTRATOR','BILLING_ADMINISTRATOR','OWNER'];
  private readonly http=inject(HttpClient);private readonly destroy=inject(DestroyRef);
  private base(){return `/api/organizations/${encodeURIComponent(this.organization())}`;}
  private headers(){const session=this.session();return {[session.csrfHeaderName]:session.csrfToken};}
  private read<T>(request:Observable<T>){return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroy)));}
  ngOnInit(){void this.refresh();}
  async refresh(){
    if(this.busy()) return;this.busy.set(true);this.error.set('');
    try{await this.load();}catch{this.directory.set(null);this.error.set('Membership administration is unavailable. Reload your workspace.');}
    finally{this.busy.set(false);}
  }
  private async load(){this.directory.set(await this.read(this.http.get<MembershipDirectory>(`${this.base()}/membership-management`)));}
  private async mutate<T>(request:Observable<T>,message:string,success?:(result:T)=>void){
    if(this.busy())return;this.busy.set(true);this.error.set('');this.notice.set('');
    try{
      const result=await this.read(request);if(this.destroy.destroyed)return;
      this.notice.set(message);success?.(result);this.changed.emit();
      try{await this.load();}catch{this.directory.set(null);this.error.set('Change saved. Your access changed or the directory could not be refreshed.');}
    }catch(error){
      if(this.destroy.destroyed)return;
      if(error instanceof HttpErrorResponse && error.status===409)this.error.set('The role changed or this would remove the last owner. Reload memberships before retrying.');
      else if(error instanceof HttpErrorResponse && [401,403,404].includes(error.status)){this.directory.set(null);this.inviteLink.set('');this.error.set('Your access changed. Reload the workspace.');}
      else this.error.set('The change could not be confirmed. Reload before retrying.');
    }finally{this.busy.set(false);}
  }
  async invite(event:Event,email:string){
    event.preventDefault();if(!email.trim())return;
    await this.mutate(this.http.post<{id:string;token:string}>(`${this.base()}/invitations`,{email},{headers:this.headers()}),'Invitation created.',result=>{
      this.inviteLink.set(`${location.origin}/accept-invitation#${encodeURIComponent(result.token)}`);
    });
  }
  async revoke(id:string){await this.mutate(this.http.delete<{changed:boolean}>(`${this.base()}/invitations/${encodeURIComponent(id)}`,{headers:this.headers()}),'Invitation revoked.',result=>{this.inviteLink.set('');if(!result.changed)this.notice.set('Invitation is no longer pending. Its current status is shown below.');});}
  async role(event:Event,id:string,expectedRole:string,role:string){
    event.preventDefault();if(role===expectedRole)return;
    await this.mutate(this.http.patch(`${this.base()}/members/${encodeURIComponent(id)}/role`,{expectedRole,role},{headers:this.headers()}),'Organization role updated.');
  }
}
