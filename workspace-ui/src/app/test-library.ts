import { AiMark } from "./ai-mark";
import { TestPreparation } from "./test-preparation";
import {
  Component,
  DestroyRef,
  inject,
  input,
  signal,
  OnInit,
  OnChanges,
  SimpleChanges,
  ViewChild,
} from "@angular/core";
import { HttpClient, HttpErrorResponse } from "@angular/common/http";
import { firstValueFrom, Observable } from "rxjs";
import { takeUntilDestroyed } from "@angular/core/rxjs-interop";
import { Session } from "./catalog-api";
import {
  prepareLegacyLibrary,
  ImportPreview,
} from "../../../shared/library-migration.js";
export interface Definition {
  featureName: string;
  title: string;
  objective: string;
  preconditions: string[];
  expectedResults: string[];
  dependencies: string[];
  priority: string;
  sourceReference: string | null;
}
export interface Draft {
  id: string;
  authorId: string;
  revision: number;
  submitted: boolean;
  targetCaseId: string | null;
  baseVersion: number;
  publishedCaseId: string | null;
  publishedVersion: number | null;
  definition: Definition;
  definitionHash: string;
  unresolvedDependencies: string[];
}
interface Published {
  caseId: string;
  version: number;
  definition: Definition;
  definitionHash: string;
  authorId: string;
  reviewerId: string;
  status: string;
  stepReadiness: string;
  createdAt: string;
}
interface Review {
  id: string;
  draftId: string;
  revision: number;
  decision: string;
  note: string;
  definitionHash: string;
  createdAt: string;
}
interface Editor {
  draft: Draft | null;
  definition: Definition;
  targetCaseId: string | null;
  baseVersion: number;
}
@Component({
  selector: "app-test-library",
  imports: [AiMark, TestPreparation],
  templateUrl: "./test-library.html",
  styleUrl: "./test-library.css",
})
export class TestLibrary implements OnInit, OnChanges {
  readonly editorDirty = signal(false);
  @ViewChild(TestPreparation) preparationEditor?: TestPreparation;
  hasUnsavedWork() {
    return (
      (!!this.editor() && this.editorDirty()) ||
      !!this.preparationEditor?.steps()
    );
  }
  readonly initialDraft = input("");
  readonly initialView = input("published");
  readonly focusedReviews = input(false);
  ngOnChanges(changes: SimpleChanges) {
    if (changes["initialView"]) {
      this.view.set(this.initialView());
      this.editor.set(null);
      this.selectedDraftId.set(null);
    }
  }
  readonly organization = input.required<string>();
  readonly project = input.required<string>();
  readonly application = input.required<string>();
  readonly session = input.required<Session>();
  async refreshReadiness() {
    try {
      const items = await this.read(this.http.get<Published[]>(this.base()));
      this.library.set(items);
    } catch {
      this.error.set(
        "Plan saved. Reload the library to refresh preparation status.",
      );
    }
  }
  readonly view = signal("published");
  readonly query = signal("");
  readonly readiness = signal("all");
  readonly priorityFilter = signal("all");
  readonly selectedCaseId = signal<string | null>(null);
  readonly selectedDraftId = signal<string | null>(null);
  readonly tabs = [
    { id: "published", label: "Published tests" },
    { id: "drafts", label: "My drafts" },
    { id: "reviews", label: "Reviews" },
    { id: "import", label: "Import library" },
  ];
  filteredLibrary() {
    const q = this.query().trim().toLowerCase();
    return this.library().filter(
      (item) =>
        (this.readiness() === "all" ||
          item.stepReadiness === this.readiness()) &&
        (this.priorityFilter() === "all" ||
          item.definition.priority === this.priorityFilter()) &&
        `${item.definition.title} ${item.definition.featureName} ${item.definition.objective}`
          .toLowerCase()
          .includes(q),
    );
  }
  selectedCase() {
    return this.library().find((item) => item.caseId === this.selectedCaseId());
  }
  openCase(id: string) {
    this.selectedCaseId.set(id);
    this.preparingCaseId.set(null);
    this.versions.set([]);
  }
  preparedCount() {
    return this.library().filter((item) => item.stepReadiness === "prepared")
      .length;
  }
  pendingCount() {
    return this.drafts().filter(
      (item) => item.submitted && !item.publishedVersion,
    ).length;
  }
  visibleDrafts() {
    return this.drafts().filter(
      (item) =>
        !item.publishedVersion &&
        (this.view() === "reviews"
          ? item.submitted
          : item.authorId === this.session().userId),
    );
  }
  readonly preparingCaseId = signal<string | null>(null);
  readonly library = signal<Published[]>([]);
  readonly drafts = signal<Draft[]>([]);
  readonly reviews = signal<Review[]>([]);
  readonly versions = signal<Published[]>([]);
  readonly capabilities = signal({ canAuthor: false, canReview: false });
  readonly editor = signal<Editor | null>(null);
  readonly error = signal("");
  readonly notice = signal("");
  readonly busy = signal(false);
  readonly conflict = signal(false);
  readonly importPreview = signal<ImportPreview | null>(null);
  readonly selectedImports = signal(new Set<number>());
  readonly priorities = ["low", "medium", "high", "critical"];
  private file: File | null = null;
  private readonly http = inject(HttpClient);
  private readonly destroy = inject(DestroyRef);
  private base() {
    return `/api/organizations/${encodeURIComponent(this.organization())}/projects/${encodeURIComponent(this.project())}/applications/${encodeURIComponent(this.application())}/library`;
  }
  private read<T>(request: Observable<T>) {
    return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroy)));
  }
  private headers() {
    const session = this.session();
    return { [session.csrfHeaderName]: session.csrfToken };
  }
  dependencyName(id: string) {
    return (
      this.library().find((item) => item.caseId === id)?.definition.title || id
    );
  }
  ngOnInit() {
    void this.refresh();
  }
  private async load() {
    const [library, drafts, reviews, capabilities] = await Promise.all([
      this.read(this.http.get<Published[]>(this.base())),
      this.read(this.http.get<Draft[]>(this.base() + "/drafts")),
      this.read(this.http.get<Review[]>(this.base() + "/reviews")),
      this.read(
        this.http.get<{ canAuthor: boolean; canReview: boolean }>(
          this.base() + "/capabilities",
        ),
      ),
    ]);
    this.library.set(library);
    this.drafts.set(drafts);
    this.reviews.set(reviews);
    this.capabilities.set(capabilities);
  }
  async refresh() {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set("");
    try {
      await this.load();
      this.editor.set(null);
      this.versions.set([]);
      this.conflict.set(false);
      const selected = this.drafts().find(
        (item) =>
          item.id === this.initialDraft() &&
          item.authorId === this.session().userId,
      );
      if (selected) {
        this.view.set("drafts");
        this.selectedDraftId.set(selected.id);
        this.edit(selected);
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.busy.set(false);
    }
  }
  private fail(error: unknown) {
    if (this.destroy.destroyed) return;
    if (error instanceof HttpErrorResponse && error.status === 409) {
      this.conflict.set(true);
      this.error.set(
        "Definition or review changed. Reload the library before retrying.",
      );
    } else if (
      error instanceof HttpErrorResponse &&
      [401, 403, 404].includes(error.status)
    ) {
      this.library.set([]);
      this.drafts.set([]);
      this.reviews.set([]);
      this.versions.set([]);
      this.editor.set(null);
      this.capabilities.set({ canAuthor: false, canReview: false });
      this.importPreview.set(null);
      this.error.set(
        "Your access changed or this resource is unavailable. Reload the workspace.",
      );
    } else
      this.error.set(
        "The operation could not be completed. Check required fields, dependency mappings and the current review state.",
      );
  }
  private async mutate<T>(request: Observable<T>, after?: (result: T) => void) {
    if (this.busy() || this.conflict()) return;
    this.busy.set(true);
    this.error.set("");
    this.notice.set("");
    try {
      const result = await this.read(request);
      if (this.destroy.destroyed) return;
      after?.(result);
      this.notice.set("Change saved and audited.");
      try {
        await this.load();
      } catch (error) {
        this.fail(error);
        this.notice.set("Change saved; library refresh failed.");
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.busy.set(false);
    }
  }
  newDraft() {
    this.editorDirty.set(false);
    this.editor.set({
      draft: null,
      targetCaseId: null,
      baseVersion: 0,
      definition: {
        featureName: "General",
        title: "",
        objective: "",
        preconditions: [],
        expectedResults: [],
        dependencies: [],
        priority: "medium",
        sourceReference: null,
      },
    });
  }
  amend(item: Published) {
    this.editorDirty.set(false);
    this.editor.set({
      draft: null,
      targetCaseId: item.caseId,
      baseVersion: item.version,
      definition: item.definition,
    });
  }
  edit(draft: Draft) {
    this.editorDirty.set(false);
    this.editor.set({
      draft,
      targetCaseId: draft.targetCaseId,
      baseVersion: draft.baseVersion,
      definition: draft.definition,
    });
  }
  save(
    event: Event,
    featureName: string,
    title: string,
    objective: string,
    preconditions: string,
    expectedResults: string,
    dependencies: HTMLSelectElement,
    priority: string,
  ) {
    event.preventDefault();
    const current = this.editor();
    if (!current || !this.capabilities().canAuthor) return;
    const lines = (value: string) =>
      value
        .split("\n")
        .map((item) => item.trim())
        .filter(Boolean);
    const definition = {
      featureName,
      title,
      objective,
      preconditions: lines(preconditions),
      expectedResults: lines(expectedResults),
      dependencies: Array.from(dependencies.selectedOptions).map(
        (option) => option.value,
      ),
      priority,
      sourceReference: current.definition.sourceReference,
    };
    const body = {
      definition,
      targetCaseId: current.targetCaseId,
      baseVersion: current.baseVersion,
      revision: current.draft?.revision,
    };
    const request = current.draft
      ? this.http.put<Draft>(
          this.base() + "/drafts/" + current.draft.id,
          body,
          {
            headers: this.headers(),
          },
        )
      : this.http.post<Draft>(this.base() + "/drafts", body, {
          headers: this.headers(),
        });
    return this.mutate(request, (result) => this.edit(result));
  }
  submit(draft: Draft) {
    return this.mutate(
      this.http.post<Draft>(
        this.base() + "/drafts/" + draft.id + "/submit",
        { revision: draft.revision },
        { headers: this.headers() },
      ),
      (result) => {
        if (this.editor()?.draft?.id === result.id) this.editor.set(null);
      },
    );
  }
  review(event: Event, draft: Draft, decision: string, note: string) {
    event.preventDefault();
    return this.decide(draft, decision, note);
  }
  requestChanges(draft: Draft, note: string) {
    return this.decide(draft, "CHANGES_REQUESTED", note);
  }
  private decide(draft: Draft, decision: string, note: string) {
    if (!note.trim()) {
      this.error.set("Add a review note.");
      return;
    }
    return this.mutate(
      this.http.post(
        this.base() + "/drafts/" + draft.id + "/review",
        {
          revision: draft.revision,
          definitionHash: draft.definitionHash,
          decision,
          note,
        },
        { headers: this.headers() },
      ),
    );
  }
  resolve(event: Event, draft: Draft) {
    event.preventDefault();
    const values = new FormData(event.target as HTMLFormElement);
    const mapping = Object.fromEntries(
      draft.unresolvedDependencies.map((id) => [id, values.get(id)]),
    );
    return this.mutate(
      this.http.post<Draft>(
        this.base() + "/drafts/" + draft.id + "/resolve-dependencies",
        { revision: draft.revision, mapping },
        { headers: this.headers() },
      ),
      (result) => {
        if (this.editor()?.draft?.id === result.id) this.edit(result);
      },
    );
  }
  async history(id: string) {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      this.versions.set(
        await this.read(
          this.http.get<Published[]>(
            this.base() + "/cases/" + id + "/versions",
          ),
        ),
      );
    } catch (error) {
      this.fail(error);
    } finally {
      this.busy.set(false);
    }
  }
  selectFile(event: Event) {
    this.file = (event.target as HTMLInputElement).files?.[0] || null;
    this.importPreview.set(null);
    this.selectedImports.set(new Set());
  }
  async preview(sourceAppId: string) {
    if (this.busy()) return;
    if (!this.file || this.file.size > 5 * 1024 * 1024) {
      this.error.set("Choose a legacy library JSON file up to 5 MiB.");
      return;
    }
    this.busy.set(true);
    this.error.set("");
    try {
      const bytes = await this.file.arrayBuffer();
      const digest = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      )
        .map((value) => value.toString(16).padStart(2, "0"))
        .join("");
      const result = prepareLegacyLibrary(
        JSON.parse(new TextDecoder().decode(bytes)),
        {
          sourceAppId,
          sourceDigest: digest,
        },
      );
      if (this.destroy.destroyed) return;
      this.importPreview.set(result);
      this.selectedImports.set(new Set());
    } catch (error) {
      this.error.set(
        error instanceof Error
          ? error.message
          : "Preview could not be prepared.",
      );
    } finally {
      this.busy.set(false);
    }
  }
  selectImport(index: number, event: Event) {
    this.selectedImports.update((items) => {
      const next = new Set(items);
      if ((event.target as HTMLInputElement).checked) next.add(index);
      else next.delete(index);
      return next;
    });
  }
  async importSelected() {
    const preview = this.importPreview();
    if (this.busy() || !preview) return;
    const selected = [...this.selectedImports()]
      .map((index) => preview.cases[index])
      .filter((item) => item?.importable);
    if (!selected.length || selected.length > 100) {
      this.error.set("Select 1 to 100 importable cases.");
      return;
    }
    this.busy.set(true);
    this.error.set("");
    let prepared = 0;
    try {
      for (const item of selected) {
        await this.read(
          this.http.post<Draft>(
            this.base() + "/drafts",
            {
              definition: item.definition,
              unresolvedDependencies: item.unresolvedDependencies,
            },
            { headers: this.headers() },
          ),
        );
        prepared++;
      }
      this.selectedImports.set(new Set());
      await this.load();
      this.notice.set(
        `Prepared ${prepared} private drafts. Nothing was published and the source library is unchanged.`,
      );
    } catch (error) {
      this.fail(error);
      this.notice.set(
        `Prepared ${prepared} private drafts before stopping. Reload to review them; source files are unchanged.`,
      );
    } finally {
      this.busy.set(false);
    }
  }
}
