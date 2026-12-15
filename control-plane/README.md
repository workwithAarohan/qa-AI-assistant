# AEGIS control plane

Spring Boot control plane for the shared SaaS architecture. The first slice provides session authentication and a tenant-isolated organization/project/application/environment catalog. The original Node application remains available through the root npm commands.

## Interactive local workspace

Use Node 24 LTS, pinned in the repository root and workspace-ui/.nvmrc:

```bash
nvm use
npm run dev:enterprise
```

The launcher generates private local .env files if missing, starts PostgreSQL and Keycloak, builds Spring with Java 21, and serves Angular at http://127.0.0.1:4200. Docker, Maven, Java 21, Python 3 and curl are required. Logs are under `control-plane/.local-run/`, which is ignored by Git.

Sign in as **bob** for organization administration/review or **alice** for authoring in Acme → Payments → Checkout. The development password is the value of `AEGIS_DEV_SSO_PASSWORD` in `infra/keycloak/.env`. Use separate browser/private windows to test author and reviewer workflows.

Data persists in Docker volume `aegis-workspace-dev_aegis-postgres`. The development catalog is initialized only when both users and organizations are empty; restarts do not restore changed names, roles or revoked permissions. Ctrl+C stops servers started in your terminal. Use `npm run dev:stop` to stop a workspace already running in the background; the database and identity provider remain running. Stop them explicitly with the matching compose project names if needed. The original Node application remains available through root `npm start` on port 4000.

## Requirements

Java 21, Maven 3.8 or newer, and PostgreSQL. The Angular workspace requires a supported Node version; use Node 24 as pinned in workspace-ui/.nvmrc.

## Start a local workspace

1. Copy `.env.example` to `.env` in this directory and replace the passwords. This file is ignored by Git. Local login accepts `alice` or `bob` with `AEGIS_LOCAL_PASSWORD` (at least 12 characters).
2. From the repository root, start PostgreSQL:

   ```bash
   docker compose --env-file control-plane/.env -f compose.enterprise.yml up -d
   ```

3. Export the configuration and start Spring Boot:

   ```bash
   set -a
   source control-plane/.env
   set +a
   mvn -f control-plane/pom.xml spring-boot:run
   ```

   On macOS, if Maven reports an invalid JAVA_HOME, set `JAVA_HOME=$(/usr/libexec/java_home -v 21)` in this shell first.

4. In another terminal, load demo records **only into this disposable local database**. This fixture resets catalog records:

   ```bash
   docker compose --env-file control-plane/.env -f compose.enterprise.yml exec -T postgres \
     psql -U postgres -d aegis -v ON_ERROR_STOP=1 < control-plane/src/test/resources/catalog-fixture.sql
   ```

5. Start Angular:

   ```bash
   cd workspace-ui
   nvm use
   npm ci
   npm start
   ```

Open `http://127.0.0.1:4200`. Alice can view Acme's Payments project through a team grant; her Northwind membership has no project assignment. Bob can view Northwind's Customer Portal through a direct grant. Neither account sees Acme's restricted project. Environment visibility does not grant execution permission.

The local Angular proxy forwards API and authentication requests to port 8080, retaining same-origin session and CSRF behavior. Avoid opening the login directly on port 8080: the post-login redirect belongs on the Angular origin. The local profile binds Spring to loopback and permits HTTP cookies; it must not be used for hosted deployment.

Database roles are initialized only when the Docker volume is first created. Changing passwords in .env does not change an existing database role's password. Keep admin, migration and runtime credentials distinct.

## Verification

```bash
mvn -B -ntp -f control-plane/pom.xml test
AEGIS_PG_BIN=/path/to/postgresql/bin tools/test-control-plane.sh
npm --prefix workspace-ui test
npm --prefix workspace-ui run build
```

The integration script starts and removes a temporary PostgreSQL cluster. On macOS with Postgres.app, use `/Applications/Postgres.app/Contents/Versions/15/bin` or the installed equivalent. It requires Python 3 for selecting an available port and will not work as root because PostgreSQL refuses initdb under root.

Alternatively, supply `AEGIS_DATABASE_URL`, `AEGIS_DATABASE_PASSWORD`, `AEGIS_MIGRATION_PASSWORD`, `AEGIS_TEST_ADMIN_USER` and `AEGIS_TEST_ADMIN_PASSWORD` for an explicitly disposable PostgreSQL database. Provision non-superuser roles `aegis_migrator` and `aegis_runtime` first; the migrator needs schema creation privileges and the administrator needs fixture-loading privileges. Integration tests deliberately reset catalog data. Set `AEGIS_DATABASE_USER`/`AEGIS_MIGRATION_USER` if needed; the migration currently grants read privileges to the fixed `aegis_runtime` role.

Against the running local demo, with both original Playwright dependencies and Chromium installed:

```bash
AEGIS_LOCAL_PASSWORD=your-local-password node tools/smoke-workspace.mjs
```

The browser smoke checks both accounts' login, scoped discovery, environments, logout and a foreign-organization request. It does not call an external OIDC provider.

## Hosted authentication and database policy

Use the `oidc` profile and set `AEGIS_OIDC_ISSUER`, `AEGIS_OIDC_CLIENT_ID` and `AEGIS_OIDC_CLIENT_SECRET`. Register `{public-origin}/login/oauth2/code/aegis` as the callback. Serve Angular and authentication/API routes under one HTTPS origin. Configure trusted proxy headers at the deployment boundary rather than trusting arbitrary client forwarding headers. Secure session cookies are enabled by default.

Provision app_users with the exact verified issuer and subject, organization memberships and project grants. Unknown identities fail with 403; no account is automatically provisioned and no organization is inferred from an email domain. Do not seed local identities into production.

Production migrations are disabled in the application by default. Run the migration scripts through a separate Flyway deployment job with migration credentials, then start the application with only runtime credentials. The local profile enables startup migrations for convenience. The runtime role must not own tables, be a superuser, inherit ownership, or bypass row security; a startup guard rejects these cases and tables missing forced row security.

All API reads use transaction-local identity and tenant context. PostgreSQL policies also restrict project visibility through direct/team grants. HTTP paths are selectors, not authority. Composite foreign keys reject references across organizations/projects. `/api/session` exposes the masked CSRF token for authenticated mutations such as logout; it is held in frontend memory, not browser persistent storage.

Organization-specific SSO onboarding, session sharing across replicas and durable execution are not implemented yet. Existing Express endpoints remain a local legacy application and must not be exposed as an alternative SaaS API.

## Administration slice

Organization owners and administrators can create projects from the Angular administration panel. Creation explicitly assigns the creator the project administrator role. The panel lists the latest 100 administrative audit events.

PATCH `/api/organizations/{id}` renames an organization for its administrators. PATCH `/api/organizations/{id}/projects/{project}` renames a project for its project administrators. Both accept `{ "name": "New name", "revision": 1 }` and return 409 for stale revisions. Angular exposes organization rename inside administration and project rename for the selected project when its role permits it. Conflicts block further edits until the workspace is reloaded. Use Refresh history to see subsequent rename events. All mutations require the authenticated session's CSRF token.

Migration V2 permits narrowly scoped catalog writes and records organization updates, project creation/updates and administrative bindings with database triggers. Audit rows include actor, subject, before/after state and database timestamp. Runtime credentials cannot update/delete history. Trusted superuser provisioning sessions bypass these interactive triggers; database operators remain outside this application-level integrity guarantee. Organization creation and audit export/pagination remain subsequent work.

## Teams and project roles

Organization owners/administrators can use Teams and project access to create teams, add/remove existing active organization members, and grant/revoke project roles for users or teams. The directory exposes organization-scoped names and assignment metadata to these administrators; it does not grant access to test content. Project administrators alone cannot manage this organization-wide directory.

GET `/api/organizations/{organization}/access` returns the management directory. POST `/access/teams` creates a team. PUT/DELETE `/access/teams/{team}/members/{user}` changes its roster. POST `/access/project-roles` accepts projectId, exactly one of userId/teamId, and a project role. DELETE `/access/project-roles/{binding}` revokes that exact immutable binding. These paths are relative to `/api/organizations/{organization}`. Mutations require CSRF. Duplicate additions and already-removed bindings are idempotent. Environment grants remain separate.

Migration V4 adds audited access changes. Narrow SECURITY DEFINER directory/revocation functions use the migration-owner role with explicit organization-admin checks and fixed search paths. Runtime binding-read policies remain principal-scoped; broadening these policies would incorrectly broaden project access. Team/role changes are effective on subsequent requests. Existing content already loaded in another browser is not remotely erased, and active execution cancellation remains future execution-policy work. Team deletion remains subsequent work; environment-grant editing is described below.

## Invitations and ownership

Owners and organization administrators can create seven-day invitation links, view their status and revoke pending invitations. The admin UI displays the secret link only after creation; the directory and audit records never contain the token/hash. AEGIS creates links for manual delivery; email sending is not configured. Database storage contains only a SHA-256 hash of a cryptographically random 256-bit token. The token is redacted from Java request/response string representations; production logging must also avoid recording raw HTTP request/response bodies.

Recipients use `/accept-invitation#TOKEN`. The Angular app removes the fragment and temporarily retains the token in tab-scoped sessionStorage across login, clearing it after acceptance or dismissal. Use the same HTTPS origin for the frontend and authentication routes; deep links including `/accept-invitation` must serve the SPA. The browser sends only the token to POST `/api/invitations/accept`, with CSRF. Email, verified status, issuer and subject come from the authenticated OIDC principal. GET `/api/invitations/session` provides verified email and CSRF before an account is provisioned. Local username/password accounts cannot accept invitations because they have no verified OIDC email.

Acceptance creates an account if needed and adds MEMBER membership without project grants. It does not change an existing active membership's role or restore a suspended membership/account. Expired, revoked, used or email-mismatched links fail. Inviter authority is rechecked at acceptance. Provisioning, token consumption and audit insertion share a transaction. No external OIDC provider was contacted by integration tests; they use Spring's authenticated OIDC test principal. The deployed issuer must be configured and validated before customer onboarding. Organization-specific SSO policy remains separate work.

GET `/api/organizations/{organization}/membership-management` returns organization membership and invitation metadata to admins. POST `/invitations` creates a link from an email address; DELETE `/invitations/{id}` revokes it. PATCH `/members/{user}/role` accepts expectedRole and role, and is OWNER-only. The mutation locks the organization row, verifies current authority and expected role, and prevents removing the last active owner even under concurrent requests. Promote a second owner before demoting the previous owner. This changes organization roles; it does not directly grant project-content access or environment execution. These paths are relative to `/api/organizations/{organization}` and require CSRF.

## Application and environment management

Project administrators can create and rename applications, register logical hosted/private runner pools, and create environments through the Angular panel below the selected project. Each environment is classified as DEVELOPMENT, STAGING or PRODUCTION at creation; classification cannot be changed by the API or runtime database role.

An environment save creates an immutable configuration version containing the target URL, allowed origins, organization-scoped secret references, optional runner-pool assignment and actor/time. Existing environments without configuration have no fabricated history. Optimistic revision checks reject stale edits. Creating an environment explicitly grants its creator ENVIRONMENT_CONFIGURE, never RUN_REQUEST. Subsequent saves require project administration and that separate configuration grant. Project administrators can grant/revoke environment permissions for active organization users and teams. Execution still requires the project Executor role plus the environment's RUN_REQUEST grant.

Target URLs cannot contain user credentials, query strings or fragments. Allowed origins must include the target's origin. Secret references must use `secret://ORGANIZATION_UUID/reference-name`; no secret values are accepted. References are syntactically validated, but secret-store resolution is not implemented. Runner pools are project-scoped registry entries with no connected workers or job dispatch yet. Network egress enforcement and execution-time approval validation remain part of the worker milestone; saving a URL does not fetch it.

Migration V6 adds configuration history, runner pools and audited environment permissions. Raw configuration versions cannot be updated or deleted by runtime credentials. Audit failure rolls back environment revisions, snapshots and permissions in the same transaction.

Project-scoped endpoints under `/api/organizations/{org}/projects/{project}`:

- POST `/applications`; PATCH `/applications/{app}` with name and revision.
- GET/POST `/runner-pools`; POST supplies name and HOSTED or PRIVATE mode.
- POST `/applications/{app}/environments` with name, classification and configuration.
- GET/PUT `/applications/{app}/environments/{env}/settings`; PUT includes the current revision. GET includes current configuration, history and canConfigure.
- GET/POST `/applications/{app}/environments/{env}/grants`; DELETE `/grants/{grant}` beneath that environment.
- GET `/environment-subjects` for project-admin grant selection.

## Real local OIDC verification

A development Keycloak realm is provided separately from hosted identity configuration. It contains explicitly verified development identities alice, bob and newmember, with one locally generated password. These fixtures are exclusively for local verification.

From the repository root:

```bash
python3 tools/setup-dev-oidc.py
docker compose --env-file infra/keycloak/.env -p aegis-oidc-dev -f compose.oidc-dev.yml up -d
set -a
source infra/keycloak/.env
set +a
```

Keycloak runs at http://127.0.0.1:8180; issuer is `http://127.0.0.1:8180/realms/aegis-dev`. The confidential client is `aegis-workspace`, with exact callback `http://127.0.0.1:4200/login/oauth2/code/aegis`. The development credentials file is ignored by Git and created with mode 0600. Realm import occurs only on initial startup; changing the file does not update an already imported realm.

After building the backend and installing Angular/Playwright dependencies, with ports 8080 and 4200 free:

```bash
AEGIS_PG_BIN=/path/to/postgres/bin tools/test-control-plane.sh
AEGIS_PG_BIN=/path/to/postgres/bin tools/test-oidc-workspace.sh
```

The OIDC script creates and deletes a disposable PostgreSQL cluster, loads the local fixtures with real realm issuer/subject bindings, and starts Spring and Angular temporarily. It runs actual browser authorization-code login, application/environment versioning, invitation acceptance and replay rejection. It stops its app/database processes afterward and leaves Keycloak running. Set AEGIS_UI_DIR to another installed copy of workspace-ui if needed.

For interactive local OIDC development, use the `dev-oidc` profile (includes oidc), export AEGIS_OIDC_ISSUER, AEGIS_OIDC_CLIENT_ID and the generated AEGIS_OIDC_CLIENT_SECRET, and use the database/runtime credentials from your local setup. Provision issuer/subject bindings from the realm rather than email addresses. This profile binds to loopback, permits HTTP cookies and enables migrations; never use it for hosted deployment. The oidc profile retains secure-cookie defaults. Both profiles now request the email scope needed for invitation matching.

Stop Keycloak with `docker compose --env-file infra/keycloak/.env -p aegis-oidc-dev -f compose.oidc-dev.yml down`. No emails are sent by the browser verification.

## Versioned Test Library and reviewed import

Migration V7 adds tenant/application-scoped features, canonical cases, immutable definition versions, private drafts and append-only reviews. Open an application in Angular to use its Test Library. Authors create/edit private drafts and submit an exact revision. A different reviewer with TEST_PUBLISH permission must publish it; project administration alone grants neither authoring nor publication. Changes requested by a reviewer return the draft to its author, and edits invalidate the submitted revision. Review decisions bind the revision and definition hash. Concurrent publications from an old case version are rejected rather than overwriting a newer version.

Publication creates a shared Draft definition with Needs preparation readiness. It does not establish Verified execution, generate executable steps or copy cached automation. Execution evidence and prepared-plan migration remain separate work. Version history is immutable; dependency references must point to other published cases in the same application. An application-scoped transaction lock serializes publication graph checks so concurrent updates cannot introduce a dependency cycle. Database foreign keys bind published pointers and review results to actual versions.

Private draft/review contents are excluded from organization-wide audit payloads. Audit entries contain IDs, revisions, hashes, state and decision metadata. Definitions, review notes and source references remain subject to project/draft access controls. Publishing the case, recording its review, closing the draft and adding audit events share a transaction; a failed audit write rolls back the publication.

The legacy JSON application remains authoritative. No source libraries were cut over and no execution memory was rewritten. Prepare an offline reviewed-import preview with:

```bash
node tools/prepare-library-import.mjs --source-app testapp \
  --input data/ui-testing/testapp/library.json --output /tmp/new-testapp-preview.json
```

The output file must not already exist; it is created with mode 0600. It includes the original source-file digest, source case IDs, prior lifecycle/readiness labels as provenance, importable definitions and explicit issues. It never promotes historical Verified/Ready claims or cached steps. Unsupported test types, malformed definitions, missing/ambiguous dependencies and cycles are blocked. Previews are limited to 5 MiB and 5,000 records.

In Angular, choose the original legacy library JSON and source application ID, inspect the preview and select up to 100 cases per import action. Each selected case prepares an individually transactional private draft in the currently selected target application. A partial failure reports how many drafts were prepared; it does not publish anything. The source reference is immutable, and a uniqueness constraint prevents duplicate same-source drafts per author/application. Imported dependency IDs remain unresolved until the author explicitly maps every source dependency to an existing published case. Submission is blocked until that mapping is complete. Import prerequisite cases first, have them independently reviewed, then map dependent drafts.

Library endpoints under `/api/organizations/{org}/projects/{project}/applications/{app}/library`:

- GET `/`, `/capabilities`, `/drafts` and `/reviews` return only authorized records.
- POST `/drafts` accepts definition, optional targetCaseId/baseVersion, and unresolvedDependencies for reviewed imports.
- PUT `/drafts/{id}` requires revision and the complete definition; only its author can edit it.
- POST `/drafts/{id}/submit` requires revision.
- POST `/drafts/{id}/resolve-dependencies` requires revision and a complete source-ID-to-published-case-ID mapping.
- POST `/drafts/{id}/review` requires revision, definitionHash, decision (PUBLISHED or CHANGES_REQUESTED) and note.
- GET `/cases/{id}/versions` returns immutable shared versions.

A definition contains featureName, title, objective, preconditions, expectedResults, dependencies, priority and optional sourceReference. New-case proposals use no targetCaseId. Amendments bind an existing case and baseVersion; a stale proposal must be replaced from the current version rather than rebased silently.

Verification includes PostgreSQL access/privacy and rollback tests, Angular request/conflict/import tests, and `node --test tests/characterization/library-migration.test.js`. The real Keycloak browser smoke now also exercises private-draft isolation, independent publication, subsequent versions, immutable history and a private synthetic legacy import. Its disposable fixtures explicitly grant Alice AUTHOR and Bob REVIEWER in Acme's Payments project; these grants are not applied to a persistent customer database.

## Reviewed test preparation

From a published Test Library case, open **Preparation & plans**. An author composes an environment-neutral browser plan and submits an immutable proposal. The starter extracts only documented selectors and complete quoted text; missing selectors and interaction steps require author input. There is no model call, browser discovery, or execution in this milestone.

Schema version 1 supports `navigate`, `click`, `fill`, `select`, `assertText`, `assertVisible`, and `assertUrl`. Navigation and URL assertions use relative application paths starting with a single `/`. Text assertions describe exact rendered visible text, never hidden DOM text; the future worker must implement this contract. Arbitrary code, JavaScript evaluation, shell commands, and absolute navigation are unsupported. Credentials belong in organization-scoped `secret://` references on fill steps, not literal values. Secret resolution remains execution work.

Every assertion names its expected-result number, starting at 1, and every expected result needs an assertion. Explicit quoted text must be asserted in full; a visibility check or shared substring is insufficient. When an outcome names one element ID, the text assertion must use that selector. These are structural safeguards, not proof that the selectors exist or that an assertion expresses the intended behavior. An independent reviewer must check selectors, actions, preconditions, prerequisite ordering, and assertion semantics.

Plans pin the exact published definition version/hash and the complete transitive prerequisite definition versions/hashes. Proposals and decisions are append-only; corrections create a new numbered proposal. Reviewers approve the exact plan hash or request changes with a note. Authors cannot approve their own plans. Project authors can submit and project reviewers can approve; organization administration alone grants neither permission. Submitted plans and review notes are shared with project readers, so do not place private information in them. Audit records contain identifiers, hashes, versions, and decisions, without step values or notes.

Readiness is derived: **Prepared** requires an independent approval matching the current definition and prerequisite versions. A changed definition or prerequisite makes an existing plan outdated and returns the case to **Needs preparation**. An unapproved newer proposal does not invalidate an older current approval. Approval grants no environment execution access and does not mark a test Verified. No worker is dispatched by these endpoints. Durable execution will bind an exact approved plan to an immutable environment configuration, check prerequisite plans and execution grants, resolve secrets, enforce network policy, and collect evidence.

API, relative to `/api/organizations/{org}/projects/{project}/applications/{app}/library/cases/{case}/plans`:

- `GET /`: latest 100 proposals, review decisions, and derived stale flags.
- `POST /`: `{definitionVersion, definitionHash, steps}`. Every step supplies `{action, selector, value, secretReference, expectedResult}`; unused fields can be empty/null. The server validates and hashes the normalized snapshot and pins prerequisite definitions.
- `POST /{id}/review`: `{planHash, decision, note}` with decision `APPROVED` or `CHANGES_REQUESTED`.

Mutations require session CSRF. Creation and review use the same application transaction lock as definition publication, and audit failure rolls back the change. Runtime SQL cannot update or delete proposals or decisions. The legacy application and its execution plans remain authoritative for legacy runs; this feature does not migrate those plans or claim their verification history.

## Durable local execution

After starting the workspace, run `npm run dev:execution-demo` from the repository root. It enrolls a scoped local runner, prepares an independently reviewed demo test in **Acme → Payments → [Demo] Checkout simulator**, and starts two loopback simulators plus a Playwright worker. In **Preparation & plans**, open the approved plan's **Run & history**, choose **Healthy checkout** or **Seeded regression**, and queue a run as Bob. The healthy environment should pass; the regression environment deliberately changes the payment outcome and should fail. Alice can inspect preparation but needs explicit execution permissions to queue runs.

The local Keycloak password is read from the ignored development configuration during setup. The runner credential is stored separately in `control-plane/.local-run/demo-runner.token` with private permissions. It belongs to one organization/project/pool and can be revoked through DELETE `/api/organizations/{org}/projects/{project}/runner-credentials/{id}` by a project administrator. The companion `demo-execution.json` records the credential and resource IDs without the token. Re-running setup preserves an existing demo instead of overwriting its definitions. `npm run dev:stop` also stops recorded simulator and worker processes; run records remain in PostgreSQL.

Execution requests require both the project Executor role and the selected environment's RUN_REQUEST grant. They pin an exact independently approved plan, immutable configuration version, and pool. Duplicate request keys cannot create duplicate runs. Approval freshness and current authorization are checked again before dispatch and during the worker heartbeat. Terminal result writes require the claiming credential and unexpired lease. A lost worker is recorded as LOST and its actions are never automatically replayed. Cancellation requires RUN_CANCEL_OWN or RUN_CANCEL_ANY and causes the worker to abort at the next heartbeat; already completed side effects cannot be undone.

The worker uses a fresh browser per job, a bounded timeout, blocked service workers/downloads/popups/WebSockets, and an explicit operator origin allowlist in addition to the environment's origin policy. Its control-plane URL requires HTTPS except for local loopback development. Results contain bounded sequential step outcomes and durations, without arbitrary worker-supplied logs or values. Passing requires every planned step to report success. Run states, exact version references, worker credential attribution, and administrative changes are audited. Read access remains scoped to the organization and project. A passing execution does not rewrite the published definition or preparation approval.

This first runner supports standalone plans without unresolved secrets. Requests requiring prerequisite execution or secret resolution are rejected rather than skipped. Screenshot/trace storage, prerequisite orchestration, production secret resolution, and container-level resource/network isolation remain subsequent execution work. The bundled simulator never contacts a payment provider and cannot charge a card. Its seeded regression is a test fixture, not a production defect.

Runner entry point: `node scripts/enterprise-execution/worker.mjs`. Configure AEGIS_RUNNER_TOKEN_FILE, AEGIS_RUNNER_API, and AEGIS_WORKER_ALLOWED_ORIGINS. The default worker target policy permits only the healthy local simulator; the demo launcher explicitly allows both simulator origins. Run `npm run test:enterprise-execution` for rendered-text, navigation-policy, and timeout checks after installing Playwright's browser.
