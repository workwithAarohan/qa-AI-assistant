import {
  Component,
  inject,
  input,
  output,
  signal,
  OnInit,
  DestroyRef,
  ElementRef,
  ViewChild,
  afterNextRender,
  Injector,
  OnChanges,
  SimpleChanges,
} from "@angular/core";
import { HttpClient, HttpErrorResponse } from "@angular/common/http";
import { firstValueFrom } from "rxjs";
import { takeUntilDestroyed } from "@angular/core/rxjs-interop";
import { NamedResource, Session } from "./catalog-api";

@Component({
  selector: "app-rename-resource",
  template: `
    @if (inline() && !editing()) {
      <h1>
        @if (allowed() && resource().revision !== undefined) {
          <button
            #titleButton
            class="editable-title"
            type="button"
            [attr.aria-label]="
              'Rename ' + kind().toLowerCase() + ': ' + resource().name
            "
            (click)="begin()"
          >
            {{ resource().name }} <span aria-hidden="true">✎</span>
          </button>
        } @else {
          {{ resource().name }}
        }
      </h1>
    }
    @if (allowed() && (!inline() || editing())) {
      <form
        (submit)="save($event, name.value)"
        (keydown.escape)="cancel($event)"
      >
        <label [class.sr-only]="inline()" [for]="'rename-' + resource().id"
          >{{ kind() }} name</label
        >
        <input
          #name
          [id]="'rename-' + resource().id"
          [value]="resource().name"
          required
          maxlength="120"
          [disabled]="busy() || conflicted()"
        />
        <button
          type="submit"
          [disabled]="
            busy() || conflicted() || resource().revision === undefined
          "
        >
          {{ busy() ? "Saving…" : "Save" }}
        </button>
        @if (inline()) {
          <button type="button" [disabled]="busy()" (click)="cancel()">
            Cancel
          </button>
        }
      </form>
    }
    @if (message()) {
      <p role="status" class="feedback">{{ message() }}</p>
    }
    @if (error()) {
      <p role="alert" class="feedback error">{{ error() }}</p>
    }
    @if (conflicted()) {
      <button type="button" (click)="reload.emit()">Reload workspace</button>
    }
  `,
  styles: `
    :host {
      display: block;
    }
    h1 {
      font-size: 28px;
      letter-spacing: -1px;
      margin: 10px 0;
      overflow-wrap: anywhere;
    }
    .editable-title {
      font: inherit;
      letter-spacing: inherit;
      font-weight: inherit;
      border: 0;
      padding: 0;
      background: transparent;
      color: var(--text);
      text-align: left;
      cursor: pointer;
    }
    .editable-title span {
      font-size: 18px;
      color: var(--muted);
      opacity: 0.55;
      transition: opacity 160ms;
    }
    .editable-title:hover span,
    .editable-title:focus-visible span {
      opacity: 1;
    }
    .editable-title:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 5px;
      border-radius: 4px;
    }
    form {
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
      margin: 10px 0;
    }
    input,
    button {
      font: inherit;
      padding: 9px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface);
      color: var(--text);
    }
    input {
      min-width: 0;
      max-width: 100%;
      width: 280px;
    }
    button {
      cursor: pointer;
    }
    .feedback {
      font-size: 12px;
      color: var(--muted);
      margin: 6px 0;
    }
    .error {
      color: var(--danger);
    }
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      overflow: hidden;
      clip-path: inset(50%);
    }
    @media (prefers-reduced-motion: reduce) {
      * {
        transition: none !important;
      }
    }
  `,
})
export class RenameResource implements OnInit, OnChanges {
  readonly canRename = input<boolean | undefined>(undefined);
  ngOnChanges(changes: SimpleChanges) {
    if (changes["canRename"] && this.canRename() !== undefined)
      this.allowed.set(this.canRename()!);
    if (
      changes["resource"] &&
      !changes["resource"].firstChange &&
      changes["resource"].previousValue?.id !== this.resource().id
    ) {
      this.editing.set(false);
      this.conflicted.set(false);
      this.error.set("");
      this.message.set("");
    }
  }
  readonly inline = input(false);
  readonly permissionEndpoint = input("");
  readonly editing = signal(false);
  @ViewChild("name") nameInput?: ElementRef<HTMLInputElement>;
  @ViewChild("titleButton") titleButton?: ElementRef<HTMLButtonElement>;
  private readonly injector = inject(Injector);
  begin() {
    this.error.set("");
    this.message.set("");
    this.editing.set(true);
    afterNextRender(
      () => {
        this.nameInput?.nativeElement.focus();
        this.nameInput?.nativeElement.select();
      },
      { injector: this.injector },
    );
  }
  cancel(event?: Event) {
    event?.preventDefault();
    event?.stopPropagation();
    if (this.busy()) return;
    this.editing.set(false);
    this.error.set("");
    afterNextRender(() => this.titleButton?.nativeElement.focus(), {
      injector: this.injector,
    });
  }
  readonly resource = input.required<NamedResource>();
  readonly endpoint = input.required<string>();
  readonly kind = input.required<string>();
  readonly session = input.required<Session>();
  readonly renamed = output<NamedResource>();
  readonly reload = output<void>();
  readonly allowed = signal(false);
  readonly busy = signal(false);
  readonly conflicted = signal(false);
  readonly error = signal("");
  readonly message = signal("");
  private readonly http = inject(HttpClient);
  private readonly destroy = inject(DestroyRef);
  private read<T>(request: import("rxjs").Observable<T>) {
    return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroy)));
  }
  async ngOnInit() {
    if (this.canRename() !== undefined) {
      this.allowed.set(this.canRename()!);
      return;
    }
    try {
      const result = await this.read(
        this.http.get<{ canAdminister: boolean }>(
          `${this.permissionEndpoint() || this.endpoint()}/administration`,
        ),
      );
      this.allowed.set(result.canAdminister);
    } catch {
      if (!this.destroy.destroyed)
        this.error.set("Rename permissions could not be loaded.");
    }
  }
  async save(event: Event, name: string) {
    event.preventDefault();
    const revision = this.resource().revision;
    if (
      this.busy() ||
      this.conflicted() ||
      !this.allowed() ||
      revision === undefined ||
      !name.trim()
    )
      return;
    this.busy.set(true);
    this.error.set("");
    this.message.set("");
    try {
      const session = this.session();
      const result = await this.read(
        this.http.patch<NamedResource>(
          this.endpoint(),
          { name: name.trim(), revision },
          { headers: { [session.csrfHeaderName]: session.csrfToken } },
        ),
      );
      if (this.destroy.destroyed) return;
      this.renamed.emit(result);
      if (this.inline()) {
        this.editing.set(false);
        afterNextRender(() => this.titleButton?.nativeElement.focus(), {
          injector: this.injector,
        });
      }
      this.message.set("Name saved.");
    } catch (error) {
      if (this.destroy.destroyed) return;
      if (error instanceof HttpErrorResponse && error.status === 409) {
        this.conflicted.set(true);
        this.error.set(
          "This name changed since you loaded it. Reload before editing again.",
        );
      } else if (
        error instanceof HttpErrorResponse &&
        [401, 403, 404].includes(error.status)
      ) {
        this.allowed.set(false);
        this.error.set("Your access changed. Reload the workspace.");
      } else this.error.set("Name could not be saved.");
    } finally {
      this.busy.set(false);
    }
  }
}
