import { TestBed } from "@angular/core/testing";
import { signal } from "@angular/core";
import { provideRouter } from "@angular/router";
import { RouterTestingHarness } from "@angular/router/testing";
import { provideHttpClient } from "@angular/common/http";
import {
  provideHttpClientTesting,
  HttpTestingController,
} from "@angular/common/http/testing";
import { routes } from "./app.routes";
import { ApplicationWorkspace } from "./application-workspace";
import { WorkspaceCatalog } from "./workspace-catalog";
import type { Session } from "./catalog-api";
function catalog() {
  return {
    session: signal<Session | null>({
      userId: "user",
      subject: "user",
      csrfHeaderName: "X-CSRF-TOKEN",
      csrfToken: "token",
    }),
    organizations: signal([{ id: "org", name: "Acme" }]),
    projects: signal([{ id: "project", name: "Payments" }]),
    applications: signal([{ id: "app", name: "Checkout" }]),
    environments: signal([]),
    organizationId: signal(""),
    projectId: signal(""),
    applicationId: signal(""),
    error: signal(""),
    loading: signal(false),
    signInRequired: signal(false),
    initialize: async () => {},
    selectOrganization: async function (id: string) {
      this.organizationId.set(id);
    },
    selectProject: async function (id: string) {
      this.projectId.set(id);
    },
    selectApplication: async function (id: string) {
      this.applicationId.set(id);
    },
  };
}
describe("Console and application routing", () => {
  let state: ReturnType<typeof catalog>;
  let http: HttpTestingController;
  beforeEach(() => {
    localStorage.clear();
    state = catalog();
    TestBed.configureTestingModule({
      providers: [
        provideRouter(routes),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: WorkspaceCatalog, useValue: state },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());
  it("starts authentication directly from the console sign-in link", async () => {
    state.session.set(null);
    state.signInRequired.set(true);
    const harness = await RouterTestingHarness.create("/console");
    await settle();
    harness.detectChanges();
    const link = harness.routeNativeElement!.querySelector<HTMLAnchorElement>('a.primary');
    expect(link?.getAttribute('href')).toBe('/oauth2/authorization/aegis');
  });
  async function settle() {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  it("lists application entry points in the console without a test editor", async () => {
    const harness = await RouterTestingHarness.create(
      "/console/organizations/org/projects/project",
    );
    await settle();
    http
      .expectOne("/api/organizations/org/administration")
      .flush({ canAdminister: false });
    await settle();
    http
      .expectOne("/api/organizations/org/projects/project/administration")
      .flush({ canAdminister: false });
    await settle();
    harness.detectChanges();
    const page = harness.routeNativeElement!;
    expect(
      page.querySelector('a[href="/workspace/org/project/app/overview"]'),
    ).not.toBeNull();
    expect(page.querySelector("app-test-library")).toBeNull();
    expect(page.querySelector("dialog[open]")).toBeNull();
  });
  it("rejects an inaccessible application before rendering QA content", async () => {
    const harness = await RouterTestingHarness.create(
      "/workspace/org/project/forbidden/tests",
    );
    await settle();
    harness.detectChanges();
    expect(harness.routeNativeElement!.textContent).toContain(
      "Application unavailable",
    );
    expect(
      harness.routeNativeElement!.querySelector("app-test-library"),
    ).toBeNull();
    expect(
      harness.routeNativeElement!.querySelector("app-project-configuration"),
    ).toBeNull();
  });
  it("opens a dedicated review route without configuration or global scope selectors", async () => {
    const harness = await RouterTestingHarness.create(
      "/workspace/org/project/app/reviews",
    );
    await settle();
    http
      .expectOne("/api/organizations/org/projects/project/administration")
      .flush({ canAdminister: false });
    await settle();
    harness.detectChanges();
    const base =
      "/api/organizations/org/projects/project/applications/app/library";
    http.expectOne(base).flush([]);
    http.expectOne(base + "/drafts").flush([]);
    http.expectOne(base + "/reviews").flush([]);
    http
      .expectOne(base + "/capabilities")
      .flush({ canAuthor: false, canReview: true });
    await settle();
    harness.detectChanges();
    const page = harness.routeNativeElement!;
    expect(
      page.querySelector('[aria-label="Application navigation"]'),
    ).not.toBeNull();
    expect(page.textContent).toContain("Review queue");
    expect(page.querySelector("app-administration")).toBeNull();
    expect(page.querySelector("app-project-configuration")).toBeNull();
    expect(page.querySelector('select[aria-label="Organization"]')).toBeNull();
  });
  it("keeps the assistant state across application views and preserves it when collapsed", async () => {
    const harness = await RouterTestingHarness.create(
      "/workspace/org/project/app/reviews",
    );
    await settle();
    http
      .expectOne("/api/organizations/org/projects/project/administration")
      .flush({ canAdminister: false });
    await settle();
    harness.detectChanges();
    const base = "/api/organizations/org/projects/project/applications/app";
    for (const path of ["", "/drafts", "/reviews"])
      http.expectOne(base + "/library" + path).flush([]);
    http
      .expectOne(base + "/library/capabilities")
      .flush({ canAuthor: false, canReview: true });
    await settle();
    harness.detectChanges();
    const component = harness.routeDebugElement!
      .componentInstance as ApplicationWorkspace;
    const open = component.openAssistant();
    http
      .expectOne(base + "/design-chat/capabilities")
      .flush({ available: true, demoAvailable: true, provider: "demo" });
    await settle();
    http.expectOne(base + "/design-chat/sessions").flush([]);
    await open;
    harness.detectChanges();
    component.assistant.composer.set("Remember my question");
    component.closeAssistant();
    harness.detectChanges();
    expect(
      harness
        .routeNativeElement!.querySelector("#workspace-assistant-panel")
        ?.hasAttribute("hidden"),
    ).toBe(true);
    await component.openAssistant();
    expect(component.assistant.composer()).toBe("Remember my question");
    await harness.navigateByUrl("/workspace/org/project/app/proposals");
    await settle();
    harness.detectChanges();
    expect(component.assistant.composer()).toBe("Remember my question");
    expect(
      harness.routeNativeElement!.querySelector("app-assistant-proposals"),
    ).not.toBeNull();
    expect(
      harness.routeNativeElement!.querySelector(
        "#workspace-assistant-panel .proposal-editor",
      ),
    ).toBeNull();
    state.session.set(null);
    state.signInRequired.set(true);
    harness.detectChanges();
    await settle();
    harness.detectChanges();
    expect(component.assistant.composer()).toBe("");
    expect(component.assistantOpen()).toBe(false);
    expect(harness.routeNativeElement!.querySelector("#workspace-assistant-panel")).toBeNull();
    expect(harness.routeNativeElement!.textContent).toContain("Sign in to open this workspace");
  });
});
