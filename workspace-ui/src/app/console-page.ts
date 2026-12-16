import {
  Component,
  DestroyRef,
  ElementRef,
  ViewChild,
  inject,
  signal,
  OnInit,
} from "@angular/core";
import {
  Router,
  RouterLink,
  ActivatedRoute,
  NavigationEnd,
} from "@angular/router";
import { HttpClient, HttpErrorResponse } from "@angular/common/http";
import { firstValueFrom, filter } from "rxjs";
import { takeUntilDestroyed } from "@angular/core/rxjs-interop";
import { WorkspaceCatalog } from "./workspace-catalog";
import { WorkspaceAppearance, rememberReturn } from "./workspace-controls";
import { Administration } from "./administration";
import { ProjectConfiguration } from "./project-configuration";
import { RenameResource } from "./rename-resource";
import { RecentWorkspaces } from "./recent-workspaces";
import { NamedResource } from "./catalog-api";
@Component({
  selector: "app-console-page",
  imports: [
    RouterLink,
    WorkspaceAppearance,
    Administration,
    ProjectConfiguration,
    RenameResource,
  ],
  templateUrl: "./console-page.html",
  styleUrls: ["./workspace-shell.css", "./console-page.css"],
})
export class ConsolePage implements OnInit {
  readonly recents = inject(RecentWorkspaces);
  readonly catalog = inject(WorkspaceCatalog);
  readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly http = inject(HttpClient);
  private readonly destroy = inject(DestroyRef);
  readonly ready = signal(false);
  readonly unavailable = signal(false);
  readonly pane = signal("applications");
  readonly organizationAdmin = signal(false);
  readonly projectAdmin = signal(false);
  readonly creating = signal<"project" | "application">("application");
  readonly saving = signal(false);
  readonly createError = signal("");
  @ViewChild("creationDialog") dialog?: ElementRef<HTMLDialogElement>;
  private sequence = 0;
  private context = "";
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
  orgLink() {
    return ["/console/organizations", this.catalog.organizationId()];
  }
  projectLink() {
    return [...this.orgLink(), "projects", this.catalog.projectId()];
  }
  workspaceLink(id: string) {
    return [
      "/workspace",
      this.catalog.organizationId(),
      this.catalog.projectId(),
      id,
      "overview",
    ];
  }
  initialApplication() {
    return this.route.snapshot.queryParamMap.get("application") || "";
  }
  contextReload() {
    this.context = "";
    this.ready.set(false);
    void this.load();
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
    const org = this.route.snapshot.paramMap.get("organizationId") || "",
      project = this.route.snapshot.paramMap.get("projectId") || "";
    const pane =
      this.route.snapshot.queryParamMap.get("section") || "applications";
    this.pane.set(
      [
        "applications",
        "people",
        "teams",
        "projects",
        "activity",
        "configuration",
      ].includes(pane)
        ? pane
        : "applications",
    );
    const key = org + "/" + project;
    if (this.context === key && this.ready()) return;
    this.context = key;
    this.dialog?.nativeElement.close();
    const sequence = ++this.sequence;
    this.ready.set(false);
    this.unavailable.set(false);
    this.organizationAdmin.set(false);
    this.projectAdmin.set(false);
    const current = () => sequence === this.sequence && !this.destroy.destroyed;
    await this.catalog.initialize();
    if (!current() || !this.catalog.session()) return;
    if (org) {
      if (!this.catalog.organizations().some((x) => x.id === org)) {
        this.unavailable.set(true);
        return;
      }
      await this.catalog.selectOrganization(org);
      if (!current() || this.catalog.error()) return;
      try {
        const cap = await firstValueFrom(
          this.http
            .get<{ canAdminister: boolean }>(
              `/api/organizations/${org}/administration`,
            )
            .pipe(takeUntilDestroyed(this.destroy)),
        );
        if (current()) this.organizationAdmin.set(cap.canAdminister);
      } catch {}
    }
    if (!current()) return;
    if (project) {
      if (!this.catalog.projects().some((x) => x.id === project)) {
        this.unavailable.set(true);
        return;
      }
      await this.catalog.selectProject(project);
      if (!current() || this.catalog.error()) return;
      try {
        const cap = await firstValueFrom(
          this.http
            .get<{ canAdminister: boolean }>(
              `/api/organizations/${org}/projects/${project}/administration`,
            )
            .pipe(takeUntilDestroyed(this.destroy)),
        );
        if (current()) this.projectAdmin.set(cap.canAdminister);
      } catch {}
    }
    if (current()) {
      this.ready.set(true);
      void this.recents.refresh(
        this.catalog.session()!.userId,
        this.catalog.organizations(),
      );
    }
  }
  openCreate(kind: "project" | "application") {
    this.creating.set(kind);
    this.createError.set("");
    this.dialog?.nativeElement.querySelector("form")?.reset();
    this.dialog?.nativeElement.showModal();
  }
  closeCreate() {
    if (!this.saving()) this.dialog?.nativeElement.close();
  }
  async create(event: Event, name: string) {
    event.preventDefault();
    if (this.saving() || !name.trim()) return;
    this.saving.set(true);
    this.createError.set("");
    try {
      const session = this.catalog.session();
      if (!session) return;
      const org = this.catalog.organizationId(),
        project = this.catalog.projectId();
      const path =
        this.creating() === "project"
          ? `/api/organizations/${org}/projects`
          : `/api/organizations/${org}/projects/${project}/applications`;
      const result = await firstValueFrom(
        this.http
          .post<NamedResource>(
            path,
            { name: name.trim() },
            { headers: { [session.csrfHeaderName]: session.csrfToken } },
          )
          .pipe(takeUntilDestroyed(this.destroy)),
      );
      this.dialog?.nativeElement.close();
      (event.target as HTMLFormElement).reset();
      await this.router.navigate(
        this.creating() === "project"
          ? ["/console/organizations", org, "projects", result.id]
          : ["/workspace", org, project, result.id, "overview"],
      );
    } catch (error) {
      this.createError.set(
        error instanceof HttpErrorResponse && error.status === 403
          ? "Your permission changed. Reload the console."
          : "The resource could not be created. Check its name and try again.",
      );
    } finally {
      this.saving.set(false);
    }
  }
  async logout() {
    await this.catalog.logout();
    if (!this.catalog.session()) this.recents.clear();
    await this.router.navigate(["/console"]);
  }
}
