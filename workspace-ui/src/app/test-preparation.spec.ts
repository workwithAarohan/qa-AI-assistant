import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestPreparation, PreparedPlan, PreparationCase } from './test-preparation';
const base = '/api/organizations/org/projects/project/applications/app/library/cases/case/plans';
const testCase: PreparationCase = {
  caseId: 'case',
  version: 3,
  definitionHash: 'definition-hash',
  definition: {
    featureName: 'Login',
    title: 'Sign in',
    objective: 'Verify login',
    preconditions: [],
    expectedResults: ['#welcome shows "Welcome, Alice"'],
    dependencies: [],
    priority: 'high',
    sourceReference: null,
  },
};
const plan: PreparedPlan = {
  id: 'plan',
  caseId: 'case',
  version: 1,
  definitionVersion: 3,
  definitionHash: 'definition-hash',
  authorId: 'author',
  schemaVersion: 1,
  steps: [
    {
      action: 'navigate',
      selector: '',
      value: '/login',
      secretReference: '',
      expectedResult: null,
    },
    {
      action: 'assertText',
      selector: '#welcome',
      value: 'Welcome, Alice',
      secretReference: '',
      expectedResult: 1,
    },
  ],
  dependencies: [],
  planHash: 'plan-hash',
  decision: 'AWAITING_REVIEW',
  reviewerId: null,
  note: null,
  createdAt: 'today',
  stale: false,
};
describe('Test preparation', () => {
  afterEach(() => TestBed.inject(HttpTestingController).verify());
  function setup() {
    TestBed.configureTestingModule({
      imports: [TestPreparation],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const fixture = TestBed.createComponent(TestPreparation);
    fixture.componentRef.setInput('organization', 'org');
    fixture.componentRef.setInput('project', 'project');
    fixture.componentRef.setInput('application', 'app');
    fixture.componentRef.setInput('testCase', testCase);
    fixture.componentRef.setInput('session', {
      userId: 'reviewer',
      csrfHeaderName: 'X-CSRF-TOKEN',
      csrfToken: 'csrf',
    });
    fixture.componentRef.setInput('canAuthor', true);
    fixture.componentRef.setInput('canReview', true);
    return { fixture, app: fixture.componentInstance, http: TestBed.inject(HttpTestingController) };
  }
  it('creates only a starter from documented selectors and exact text', () => {
    const { app } = setup();
    app.start();
    expect(app.steps()?.[1]).toEqual({
      action: 'assertText',
      selector: '#welcome',
      value: 'Welcome, Alice',
      secretReference: '',
      expectedResult: 1,
    });
    expect(app.plans()).toEqual([]);
  });
  it('authors Enter submission without exposing arbitrary keyboard commands', () => {
    const { app } = setup();
    app.steps.set([{ action: 'fill', selector: '.new-todo', value: 'Task', secretReference: '', expectedResult: null }]);
    app.action(0, 'press');
    expect(app.steps()?.[0]).toEqual({ action: 'press', selector: '.new-todo', value: 'Enter', secretReference: '', expectedResult: null });
    expect(app.needsValue('press')).toBe(false);
    expect(app.label('press')).toBe('Press Enter');
  });
  it('submits the exact definition snapshot and CSRF token', async () => {
    const { app, http } = setup();
    app.steps.set(plan.steps);
    const task = app.submit(new Event('submit'));
    const request = http.expectOne(base);
    expect(request.request.headers.get('X-CSRF-TOKEN')).toBe('csrf');
    expect(request.request.body).toEqual({
      definitionVersion: 3,
      definitionHash: 'definition-hash',
      steps: plan.steps,
    });
    request.flush(plan);
    await Promise.resolve();
    http.expectOne(base).flush([plan]);
    await task;
    expect(app.steps()).toBeNull();
    expect(app.notice()).toContain('independent review');
  });
  it('binds review to the hash and blocks retries after a conflict', async () => {
    const { app, http } = setup();
    const task = app.review(new Event('submit'), plan, 'APPROVED', 'Reviewed');
    const request = http.expectOne(base + '/plan/review');
    expect(request.request.body).toEqual({
      planHash: 'plan-hash',
      decision: 'APPROVED',
      note: 'Reviewed',
    });
    request.flush({}, { status: 409, statusText: 'Conflict' });
    await task;
    expect(app.conflict()).toBe(true);
    await app.review(new Event('submit'), plan, 'APPROVED', 'Retry');
  });
  it('refuses self approval, stale approval, and incomplete coverage', async () => {
    const { app } = setup();
    await app.review(new Event('submit'), { ...plan, authorId: 'reviewer' }, 'APPROVED', 'Self');
    await app.review(new Event('submit'), { ...plan, stale: true }, 'APPROVED', 'Stale');
    app.steps.set([plan.steps[0]]);
    await app.submit(new Event('submit'));
    expect(app.error()).toContain('result 1');
  });
  it('clears plan content when project access is revoked', async () => {
    const { app, http } = setup();
    app.plans.set([plan]);
    app.steps.set(plan.steps);
    const task = app.refresh();
    http.expectOne(base).flush({}, { status: 403, statusText: 'Forbidden' });
    await task;
    expect(app.plans()).toEqual([]);
    expect(app.steps()).toBeNull();
    expect(app.conflict()).toBe(true);
  });
  it('renders a starter without a model request and cancels without saving', async () => {
    const { fixture, app, http } = setup();
    fixture.detectChanges();
    http.expectOne(base).flush([]);
    await fixture.whenStable();
    fixture.detectChanges();
    const page = fixture.nativeElement as HTMLElement;
    Array.from(page.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.includes('Prepare new plan'))!
      .click();
    fixture.detectChanges();
    expect(page.querySelectorAll('fieldset').length).toBe(2);
    Array.from(page.querySelectorAll<HTMLButtonElement>('form button'))
      .find((button) => button.textContent?.trim() === 'Cancel')!
      .click();
    fixture.detectChanges();
    expect(app.steps()).toBeNull();
  });
  it('clears composed steps when the published definition changes', async () => {
    const { fixture, app, http } = setup();
    fixture.detectChanges();
    http.expectOne(base).flush([]);
    await fixture.whenStable();
    app.start();
    fixture.componentRef.setInput('testCase', {
      ...testCase,
      version: 4,
      definitionHash: 'new-hash',
    });
    fixture.detectChanges();
    expect(app.steps()).toBeNull();
    expect(app.conflict()).toBe(true);
  });
  it('removes a literal when a fill step switches to a secret reference', () => {
    const { app } = setup();
    app.steps.set([
      {
        action: 'fill',
        selector: '#password',
        value: 'test-value',
        secretReference: '',
        expectedResult: null,
      },
    ]);
    app.update(0, 'secretReference', 'secret://org/password');
    expect(app.steps()?.[0].value).toBe('');
  });
});
