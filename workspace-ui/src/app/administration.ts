import { MembershipManagement } from './membership-management';
import { AccessManagement } from './access-management';
import { Component, input, output, signal, inject, OnInit, OnChanges, SimpleChanges } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Session, NamedResource } from './catalog-api';

interface AuditEvent { id: string; action: string; actorId: string; occurredAt: string; }
@Component({
  selector: 'app-administration',
  imports: [AccessManagement, MembershipManagement],
  template: `
    <section aria-labelledby="admin-title">
      <p class="eyebrow" [hidden]="embedded()">Organization settings</p><h2 id="admin-title" [class.sr-only]="embedded()">Manage your organization</h2><p>Manage people, organize teams, and control project access.</p>
      @if (error()) { <p role="alert">{{error()}}</p> }
      @if (allowed()) {
        @if(!embedded()){<nav class="settings-nav" aria-label="Organization settings">@for(item of sections;track item.id){<button type="button" [attr.aria-current]="activeSection()===item.id?'page':null" (click)="activeSection.set(item.id)">{{item.label}}</button>}</nav>}
        @if(activeSection()==='projects'){
        <h3>Projects</h3><p>Create a dedicated space for related applications and testing work.</p>
        <details class="create-panel" #projectCreate><summary>＋ New project</summary>
        <form (submit)="create($event, name.value)">
          <label for="project-name">New project name</label>
          <input id="project-name" #name required maxlength="120" [disabled]="busy()">
          <p>Creating a project assigns you its project administrator role.</p>
          <button type="submit" [disabled]="busy()">Create project</button>
        <button type="button" [disabled]="busy()" (click)="projectCreate.open=false">Cancel</button></form></details>
        }
        @if (notice()) { <p role="status">{{notice()}}</p> }
        @if(activeSection()==='people'){<app-membership-management [organization]="organization()" [session]="session()" (changed)="accessChanged.emit(); ngOnInit()" />}
        @if(activeSection()==='teams'){<app-access-management [organization]="organization()" [session]="session()" (changed)="accessChanged.emit(); refreshAudit()" />}
        @if(activeSection()==='activity'){<h3>Recent administrative changes</h3><button type="button" (click)="refreshAudit()" [disabled]="busy()">Refresh history</button>
        <p>Showing the latest 100 events.</p>
        <ul>@for (event of events(); track event.id) {
          <li>{{event.action}} · {{event.occurredAt}} · Actor {{event.actorId}}</li>
        } @empty { <li>No administrative changes recorded.</li> }</ul>}
      }
      @if (busy()) { <p role="status">Loading…</p> }
    </section>`,
  styleUrl:'./settings-surface.css',
})
export class Administration implements OnInit, OnChanges {
  readonly initialSection=input('people');readonly embedded=input(false);
  ngOnChanges(changes:SimpleChanges){if(changes['initialSection'])this.activeSection.set(this.initialSection());}
  readonly activeSection=signal('people');
  readonly sections=[{id:'people',label:'People'},{id:'teams',label:'Teams & access'},{id:'projects',label:'Projects'},{id:'activity',label:'Activity'}];
  readonly organization = input.required<string>();
  readonly session = input.required<Session>();
  readonly created = output<NamedResource>();
  readonly accessChanged = output<void>();
  readonly allowed = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly events = signal<AuditEvent[]>([]);
  private readonly http = inject(HttpClient);
  private base() { return `/api/organizations/${encodeURIComponent(this.organization())}`; }
  async ngOnInit() {
    this.busy.set(true);
    try {
      const capability = await firstValueFrom(this.http.get<{canAdminister:boolean}>(`${this.base()}/administration`));
      this.allowed.set(capability.canAdminister);
      if (capability.canAdminister) await this.audit();
      else this.error.set('Organization administration requires an owner or administrator role.');
    } catch { this.error.set('Administration could not be loaded.'); }
    finally { this.busy.set(false); }
  }
  async create(event: Event, name: string) {
    event.preventDefault();
    if (this.busy() || !name.trim()) return;
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try {
      const session=this.session();
      const project=await firstValueFrom(this.http.post<NamedResource>(`${this.base()}/projects`,{name},
        {headers:{[session.csrfHeaderName]:session.csrfToken}}));
      this.created.emit(project);
      this.notice.set(`Project ${project.name} created.`);
      // A successful mutation stays successful even if the subsequent history request fails.
      try { await this.audit(); } catch { this.error.set('Project created; audit history could not be refreshed.'); }
    } catch(error) {
      this.error.set(error instanceof HttpErrorResponse && error.status===403
        ? 'Your permission changed. Reload the workspace.' : 'Project could not be created.');
    } finally { this.busy.set(false); }
  }
  async refreshAudit() {
    if(this.busy()) return;
    this.busy.set(true);
    try { await this.audit(); } catch { this.error.set('Audit history could not be refreshed.'); }
    finally { this.busy.set(false); }
  }
  private async audit() { this.events.set(await firstValueFrom(this.http.get<AuditEvent[]>(`${this.base()}/audit-events`))); }
}
