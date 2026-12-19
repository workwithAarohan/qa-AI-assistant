import { TestBed } from '@angular/core/testing';
import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { firstValueFrom } from 'rxjs';
import { sessionExpiryInterceptor } from './session-expiry-interceptor';
import { WorkspaceCatalog } from './workspace-catalog';

describe('Session expiry', () => {
  let http: HttpTestingController;
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(withInterceptors([sessionExpiryInterceptor])), provideHttpClientTesting()] });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());
  it('clears stale workspace data after a child API returns 401 without replaying it', async () => {
    const catalog = TestBed.inject(WorkspaceCatalog);
    catalog.session.set({ userId: 'alice', subject: 'alice', csrfHeaderName: 'X-CSRF-TOKEN', csrfToken: 'token' });
    catalog.organizations.set([{ id: 'org', name: 'Private organization' }]);
    const request = firstValueFrom(TestBed.inject(HttpClient).post('/api/definitions/draft', {}));
    const failed = expect(request).rejects.toMatchObject({ status: 401 });
    http.expectOne('/api/definitions/draft').flush({}, { status: 401, statusText: 'Unauthorized' });
    await failed;
    expect(catalog.session()).toBeNull();
    expect(catalog.organizations()).toEqual([]);
    expect(catalog.signInRequired()).toBe(true);
    http.expectNone('/api/definitions/draft');
  });
  it('does not turn denied access or an external 401 into session expiry', async () => {
    const catalog = TestBed.inject(WorkspaceCatalog);
    for (const [url, status] of [['/api/restricted', 403], ['https://example.test/api/other', 401]] as const) {
      const request = firstValueFrom(TestBed.inject(HttpClient).get(url));
      const failed = expect(request).rejects.toMatchObject({ status });
      http.expectOne(url).flush({}, { status, statusText: 'Denied' });
      await failed;
      expect(catalog.signInRequired()).toBe(false);
    }
  });
  it('ignores an old request that fails after a new session was installed', async () => {
    const catalog = TestBed.inject(WorkspaceCatalog);
    const request = firstValueFrom(TestBed.inject(HttpClient).get('/api/old-request'));
    const failed = expect(request).rejects.toMatchObject({ status: 401 });
    const session = { userId: 'alice', subject: 'alice', csrfHeaderName: 'X-CSRF-TOKEN', csrfToken: 'new-token' };
    catalog.session.set(session);
    http.expectOne('/api/old-request').flush({}, { status: 401, statusText: 'Unauthorized' });
    await failed;
    expect(catalog.session()).toBe(session);
    expect(catalog.signInRequired()).toBe(false);
  });
});
