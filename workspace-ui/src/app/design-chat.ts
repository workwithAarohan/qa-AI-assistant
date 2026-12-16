import {
  Component,
  DestroyRef,
  inject,
  input,
  signal,
  OnChanges,
  SimpleChanges,
  output,
  ViewChild,
  ElementRef,
  afterNextRender,
  Injector,
} from "@angular/core";
import { FormsModule } from "@angular/forms";
import { RouterLink } from "@angular/router";
import { HttpClient, HttpErrorResponse } from "@angular/common/http";
import { firstValueFrom, Observable } from "rxjs";
import { takeUntilDestroyed } from "@angular/core/rxjs-interop";
import { Session } from "./catalog-api";
import { Definition } from "./test-library";
interface Summary {
  id: string;
  title: string;
  revision: number;
  provider: string;
  updatedAt: string;
}
interface Message {
  id: string;
  role: string;
  content: string;
  provider: string;
  model: string;
  createdAt: string;
}
interface Proposal {
  id: string;
  messageId: string;
  definition: Definition;
  draftId: string | null;
  savedDefinition: Definition | null;
}
interface Conversation extends Summary {
  messages: Message[];
  proposals: Proposal[];
}
@Component({
  selector: "app-design-chat",
  imports: [FormsModule, RouterLink],
  templateUrl: "./design-chat.html",
  styleUrl: "./design-chat.css",
})
export class DesignChat implements OnChanges {
  readonly organization = input.required<string>();
  readonly project = input.required<string>();
  readonly application = input.required<string>();
  readonly session = input.required<Session>();
  readonly sessions = signal<Summary[]>([]);
  readonly active = signal<Conversation | null>(null);
  readonly selected = signal("");
  readonly composer = signal("");
  readonly capabilities = signal({
    available: false,
    demoAvailable: false,
    provider: "disabled",
  });
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly error = signal("");
  readonly notice = signal("");
  readonly conflict = signal(false);
  readonly edits = signal<Record<string, Definition>>({});
  readonly changed = signal(new Set<string>());
  readonly draftSaved = output<void>();
  @ViewChild("messageList") messages?: ElementRef<HTMLElement>;
  private readonly injector = inject(Injector);
  private readonly http = inject(HttpClient);
  private readonly destroy = inject(DestroyRef);
  private generation = 0;
  readonly starters = [
    "Cover successful checkout and declined payments",
    "Add duplicate-submission edge cases",
    "What acceptance criteria should I clarify?",
  ];
  ngOnChanges(changes: SimpleChanges) {
    if (changes["organization"] || changes["project"] || changes["application"])
      void this.load();
  }
  private base() {
    return `/api/organizations/${encodeURIComponent(this.organization())}/projects/${encodeURIComponent(this.project())}/applications/${encodeURIComponent(this.application())}/design-chat`;
  }
  private headers() {
    const session = this.session();
    return { [session.csrfHeaderName]: session.csrfToken };
  }
  private read<T>(request: Observable<T>) {
    return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroy)));
  }
  hasUnsavedWork() {
    return !!this.composer().trim() || this.changed().size > 0;
  }
  private accept(conversation: Conversation) {
    this.active.set(conversation);
    this.sessions.update((items) =>
      [conversation, ...items.filter((x) => x.id !== conversation.id)].slice(
        0,
        50,
      ),
    );
    this.selected.set(
      conversation.proposals.find((x) => !x.draftId)?.id ||
        conversation.proposals[0]?.id ||
        "",
    );
    this.conflict.set(false);
    afterNextRender(
      () => {
        const list = this.messages?.nativeElement;
        if (list) list.scrollTop = list.scrollHeight;
      },
      { injector: this.injector },
    );
  }
  async load() {
    const generation = ++this.generation;
    this.active.set(null);
    this.sessions.set([]);
    this.edits.set({});
    this.changed.set(new Set());
    this.composer.set("");
    this.loading.set(true);
    this.busy.set(false);
    this.error.set("");
    try {
      const base = this.base();
      const capabilities = await this.read(
        this.http.get<{
          available: boolean;
          demoAvailable: boolean;
          provider: string;
        }>(base + "/capabilities"),
      );
      if (generation !== this.generation) return;
      this.capabilities.set(capabilities);
      const sessions = await this.read(
        this.http.get<Summary[]>(base + "/sessions"),
      );
      if (generation !== this.generation) return;
      this.sessions.set(sessions);
      if (sessions.length) {
        const conversation = await this.read(
          this.http.get<Conversation>(base + "/sessions/" + sessions[0].id),
        );
        if (generation === this.generation) this.accept(conversation);
      }
    } catch (error) {
      if (generation === this.generation) this.fail(error);
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }
  private fail(error: unknown) {
    if (this.destroy.destroyed) return;
    const status = error instanceof HttpErrorResponse ? error.status : 0;
    this.conflict.set(status === 409);
    this.error.set(
      status === 409
        ? "This conversation changed in another tab. Reload before continuing."
        : status === 403
          ? "Test author access is required to use private design conversations."
          : status === 401 || status === 404
            ? "This conversation is unavailable or your access changed."
            : status === 503
              ? "The AI provider is unavailable. Your conversation is unchanged; try again later."
              : "The request could not be completed. Your input is preserved; check the fields and try again.",
    );
    if ([401, 403, 404].includes(status)) {
      this.active.set(null);
      this.sessions.set([]);
      this.edits.set({});
      this.changed.set(new Set());
    }
  }
  private async perform(work: (base: string) => Promise<void>) {
    if (this.busy() || this.conflict()) return;
    const generation = this.generation;
    this.busy.set(true);
    this.error.set("");
    this.notice.set("");
    try {
      await work(this.base());
    } catch (error) {
      if (generation === this.generation) this.fail(error);
    } finally {
      if (generation === this.generation) this.busy.set(false);
    }
  }
  async open(id: string) {
    if (this.busy() || id === this.active()?.id) return;
    if (
      this.hasUnsavedWork() &&
      !window.confirm(
        "Switch conversation? Unsaved proposal edits and message text will be discarded.",
      )
    )
      return;
    const generation = this.generation;
    await this.perform(async (base) => {
      const conversation = await this.read(
        this.http.get<Conversation>(
          base + "/sessions/" + encodeURIComponent(id),
        ),
      );
      if (generation !== this.generation) return;
      this.edits.set({});
      this.changed.set(new Set());
      this.composer.set("");
      this.accept(conversation);
    });
  }
  async newConversation(example = false) {
    if (
      this.hasUnsavedWork() &&
      !window.confirm(
        "Start a new conversation? Unsaved proposal edits and message text will be discarded.",
      )
    )
      return;
    if(this.busy())return;
    if(!example){this.active.set(null);this.selected.set('');this.edits.set({});this.changed.set(new Set());this.composer.set('');this.conflict.set(false);this.error.set('');this.notice.set('');return;}
    const generation = this.generation;
    await this.perform(async (base) => {
      const conversation = await this.read(
        this.http.post<Conversation>(
          base + "/sessions",
          {
            title: example
              ? "Checkout coverage · sample"
              : "Untitled test design",
            example,
          },
          { headers: this.headers() },
        ),
      );
      if (generation !== this.generation) return;
      this.edits.set({});
      this.changed.set(new Set());
      this.composer.set("");
      this.accept(conversation);
    });
  }
  async send(event?: Event) {
    event?.preventDefault();
    const text = this.composer().trim();
    if (!text || this.busy() || !this.capabilities().available) return;
    const generation = this.generation;
    await this.perform(async (base) => {
      let conversation = this.active();
      if (!conversation) {
        conversation = await this.read(
          this.http.post<Conversation>(
            base + "/sessions",
            { title: text.slice(0, 120), example: false },
            { headers: this.headers() },
          ),
        );
        if (generation !== this.generation) return;
        this.accept(conversation);
      }
      const result = await this.read(
        this.http.post<Conversation>(
          base + "/sessions/" + conversation.id + "/messages",
          { message: text, revision: conversation.revision },
          { headers: this.headers() },
        ),
      );
      if (generation !== this.generation) return;
      this.accept(result);
      this.composer.set("");
    });
  }
  proposal() {
    return this.active()?.proposals.find((x) => x.id === this.selected());
  }
  definition() {
    const proposal = this.proposal();
    return proposal
      ? this.edits()[proposal.id] ||
          proposal.savedDefinition ||
          proposal.definition
      : null;
  }
  edit(field: keyof Definition, value: string) {
    const proposal = this.proposal(),
      definition = this.definition();
    if (!proposal || !definition || proposal.draftId) return;
    const parsed = ["expectedResults", "preconditions"].includes(field)
      ? value.split("\n")
      : value;
    this.edits.update((items) => ({
      ...items,
      [proposal.id]: { ...definition, [field]: parsed },
    }));
    this.changed.update((items) => new Set([...items, proposal.id]));
  }
  async save() {
    const conversation = this.active(),
      proposal = this.proposal(),
      definition = this.definition();
    if (!conversation || !proposal || !definition || proposal.draftId) return;
    const generation = this.generation;
    const id = proposal.id;
    await this.perform(async (base) => {
      const result = await this.read(
        this.http.post<Conversation>(
          base + "/sessions/" + conversation.id + "/proposals/" + id + "/save",
          { revision: conversation.revision, definition },
          { headers: this.headers() },
        ),
      );
      if (generation !== this.generation) return;
      this.accept(result);
      this.selected.set(id);
      this.changed.update((items) => {
        const next = new Set(items);
        next.delete(id);
        return next;
      });
      this.edits.update((items) => {
        const next = { ...items };
        delete next[id];
        return next;
      });
      this.notice.set(
        "Saved as your private draft. Open it in the Test Library when you are ready for review.",
      );
      this.draftSaved.emit();
    });
  }
  libraryLink() {
    return [
      "/workspace",
      this.organization(),
      this.project(),
      this.application(),
      "tests",
    ];
  }
}
