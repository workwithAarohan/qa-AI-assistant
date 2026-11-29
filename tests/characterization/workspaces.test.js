import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceStore, pushHistory, resetHistory } from '../../scripts/workspaces/workspace-store.js';

test('workspace store isolates state by application and restores sessions', () => {
  const connection = {};
  const store = createWorkspaceStore({
    appsProvider: () => [{ id: 'one' }, { id: 'two' }],
  });
  const root = store.getState(connection);
  const first = store.getWorkspace(root, 'one');
  const second = store.getWorkspace(root, 'two');
  first.currentPlan = { feature: 'one' };
  first.activeRun = { id: 'run-one', status: 'running' };
  first.assistantThreads['run:one'] = { messages: [{ role: 'assistant' }] };
  assert.equal(second.currentPlan, null);
  assert.equal(second.activeRun, null);
  assert.deepEqual(second.assistantThreads, {});

  const restored = store.attachSession({}, 'session-1', root);
  assert.equal(store.getWorkspace(restored, 'one').currentPlan.feature, 'one');
});

test('history remains bounded to ten messages', () => {
  const workspace = { history: [] };
  for (let index = 0; index < 12; index++) pushHistory(workspace, 'user', `message ${index}`);
  assert.equal(workspace.history.length, 10);
  assert.equal(workspace.history[0].text, 'message 2');
});

test('starting a new general conversation clears history and contextual selection only', () => {
  const workspace = {
    history: [{ role: 'user', text: 'old question' }],
    activeAssistantContextKey: 'run:one',
    assistantThreads: { 'run:one': { messages: [{ role: 'assistant', text: 'evidence' }] } },
  };
  resetHistory(workspace);
  assert.deepEqual(workspace.history, []);
  assert.equal(workspace.activeAssistantContextKey, null);
  assert.equal(workspace.assistantThreads['run:one'].messages.length, 1);
});
