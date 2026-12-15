import { ThemeService } from './theme.service';
import { TestLibrary } from './test-library';
import { ProjectConfiguration } from './project-configuration';
import { InvitationAcceptance, PENDING_INVITATION } from './invitation-acceptance';
import { RenameResource } from './rename-resource';
import { Administration } from './administration';
import { Component, DestroyRef, inject, OnInit, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom, Observable } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CatalogApi, EnvironmentResource, NamedResource, Session } from './catalog-api';

@Component({
  imports: [
    Administration,
    RenameResource,
    InvitationAcceptance,
    ProjectConfiguration,
    TestLibrary,
  ],
  selector: 'app-root',
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App implements OnInit {
  private readonly api = inject(CatalogApi);
  private readonly destroy = inject(DestroyRef);
  private revision = 0;
  readonly invitationMode =
    location.pathname === '/accept-invitation' || !!sessionStorage.getItem(PENDING_INVITATION);
  private readonly themes = inject(ThemeService);
  readonly theme = this.themes.mode;
  readonly workspaceView = signal('library');
  readonly navigation = [
    { id: 'library', label: 'Test Library', icon: '◫' },
    { id: 'settings', label: 'Applications', icon: '▦' },
    { id: 'organization', label: 'Organization', icon: '◎' },
  ];
  setTheme(value: string) {
    this.themes.set(value);
  }
  navigate(view: string) {
    this.workspaceView.set(view);
    this.showAdministration.set(view === 'organization');
  }
  selectedName(items: NamedResource[], id: string) {
    return items.find((item) => item.id === id)?.name || '';
  }
  readonly showAdministration = signal(false);
  projectCreated(project: NamedResource) {
    this.projects.update((items) => [...items, project]);
  }
  resourceRenamed(kind: 'organization' | 'project', resource: NamedResource) {
    const collection = kind === 'organization' ? this.organizations : this.projects;
    collection.update((items) => items.map((item) => (item.id === resource.id ? resource : item)));
  }
  readonly session = signal<Session | null>(null);
  readonly organizations = signal<NamedResource[]>([]);
  readonly projects = signal<NamedResource[]>([]);
  readonly applications = signal<NamedResource[]>([]);
  readonly environments = signal<EnvironmentResource[]>([]);
  readonly organizationId = signal('');
  readonly projectId = signal('');
  readonly applicationId = signal('');
  readonly loading = signal(false);
  readonly signInRequired = signal(false);
  readonly error = signal('');

  ngOnInit() {
    if (!this.invitationMode) void this.initialize();
  }

  async initialize() {
    const revision = ++this.revision;
    this.loading.set(true);
    this.error.set('');
    this.signInRequired.set(false);
    this.clearSession();
    try {
      const session = await this.read(this.api.session());
      const organizations = await this.read(this.api.organizations());
      if (revision !== this.revision) return;
      this.session.set(session);
      this.organizations.set(organizations);
    } catch (error) {
      this.fail(error, revision);
    } finally {
      if (revision === this.revision) this.loading.set(false);
    }
  }

  async selectOrganization(id: string) {
    this.showAdministration.set(false);
    this.organizationId.set(id);
    this.projectId.set('');
    this.applicationId.set('');
    this.projects.set([]);
    this.applications.set([]);
    this.environments.set([]);
    await this.load(id ? this.api.projects(id) : null, this.projects);
  }

  async refreshApplications() {
    const project = this.projectId();
    const app = this.applicationId();
    if (!project) return;
    await this.load(this.api.applications(this.organizationId(), project), this.applications);
    if (
      this.projectId() === project &&
      app &&
      this.applications().some((item) => item.id === app)
    ) {
      await this.load(
        this.api.environments(this.organizationId(), project, app),
        this.environments,
      );
    }
  }
  async refreshProjects() {
    const organization = this.organizationId();
    await this.load(this.api.projects(organization), this.projects);
    if (
      this.organizationId() === organization &&
      !this.projects().some((project) => project.id === this.projectId())
    ) {
      this.projectId.set('');
      this.applicationId.set('');
      this.applications.set([]);
      this.environments.set([]);
    }
  }
  async selectProject(id: string) {
    this.projectId.set(id);
    this.applicationId.set('');
    this.applications.set([]);
    this.environments.set([]);
    await this.load(
      id ? this.api.applications(this.organizationId(), id) : null,
      this.applications,
    );
  }

  async selectApplication(id: string) {
    this.applicationId.set(id);
    this.environments.set([]);
    await this.load(
      id ? this.api.environments(this.organizationId(), this.projectId(), id) : null,
      this.environments,
    );
  }

  async logout() {
    const session = this.session();
    if (!session) return;
    const revision = ++this.revision;
    this.loading.set(true);
    try {
      await this.read(this.api.logout(session));
      ++this.revision;
      this.clearSession();
      this.signInRequired.set(true);
    } catch (error) {
      this.fail(error, revision);
    } finally {
      this.loading.set(false);
    }
  }

  private async load<T>(request: Observable<T[]> | null, target: { set(value: T[]): void }) {
    const revision = ++this.revision;
    this.error.set('');
    this.loading.set(!!request);
    if (!request) return;
    try {
      const result = await this.read(request);
      if (revision === this.revision) target.set(result);
    } catch (error) {
      this.fail(error, revision);
    } finally {
      if (revision === this.revision) this.loading.set(false);
    }
  }

  private read<T>(request: Observable<T>) {
    return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroy)));
  }
  private fail(error: unknown, revision: number) {
    if (revision !== this.revision || this.destroy.destroyed) return;
    if (error instanceof HttpErrorResponse && error.status === 401) {
      this.clearSession();
      this.signInRequired.set(true);
      return;
    }
    this.error.set(
      error instanceof HttpErrorResponse && [403, 404].includes(error.status)
        ? 'Your account does not have access to this workspace. Ask your organization administrator for access.'
        : 'The workspace could not be loaded. Check the connection and try again.',
    );
  }
  private clearSession() {
    this.showAdministration.set(false);
    this.session.set(null);
    this.organizations.set([]);
    this.projects.set([]);
    this.applications.set([]);
    this.environments.set([]);
    this.organizationId.set('');
    this.projectId.set('');
    this.applicationId.set('');
  }
}
