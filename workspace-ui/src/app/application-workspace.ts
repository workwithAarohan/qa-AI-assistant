import {
  Component,
  DestroyRef,
  inject,
  signal,
  OnInit,
  ViewChild,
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
    DesignChat,
    RenameResource,
    RouterLink,
    WorkspaceAppearance,
    TestLibrary,
    ExecutionRuns,
  ],
  templateUrl: "./application-workspace.html",
  styleUrls: ["./workspace-shell.css", "./application-workspace.css"],
})
export class ApplicationWorkspace implements OnInit {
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
    { id: "design", label: "Design with AI", icon: "✦" },
    { id: "tests", label: "Test Library", icon: "◫" },
    { id: "reviews", label: "Reviews", icon: "◇" },
    { id: "runs", label: "Executions", icon: "▷" },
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
  canLeave() {
    return (
      (!this.library?.hasUnsavedWork() && !this.designChat?.hasUnsavedWork()) ||
      window.confirm(
        "Leave this workspace view? Unsaved changes will be discarded.",
      )
    );
  }
  private context = "";
  private sequence = 0;
  applicationInitial(){return (this.application()?.name.replace(/^\[[^\]]+\]\s*/, "").trim().slice(0,1)||"A").toUpperCase();}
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
    return (
      this.navigation.find((x) => x.id === this.section())?.label || "Overview"
    );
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
    if (!this.navigation.some((x) => x.id === section)) {
      await this.router.navigate(
        ["/workspace", org, project, app, "overview"],
        { replaceUrl: true },
      );
      return;
    }
    this.section.set(section);
    const key = org + "/" + project + "/" + app;
    if (key === this.context && this.ready()) {
      if (section === "overview") await this.overview();
      return;
    }
    this.context = key;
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
    await this.catalog.logout();
    if (!this.catalog.session()) this.recents.clear();
    await this.router.navigate(["/console"]);
  }
}
