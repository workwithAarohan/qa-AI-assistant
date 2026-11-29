# AEGIS workspace

Angular workspace for organization, project, application and environment discovery. It uses the Spring control plane through a same-origin development proxy. Authentication uses Spring's login flow and an HTTP-only session cookie; no bearer token is stored in localStorage.

Use Node 24 (`nvm use`), then `npm ci` and `npm start`. Open http://127.0.0.1:4200. Follow [the control plane setup](../control-plane/README.md) to start PostgreSQL, Spring and local demo accounts.

`npm test` runs the request/visibility tests; `npm run build` produces the production bundle. Hosted deployment must route `/api`, `/login`, `/oauth2` and `/logout` to Spring under the same HTTPS origin.
