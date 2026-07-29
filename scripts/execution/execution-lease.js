export function createExecutionLeaseManager() {
  const active = new Map();
  const queues = new Map();

  function release(appId, owner) {
    const current = active.get(appId);
    if (!current || current.owner !== owner) return;
    active.delete(appId);
    const queue = queues.get(appId) || [];
    const next = queue.shift();
    if (!queue.length) queues.delete(appId);
    if (!next) return;
    active.set(appId, { owner: next.owner, acquiredAt: new Date().toISOString() });
    next.resolve(() => release(appId, next.owner));
  }

  function acquire(appId, owner) {
    if (!active.has(appId)) {
      active.set(appId, { owner, acquiredAt: new Date().toISOString() });
      return Promise.resolve(() => release(appId, owner));
    }
    return new Promise(resolve => {
      const queue = queues.get(appId) || [];
      queue.push({ owner, resolve });
      queues.set(appId, queue);
    });
  }

  function isBusy(appId) {
    return active.has(appId);
  }

  function status(appId) {
    return active.get(appId) || null;
  }

  return { acquire, isBusy, status };
}
