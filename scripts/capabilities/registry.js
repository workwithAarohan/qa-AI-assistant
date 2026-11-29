function isCapability(value) {
  return value
    && typeof value.id === 'string'
    && typeof value.accepts === 'function'
    && typeof value.invoke === 'function';
}

export function createCapabilityRegistry({ capabilities = [] } = {}) {
  if (!Array.isArray(capabilities)) throw new Error('Capability registry requires an array.');
  const byId = new Map();
  for (const capability of capabilities) {
    if (!isCapability(capability)) throw new Error('Capability registry accepts only capabilities.');
    if (byId.has(capability.id)) {
      throw new Error(`Capability "${capability.id}" is already registered.`);
    }
    byId.set(capability.id, capability);
  }

  return Object.freeze({
    list() {
      return [...byId.values()];
    },
    get(id) {
      return byId.get(String(id || '')) || null;
    },
    async resolve(id, request = {}) {
      const capability = byId.get(String(id || '')) || null;
      if (!capability) return null;
      const availability = await capability.accepts(request);
      return availability?.accepted === true ? capability : null;
    },
  });
}
