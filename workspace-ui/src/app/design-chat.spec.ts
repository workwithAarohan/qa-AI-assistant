import { TestBed } from "@angular/core/testing";
import { provideHttpClient } from "@angular/common/http";
import {
  provideHttpClientTesting,
  HttpTestingController,
} from "@angular/common/http/testing";
import { provideRouter } from "@angular/router";
import { DesignChat } from "./design-chat";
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
    for (const [key, value] of Object.entries({
      organization: "org",
      project: "project",
      application: "app",
      session: {
        userId: "alice",
        csrfHeaderName: "X-CSRF-TOKEN",
        csrfToken: "csrf",
      },
    }))
      fixture.componentRef.setInput(key, value);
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
    const app = fixture.componentInstance;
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
    const app = fixture.componentInstance;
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
    const app = fixture.componentInstance;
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
    const app = fixture.componentInstance;
    app.composer.set("Checkout");
    const send = app.send();
    const stale = http.expectOne(base + "/sessions/chat/messages");
    fixture.componentRef.setInput("application", "second");
    fixture.detectChanges();
    const next =
      "/api/organizations/org/projects/project/applications/second/design-chat";
    http
      .expectOne(next + "/capabilities")
      .flush({ available: true, demoAvailable: true, provider: "demo" });
    await Promise.resolve();
    http.expectOne(next + "/sessions").flush([]);
    stale.flush({ ...conversation, revision: 2 });
    await send;
    expect(app.active()).toBeNull();
    expect(app.composer()).toBe("");
  });
  it('starts an empty chat locally and names it from the first message',async()=>{const fixture=await setup();const app=fixture.componentInstance;await app.newConversation();expect(app.active()).toBeNull();app.composer.set('Checkout acceptance criteria');const send=app.send();const request=http.expectOne(base+'/sessions');expect(request.request.body.title).toBe('Checkout acceptance criteria');request.flush({...conversation,id:'new',proposals:[]});await Promise.resolve();http.expectOne(base+'/sessions/new/messages').flush({...conversation,id:'new',revision:2});await send;expect(app.composer()).toBe('');});
});
