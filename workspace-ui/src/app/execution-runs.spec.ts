import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ExecutionRuns } from './execution-runs';
const base = '/api/organizations/org/projects/project/applications/app';
describe('Execution run controls', () => {
  afterEach(() => TestBed.inject(HttpTestingController).verify());
  function setup() {
    TestBed.configureTestingModule({
      imports: [ExecutionRuns],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const fixture = TestBed.createComponent(ExecutionRuns);
    for (const [key, value] of Object.entries({
      organization: 'org',
      project: 'project',
      application: 'app',
      planId: 'plan',
      session: { csrfHeaderName: 'X-CSRF-TOKEN', csrfToken: 'csrf' },
    }))
      fixture.componentRef.setInput(key, value);
    return { app: fixture.componentInstance, http: TestBed.inject(HttpTestingController) };
  }
  it('keeps the same request key when a submission cannot be confirmed', async () => {
    const { app, http } = setup();
    app.targets.set([{ id: 'env', name: 'Local', canExecute: true }]);
    let task = app.request(new Event('submit'), 'env');
    let request = http.expectOne(base + '/runs');
    const key = request.request.body.requestKey;
    expect(request.request.headers.get('X-CSRF-TOKEN')).toBe('csrf');
    request.flush({}, { status: 503, statusText: 'Unavailable' });
    await task;
    task = app.request(new Event('submit'), 'env');
    request = http.expectOne(base + '/runs');
    expect(request.request.body.requestKey).toBe(key);
    request.flush({}, { status: 503, statusText: 'Unavailable' });
    await task;
  });
  it('does not queue an environment without execution access', async () => {
    const { app } = setup();
    app.targets.set([{ id: 'env', name: 'Production', canExecute: false }]);
    await app.request(new Event('submit'), 'env');
    expect(app.hasAccess()).toBe(false);
  });
  it('clears run history when access is revoked', async () => {
    const { app, http } = setup();
    const task = app.refresh();
    http.expectOne(base + '/runs').flush({}, { status: 403, statusText: 'Forbidden' });
    http.expectOne(base + '/execution-environments').flush([]);
    await task;
    expect(app.runs()).toEqual([]);
    expect(app.error()).toContain('access changed');
  });
});
