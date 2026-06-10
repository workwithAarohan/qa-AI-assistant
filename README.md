# QA Assistant

QA Assistant is an in-app assistant for planning, running, healing, and reviewing tests across multiple demo applications. It combines a chat-driven test planner, an execution dashboard, Playwright browser automation, API contract checks, data validation checks, performance checks, reusable test memory, and isolated app workspaces.

The app is built as a local Node/Express application with a WebSocket-driven frontend.

## Engineering Focus

This project is designed as a portfolio-quality modular monolith. The architecture
keeps the demo simple to run while separating application discovery, workspace
state, planning, execution, WebSocket handlers, runners, and browser features.

The current design deliberately avoids adding a frontend framework, database,
queue, or microservices before those capabilities are required. The extracted
service boundaries and shared protocol provide clear migration points for those
production concerns later.

## What It Does

- Lets a user ask testing questions in chat, for example:
  - "What can I test in the login module?"
  - "Plan login tests only for valid and empty fields"
  - "Why did the last test fail?"
  - "What did the auto-heal change?"
- Builds scenario-aware visual test plans from module documentation.
- Runs tests through multiple runners:
  - UI tests with Playwright
  - API tests with HTTP checks
  - data validation checks for API-backed UI state
  - performance checks
- Opens a visible browser for UI runs.
- Shows API runs in a full-screen in-app API console.
- Classifies failures and offers auto-heal only when the failure looks like an automation issue.
- Stores reusable successful plans in app-specific memory files.
- Keeps TestApp and DataApp workspaces isolated in the UI session.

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

## Useful Commands

```bash
npm start
npm test
npm run test:syntax
npm run test:websocket
npm run test:smoke
npm run test:api
```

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

The planner and step generator use these docs as the main source of truth. Better selectors and clearer behavior descriptions produce better generated plans.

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

Memory is used for:

- faster repeat runs
- cached scenario counts on the dashboard
- saved preview steps
- future test reuse

Temporary scenarios can be run without saving. If a temporary scenario passes, the app asks whether to save it to both module docs and memory.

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
  Generated plan validation and supported action checks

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
5. The user can chat, preview saved scenarios, create a plan, or run tests.
6. For UI runs:
   - the server resolves a cached plan or asks the LLM to generate steps
   - `validator.js` validates the plan
   - `executor.js` runs steps in Playwright
   - failures are classified and may trigger auto-heal
7. For API runs:
   - `api-runner.js` runs scenario-specific HTTP checks
   - the API console shows live request/check progress
   - multi-scenario API runs wait for the user to close the console before continuing
8. Results are sent back as reports and rendered in the right panel/report drawer.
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
press
select
```

The validator and executor defensively normalize common LLM variants such as `page.goto`, `page.click`, and `expectText`, but prompts should still produce canonical actions.

## Workspaces

The app switcher uses isolated in-app workspaces. Each app keeps separate session state:

- chat history
- current plan
- last run report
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
