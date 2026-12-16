import { Component, DestroyRef, inject, input, signal, OnInit } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom, Observable } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Session } from './catalog-api';
interface Target {
  id: string;
  name: string;
  canExecute: boolean;
}
interface Run {
  id: string;
  planId: string;
  environmentId: string;
  configurationVersion: number;
  status: string;
  createdAt: string;
  result: string | null;
  canCancel: boolean;
}
@Component({
  selector: 'app-execution-runs',
  template: ` <section aria-label="Execution runs">
    <h4>{{planId()?'Run this approved plan':'Application execution history'}}</h4>
    <p>
      Each run records its exact plan and environment configuration. Results are reported by the
      environment’s runner.
    </p>
    @if (error()) {
      <p role="alert">{{ error() }}</p>
    }
    @if (notice()) {
      <p role="status">{{ notice() }}</p>
    }
    @if(planId()){
    <form (submit)="request($event, target.value)">
      <label for="run-environment">Execution environment</label
      ><select id="run-environment" #target required [disabled]="busy()">
        <option value="">Choose environment</option>
        @for (item of targets(); track item.id) {
          <option [value]="item.id" [disabled]="!item.canExecute">
            {{ item.name }}{{ item.canExecute ? '' : ' · execution access required' }}
          </option>
        }</select
      ><button type="submit" [disabled]="busy() || !hasAccess()">Queue run</button>
    </form>
    @if (!hasAccess()) {
      <p>An Executor project role and an environment execution grant are required.</p>
    }
    }
    <button type="button" [disabled]="busy()" (click)="refresh()">Refresh runs</button>
    @for (run of runs(); track run.id) {
      <article>
        <strong class="run-status" [class.passed]="run.status==='PASSED'" [class.failed]="['FAILED','ERROR','LOST'].includes(run.status)">{{ run.status }}</strong>
        <p>
          {{ environmentName(run.environmentId) }} · Configuration {{ run.configurationVersion }} ·
          {{ run.createdAt }}
        </p>
        <small>Run {{ run.id }}</small>
        @if (run.status === 'QUEUED') {
          <p>Waiting for a runner in this environment’s pool.</p>
        }
        @if (run.canCancel && ['QUEUED', 'RUNNING'].includes(run.status)) {
          <button type="button" [disabled]="busy()" (click)="cancel(run)">Cancel run</button>
        }
        @if (run.result) {
          <details>
            <summary>Step results</summary>
            <ol>
              @for (step of steps(run); track step.step) {
                <li>Step {{ step.step }} · {{ step.status }} · {{ step.durationMs }} ms</li>
              }
            </ol>
          </details>
        }
      </article>
    } @empty {
      <p>No matching runs in the latest 100 application executions.</p>
    }
  </section>`,
  styles: `
    .run-status{display:inline-block;padding:5px 9px;border-radius:6px;font-size:11px;background:var(--surface-hover);color:var(--muted)}
    .run-status.passed{background:var(--success-soft);color:var(--success)}
    .run-status.failed{background:var(--danger-soft);color:var(--danger)}

    section {
      margin: 18px 0;
      padding: 18px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    p,
    li,
    small {
      font-size: 12px;
      line-height: 1.8;
      color: var(--muted);
      overflow-wrap: anywhere;
    }
    h4 {
      margin: 0;
    }
    form {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      margin: 18px 0;
    }
    button,
    select {
      padding: 10px;
      border: 1px solid var(--border);
      border-radius: 7px;
      background: var(--surface);
      color: var(--text);
      font: inherit;
      font-size: 12px;
    }
    button[type='submit'] {
      background: var(--accent);
      color: var(--on-accent);
    }
    article {
      border-top: 1px solid var(--border);
      padding: 18px 0;
      margin-top: 18px;
    }
    [role='alert'] {
      color: var(--danger);
    }
    [role='status'] {
      color: var(--success);
    }
    summary {
      cursor: pointer;
    }
    @media (max-width: 640px) {
      form {
        align-items: stretch;
        flex-direction: column;
      }
    }
  `,
})
export class ExecutionRuns implements OnInit {
  readonly organization = input.required<string>();
  readonly project = input.required<string>();
  readonly application = input.required<string>();
  readonly planId = input<string|null>(null);
  readonly session = input.required<Session>();
  readonly runs = signal<Run[]>([]);
  readonly targets = signal<Target[]>([]);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  private key = crypto.randomUUID();
  private readonly http = inject(HttpClient);
  private readonly destroy = inject(DestroyRef);
  private timer?: ReturnType<typeof setTimeout>;
  private base() {
    return `/api/organizations/${this.organization()}/projects/${this.project()}/applications/${this.application()}`;
  }
  private read<T>(request: Observable<T>) {
    return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroy)));
  }
  private headers() {
    const s = this.session();
    return { [s.csrfHeaderName]: s.csrfToken };
  }
  ngOnInit() {
    this.destroy.onDestroy(() => clearTimeout(this.timer));
    void this.refresh();
  }
  hasAccess() {
    return this.targets().some((item) => item.canExecute);
  }
  environmentName(id: string) {
    return this.targets().find((item) => item.id === id)?.name || 'Environment';
  }
  steps(run: Run): { step: number; status: string; durationMs: number }[] {
    try {
      return JSON.parse(run.result || '{}').steps || [];
    } catch {
      return [];
    }
  }
  async refresh() {
    if (this.busy()) return;
    clearTimeout(this.timer);
    this.busy.set(true);
    this.error.set('');
    try {
      const [runs, targets] = await Promise.all([
        this.read(this.http.get<Run[]>(this.base() + '/runs')),
        this.read(this.http.get<Target[]>(this.base() + '/execution-environments')),
      ]);
      this.runs.set(runs.filter((run) => !this.planId() || run.planId === this.planId()));
      this.targets.set(targets);
      if (this.runs().some((run) => ['QUEUED', 'RUNNING'].includes(run.status)))
        this.timer = setTimeout(() => {
          if (!this.destroy.destroyed) void this.refresh();
        }, 3000);
    } catch (e) {
      this.failure(e);
    } finally {
      this.busy.set(false);
    }
  }
  async request(event: Event, environmentId: string) {
    event.preventDefault();
    if (this.busy() || !this.planId() || !this.targets().some((item) => item.id === environmentId && item.canExecute))
      return;
    await this.mutate(
      this.http.post(
        this.base() + '/runs',
        { planId: this.planId(), environmentId, requestKey: this.key },
        { headers: this.headers() },
      ),
    );
  }
  async cancel(run: Run) {
    if (!run.canCancel) return;
    await this.mutate(
      this.http.post(this.base() + '/runs/' + run.id + '/cancel', {}, { headers: this.headers() }),
    );
  }
  private async mutate(request: Observable<unknown>) {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      await this.read(request);
      this.key = crypto.randomUUID();
      this.notice.set('Execution request saved.');
    } catch (e) {
      this.failure(e);
    } finally {
      this.busy.set(false);
    }
    if (!this.error()) await this.refresh();
  }
  private failure(e: unknown) {
    if (this.destroy.destroyed) return;
    if (e instanceof HttpErrorResponse && [401, 403, 404].includes(e.status)) {
      this.runs.set([]);
      this.targets.set([]);
      this.error.set('Execution access changed. Reload the workspace.');
    } else if (e instanceof HttpErrorResponse && e.status === 409)
      this.error.set('Approval, environment, or run changed. Reload before trying again.');
    else if (e instanceof HttpErrorResponse && e.status === 400)
      this.error.set(
        'Check the environment runner pool. Prerequisite and secret resolution are not available on this runner yet.',
      );
    else this.error.set('The request could not be confirmed. Refresh runs before retrying.');
  }
}
