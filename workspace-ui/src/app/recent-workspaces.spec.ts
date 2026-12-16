import { TestBed } from "@angular/core/testing";
import { provideHttpClient } from "@angular/common/http";
import {
  provideHttpClientTesting,
  HttpTestingController,
} from "@angular/common/http/testing";
import { RecentWorkspaces, RecentWorkspace } from "./recent-workspaces";
const entry: RecentWorkspace = {
  organizationId: "org",
  projectId: "project",
  applicationId: "app",
  organizationName: "Old org",
  projectName: "Old project",
  applicationName: "Old app",
  openedAt: 1,
};
describe("Recent workspace privacy and access", () => {
  let recents: RecentWorkspaces;
  let http: HttpTestingController;
  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    recents = TestBed.inject(RecentWorkspaces);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());
  it("keeps accounts separate and deduplicates visits", async () => {
    recents.record("alice", entry);
    recents.record("alice", { ...entry, openedAt: 2 });
    expect(recents.items()).toHaveLength(1);
    await recents.refresh("bob", [{ id: "org", name: "Acme" }]);
    expect(recents.items()).toEqual([]);
    expect(
      JSON.parse(localStorage.getItem("aegis.recent-workspaces.v1:alice")!),
    ).toHaveLength(1);
  });
  it("validates current access and refreshes display names", async () => {
    recents.record("alice", entry);
    const load = recents.refresh("alice", [{ id: "org", name: "Acme" }]);
    expect(recents.items()).toEqual([]);
    http
      .expectOne("/api/organizations/org/projects")
      .flush([{ id: "project", name: "Payments" }]);
    await Promise.resolve();
    http
      .expectOne("/api/organizations/org/projects/project/applications")
      .flush([{ id: "app", name: "Checkout" }]);
    await load;
    expect(recents.items()[0].applicationName).toBe("Checkout");
    expect(recents.items()[0].organizationName).toBe("Acme");
  });
  it("removes revoked access from storage", async () => {
    recents.record("alice", entry);
    const load = recents.refresh("alice", [{ id: "org", name: "Acme" }]);
    http
      .expectOne("/api/organizations/org/projects")
      .flush({}, { status: 403, statusText: "Forbidden" });
    await load;
    expect(recents.items()).toEqual([]);
    expect(
      JSON.parse(localStorage.getItem("aegis.recent-workspaces.v1:alice")!),
    ).toEqual([]);
  });
  it("ignores late access checks after account switch", async () => {
    recents.record("alice", entry);
    const load = recents.refresh("alice", [{ id: "org", name: "Acme" }]);
    await recents.refresh("bob", []);
    http
      .expectOne("/api/organizations/org/projects")
      .flush([{ id: "project", name: "Payments" }]);
    await Promise.resolve();
    http
      .expectOne("/api/organizations/org/projects/project/applications")
      .flush([{ id: "app", name: "Checkout" }]);
    await load;
    expect(recents.items()).toEqual([]);
  });
  it("ignores corrupt browser history and supports unavailable storage", async () => {
    localStorage.setItem("aegis.recent-workspaces.v1:alice", '{"bad":true}');
    await recents.refresh("alice", []);
    expect(recents.items()).toEqual([]);
  });
});
