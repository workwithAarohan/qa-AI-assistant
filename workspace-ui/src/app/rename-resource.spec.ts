import { TestBed } from "@angular/core/testing";
import { provideHttpClient } from "@angular/common/http";
import {
  provideHttpClientTesting,
  HttpTestingController,
} from "@angular/common/http/testing";
import { RenameResource } from "./rename-resource";

describe("Versioned renaming", () => {
  afterEach(() => TestBed.inject(HttpTestingController).verify());
  function setup() {
    TestBed.configureTestingModule({
      imports: [RenameResource],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const fixture = TestBed.createComponent(RenameResource);
    fixture.componentRef.setInput("resource", {
      id: "p",
      name: "Payments",
      revision: 4,
    });
    fixture.componentRef.setInput(
      "endpoint",
      "/api/organizations/acme/projects/p",
    );
    fixture.componentRef.setInput("kind", "Project");
    fixture.componentRef.setInput("session", {
      csrfHeaderName: "X-CSRF-TOKEN",
      csrfToken: "token",
    });
    return {
      app: fixture.componentInstance,
      http: TestBed.inject(HttpTestingController),
    };
  }
  it("blocks stale retries instead of overwriting newer state", async () => {
    const { app, http } = setup();
    app.allowed.set(true);
    const save = app.save(new Event("submit"), "Renamed");
    const request = http.expectOne("/api/organizations/acme/projects/p");
    expect(request.request.body).toEqual({ name: "Renamed", revision: 4 });
    expect(request.request.headers.get("X-CSRF-TOKEN")).toBe("token");
    request.flush({}, { status: 409, statusText: "Conflict" });
    await save;
    expect(app.conflicted()).toBe(true);
    await app.save(new Event("submit"), "Overwrite");
    expect(app.error()).toContain("Reload");
  });
  it("removes rename authority when access is revoked", async () => {
    const { app, http } = setup();
    app.allowed.set(true);
    const save = app.save(new Event("submit"), "Renamed");
    http
      .expectOne("/api/organizations/acme/projects/p")
      .flush({}, { status: 403, statusText: "Forbidden" });
    await save;
    expect(app.allowed()).toBe(false);
  });
  it("does not offer renaming to a viewer", async () => {
    const { app, http } = setup();
    const load = app.ngOnInit();
    http
      .expectOne("/api/organizations/acme/projects/p/administration")
      .flush({ canAdminister: false });
    await load;
    await app.save(new Event("submit"), "Unauthorized");
    expect(app.allowed()).toBe(false);
  });
});

describe("Inline title editing", () => {
  afterEach(() => TestBed.inject(HttpTestingController).verify());
  function setup() {
    TestBed.configureTestingModule({
      imports: [RenameResource],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const fixture = TestBed.createComponent(RenameResource);
    fixture.componentRef.setInput("resource", {
      id: "org",
      name: "Acme",
      revision: 2,
    });
    fixture.componentRef.setInput("endpoint", "/api/organizations/org");
    fixture.componentRef.setInput("kind", "Organization");
    fixture.componentRef.setInput("session", {
      csrfHeaderName: "X-CSRF-TOKEN",
      csrfToken: "token",
    });
    fixture.componentRef.setInput("inline", true);
    fixture.componentRef.setInput("canRename", true);
    fixture.detectChanges();
    return { fixture, http: TestBed.inject(HttpTestingController) };
  }
  it("cancels an edit with Escape without sending a mutation", () => {
    const { fixture } = setup();
    const page = fixture.nativeElement as HTMLElement;
    (page.querySelector("h1 button") as HTMLButtonElement).click();
    fixture.detectChanges();
    const input = page.querySelector("input")!;
    input.value = "Discard this";
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    fixture.detectChanges();
    expect(page.querySelector("input")).toBeNull();
    expect(page.querySelector("h1")?.textContent).toContain("Acme");
  });
  it("saves from the title with revision and CSRF protection", async () => {
    const { fixture, http } = setup();
    const page = fixture.nativeElement as HTMLElement;
    (page.querySelector("h1 button") as HTMLButtonElement).click();
    fixture.detectChanges();
    page.querySelector("input")!.value = "Acme renamed";
    page
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { cancelable: true }));
    const request = http.expectOne("/api/organizations/org");
    expect(request.request.body).toEqual({ name: "Acme renamed", revision: 2 });
    expect(request.request.headers.get("X-CSRF-TOKEN")).toBe("token");
    request.flush({ id: "org", name: "Acme renamed", revision: 3 });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(page.querySelector("input")).toBeNull();
    expect(page.textContent).toContain("Name saved.");
  });
});
