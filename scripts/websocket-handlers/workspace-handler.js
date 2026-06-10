export function createWorkspaceHandler({
  getApp,
  getWorkspace,
  loadModulesForApp,
  sendWorkspaceState,
  send,
}) {
  return async function handleWorkspaceSwitch({ ws, data, rootState }) {
    const app = getApp(data);
    if (!app) return;

    rootState.currentAppId = app.id;
    const workspace = getWorkspace(rootState, app.id);
    workspace.currentApp = app;
    send(ws, 'modules', loadModulesForApp(app));
    send(ws, 'conversation_history', workspace.history || []);
    sendWorkspaceState(ws, rootState, app);
    send(ws, 'chat_reply', {
      text: `Switched to **${app.name}** workspace. This app has its own chat, plan, report, and memory.`,
      intent: 'system',
    });
  };
}

