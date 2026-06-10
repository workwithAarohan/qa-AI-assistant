import WebSocket from 'ws';

const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:4000';
const socketUrl = baseUrl.replace(/^http/, 'ws');
const socket = new WebSocket(socketUrl);
const received = new Set();
let finished = false;

const timeout = setTimeout(() => {
  console.error(`Timed out waiting for WebSocket initialization. Received: ${[...received].join(', ')}`);
  socket.close();
  process.exitCode = 1;
}, 10_000);

socket.on('open', () => {
  socket.send(JSON.stringify({ type: 'session_init', data: { sessionId: `smoke-${Date.now()}` } }));
});

socket.on('message', raw => {
  const message = JSON.parse(raw);
  received.add(message.type);
  if (!finished && received.has('apps') && received.has('modules') && received.has('workspace_state') && received.has('agent_state')) {
    finished = true;
    clearTimeout(timeout);
    console.log(`WebSocket initialization passed: ${[...received].join(', ')}`);
    socket.close();
  }
});

socket.on('error', error => {
  clearTimeout(timeout);
  console.error(error.message);
  process.exitCode = 1;
});
