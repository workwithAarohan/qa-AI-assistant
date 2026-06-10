import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHandler } from '../../scripts/websocket-handlers/session-handler.js';
import { createWorkspaceHandler } from '../../scripts/websocket-handlers/workspace-handler.js';

test('session handler restores workspace state and initialization events', async () => {
  const sent = [];
  const rootState = {};
  const workspace = { history: [{ role: 'user', text: 'hello' }] };
  const app = { id: 'testapp' };
  const handler = createSessionHandler({
    workspaceStore: { attachSession: () => rootState },
    getActiveContext: () => ({ app, workspace }),
    loadApps: () => [app],
    loadModulesForApp: () => [{ id: 'login' }],
    sendWorkspaceState: () => sent.push('workspace_state'),
    send: (_ws, type) => sent.push(type),
  });

  await handler({ ws: {}, data: { sessionId: 'session' }, rootState });
  assert.deepEqual(sent, ['apps', 'modules', 'conversation_history', 'workspace_state']);
});

test('workspace handler switches the active application', async () => {
  const sent = [];
  const rootState = { currentAppId: 'one' };
  const workspace = {};
  const app = { id: 'two', name: 'Two' };
  const handler = createWorkspaceHandler({
    getApp: () => app,
    getWorkspace: () => workspace,
    loadModulesForApp: () => [],
    sendWorkspaceState: () => sent.push('workspace_state'),
    send: (_ws, type) => sent.push(type),
  });

  await handler({ ws: {}, data: 'two', rootState });
  assert.equal(rootState.currentAppId, 'two');
  assert.equal(workspace.currentApp, app);
  assert.deepEqual(sent, ['modules', 'conversation_history', 'workspace_state', 'chat_reply']);
});

