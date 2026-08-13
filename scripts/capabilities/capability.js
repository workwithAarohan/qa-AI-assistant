export const CAPABILITY_STATUS = Object.freeze({
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  TIMED_OUT: 'TIMED_OUT',
});

export function createCapability({ id, accepts, invoke } = {}) {
  const capabilityId = String(id || '').trim();
  if (!capabilityId) throw new Error('Capability requires an ID.');
  if (typeof accepts !== 'function') {
    throw new Error(`Capability "${capabilityId}" requires an accepts function.`);
  }
  if (typeof invoke !== 'function') {
    throw new Error(`Capability "${capabilityId}" requires an invoke function.`);
  }

  return Object.freeze({
    id: capabilityId,
    accepts(request = {}) {
      return accepts(request);
    },
    invoke(request = {}) {
      return invoke(request);
    },
  });
}
