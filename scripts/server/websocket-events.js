import { EVENTS } from '../../shared/protocol.js';

export function send(ws, type, data) {
  if (ws.readyState === 1) ws.send(JSON.stringify({ type, data }));
}

export function log(ws, text, level = 'info') {
  console.log(`[${level}] ${text}`);
  send(ws, EVENTS.LOG, { text, level });
}

export function phase(ws, text) {
  send(ws, EVENTS.LOG, { text, level: 'phase' });
}

export function planProgress(ws, data) {
  send(ws, EVENTS.PLAN_PROGRESS, data);
}

