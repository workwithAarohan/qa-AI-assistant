import { ExecutionRuns } from './execution-runs';
import {
  Component,
  DestroyRef,
  inject,
  input,
  signal,
  output,
  OnInit,
  OnChanges,
  SimpleChanges,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom, Observable } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Session } from './catalog-api';
import type { Definition } from './test-library';
export interface PreparationCase {
  caseId: string;
  version: number;
  definitionHash: string;
  definition: Definition;
}
export interface PlanStep {
  action: string;
  selector: string;
  value: string;
  secretReference: string;
  expectedResult: number | null;
}
export interface PreparedPlan {
  id: string;
  caseId: string;
  version: number;
  definitionVersion: number;
  definitionHash: string;
  authorId: string;
  schemaVersion: number;
  steps: PlanStep[];
  dependencies: { caseId: string; definitionVersion: number; definitionHash: string }[];
  planHash: string;
  decision: string;
  reviewerId: string | null;
  note: string | null;
  createdAt: string;
  stale: boolean;
}
@Component({
  selector: 'app-test-preparation',
  imports: [FormsModule, ExecutionRuns],
  templateUrl: './test-preparation.html',
  styleUrl: './test-preparation.css',
})
export class TestPreparation implements OnInit, OnChanges {
  readonly organization = input.required<string>();
  readonly project = input.required<string>();
  readonly application = input.required<string>();
  readonly session = input.required<Session>();
  readonly testCase = input.required<PreparationCase>();
  readonly canAuthor = input(false);
  readonly canReview = input(false);
  readonly changed = output<void>();
  readonly runPlanId=signal<string|null>(null);
  readonly plans = signal<PreparedPlan[]>([]);
  readonly steps = signal<PlanStep[] | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly conflict = signal(false);
  readonly actions = [
    { id: 'navigate', label: 'Go to page' },
    { id: 'click', label: 'Click element' },
    { id: 'fill', label: 'Fill field' },
    { id: 'select', label: 'Select option' },
    { id: 'press', label: 'Press Enter' },
    { id: 'assertText', label: 'Check exact visible text' },
    { id: 'assertVisible', label: 'Check element is visible' },
    { id: 'assertUrl', label: 'Check page URL' },
  ];
  private readonly http = inject(HttpClient);
  private readonly destroy = inject(DestroyRef);
  private base() {
    return `/api/organizations/${encodeURIComponent(this.organization())}/projects/${encodeURIComponent(this.project())}/applications/${encodeURIComponent(this.application())}/library/cases/${encodeURIComponent(this.testCase().caseId)}/plans`;
  }
  private headers() {
    const s = this.session();
    return { [s.csrfHeaderName]: s.csrfToken };
  }
  private read<T>(request: Observable<T>) {
    return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroy)));
  }
  ngOnChanges(changes: SimpleChanges) {
    const change = changes['testCase'];
    if (
      change &&
      !change.firstChange &&
      (change.previousValue.caseId !== change.currentValue.caseId ||
        change.previousValue.version !== change.currentValue.version ||
        change.previousValue.definitionHash !== change.currentValue.definitionHash)
    ) {
      this.steps.set(null);
      this.plans.set([]);
      this.conflict.set(true);
      this.notice.set(
        'The published definition changed. Reload preparation and compose against the new version.',
      );
    }
  }
  ngOnInit() {
    void this.refresh();
  }
  async refresh() {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      this.plans.set(await this.read(this.http.get<PreparedPlan[]>(this.base())));
      this.conflict.set(false);
    } catch (e) {
      this.fail(e);
    } finally {
      this.busy.set(false);
    }
  }
  assertion(action: string) {
    return ['assertText', 'assertVisible', 'assertUrl'].includes(action);
  }
  url(action: string) {
    return ['navigate', 'assertUrl'].includes(action);
  }
  needsValue(action: string) {
    return ['navigate', 'fill', 'select', 'assertText', 'assertUrl'].includes(action);
  }
  label(action: string) {
    return this.actions.find((item) => item.id === action)?.label || action;
  }
  outcome(index: number | null) {
    return index
      ? this.testCase().definition.expectedResults[index - 1] || 'Earlier definition outcome'
      : '';
  }
  start() {
    if (this.busy() || !this.canAuthor()) return;
    const steps: PlanStep[] = [
      { action: 'navigate', selector: '', value: '/', secretReference: '', expectedResult: null },
    ];
    this.testCase().definition.expectedResults.forEach((text, index) => {
      const selector = text.match(/#[a-zA-Z][a-zA-Z0-9_-]*/)?.[0] || '';
      const literals = [...text.matchAll(/`([^`]+)`|"([^"]+)"|(?<![A-Za-z0-9])'([^'\n]+)'/g)]
        .map((match) => match[1] || match[2] || match[3])
        .filter((value) => !value.startsWith('#') && !value.startsWith('/'));
      if (literals.length)
        for (const value of literals)
          steps.push({
            action: 'assertText',
            selector,
            value,
            secretReference: '',
            expectedResult: index + 1,
          });
      else
        steps.push({
          action: 'assertVisible',
          selector,
          value: '',
          secretReference: '',
          expectedResult: index + 1,
        });
    });
    this.steps.set(steps);
    this.error.set('');
    this.notice.set('');
  }
  copy(plan: PreparedPlan) {
    if (this.busy() || !this.canAuthor()) return;
    this.steps.set(plan.steps.map((step) => ({ ...step })));
    this.notice.set(
      'Review these steps against the current definition before submitting a new proposal.',
    );
  }
  update(index: number, field: keyof PlanStep, value: string | number | null) {
    this.steps.update(
      (items) =>
        items?.map((step, i) =>
          i === index
            ? {
                ...step,
                [field]: value,
                ...(field === 'secretReference' && value ? { value: '' } : {}),
              }
            : step,
        ) || null,
    );
  }
  action(index: number, value: string) {
    this.steps.update(
      (items) =>
        items?.map((step, i) =>
          i === index
            ? {
                action: value,
                selector: this.url(value) ? '' : step.selector,
                value: value === 'press' ? 'Enter' : '',
                secretReference: '',
                expectedResult: null,
              }
            : step,
        ) || null,
    );
  }
  add() {
    this.steps.update((items) =>
      items && items.length < 200
        ? [
            ...items,
            { action: 'click', selector: '', value: '', secretReference: '', expectedResult: null },
          ]
        : items,
    );
  }
  move(index: number, direction: number) {
    this.steps.update((items) => {
      if (!items || index + direction < 0 || index + direction >= items.length) return items;
      const next = [...items];
      [next[index], next[index + direction]] = [next[index + direction], next[index]];
      return next;
    });
  }
  remove(index: number) {
    this.steps.update((items) => items?.filter((_, i) => i !== index) || null);
  }
  async submit(event: Event) {
    event.preventDefault();
    const steps = this.steps();
    if (this.busy() || this.conflict() || !steps || !this.canAuthor()) return;
    const missing = this.testCase().definition.expectedResults.findIndex(
      (_, i) => !steps.some((step) => this.assertion(step.action) && step.expectedResult === i + 1),
    );
    if (missing >= 0) {
      this.error.set(`Expected result ${missing + 1} needs an assertion.`);
      return;
    }
    await this.mutate(
      this.http.post<PreparedPlan>(
        this.base(),
        {
          definitionVersion: this.testCase().version,
          definitionHash: this.testCase().definitionHash,
          steps,
        },
        { headers: this.headers() },
      ),
      'Plan submitted for independent review.',
      () => this.steps.set(null),
    );
  }
  async review(event: Event, plan: PreparedPlan, decision: string, note: string) {
    event.preventDefault();
    if (!note.trim()) {
      this.error.set('Add a review note.');
      return;
    }
    if (
      !this.canReview() ||
      plan.authorId === this.session().userId ||
      plan.decision !== 'AWAITING_REVIEW' ||
      (decision === 'APPROVED' && plan.stale)
    )
      return;
    await this.mutate(
      this.http.post<PreparedPlan>(
        `${this.base()}/${encodeURIComponent(plan.id)}/review`,
        { planHash: plan.planHash, decision, note },
        { headers: this.headers() },
      ),
      'Review saved. Approval is not execution verification.',
    );
  }
  private async mutate(request: Observable<PreparedPlan>, notice: string, after?: () => void) {
    if (this.busy() || this.conflict()) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      await this.read(request);
      if (this.destroy.destroyed) return;
      after?.();
      this.notice.set(notice);
      this.changed.emit();
      try {
        this.plans.set(await this.read(this.http.get<PreparedPlan[]>(this.base())));
      } catch {
        this.error.set('Change saved; reload preparation to see its current state.');
      }
    } catch (e) {
      this.fail(e);
    } finally {
      this.busy.set(false);
    }
  }
  private fail(error: unknown) {
    if (this.destroy.destroyed) return;
    if (error instanceof HttpErrorResponse && error.status === 409) {
      this.conflict.set(true);
      this.error.set(
        'The definition, prerequisites, or review changed. Reload the library and reopen preparation before continuing.',
      );
    } else if (error instanceof HttpErrorResponse && [401, 403, 404].includes(error.status)) {
      this.plans.set([]);
      this.steps.set(null);
      this.conflict.set(true);
      this.error.set('Your access changed or this test is unavailable. Reload the workspace.');
    } else if (error instanceof HttpErrorResponse && error.status === 400)
      this.error.set(
        'Check relative paths, selectors, values, and assertion links. Every expected result needs an assertion; quoted text must be checked in full on its documented selector.',
      );
    else
      this.error.set('The change could not be confirmed. Reload preparation before trying again.');
  }
}
