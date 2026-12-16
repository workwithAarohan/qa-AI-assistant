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
