import { inject, Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';

export interface NamedResource {
  revision?: number;
  id: string;
  name: string;
}
export interface EnvironmentResource extends NamedResource {
  classification: 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION';
}
export interface Session {
  userId: string;
  subject: string;
  csrfHeaderName: string;
  csrfToken: string;
}

@Injectable({ providedIn: 'root' })
export class CatalogApi {
  private readonly http = inject(HttpClient);
  session() {
    return this.http.get<Session>('/api/session');
  }
  organizations() {
    return this.http.get<NamedResource[]>('/api/organizations');
  }
  projects(org: string) {
    return this.http.get<NamedResource[]>(`${this.base(org)}/projects`);
  }
  applications(org: string, project: string) {
    return this.http.get<NamedResource[]>(
      `${this.base(org)}/projects/${encodeURIComponent(project)}/applications`,
    );
  }
  environments(org: string, project: string, app: string) {
    return this.http.get<EnvironmentResource[]>(
      `${this.base(org)}/projects/${encodeURIComponent(project)}/applications/${encodeURIComponent(app)}/environments`,
    );
  }
  logout(session: Session) {
    return this.http.post(
      '/logout',
      {},
      { headers: { [session.csrfHeaderName]: session.csrfToken }, responseType: 'text' },
    );
  }
  private base(org: string) {
    return `/api/organizations/${encodeURIComponent(org)}`;
  }
}
