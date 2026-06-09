export function waitForMessage(ws, type, ms = 1_800_000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.off('message', handleMessage);
      reject(new Error('Timeout'));
    }, ms);

    function handleMessage(raw) {
      try {
        const message = JSON.parse(raw);
        if (message.type !== type) return;
        clearTimeout(timeout);
        ws.off('message', handleMessage);
        resolve(message.data || {});
      } catch {}
    }

    ws.on('message', handleMessage);
  });
}

export function waitForHealAnswer(ws, ms) {
  return waitForMessage(ws, 'heal_answer', ms).then(value => value || 'stop');
}

export function waitForApiConsoleClosed(ws, ms) {
  return waitForMessage(ws, 'api_console_closed', ms);
}
