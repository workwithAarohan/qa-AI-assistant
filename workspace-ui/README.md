# AEGIS workspace

Angular workspace for organization, project, application and environment discovery. It uses the Spring control plane through a same-origin development proxy. Authentication uses Spring's login flow and an HTTP-only session cookie; no bearer token is stored in localStorage.

Use Node 24 (`nvm use`), then `npm ci` and `npm start`. Open http://127.0.0.1:4200. Follow [the control plane setup](../control-plane/README.md) to start PostgreSQL, Spring and local demo accounts.

`npm test` runs the request/visibility tests; `npm run build` produces the production bundle. Hosted deployment must route `/api`, `/login`, `/oauth2` and `/logout` to Spring under the same HTTPS origin.

## Workspace interface

The workspace uses a persistent navigation shell with separate Test Library, Applications, and Organization views. Published tests are searchable by title, feature, and objective, and can be filtered by preparation state and priority. Selecting a test opens its requirements and actions; preparation history stays attached to that test. Private drafts, submitted reviews, and legacy imports each have their own library view. Editors open only when requested.

Appearance supports Light, Dark, and System. The preference is stored in browser local storage, restored before the application renders, and applied through shared semantic color tokens across the workspace, settings, and preparation screens. System mode follows the operating system. Storage restrictions do not prevent changing the active theme.

Design references: [Linear's consistent navigation and view controls](https://linear.app/changelog/2026-03-12-ui-refresh) and [Canva's organization and team roles](https://www.canva.com/help/roles-and-permissions/). The AEGIS interface applies these organizational principles to test authoring and independent review.
