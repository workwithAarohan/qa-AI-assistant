import { TestBed } from "@angular/core/testing";
import { provideHttpClient } from "@angular/common/http";
import {
  provideHttpClientTesting,
  HttpTestingController,
} from "@angular/common/http/testing";
import { provideRouter } from "@angular/router";
import { DesignChat } from "./design-chat";
import { WorkspaceAssistantState } from "./workspace-assistant-state";
const base =
  "/api/organizations/org/projects/project/applications/app/design-chat";
const definition = {
  featureName: "Checkout",
  title: "Payment succeeds",
  objective: "Confirm purchase",
  preconditions: [],
  expectedResults: ["One order is created"],
  dependencies: [],
  priority: "high",
  sourceReference: null,
};
const conversation = {
  id: "chat",
  title: "Checkout",
  revision: 1,
  provider: "demo",
  updatedAt: "now",
  messages: [],
  proposals: [
    {
      id: "proposal",
      messageId: "message",
      definition,
      draftId: null,
      savedDefinition: null,
    },
  ],
};
describe("Private design studio", () => {
  let http: HttpTestingController;
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [DesignChat],
      providers: [
        WorkspaceAssistantState,
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());
  async function setup() {
    const fixture = TestBed.createComponent(DesignChat);
    const assistant = TestBed.inject(WorkspaceAssistantState);
    void assistant.activate(
      "org",
      "project",
      "app",
      {
        userId: "alice",
        subject: "alice",
        csrfHeaderName: "X-CSRF-TOKEN",
        csrfToken: "csrf",
      },
      "Checkout",
    );
    fixture.detectChanges();
    http
      .expectOne(base + "/capabilities")
      .flush({ available: true, demoAvailable: true, provider: "demo" });
    await Promise.resolve();
    http.expectOne(base + "/sessions").flush([conversation]);
    await Promise.resolve();
    http.expectOne(base + "/sessions/chat").flush(conversation);
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  }
  it("does not create drafts on generation, then saves the explicitly edited proposal", async () => {
    const fixture = await setup();
    const app = fixture.componentInstance.assistant;
    expect(app.active()?.proposals).toHaveLength(1);
    expect(app.hasUnsavedWork()).toBe(false);
    app.edit("title", "Human edited title");
    expect(app.hasUnsavedWork()).toBe(true);
    const save = app.save();
    const request = http.expectOne(
      base + "/sessions/chat/proposals/proposal/save",
    );
    expect(request.request.body.definition.title).toBe("Human edited title");
    expect(request.request.body.revision).toBe(1);
    expect(request.request.headers.get("X-CSRF-TOKEN")).toBe("csrf");
    request.flush({
      ...conversation,
      revision: 2,
      proposals: [
        {
          ...conversation.proposals[0],
          draftId: "draft",
          savedDefinition: { ...definition, title: "Human edited title" },
        },
      ],
    });
    await save;
    expect(app.proposal()?.draftId).toBe("draft");
    expect(app.hasUnsavedWork()).toBe(false);
    await app.save();
  });
  it("preserves a failed prompt for retry and never adds fabricated messages", async () => {
    const fixture = await setup();
    const app = fixture.componentInstance.assistant;
    app.composer.set("Cover declined payments");
    const send = app.send();
    http
      .expectOne(base + "/sessions/chat/messages")
      .flush({}, { status: 503, statusText: "Unavailable" });
    await send;
    expect(app.composer()).toBe("Cover declined payments");
    expect(app.active()?.messages).toEqual([]);
    expect(app.error()).toContain("unavailable");
  });
  it("blocks stale saves until the user reloads", async () => {
    const fixture = await setup();
    const app = fixture.componentInstance.assistant;
    app.edit("title", "My edit");
    const save = app.save();
    http
      .expectOne(base + "/sessions/chat/proposals/proposal/save")
      .flush({}, { status: 409, statusText: "Conflict" });
    await save;
    expect(app.conflict()).toBe(true);
    expect(app.definition()?.title).toBe("My edit");
    await app.save();
  });
  it("discards late responses after changing application context", async () => {
    const fixture = await setup();
    const app = fixture.componentInstance.assistant;
    app.composer.set("Checkout");
    const send = app.send();
    const stale = http.expectOne(base + "/sessions/chat/messages");
    void app.activate(
      "org",
      "project",
      "second",
      {
        userId: "alice",
        subject: "alice",
        csrfHeaderName: "X-CSRF-TOKEN",
        csrfToken: "csrf",
      },
      "Second application",
    );
    fixture.detectChanges();
    const next =
      "/api/organizations/org/projects/project/applications/second/design-chat";
    http
      .expectOne(next + "/capabilities")
      .flush({ available: true, demoAvailable: true, provider: "demo" });
    await Promise.resolve();
    http.expectOne(next + "/sessions").flush([]);
    expect(stale.cancelled).toBe(true);
    await send;
    expect(app.active()).toBeNull();
    expect(app.composer()).toBe("");
  });
  it("starts an empty chat locally and names it from the first message", async () => {
    const fixture = await setup();
    const app = fixture.componentInstance.assistant;
    await app.newConversation();
    expect(app.active()).toBeNull();
    app.composer.set("Checkout acceptance criteria");
    const send = app.send();
    const request = http.expectOne(base + "/sessions");
    expect(request.request.body.title).toBe("Checkout acceptance criteria");
    request.flush({ ...conversation, id: "new", proposals: [] });
    await Promise.resolve();
    http
      .expectOne(base + "/sessions/new/messages")
      .flush({ ...conversation, id: "new", revision: 2 });
    await send;
    expect(app.composer()).toBe("");
  });
  it("preserves the conversation, unsent text and edits when revisiting the same workspace", async () => {
    const fixture = await setup();
    const app = fixture.componentInstance.assistant;
    app.composer.set("Unsent question");
    app.edit("title", "Unsaved proposal edit");
    await app.activate(
      "org",
      "project",
      "app",
      {
        userId: "alice",
        subject: "alice",
        csrfHeaderName: "X-CSRF-TOKEN",
        csrfToken: "renewed",
      },
      "Checkout renamed",
    );
    expect(app.active()?.id).toBe("chat");
    expect(app.composer()).toBe("Unsent question");
    expect(app.definition()?.title).toBe("Unsaved proposal edit");
    expect(app.applicationName()).toBe("Checkout renamed");
  });
  it("clears private state before loading another account in the same application", async () => {
    const fixture = await setup();
    const app = fixture.componentInstance.assistant;
    app.composer.set("Alice private input");
    const load = app.activate(
      "org",
      "project",
      "app",
      {
        userId: "bob",
        subject: "bob",
        csrfHeaderName: "X-CSRF-TOKEN",
        csrfToken: "bob-token",
      },
      "Checkout",
    );
    expect(app.active()).toBeNull();
    expect(app.composer()).toBe("");
    http
      .expectOne(base + "/capabilities")
      .flush({ available: true, demoAvailable: true, provider: "demo" });
    await Promise.resolve();
    http.expectOne(base + "/sessions").flush([]);
    await load;
    expect(app.sessions()).toEqual([]);
  });
});
