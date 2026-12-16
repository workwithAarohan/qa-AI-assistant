# AEGIS workspace

Angular workspace for organization, project, application and environment discovery. It uses the Spring control plane through a same-origin development proxy. Authentication uses Spring's login flow and an HTTP-only session cookie; no bearer token is stored in localStorage.

Use Node 24 (`nvm use`), then `npm ci` and `npm start`. Open http://127.0.0.1:4200. Follow [the control plane setup](../control-plane/README.md) to start PostgreSQL, Spring and local demo accounts.

`npm test` runs the request/visibility tests; `npm run build` produces the production bundle. Hosted deployment must route `/api`, `/login`, `/oauth2` and `/logout` to Spring under the same HTTPS origin.

## Workspace interface

The organization console and application workspace have independent routes, layouts, navigation, and lazy-loaded bundles. The console lists authorized organizations, projects, and application cards. People, team access, application registration, environment setup, and runner administration stay in the console. Selecting **Open workspace** enters an application-specific interface with Overview, Test Library, Reviews, and Executions. Returning to administration requires an explicit **Back to organization** or **Manage in organization console** action.

Canonical routes:

- `/console`: authorized organizations.
- `/console/organizations/{org}/projects/{project}`: application entry cards and console setup actions.
- `/workspace/{org}/{project}/{app}/overview`: actual application summary and recent evidence.
- `/workspace/{org}/{project}/{app}/tests`: published tests and private authoring.
- `/workspace/{org}/{project}/{app}/reviews`: focused review queue.
- `/workspace/{org}/{project}/{app}/runs`: application-wide execution history, without a queue form.

Direct application URLs revalidate the session and the authorized organization/project/application catalog before rendering QA content. URL parameters do not grant access. A requested workspace URL is restored after sign-in, and refresh preserves its context. Application switching lists only authorized applications in the current project. Unsaved definition and preparation edits are protected when navigating away.

Project and application creation use a single-name dialog. Definition authoring begins with title, objective, and expected results; feature grouping, preconditions, dependencies, and priority are disclosed under **Setup & organization**. New definitions default to the General feature group. Administration does not appear alongside daily testing work.

Appearance supports Light, Dark, and System. The preference is stored in browser local storage, restored before the application renders, and applied through shared semantic color tokens across the workspace, settings, and preparation screens. System mode follows the operating system. Storage restrictions do not prevent changing the active theme.

Design references: [Linear's consistent navigation and view controls](https://linear.app/changelog/2026-03-12-ui-refresh) and [Canva's organization and team roles](https://www.canva.com/help/roles-and-permissions/). The AEGIS interface applies these organizational principles to test authoring and independent review.


Run `tools/smoke-workspace-navigation.mjs` against the local OIDC workspace with AEGIS_DEV_SSO_PASSWORD set locally to verify console/workspace separation, creation and authoring surfaces, unsaved-edit protection, deep-link return after login, unauthorized application handling, themes, and mobile layout. This check uses the existing checkout demo metadata and does not create application records.

### Faster workspace navigation

The console home shows up to six recent application workspaces. Successful visits are stored in this browser under the signed-in user ID. Entries are revalidated against current organization, project, and application access before display; inaccessible entries are removed. Temporary request failures hide entries without discarding their stored history. Recent workspaces also appear in the application switcher. Removing a recent entry affects only the user’s browser history.

Organization and project titles in the console, and application titles on Overview, support inline renaming for administrators. Click the title to edit, press Enter or Save to submit, and Escape or Cancel to discard. Existing revision checks and CSRF protection apply. Title editing has no autosave. Motion honors the operating system’s reduced-motion setting.

`node tools/smoke-recent-workspaces.mjs` (from the repository root, with the same local OIDC and Playwright environment as the navigation smoke) verifies recents, title editing cancellation, themes, mobile layout, and reduced motion without changing application records.

### Chat-assisted test design

Open an application and choose **Assistant** in its header. A persistent side panel holds private conversations; **Open test proposals** opens the editable artifact in the main workspace. Sending a message persists the conversation, but creates no library records. **Save as private draft** explicitly copies a reviewed/edited proposal into the existing library workflow. The saved draft links back to the original conversation and proposal, and stays private until the normal independent review process. An **Open private draft** link opens the exact saved draft.

The `local` and `dev-oidc` profiles offer clearly labeled, deterministic checkout fixtures with no model calls. To seed a sample conversation and three test proposals for both development users, load `infra/keycloak/.env` and run `node tools/seed-design-chat-demo.mjs` from the repository root with the same Playwright environment as the navigation smoke. Seeding is idempotent and does not publish tests. The demo expectations must still be reviewed against actual application requirements.

Live Gemini is optional: configure server-only `AEGIS_AI_MODE=gemini`, `AEGIS_AI_MODEL=<supported model ID>`, and `AEGIS_GEMINI_API_KEY=<key>` in the backend environment, then restart the backend and start a new chat. Existing demo sessions remain demo sessions. No key is sent to the browser. The adapter uses Google's [generateContent API](https://aistudio.google.com/api-reference/generate-content), validates structured output, and sends only the current application name and the author's selected conversation. It does not inspect the target app, execute tools, train a model, or publish tests.

Provider/model/prompt version are recorded with messages. Conversations use organization/project/application scope plus author-only PostgreSQL row security; membership and author permission are rechecked on every request and again after provider generation. The network request runs outside a database transaction. Optimistic revisions prevent stale updates, and saving the draft and its conversation link is atomic. Audit events contain identifiers and revisions, excluding private conversation content. Current limits: 6,000 characters per message, 20 exchanges per conversation, and four proposals per model reply. Deployment-wide AI quotas, organization provider policy, streaming, and document retrieval are future production rollout work.

New chat starts locally and is named automatically from the first submitted message, avoiding empty persisted conversations. Private request/response body logging is disabled even when development root logging is DEBUG. The local browser smoke `node tools/smoke-design-chat.mjs` exercises generation, editing, explicit save, provenance, direct draft opening, privacy, CSRF and responsive themes; it adds one sample private draft for Bob and never submits or publishes it.

### Workspace assistant panel

The assistant is available throughout the application workspace. Conversations, unsent text and local proposal edits survive same-application navigation and closing/reopening the panel. Application or account changes clear the in-memory context and cancel pending client subscriptions before loading the next authorized scope. This slice retains the existing test-design backend; application knowledge retrieval, cited guide answers, coverage-plan artifacts and model response streaming remain separate implementation work. The context disclosure explicitly identifies that limitation and labels demo responses.

The panel uses light/dark theme tokens, a keyboard/pointer resize handle and a remembered non-sensitive width preference. `Ctrl/Cmd+Shift+.` toggles it. Below 1280px it becomes a modal drawer, with a full-width layout on phones, background scroll locking, focus trapping and focus restoration. Escape closes the panel and preserves the message. Closing an application with unsaved work prompts; navigating within the same application preserves assistant work. Existing `/design` URLs redirect to Overview with the assistant open. A proposal URL includes its conversation and proposal IDs, which are loaded through the existing authorized API. No messages or proposal content are stored in browser storage.

`node tools/smoke-assistant-panel.mjs` checks panel navigation, draft preservation, proposal separation, keyboard resizing, responsive themes, modal focus, reduced motion, legacy links and application isolation without modifying application records. It uses the same local OIDC/Playwright environment as the other smoke helpers. `smoke-design-chat.mjs` continues to check the save-to-private-draft flow with the side panel.

### Aura AI identity

Aura is the approved AI capability mark. Import `AiMark` and use `<app-ai-mark [size]="20" />` for assistant actions, AI-authored content and assistant-origin provenance. `[thinking]="true"` enables the shared reduced-motion-aware breathing treatment. Keep the parent control’s accessible name and use normal status icons for review/execution state.

The canonical SVG and shared CSS live in `public/assets/brand/` at the repository root. `sync:brand` copies them to the ignored generated UI assets before start, build and test; the development launcher also synchronizes them. Both the current UI and legacy renderer therefore use the same mark. Full usage guidance: `design/ai-mark/README.md`.
