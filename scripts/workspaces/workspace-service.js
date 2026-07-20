import { EVENTS } from '../../shared/protocol.js';

export function sendWorkspaceState(send, ws, rootState, app, getWorkspace) {
  const workspace = getWorkspace(rootState, app.id);
  send(ws, EVENTS.WORKSPACE_STATE, {
    appId: app.id,
    history: workspace.history || [],
    currentPlan: workspace.currentPlan || null,
    lastRun: workspace.lastRun || null,
    activeRun: workspace.activeRun || null,
    pendingScenarioSaves: workspace.pendingScenarioSaves || [],
    assistantState: {
      activeContextKey: workspace.activeAssistantContextKey || null,
      threads: workspace.assistantThreads || {},
    },
  });
}
