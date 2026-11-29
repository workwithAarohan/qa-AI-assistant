import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { App } from './app';

const session = {
  userId: 'alice',
  subject: 'alice',
  csrfHeaderName: 'X-CSRF-TOKEN',
  csrfToken: 'test-token',
};

describe('Workspace access', () => {
  let http: HttpTestingController;
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [App],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('offers sign in for an expired session without requesting tenant data', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    http.expectOne('/api/session').flush({}, { status: 401, statusText: 'Unauthorized' });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('a[href="/login"]')).toBeTruthy();
    expect(fixture.componentInstance.organizations()).toEqual([]);
  });

  it('ignores a slow response from the previously selected organization', async () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    const first = app.selectOrganization('acme');
    const old = http.expectOne('/api/organizations/acme/projects');
    const second = app.selectOrganization('northwind');
    http
      .expectOne('/api/organizations/northwind/projects')
      .flush([{ id: 'new', name: 'New project' }]);
    await second;
    old.flush([{ id: 'old', name: 'Old project' }]);
    await first;
    expect(app.organizationId()).toBe('northwind');
    expect(app.projects()).toEqual([{ id: 'new', name: 'New project' }]);
  });

  it('distinguishes denied access from an empty workspace and clears stale child data', async () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    app.environments.set([{ id: 'secret', name: 'Old environment', classification: 'STAGING' }]);
    const request = app.selectOrganization('restricted');
    http
      .expectOne('/api/organizations/restricted/projects')
      .flush({}, { status: 404, statusText: 'Not found' });
    await request;
    expect(app.environments()).toEqual([]);
    expect(app.error()).toContain('does not have access');
  });

  it('uses the server supplied CSRF token for logout and clears workspace data', async () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    app.session.set(session);
    app.organizations.set([{ id: 'acme', name: 'Acme' }]);
    const logout = app.logout();
    const request = http.expectOne('/logout');
    expect(request.request.method).toBe('POST');
    expect(request.request.headers.get('X-CSRF-TOKEN')).toBe('test-token');
    request.flush('', { status: 204, statusText: 'No content' });
    await logout;
    expect(app.session()).toBeNull();
    expect(app.organizations()).toEqual([]);
    expect(app.signInRequired()).toBe(true);
  });
});
