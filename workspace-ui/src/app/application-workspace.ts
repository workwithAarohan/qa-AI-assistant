import { AiMark } from "./ai-mark";
import {
  Component,
  DestroyRef,
  inject,
  signal,
  OnInit,
  ViewChild,
  HostListener,
  ElementRef,
  afterNextRender,
  Injector,
  effect,
} from "@angular/core";
import {
  ActivatedRoute,
  Router,
  RouterLink,
  NavigationEnd,
} from "@angular/router";
import { HttpClient } from "@angular/common/http";
import { firstValueFrom, filter } from "rxjs";
import { takeUntilDestroyed } from "@angular/core/rxjs-interop";
import { WorkspaceCatalog } from "./workspace-catalog";
import { WorkspaceAppearance, rememberReturn } from "./workspace-controls";
import { TestLibrary } from "./test-library";
import { ExecutionRuns } from "./execution-runs";
import { RecentWorkspaces } from "./recent-workspaces";
import { RenameResource } from "./rename-resource";
import { DesignChat } from "./design-chat";
import { WorkspaceAssistantState } from "./workspace-assistant-state";
import { AssistantProposals } from "./assistant-proposals";
import { Knowledge } from "./knowledge";
interface RecentRun {
  id: string;
  status: string;
  environmentId: string;
  createdAt: string;
  planId: string;
}
@Component({
  selector: "app-application-workspace",
  imports: [
    AiMark,
    DesignChat,
    AssistantProposals,
    Knowledge,
    RenameResource,
    RouterLink,
    WorkspaceAppearance,
    TestLibrary,
    ExecutionRuns,
  ],
  providers: [WorkspaceAssistantState],
  templateUrl: "./application-workspace.html",
  styleUrls: [
    "./workspace-shell.css",
    "./application-workspace.css",
    "./assistant-shell.css",
  ],
})
export class ApplicationWorkspace implements OnInit {
  constructor() {
    effect((onCleanup) => {
      if (this.assistantOpen() && this.compactAssistant()) {
        const previous = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        onCleanup(() => {
          document.body.style.overflow = previous;
        });
      }
    });
    effect(() => {
      if (this.catalog.signInRequired()) {
        this.ready.set(false);
        this.assistantOpen.set(false);
        this.assistantMounted.set(false);
        this.assistant.reset();
      }
    });
  }

  readonly assistant = inject(WorkspaceAssistantState);
  readonly assistantOpen = signal(false);
  readonly assistantMounted = signal(false);
  readonly viewportWidth = signal(window.innerWidth);
  readonly assistantWidth = signal(this.readAssistantWidth());
  @ViewChild("assistantToggle") assistantToggle?: ElementRef<HTMLButtonElement>;
  @ViewChild("assistantDock") assistantDock?: ElementRef<HTMLElement>;
  private readonly injector = inject(Injector);
  private resizing = false;
  private leavingExplicitly = false;
  private readAssistantWidth() {
    try {
      const value = Number(localStorage.getItem("aegis.assistant.width.v1"));
      return Number.isFinite(value) && value >= 340 && value <= 560
        ? value
        : 400;
    } catch {
      return 400;
    }
  }
  compactAssistant() {
    return this.viewportWidth() < 1280;
  }
  maximumAssistantWidth() {
    return Math.max(
      340,
      Math.min(
        560,
        this.viewportWidth() - (this.viewportWidth() > 1100 ? 248 : 214) - 560,
      ),
    );
  }
  visibleAssistantWidth() {
    return Math.min(this.assistantWidth(), this.maximumAssistantWidth());
  }
  @HostListener("window:resize") onViewportResize() {
    this.viewportWidth.set(window.innerWidth);
    if (this.assistantOpen() && this.compactAssistant())
      afterNextRender(() => this.designChat?.focusComposer(), {
        injector: this.injector,
      });
  }
  @HostListener("window:beforeunload", ["$event"]) onBeforeUnload(
    event: BeforeUnloadEvent,
  ) {
    if (
      this.library?.hasUnsavedWork() ||
      this.assistant.hasUnsavedWork() ||
      this.assistant.busy()
    )
      event.preventDefault();
  }
  @HostListener("document:keydown", ["$event"]) onAssistantKey(
    event: KeyboardEvent,
  ) {
    if (
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      event.code === "Period" &&
      this.ready()
    ) {
      event.preventDefault();
      this.toggleAssistant();
      return;
    }
    if (!this.assistantOpen()) return;
    if (
      event.key === "Escape" &&
      (this.compactAssistant() ||
        this.assistantDock?.nativeElement.contains(event.target as Node))
    ) {
      event.preventDefault();
      this.closeAssistant();
      return;
    }
    if (event.key === "Tab" && this.compactAssistant()) {
      const nodes = Array.from(
        this.assistantDock?.nativeElement.querySelectorAll<HTMLElement>(
          'button:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],summary,[tabindex="0"]',
        ) || [],
      ).filter((x) => x.getClientRects().length > 0);
      const first = nodes[0],
        last = nodes[nodes.length - 1];
      if (!first) return;
      if (!this.assistantDock?.nativeElement.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (
        event.shiftKey &&
        (document.activeElement === first ||
          !this.assistantDock?.nativeElement.contains(document.activeElement))
      ) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }
  toggleAssistant() {
    if (this.assistantOpen()) this.closeAssistant();
    else void this.openAssistant();
  }
  async openAssistant() {
    if (!this.ready() || !this.catalog.session()) return;
    this.assistantOpen.set(true);
    await this.activateAssistant();
    afterNextRender(() => this.designChat?.focusComposer(), {
      injector: this.injector,
    });
  }
  closeAssistant(returnFocus = true) {
    this.assistantOpen.set(false);
    afterNextRender(() => this.assistantToggle?.nativeElement.focus(), {
      injector: this.injector,
    });
  }
  private async activateAssistant() {
    const session = this.catalog.session();
    if (!session || !this.ready()) return;
    this.assistantMounted.set(true);
    const params = this.route.snapshot.queryParamMap;
    await this.assistant.activate(
      this.catalog.organizationId(),
      this.catalog.projectId(),
      this.catalog.applicationId(),
      session,
      this.application()?.name || "Application",
      this.section() === "proposals" ? params.get("conversation") || "" : "",
    );
    const proposal = params.get("proposal");
    if (
      this.section() === "proposals" &&
      proposal &&
      this.assistant.active()?.proposals.some((x) => x.id === proposal)
    )
      this.assistant.selected.set(proposal);
  }
  async openProposals(proposal = "") {
    if (proposal) this.assistant.selected.set(proposal);
    await this.router.navigate(this.routeLink("proposals"), {
      queryParams: {
        conversation: this.assistant.active()?.id,
        proposal: this.assistant.selected() || null,
      },
    });
    if (this.compactAssistant()) {
      this.closeAssistant(false);
      afterNextRender(
        () =>
          document
            .querySelector<HTMLElement>("#application-content h1")
            ?.focus(),
        { injector: this.injector },
      );
    }
  }
  conversationChanged() {
    if (this.section() === "proposals")
      void this.router.navigate(this.routeLink("proposals"), {
        queryParams: {
          conversation: this.assistant.active()?.id || null,
          proposal: this.assistant.selected() || null,
        },
        replaceUrl: true,
      });
  }
  startResize(event: PointerEvent) {
    if (this.compactAssistant() || event.button !== 0) return;
    this.resizing = true;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }
  resizeAssistant(event: PointerEvent) {
    if (this.resizing)
      this.assistantWidth.set(
        Math.max(
          340,
          Math.min(
            this.maximumAssistantWidth(),
            window.innerWidth - event.clientX,
          ),
        ),
      );
  }
  endResize() {
    if (!this.resizing) return;
    this.resizing = false;
    this.saveAssistantWidth();
  }
  resizeByKey(event: KeyboardEvent) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const width =
      event.key === "Home"
        ? 340
        : event.key === "End"
          ? this.maximumAssistantWidth()
          : this.visibleAssistantWidth() +
            (event.key === "ArrowLeft" ? 24 : -24);
    this.assistantWidth.set(
      Math.max(340, Math.min(this.maximumAssistantWidth(), width)),
    );
    this.saveAssistantWidth();
  }
  private saveAssistantWidth() {
    try {
      localStorage.setItem(
        "aegis.assistant.width.v1",
        String(this.assistantWidth()),
      );
    } catch {}
  }
  readonly recents = inject(RecentWorkspaces);
  readonly catalog = inject(WorkspaceCatalog);
  readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly http = inject(HttpClient);
  private readonly destroy = inject(DestroyRef);
  readonly section = signal("overview");
  readonly ready = signal(false);
  readonly unavailable = signal(false);
  readonly canConfigure = signal(false);
  readonly overviewBusy = signal(false);
  readonly overviewError = signal("");
  readonly publishedCount = signal(0);
  readonly preparedCount = signal(0);
  readonly pendingCount = signal(0);
  readonly recentRuns = signal<RecentRun[]>([]);
  readonly navigation = [
    { id: "overview", label: "Overview", icon: "◈" },
    { id: "tests", label: "Test Library", icon: "◫" },
    { id: "reviews", label: "Reviews", icon: "◇" },
    { id: "runs", label: "Executions", icon: "▷" },
    { id: "knowledge", label: "Knowledge", icon: "◇" },
  ];
  @ViewChild(TestLibrary) library?: TestLibrary;
  @ViewChild(DesignChat) designChat?: DesignChat;
  draftView() {
    return this.route.snapshot.queryParamMap.get("view") === "drafts"
      ? "drafts"
      : "published";
  }
  draftId() {
    return this.route.snapshot.queryParamMap.get("draft") || "";
  }
  canLeave(nextUrl?: string) {
    if (this.leavingExplicitly) return true;
    let sameApplication = false;
    if (nextUrl) {
      try {
        const segments =
          this.router
            .parseUrl(nextUrl)
            .root.children["primary"]?.segments.map((x) => x.path) || [];
        sameApplication =
          segments[0] === "workspace" &&
          segments[1] === this.catalog.organizationId() &&
          segments[2] === this.catalog.projectId() &&
          segments[3] === this.catalog.applicationId();
      } catch {}
    }
    const leavingChat =
      !sameApplication &&
      (this.assistant.hasUnsavedWork() || this.assistant.busy());
    return (
      (!this.library?.hasUnsavedWork() && !leavingChat) ||
      window.confirm(
        this.assistant.busy()
          ? "Leave this application? An assistant request is in progress and may finish on the server."
          : "Leave this workspace view? Unsaved changes will be discarded.",
      )
    );
  }
  private context = "";
  private sequence = 0;
  applicationInitial() {
    return (
      this.application()
        ?.name.replace(/^\[[^\]]+\]\s*/, "")
        .trim()
        .slice(0, 1) || "A"
    ).toUpperCase();
  }
  application() {
    return this.catalog
      .applications()
      .find((x) => x.id === this.catalog.applicationId());
  }
  organization() {
    return this.catalog
      .organizations()
      .find((x) => x.id === this.catalog.organizationId());
  }
  project() {
    return this.catalog
      .projects()
      .find((x) => x.id === this.catalog.projectId());
  }
  routeLink(section: string, app = this.catalog.applicationId()) {
    return [
      "/workspace",
      this.catalog.organizationId(),
      this.catalog.projectId(),
      app,
      section,
    ];
  }
  consoleLink() {
    return [
      "/console/organizations",
      this.catalog.organizationId(),
      "projects",
      this.catalog.projectId(),
    ];
  }
  title() {
    return this.section() === "proposals"
      ? "Test proposals"
      : this.section() === "knowledge"
        ? "Application knowledge"
      : this.navigation.find((x) => x.id === this.section())?.label ||
          "Overview";
  }
  environmentName(id: string) {
    return (
      this.catalog.environments().find((x) => x.id === id)?.name ||
      "Environment"
    );
  }
  rememberReturn = rememberReturn;
  ngOnInit() {
    void this.load();
    this.router.events
      .pipe(
        filter((event) => event instanceof NavigationEnd),
        takeUntilDestroyed(this.destroy),
      )
      .subscribe(() => void this.load());
  }
  private async load() {
    const params = this.route.snapshot.paramMap;
    const org = params.get("organizationId") || "",
      project = params.get("projectId") || "",
      app = params.get("applicationId") || "";
    const section = params.get("section") || "overview";
    if (section === "design") {
      await this.router.navigate(
        ["/workspace", org, project, app, "overview"],
        { queryParams: { assistant: "open" }, replaceUrl: true },
      );
      return;
    }
    if (
      !this.navigation.some((x) => x.id === section) &&
      section !== "proposals"
    ) {
      await this.router.navigate(
        ["/workspace", org, project, app, "overview"],
        { replaceUrl: true },
      );
      return;
    }
    this.section.set(section);
    const key = org + "/" + project + "/" + app;
    if (key === this.context && this.ready()) {
      if (this.route.snapshot.queryParamMap.get("assistant") === "open")
        this.assistantOpen.set(true);
      if (this.assistantOpen() || section === "proposals")
        await this.activateAssistant();
      if (section === "overview") await this.overview();
      return;
    }
    this.context = key;
    this.assistant.reset();
    this.assistantMounted.set(false);
    const sequence = ++this.sequence;
    const current = () => sequence === this.sequence && !this.destroy.destroyed;
    this.ready.set(false);
    this.unavailable.set(false);
    this.canConfigure.set(false);
    this.recentRuns.set([]);
    this.overviewError.set("");
    await this.catalog.initialize();
    if (!current() || !this.catalog.session()) return;
    if (!this.catalog.organizations().some((x) => x.id === org)) {
      this.unavailable.set(true);
      return;
    }
    await this.catalog.selectOrganization(org);
    if (!current() || this.catalog.error()) return;
    if (!this.catalog.projects().some((x) => x.id === project)) {
      this.unavailable.set(true);
      return;
    }
    await this.catalog.selectProject(project);
    if (!current() || this.catalog.error()) return;
    if (!this.catalog.applications().some((x) => x.id === app)) {
      this.unavailable.set(true);
      return;
    }
    await this.catalog.selectApplication(app);
    if (!current() || this.catalog.error()) return;
    try {
      const cap = await firstValueFrom(
        this.http
          .get<{ canAdminister: boolean }>(
            `/api/organizations/${org}/projects/${project}/administration`,
          )
          .pipe(takeUntilDestroyed(this.destroy)),
      );
      if (current()) this.canConfigure.set(cap.canAdminister);
    } catch {}
    if (!current()) return;
    this.ready.set(true);
    if (this.route.snapshot.queryParamMap.get("assistant") === "open")
      this.assistantOpen.set(true);
    if (this.assistantOpen() || section === "proposals")
      await this.activateAssistant();
    if (!current()) return;
    await this.recents.refresh(
      this.catalog.session()!.userId,
      this.catalog.organizations(),
    );
    if (!current()) return;
    this.rememberWorkspace();
    if (section === "overview") await this.overview();
  }
  rememberWorkspace() {
    const org = this.organization(),
      project = this.project(),
      app = this.application(),
      user = this.catalog.session()?.userId;
    if (org && project && app && user)
      this.recents.record(user, {
        organizationId: org.id,
        projectId: project.id,
        applicationId: app.id,
        organizationName: org.name,
        projectName: project.name,
        applicationName: app.name,
        openedAt: Date.now(),
      });
  }
  applicationRenamed(resource: import("./catalog-api").NamedResource) {
    this.catalog.applications.update((items) =>
      items.map((item) => (item.id === resource.id ? resource : item)),
    );
    this.rememberWorkspace();
  }
  private async overview() {
    const context = this.context;
    const sequence = this.sequence;
    this.overviewBusy.set(true);
    this.overviewError.set("");
    const base = `/api/organizations/${this.catalog.organizationId()}/projects/${this.catalog.projectId()}/applications/${this.catalog.applicationId()}`;
    try {
      const [tests, drafts, runs] = await Promise.all([
        firstValueFrom(
          this.http
            .get<{ stepReadiness: string }[]>(base + "/library")
            .pipe(takeUntilDestroyed(this.destroy)),
        ),
        firstValueFrom(
          this.http
            .get<{ submitted: boolean; publishedVersion: number | null }[]>(
              base + "/library/drafts",
            )
            .pipe(takeUntilDestroyed(this.destroy)),
        ),
        firstValueFrom(
          this.http
            .get<RecentRun[]>(base + "/runs")
            .pipe(takeUntilDestroyed(this.destroy)),
        ),
      ]);
      if (
        this.context !== context ||
        this.sequence !== sequence ||
        this.destroy.destroyed
      )
        return;
      this.publishedCount.set(tests.length);
      this.preparedCount.set(
        tests.filter((x) => x.stepReadiness === "prepared").length,
      );
      this.pendingCount.set(
        drafts.filter((x) => x.submitted && !x.publishedVersion).length,
      );
      this.recentRuns.set(runs);
    } catch {
      if (!this.destroy.destroyed && this.sequence === sequence)
        this.overviewError.set(
          "Overview data could not be loaded. Open the library or executions to refresh your access.",
        );
    } finally {
      if (this.sequence === sequence) this.overviewBusy.set(false);
    }
  }
  reload() {
    this.context = "";
    this.ready.set(false);
    void this.load();
  }
  async logout() {
    if (!this.canLeave()) return;
    this.leavingExplicitly = true;
    await this.catalog.logout();
    if (this.catalog.session()) {
      this.leavingExplicitly = false;
      return;
    }
    this.assistant.reset();
    if (!this.catalog.session()) this.recents.clear();
    await this.router.navigate(["/console"]);
  }
}
