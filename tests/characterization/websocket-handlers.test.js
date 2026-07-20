import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHandler } from '../../scripts/websocket-handlers/session-handler.js';
import { createWorkspaceHandler } from '../../scripts/websocket-handlers/workspace-handler.js';
import { createExplanationHandler } from '../../scripts/websocket-handlers/explanation-handler.js';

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

test('explanation handler sends facts before grounded refinement and stores a scoped thread', async () => {
  const sent = [];
  const workspace = {};
  const handler = createExplanationHandler({
    explanationService: {
      buildFacts: () => ({
        requestId: 'request-1', threadKey: 'run:run-1', context: { type: 'run', runId: 'run-1' },
        explanation: { title: 'Run', summary: 'One test failed.', evidence: [{ id: 'e1' }] },
      }),
      refine: async () => ({ summary: 'Clear summary', evidenceIds: ['e1'] }),
    },
    send: (_ws, type, data) => sent.push({ type, data }),
    guardCheck: () => ({ safe: true }),
  });

  await handler({ ws: {}, data: { context: { type: 'run', runId: 'run-1' }, question: 'Why?' }, workspace, app: { id: 'testapp' } });
  assert.deepEqual(sent.map(item => item.type), ['explanation_facts', 'agent_state', 'explanation_result', 'agent_state']);
  assert.equal(workspace.assistantThreads['run:run-1'].messages.length, 2);
  assert.equal(workspace.assistantThreads['run:run-1'].messages[0].role, 'user');
  assert.equal(workspace.assistantThreads['run:run-1'].messages[1].refinement.summary, 'Clear summary');
});
