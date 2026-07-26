import WebSocket from 'ws';

const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:4000';
const socketUrl = baseUrl.replace(/^http/, 'ws');
const socket = new WebSocket(socketUrl);
const received = new Set();
const commandErrors = new Set();
const workspaceApps = new Set();
let finished = false;
let commandsSent = false;
let assistantGeneralReply = false;

const timeout = setTimeout(() => {
  console.error(`Timed out waiting for WebSocket protocol coverage. Received: ${[...received].join(', ')}; command errors: ${[...commandErrors].join(', ')}; apps: ${[...workspaceApps].join(', ')}; assistant reply: ${assistantGeneralReply}`);
  socket.close();
  process.exitCode = 1;
}, 10_000);

socket.on('open', () => {
  socket.send(JSON.stringify({ type: 'session_init', data: { sessionId: `smoke-${Date.now()}` } }));
});

socket.on('message', raw => {
  const message = JSON.parse(raw);
  received.add(message.type);
  if (message.type === 'workspace_state' && message.data?.appId) workspaceApps.add(message.data.appId);
  if (message.type === 'ui_testing_error' && message.data?.area) commandErrors.add(message.data.area);
  if (message.type === 'chat_reply' && /lists all projects/i.test(message.data?.text || '')) assistantGeneralReply = true;

  const initialized = received.has('apps') && received.has('modules') && received.has('workspace_state') && received.has('agent_state');
  if (initialized && !commandsSent) {
    commandsSent = true;
    socket.send(JSON.stringify({ type: 'resolve_feature_session_gap', data: { sessionId: 'missing-session', analysisId: 'missing-analysis', gapId: 'missing-gap', optionId: 'missing-option' } }));
    socket.send(JSON.stringify({ type: 'approve_feature_session_cases', data: { sessionId: 'missing-session', analysisId: 'missing-analysis' } }));
    socket.send(JSON.stringify({ type: 'feature_session_chat', data: { sessionId: 'missing-session', text: 'Change the priority of the missing case.' } }));
    socket.send(JSON.stringify({ type: 'design_intake_chat', data: { intakeId: 'missing-intake', text: 'Test team invitations.' } }));
    socket.send(JSON.stringify({ type: 'undo_feature_session_change', data: { sessionId: 'missing-session', changeId: 'missing-change' } }));
    socket.send(JSON.stringify({ type: 'assistant_message', data: { text: 'What does the Projects module do?', context: { type: 'plan', entityId: 'missing-plan' }, workspaceContext: { workspace: 'overview' } } }));
    socket.send(JSON.stringify({ type: 'set_app', data: 'dataapp' }));
  }

  const routedNewCommands = ['session_analysis', 'session_case_approval', 'session_chat', 'session_case_change', 'design_intake'].every(area => commandErrors.has(area));
  if (!finished && initialized && routedNewCommands && assistantGeneralReply && workspaceApps.has('testapp') && workspaceApps.has('dataapp')) {
    finished = true;
    clearTimeout(timeout);
    console.log(`WebSocket protocol passed initialization, unified assistant routing, TestApp/DataApp isolation, design intake, gap resolution, session chat, and undo routing.`);
    socket.close();
  }
});

socket.on('error', error => {
  clearTimeout(timeout);
  console.error(error.message);
  process.exitCode = 1;
});
