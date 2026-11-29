import { MembershipManagement } from './membership-management';
import { AccessManagement } from './access-management';
import { Component, input, output, signal, inject, OnInit } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Session, NamedResource } from './catalog-api';

interface AuditEvent { id: string; action: string; actorId: string; occurredAt: string; }
@Component({
  selector: 'app-administration',
  imports: [AccessManagement, MembershipManagement],
  template: `
    <section aria-labelledby="admin-title">
      <h2 id="admin-title">Organization administration</h2>
      @if (error()) { <p role="alert">{{error()}}</p> }
      @if (allowed()) {
        <form (submit)="create($event, name.value)">
          <label for="project-name">New project name</label>
          <input id="project-name" #name required maxlength="120" [disabled]="busy()">
          <p>Creating a project assigns you its project administrator role.</p>
          <button type="submit" [disabled]="busy()">Create project</button>
        </form>
        @if (notice()) { <p role="status">{{notice()}}</p> }
        <app-membership-management [organization]="organization()" [session]="session()" (changed)="accessChanged.emit(); ngOnInit()" />
        <app-access-management [organization]="organization()" [session]="session()" (changed)="accessChanged.emit(); refreshAudit()" />
        <h3>Recent administrative changes</h3><button type="button" (click)="refreshAudit()" [disabled]="busy()">Refresh history</button>
        <p>Showing the latest 100 events.</p>
        <ul>@for (event of events(); track event.id) {
          <li>{{event.action}} · {{event.occurredAt}} · Actor {{event.actorId}}</li>
        } @empty { <li>No administrative changes recorded.</li> }</ul>
      }
      @if (busy()) { <p role="status">Loading…</p> }
    </section>`,
  styles: `section{background:white;border:1px solid #dce3eb;border-radius:12px;padding:24px;margin:24px 0}input,button{padding:10px;margin:8px;border:1px solid #cbd5e1;border-radius:6px}p,li{font-size:13px;line-height:1.7}li{overflow-wrap:anywhere}`,
})
export class Administration implements OnInit {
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
