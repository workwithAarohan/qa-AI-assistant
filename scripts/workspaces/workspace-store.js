import { getApp, loadApps } from '../applications/registry.js';

export function createWorkspace() {
  return {
    lastRun: null,
    activeRun: null,
    currentPlan: null,
    history: [],
    temporaryScenarioPlans: {},
    pendingScenarioSaves: [],
    activeAssistantContextKey: null,
    assistantThreads: {},
  };
}

export function createWorkspaceStore({ appsProvider = loadApps } = {}) {
  const connectionState = new WeakMap();
  const sessionState = new Map();

  function getState(connection) {
    if (!connectionState.has(connection)) {
      const firstApp = appsProvider()[0];
      connectionState.set(connection, { currentAppId: firstApp.id, workspaces: {} });
    }
    return connectionState.get(connection);
  }

  function getWorkspace(rootState, appId = rootState.currentAppId) {
    const id = appId || appsProvider()[0]?.id || 'testapp';
    rootState.workspaces ||= {};
    rootState.workspaces[id] ||= createWorkspace();
    return rootState.workspaces[id];
  }

  function getActiveContext(rootState) {
    const app = getApp(rootState.currentAppId, appsProvider());
    const workspace = getWorkspace(rootState, app.id);
    workspace.currentApp = app;
    return { app, workspace };
  }

  function attachSession(connection, sessionId, fallbackState) {
    const existing = sessionState.get(sessionId) || fallbackState;
    existing.sessionId = sessionId;
    existing.currentAppId ||= appsProvider()[0]?.id;
    existing.workspaces ||= {};
    connectionState.set(connection, existing);
    sessionState.set(sessionId, existing);
    return existing;
  }

  function disconnect(connection) {
    connectionState.delete(connection);
  }

  return { getState, getWorkspace, getActiveContext, attachSession, disconnect };
}

export function pushHistory(workspace, role, text) {
  workspace.history.push({ role, text: text.slice(0, 300) });
  if (workspace.history.length > 10) workspace.history = workspace.history.slice(-10);
}

export function resetHistory(workspace) {
  workspace.history = [];
  workspace.activeAssistantContextKey = null;
  return workspace.history;
}
