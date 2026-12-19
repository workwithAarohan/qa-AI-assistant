import { Component, DestroyRef, inject, signal, OnInit } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {PENDING_INVITATION} from './invitation-token';
export {PENDING_INVITATION} from './invitation-token';
@Component({
  selector:'app-invitation-acceptance',
  template:`<main><h1>Join your organization</h1>
    @if(error()){<p role="alert">{{error()}}</p>}
    @if(signInRequired()){<p>Sign in with the SSO account matching the invited email.</p><a href="/oauth2/authorization/aegis">Sign in</a>}
    @if(email()){<p>Signed in as {{email()}}. Accept to join as a member; project access is assigned separately.</p><button type="button" (click)="accept()" [disabled]="busy()">Accept invitation</button>}
    @if(busy()){<p role="status">Checking invitation…</p>}
    <button type="button" (click)="dismiss()" [disabled]="busy()">Return to workspace</button>
  </main>`,
  styles:`main{max-width:700px;margin:80px auto;padding:28px}button,a{display:inline-block;padding:12px;margin:10px;border:1px solid var(--border);border-radius:6px}p{line-height:1.7}`,
})
export class InvitationAcceptance implements OnInit {
  readonly email=signal('');readonly error=signal('');readonly busy=signal(false);readonly signInRequired=signal(false);
  private readonly http=inject(HttpClient);private readonly destroy=inject(DestroyRef);
  private session:{email:string;csrfHeaderName:string;csrfToken:string}|null=null;
  private token='';
  async ngOnInit(){
    const incoming=location.hash.slice(1);
    if(incoming){
      try{this.token=decodeURIComponent(incoming);}catch{this.token='';}
      history.replaceState(null,'',location.pathname);
      if(/^[A-Za-z0-9_-]{43}$/.test(this.token))sessionStorage.setItem(PENDING_INVITATION,this.token);
    }
    else this.token=sessionStorage.getItem(PENDING_INVITATION)||'';
    if(!/^[A-Za-z0-9_-]{43}$/.test(this.token)){this.error.set('This invitation link is invalid. Ask for a new link.');return;}
    this.busy.set(true);
    try{
      this.session=await firstValueFrom(this.http.get<{email:string;csrfHeaderName:string;csrfToken:string}>('/api/invitations/session').pipe(takeUntilDestroyed(this.destroy)));
      this.email.set(this.session.email);
    }catch(error){
      if(error instanceof HttpErrorResponse && error.status===401)this.signInRequired.set(true);
      else this.error.set('A verified SSO email is required. Sign out from the workspace and use the invited SSO account.');
    }finally{this.busy.set(false);}
  }
  async accept(){
    if(this.busy() || !this.session)return;this.busy.set(true);this.error.set('');
    try{
      await firstValueFrom(this.http.post('/api/invitations/accept',{token:this.token},{headers:{[this.session.csrfHeaderName]:this.session.csrfToken}}).pipe(takeUntilDestroyed(this.destroy)));
      sessionStorage.removeItem(PENDING_INVITATION);location.assign('/');
    }catch(error){
      if(this.destroy.destroyed)return;
      let expired=error instanceof HttpErrorResponse && error.status===401;
      if(error instanceof HttpErrorResponse && error.status===403){
        try{await firstValueFrom(this.http.get('/api/invitations/session').pipe(takeUntilDestroyed(this.destroy)));}
        catch(check){expired=check instanceof HttpErrorResponse && check.status===401;}
      }
      if(expired){this.session=null;this.email.set('');this.signInRequired.set(true);}
      else this.error.set('Invitation could not be accepted. It may be expired, revoked, used, or intended for another account.');
    }
    finally{this.busy.set(false);}
  }
  dismiss(){sessionStorage.removeItem(PENDING_INVITATION);location.assign('/');}
}
