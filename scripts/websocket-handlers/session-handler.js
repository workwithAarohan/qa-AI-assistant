export function createSessionHandler({
  workspaceStore,
  getActiveContext,
  loadApps,
  loadModulesForApp,
  sendWorkspaceState,
  send,
}) {
  return async function handleSessionInit({ ws, data, rootState }) {
    const sessionId = String(data?.sessionId || '').slice(0, 80);
    if (!sessionId) return;

    const existing = workspaceStore.attachSession(ws, sessionId, rootState);
    const { app, workspace } = getActiveContext(existing);
    send(ws, 'apps', loadApps());
    send(ws, 'modules', loadModulesForApp(app));
    send(ws, 'conversation_history', workspace.history || []);
    sendWorkspaceState(ws, existing, app);
  };
}

