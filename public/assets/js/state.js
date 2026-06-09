const SESSION_ID_KEY = 'qa-sentinel-session-id';

export function getSessionId() {
  const sessionId = localStorage.getItem(SESSION_ID_KEY) || crypto.randomUUID();
  localStorage.setItem(SESSION_ID_KEY, sessionId);
  return sessionId;
}

