# AEGIS Quality Workspace

AEGIS is an application-isolated quality workspace for designing, running, healing, and understanding automated tests. It combines a canonical Test Library, requirements-grounded Test Designs, Playwright execution, deterministic Quality Insights, and a contextual QA copilot.

The existing application runs locally on Node/Express with a WebSocket-driven frontend. Enterprise development is proceeding incrementally alongside it.

## Run the enterprise workspace

Use Node 24 LTS (`nvm use`), then run `npm run dev:enterprise` and open http://127.0.0.1:4200. See [interactive local setup](control-plane/README.md#interactive-local-workspace) for development accounts, persistent data and prerequisites. Root `npm start` continues to launch the original Node application.

## Enterprise Foundation

The new [Spring Boot control plane](control-plane/README.md) and [Angular workspace](workspace-ui/README.md) provide authenticated organization, project, application and environment discovery backed by PostgreSQL row-level security. Teams and direct project assignments control visibility. The new workspace includes project/application/environment administration, immutable configuration history, scoped permissions and audit history, backed by separately provisioned catalog data; existing testing workflows still run through the original application.

See the [tenant and authorization contract](architecture/tenant-model-and-authorization.md) and [technology decisions](architecture/technology-decisions.md). Root npm commands continue to operate the existing application. Follow the control-plane setup for the new workspace.

## Engineering Focus

The enterprise control plane is a modular monolith with explicit tenant and authorization boundaries. Browser execution will remain behind a separate Node.js/Playwright worker contract. The migration preserves existing workflows and verification while introducing authenticated ownership, transactional persistence and durable execution in stages.

## What It Does

- Provides a contextual QA chat bubble for grounded workflow questions, for example:
  - "What can I test in the login module?"
  - "Plan login tests only for valid and empty fields"
  - "Why did the last test fail?"
  - "What did the auto-heal change?"
- Selects reusable tests from the Test Library across features and creates an exact, dependency-aware execution plan.
- Creates persistent Test Designs for new functionality without adding generated cases to regression coverage automatically.
- Accepts PDF, DOCX, Markdown, TXT, CSV, and JSON source documents inside private Test Designs.
- Keeps generated cases temporary until QA explicitly promotes selected cases into the Test Library.
- Tracks Draft, Verified, and Review Required test-case lifecycle states.
- Runs visible UI tests with Playwright.
- Opens a visible browser for UI runs.
- Classifies failures and offers auto-heal only when the failure looks like an automation issue.
- Stores reusable successful plans in app-specific memory files.
- Keeps TestApp and DataApp workspaces isolated in the UI session.

API, data, and performance runner implementations remain in the codebase, but their product views are hidden while this phase focuses on UI testing.

## Requirements

- Node.js 18 or newer
- npm
- Playwright browser dependencies
- Optional: Gemini API key for cloud LLM calls
- Optional: Ollama for local fallback LLM calls

The project has been developed with Node 21 locally, but `package.json` allows Node 18+.

## Install

```bash
npm install
npx playwright install
```

If Playwright asks for additional OS dependencies, follow its terminal instructions.

## Configure

Create a local `.env` file from the example:

```bash
cp .env.example .env
```

Supported environment variables:

```bash
GEMINI_API_KEY=your_google_gemini_key
BASE_URL=http://localhost:4000/testapp
PORT=4000
DATAAPP_PORT=4001
OLLAMA_HOST=http://localhost:11434
OLLAMA_MODEL=qwen2.5-coder:3b
UI_TEST_MAX_SESSION_FILES=10
UI_TEST_MAX_UPLOAD_BYTES=10485760
```

Notes:

- `GEMINI_API_KEY` is used by the primary LLM provider.
- If Gemini is unavailable or rate-limited, the app falls back to Ollama.
- To use Ollama, install it and pull the configured model:

```bash
ollama pull qwen2.5-coder:3b
```

## Run

Start the app:

```bash
npm start
```

Open:

```text
http://localhost:4000
```

The server also exposes:

```text
http://localhost:4000/testapp
http://localhost:4000/dataapp/tables
http://localhost:4000/dataapp/validation
http://localhost:4001/tables
http://localhost:4001/validation
```

`localhost:4000` hosts the QA Assistant UI and mock API routes. `localhost:4001` makes DataApp feel like a separate target application.

Quality projections are available at:

```text
GET /api/apps/:appId/quality-overview
GET /api/apps/:appId/quality-insights?range=7d|30d|90d|all
```

## Useful Commands

```bash
npm start
npm test
npm run test:syntax
npm run test:websocket
npm run test:smoke
npm run test:api
```

`npm run test:assertions` runs the outcome-grounding checks and a browser-based defect-detection evaluation across both execution paths. It checks healthy outcomes, hidden success text masking a failure, delayed updates, quoted messages, and incorrect selected roles. The fixtures validate these specific behaviors; they do not measure real-world defect-detection accuracy.

`npm run test:api` runs the API runner test script directly.
`npm test` runs behavior-characterization tests for the extracted modules.
`npm run test:syntax` checks every server, browser, shared, and test JavaScript module.
The WebSocket and browser smoke tests require the application to be running.

## Application Registry

Applications are configured in [apps.json](./apps.json):

```json
[
  {
    "id": "testapp",
    "name": "TestApp",
    "baseUrl": "http://localhost:4000/testapp",
    "docsDir": "./docs"
  },
  {
    "id": "dataapp",
    "name": "DataApp",
    "baseUrl": "http://localhost:4001",
    "docsDir": "./docs-dataapp"
  }
]
```

Each app has:

- an `id` used for workspace and memory isolation
- a `baseUrl` used by generated and cached test steps
- a `docsDir` containing module documentation
- display metadata for the workspace switcher

## Documentation Format

Module docs live in:

```text
docs/
docs-dataapp/
```

Each module document should include:

```markdown
# Module Name

## URL
http://localhost:4000/example

## Description
Short user-facing description.

## Elements
- Primary button: #submit-btn
- Status message: #status

## Behaviour
- What should happen when the user interacts with the page.

## Test Scenarios
- scenario_id: What this scenario verifies
```

The initial migration imports documented scenarios into the structured Test Library as Draft cases. The documents remain grounding material for plan preparation; they are not the canonical lifecycle store.

## Quality Workspaces

AEGIS exposes five durable product areas:

1. **Overview** - start common tasks, review the attention queue, capability configuration, recent executions, and active designs.
2. **Test Library** - search and filter canonical reusable coverage by type, feature, lifecycle, readiness, and last result.
3. **Test Design** - isolate new-feature requirements, documents, conversations, proposed cases, plans, runs, and explicit promotion.
4. **Executions** - follow the active run or search grouped historical evidence, immutable plans, failures, and healing changes.
5. **Quality Insights** - inspect evidence-based outcome trends, lifecycle/readiness distribution, recurring failures, classifications, duration, stale assets, and coverage gaps.

Overview is the default after selecting an application. Capabilities that are not product-ready are shown as **Not configured** without dead-end controls.

The reusable Test Library workflow is **Select tests → Review plan → Run**. The stepper appears when a multi-selection begins. Saved-step previews stay in a side drawer. **Quick run** creates a one-case immutable plan; ready tests start immediately, while unprepared tests stop for exact-step review. Plan ordering supports mouse, touch, and keyboard drag handles with dependency validation and Undo.

Test Design preserves **Context → Cases → Plan → Run → Promote**. A meaningful title and testing goal are required before analysis. Proposed cases remain temporary and private until QA promotes selected cases as Draft Test Library entries.

An active-run bar remains visible outside Executions and returns to the canonical live run. History groups records under Today, Yesterday, and Earlier and uses safe fallbacks for older evidence.

Quality Insights is deterministic. It never creates AI risk scores, and it requires at least five applicable runs before showing percentile or trend conclusions.

## Contextual QA Copilot

The copilot stays closed until QA opens it, selects **Ask AEGIS**, **Discuss**, or an **Explain** action. Core workflows remain fully usable without chat.

Grounded answers use three labeled layers:

- **AEGIS Help** from curated workflow documentation in `knowledge/aegis/`
- **Application Knowledge** from the active application's Markdown documents
- **Current Evidence** from the selected asset, plan, design, execution, overview, or insight

The browser sends workspace and entity context with chat messages. The server resolves sources and action payloads; model-generated actions remain disabled.

When a plan, failure explanation, heal review, or assistant response becomes ready while the panel is minimized, a short contextual callout appears beside the launcher and the status dot animates briefly. The callout dismisses automatically; the dot remains until QA views the context. Motion is disabled when the browser requests reduced motion.

- **Explain plan** describes selected scope, dependencies, order, lifecycle state, and preparation readiness.
- **Explain result**, **Explain failure**, and **Explain heal** use the exact immutable run and scenario evidence.
- Run History uses the same app-isolated explanation contexts and safely labels older records with incomplete evidence.
- Feature Sessions keep a separate persisted conversation opened through **Discuss**.
- Read-only assistant actions can navigate immediately; reruns, plan modifications, and healed-step approval require confirmation.

The server builds a deterministic fact packet before requesting LLM refinement. Facts appear immediately, and model output is accepted only when it cites supplied evidence IDs. If Gemini and Ollama are unavailable or output is invalid, the factual explanation remains usable without invented details.

Lifecycle rules:

- A clean passing run marks the current case version Verified.
- A failed run leaves the case Draft.
- An auto-healed pass becomes Review Required.
- Healed steps replace reusable memory only after QA approves them.
- Unpromoted proposals remain inside their feature session.

## Memory

Reusable test plans are stored per application:

```text
memory/testapp.json
memory/dataapp.json
```

Memory entries are keyed by:

```text
module__scenario
```

Example:

```text
login__valid_login
dataapp-tables__filter_by_text
```

Memory is an execution-step cache used for:

- faster repeat runs
- step readiness in the Test Library
- saved preview steps
- future test reuse

Canonical features, test cases, sessions, plans, artifacts, and runs are stored per application under:

```text
data/ui-testing/<appId>/
```

Repository writes are atomic and hidden behind a repository interface so a database adapter can replace local JSON persistence later.

## Architecture

```text
scripts/server.js
  Thin server composition entrypoint

scripts/server/
  Main/DataApp Express construction, WebSocket runtime, event helpers

scripts/websocket-handlers/
  Focused command handlers for session, workspace, and plan operations

scripts/applications/
  Application registry and documentation-backed module catalog

scripts/workspaces/
  Session and application-scoped workspace state

scripts/planning/
  Deterministic plan refinement and scenario editing

scripts/execution/
  Execution waits, specialist suites, and healing helpers

scripts/ui-testing/
  Canonical repository, document ingestion, Test Design analysis,
  and REST resources

scripts/quality/
  Deterministic Overview and Quality Insights projections

scripts/knowledge/
  Curated help retrieval and grounded copilot response construction

knowledge/aegis/
  Version-controlled AEGIS product and workflow manual

shared/protocol.js
  Shared WebSocket command and event names

public/index.html
  Browser UI structure

public/assets/styles/app.css
  Browser UI styles

public/assets/js/
  Native browser modules, socket creation, state, DOM helpers, and UI behavior

scripts/agent.js
  LLM prompts for intent reasoning, layered planning, step generation,
  and auto-heal step repair

scripts/conversation-decision.js
  Deterministic conversation routing and scenario-aware planning decisions

scripts/conversation-speaker.js
  User-facing response wording for plans, results, summaries, and failures

scripts/executor.js
  Playwright step executor for canonical UI actions

scripts/validator.js
  Generated plan validation using the shared strict UI action contract

scripts/runners/
  ui-runner.js       Playwright UI runner
  api-runner.js      HTTP/API contract runner
  data-runner.js     data validation runner
  perf-runner.js     performance runner
  runner-orchestrator.js

scripts/memory.js
  App-specific memory read/write/delete/list helpers

scripts/mock-api.js
  DataApp mock API endpoints

tests/characterization/
  Behavior-preserving tests for extracted application, workspace, planning,
  execution, and frontend boundaries

tests/integration/ and tests/smoke/
  WebSocket initialization and Playwright browser workflow checks
```

### Architecture Decisions

- Keep `scripts/server.js` as a thin composition entrypoint.
- Keep chat and execution orchestration cohesive until their contracts can be
  extracted without creating wrapper-only modules.
- Use native browser ES modules to demonstrate clear frontend boundaries without
  introducing build tooling.
- Preserve WebSocket payload compatibility through `shared/protocol.js`.
- Protect refactoring with behavior-characterization and smoke tests.

## Runtime Flow

1. The browser opens `public/index.html`.
2. The UI connects to `scripts/server.js` over WebSocket.
3. The server loads apps from `apps.json`.
4. The selected app's docs are parsed into dashboard modules and scenarios.
5. The user starts from Overview, opens Test Library, creates a Test Design, or investigates execution evidence.
6. For UI runs:
   - the server resolves a cached plan or asks the LLM to generate steps
   - `validator.js` validates the plan
   - `executor.js` runs steps in Playwright
   - failures are classified and may trigger auto-heal
7. For API runs:
   - `api-runner.js` runs scenario-specific HTTP checks
   - the API console shows live request/check progress
   - multi-scenario API runs wait for the user to close the console before continuing
8. Results are sent back to Executions and persisted for Overview and Quality Insights.
9. Successful reusable plans are saved to the active app memory.

## Supported UI Step Actions

Generated UI plans must use the canonical action list:

```text
navigate
click
type
fill
expect
assertText
expectUrl
wait
waitForNavigation
select
```

The validator and executor defensively normalize common LLM variants such as `page.goto`, `page.click`, and `expectText`, but prompts should still produce canonical actions.

## Workspaces

The app switcher uses isolated in-app workspaces. Each app keeps separate session state:

- chat history
- active UI-testing stage and plan
- active run and last run report
- library edit selection and preview context
- execution notes
- temporary scenarios
- pending save prompts

Memory is also app-specific, so DataApp does not read TestApp saved plans.

## Runners

### UI Runner

Runs browser automation with Playwright. UI runs open a visible browser so the user can watch the test execute.

### API Runner

Runs HTTP checks without a browser. DataApp table scenarios are scenario-aware, so `table_loads`, `filter_by_text`, `sort_column`, `pagination`, and `export_csv` each run different API checks.

### Data Runner

Checks that backend/API data is reflected correctly in the UI.

### Performance Runner

Checks page and interaction timing where performance coverage is relevant.

## Reports And Logs

The right panel shows:

- current scenario status
- live browser/API steps
- compact run notes
- summary metrics
- full report drawer

Contextual Explain actions are available from completed run summaries, scenario report rows, and Run History. Failure records preserve the failed step, captured error, classification, and confidence; healed records also preserve the before/after step diff and retry outcome.

Run notes are intentionally compact and execution-focused. Detailed technical information is expandable for failures, payloads, selectors, and heal diagnostics.

## Auto-Heal And Failure Classification

When a UI test fails, the server captures the live page context and classifies the failure.

- Automation failures can offer auto-heal.
- Functional/application bugs are reported as chat messages and are not auto-healed.
- Unknown failures ask for manual review.

If auto-heal succeeds, the repaired selector can be saved back to memory.

## Adding A New App

1. Add an entry to `apps.json`.
2. Create a docs folder for the app.
3. Add one Markdown file per module.
4. Include `## URL`, `## Elements`, `## Behaviour`, and `## Test Scenarios`.
5. Restart the server.

Example:

```json
{
  "id": "myapp",
  "name": "MyApp",
  "description": "My application under test",
  "baseUrl": "http://localhost:5000",
  "docsDir": "./docs-myapp",
  "color": "6366F1",
  "icon": "M"
}
```

## Troubleshooting

### LLM returns unsupported actions

The generator prompt asks for canonical actions only. The validator and executor also normalize common variants. If a new unsupported action appears, add it to:

- `normalizeGeneratedAction()` in `scripts/agent.js`
- `ACTION_MAP` in `scripts/executor.js`
- `VALID_ACTIONS` in `scripts/validator.js`

### Gemini is rate-limited

Start Ollama and pull the configured model:

```bash
ollama pull qwen2.5-coder:3b
```

Then restart the app.

### Playwright browser does not open

Install browsers:

```bash
npx playwright install
```

### DataApp is unavailable

Make sure `npm start` is still running. The server starts DataApp on `DATAAPP_PORT`, default `4001`.

### Saved preview steps do not appear

Preview only appears for scenarios that have a saved memory plan. Run the scenario once successfully, then save it when prompted.
