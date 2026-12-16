import { Routes, CanDeactivateFn } from "@angular/router";
import type { ApplicationWorkspace } from "./application-workspace";
const leaveWorkspace: CanDeactivateFn<ApplicationWorkspace> = (
  component,
  _route,
  _state,
  nextState,
) => component.canLeave(nextState?.url);
export const routes: Routes = [
  { path: "", redirectTo: "console", pathMatch: "full" },
  {
    path: "accept-invitation",
    loadComponent: () =>
      import("./invitation-acceptance").then((m) => m.InvitationAcceptance),
  },
  {
    path: "console/organizations/:organizationId/projects/:projectId",
    loadComponent: () => import("./console-page").then((m) => m.ConsolePage),
  },
  {
    path: "console/organizations/:organizationId",
    loadComponent: () => import("./console-page").then((m) => m.ConsolePage),
  },
  {
    path: "console",
    loadComponent: () => import("./console-page").then((m) => m.ConsolePage),
  },
  {
    path: "workspace/:organizationId/:projectId/:applicationId/:section",
    loadComponent: () =>
      import("./application-workspace").then((m) => m.ApplicationWorkspace),
    canDeactivate: [leaveWorkspace],
    runGuardsAndResolvers: "paramsOrQueryParamsChange",
  },
  {
    path: "workspace/:organizationId/:projectId/:applicationId",
    redirectTo: "workspace/:organizationId/:projectId/:applicationId/overview",
    pathMatch: "full",
  },
  { path: "**", redirectTo: "console" },
];
