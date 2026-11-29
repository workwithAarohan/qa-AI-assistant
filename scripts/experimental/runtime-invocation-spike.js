import crypto from 'node:crypto';

export const EXPERIMENTAL_RUNTIME_STATUS = Object.freeze({
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  TIMED_OUT: 'TIMED_OUT',
});

export const EXPERIMENTAL_RUNTIME_ERROR = Object.freeze({
  INVALID_REQUEST: 'INVALID_REQUEST',
  CAPABILITY_NOT_FOUND: 'CAPABILITY_NOT_FOUND',
  INVOCATION_ID_COLLISION: 'INVOCATION_ID_COLLISION',
  AVAILABILITY_FAILED: 'AVAILABILITY_FAILED',
  UNAVAILABLE: 'UNAVAILABLE',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  APPROVAL_MISMATCH: 'APPROVAL_MISMATCH',
  EFFECT_MISMATCH: 'EFFECT_MISMATCH',
  CAPABILITY_FAILED: 'CAPABILITY_FAILED',
  INVALID_CAPABILITY_RESULT: 'INVALID_CAPABILITY_RESULT',
  CANCELLED: 'CANCELLED',
  TIMED_OUT: 'TIMED_OUT',
});

const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_MAX_OBSERVATIONS = 1_000;
const TERMINAL_STATUSES = new Set(Object.values(EXPERIMENTAL_RUNTIME_STATUS));

function timestamp(now) {
  return new Date(now()).toISOString();
}

function safeDetails(error) {
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
  const details = {};
  for (const [key, value] of Object.entries(error)) {
    if (['string', 'number', 'boolean'].includes(typeof value) || value === null) details[key] = value;
  }
  return Object.keys(details).length ? Object.freeze(details) : null;
}

function normalizedError(category, code, message, details = null) {
  return Object.freeze({
    category,
    code,
    message,
    ...(details ? { details } : {}),
  });
}

function errorCategory(error, status = EXPERIMENTAL_RUNTIME_STATUS.FAILED) {
  const code = String(error?.code || '').toUpperCase();
  if (status === EXPERIMENTAL_RUNTIME_STATUS.CANCELLED || code === 'CANCELLED') return 'cancelled';
  if (status === EXPERIMENTAL_RUNTIME_STATUS.TIMED_OUT || code === 'TIMED_OUT') return 'timed_out';
  if (code === 'INVALID_INPUT' || code === 'INVALID_REQUEST') return 'invalid_input';
  if (code === 'APPROVAL_REQUIRED') return 'approval_required';
  if (code === 'APPROVAL_MISMATCH') return 'approval_mismatch';
  return 'capability_failed';
}

function normalizeCapabilityError(error, status) {
  const category = errorCategory(error, status);
  const fallbackCode = category === 'cancelled'
    ? EXPERIMENTAL_RUNTIME_ERROR.CANCELLED
    : category === 'timed_out'
      ? EXPERIMENTAL_RUNTIME_ERROR.TIMED_OUT
      : EXPERIMENTAL_RUNTIME_ERROR.CAPABILITY_FAILED;
  return normalizedError(
    category,
    String(error?.code || fallbackCode),
    String(error?.message || 'The capability invocation did not complete successfully.'),
    safeDetails(error),
  );
}

function normalizeEffects(availability) {
  if (Array.isArray(availability?.effects)) return availability.effects.filter(Boolean);
  return availability?.effect ? [availability.effect] : [];
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

function effectsMatch(expected, actual) {
  const expectedKeys = expected.map(effect => JSON.stringify(stableValue(effect))).sort();
  const actualKeys = actual.map(effect => JSON.stringify(stableValue(effect))).sort();
  return JSON.stringify(expectedKeys) === JSON.stringify(actualKeys);
}

function validateRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return normalizedError('invalid_request', EXPERIMENTAL_RUNTIME_ERROR.INVALID_REQUEST, 'Runtime invocation request must be an object.');
  }
  if (typeof request.capabilityId !== 'string' || !request.capabilityId.trim()) {
    return normalizedError('invalid_request', EXPERIMENTAL_RUNTIME_ERROR.INVALID_REQUEST, 'Runtime invocation requires a capabilityId.');
  }
  if (request.invocationId !== undefined
    && (typeof request.invocationId !== 'string'
      || !/^[A-Za-z0-9._:-]{1,128}$/.test(request.invocationId))) {
    return normalizedError('invalid_request', EXPERIMENTAL_RUNTIME_ERROR.INVALID_REQUEST, 'Caller invocationId is invalid.');
  }
  if (request.deadlineMs !== undefined
    && (!Number.isInteger(request.deadlineMs)
      || request.deadlineMs <= 0
      || request.deadlineMs > MAX_TIMER_MS)) {
    return normalizedError('invalid_request', EXPERIMENTAL_RUNTIME_ERROR.INVALID_REQUEST, 'deadlineMs must be a positive timer-safe integer.');
  }
  if (request.effects !== undefined
    && (!Array.isArray(request.effects)
      || request.effects.some(effect => !effect || typeof effect !== 'object' || typeof effect.type !== 'string'))) {
    return normalizedError('invalid_request', EXPERIMENTAL_RUNTIME_ERROR.INVALID_REQUEST, 'effects must be an array of structured effect declarations.');
  }
  return null;
}

function capabilityPayload(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return { value: event ?? null };
  if (event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)) {
    return { ...event.payload };
  }
  const payload = { ...event };
  for (const key of ['invocationId', 'capabilityId', 'sequence', 'timestamp', 'type']) delete payload[key];
  return payload;
}

export function createExperimentalInvocationRuntime({
  registry,
  createInvocationId = () => crypto.randomUUID(),
  now = () => Date.now(),
  maxObservations = DEFAULT_MAX_OBSERVATIONS,
} = {}) {
  if (!registry || typeof registry.get !== 'function') {
    throw new Error('Experimental invocation runtime requires the experimental registry.');
  }
  if (typeof createInvocationId !== 'function') {
    throw new Error('Experimental invocation runtime requires an invocation ID factory.');
  }
  if (typeof now !== 'function') throw new Error('Experimental invocation runtime requires a clock.');
  if (!Number.isInteger(maxObservations) || maxObservations <= 0) {
    throw new Error('Experimental invocation runtime maxObservations must be a positive integer.');
  }

  const issuedInvocationIds = new Set();

  function generatedId() {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = String(createInvocationId() || '').trim();
      if (/^[A-Za-z0-9._:-]{1,128}$/.test(candidate) && !issuedInvocationIds.has(candidate)) return candidate;
    }
    let candidate = crypto.randomUUID();
    while (issuedInvocationIds.has(candidate)) candidate = crypto.randomUUID();
    return candidate;
  }

  function allocateIdentity(requestedId) {
    if (requestedId && !issuedInvocationIds.has(requestedId)) {
      issuedInvocationIds.add(requestedId);
      return { invocationId: requestedId, collision: false };
    }
    const invocationId = generatedId();
    issuedInvocationIds.add(invocationId);
    return { invocationId, collision: Boolean(requestedId) };
  }

  return Object.freeze({
    async invoke(request = {}) {
      const requestError = validateRequest(request);
      const identity = allocateIdentity(requestError ? null : request.invocationId);
      const invocationId = identity.invocationId;
      const capabilityId = typeof request.capabilityId === 'string' ? request.capabilityId.trim() : null;
      const startedAtMs = now();
      const startedAt = timestamp(() => startedAtMs);
      let sequence = 0;
      let terminal = false;
      let observationsTruncated = false;
      const observations = [];
      const observer = typeof request.emit === 'function' ? request.emit : null;
      let deadlineTimer = null;
      let externalAbortListener = null;
      let cancellationCause = null;
      const runtimeController = new AbortController();

      const observe = (type, payload = {}) => {
        if (terminal) return null;
        const event = Object.freeze({
          invocationId,
          capabilityId,
          sequence: ++sequence,
          timestamp: timestamp(now),
          type,
          payload: Object.freeze({ ...payload }),
        });
        if (observations.length < maxObservations) observations.push(event);
        else observationsTruncated = true;
        if (observer) {
          try {
            Promise.resolve(observer(event)).catch(() => {});
          } catch {
            // Telemetry consumers are non-authoritative for runtime execution.
          }
        }
        return event;
      };

      const requestCancellation = cause => {
        if (runtimeController.signal.aborted || terminal) return;
        cancellationCause = cause;
        observe(cause === 'deadline' ? 'deadline_reached' : 'cancellation_requested');
        runtimeController.abort(cause);
      };

      const cleanup = () => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (externalAbortListener) request.signal?.removeEventListener('abort', externalAbortListener);
      };

      const complete = ({ status, output = null, artifacts = [], error = null, effects = [] }) => {
        observe('invocation_completed', { status });
        terminal = true;
        cleanup();
        const completedAtMs = now();
        return Object.freeze({
          invocationId,
          capabilityId,
          timestamp: startedAt,
          completedAt: timestamp(() => completedAtMs),
          status,
          output,
          artifacts: Array.isArray(artifacts) ? [...artifacts] : [],
          effects: [...effects],
          error,
          observations: [...observations],
          observationsTruncated,
          timing: Object.freeze({
            durationMs: Math.max(0, completedAtMs - startedAtMs),
            deadlineMs: request.deadlineMs ?? null,
            deadlineExceeded: cancellationCause === 'deadline',
          }),
        });
      };

      observe('invocation_started');
      if (requestError) {
        return complete({ status: EXPERIMENTAL_RUNTIME_STATUS.FAILED, error: requestError });
      }
      if (identity.collision) {
        return complete({
          status: EXPERIMENTAL_RUNTIME_STATUS.FAILED,
          error: normalizedError(
            'identity_collision',
            EXPERIMENTAL_RUNTIME_ERROR.INVOCATION_ID_COLLISION,
            'The requested invocationId has already been issued by this runtime.',
            Object.freeze({ requestedInvocationId: request.invocationId }),
          ),
        });
      }

      if (request.signal?.aborted) requestCancellation('caller');
      else if (request.signal) {
        externalAbortListener = () => requestCancellation('caller');
        request.signal.addEventListener('abort', externalAbortListener, { once: true });
      }
      if (request.deadlineMs !== undefined && !runtimeController.signal.aborted) {
        deadlineTimer = setTimeout(() => requestCancellation('deadline'), request.deadlineMs);
        deadlineTimer.unref?.();
      }
      if (runtimeController.signal.aborted) {
        const timedOut = cancellationCause === 'deadline';
        return complete({
          status: timedOut ? EXPERIMENTAL_RUNTIME_STATUS.TIMED_OUT : EXPERIMENTAL_RUNTIME_STATUS.CANCELLED,
          error: normalizedError(
            timedOut ? 'timed_out' : 'cancelled',
            timedOut ? EXPERIMENTAL_RUNTIME_ERROR.TIMED_OUT : EXPERIMENTAL_RUNTIME_ERROR.CANCELLED,
            timedOut ? 'The runtime deadline elapsed before invocation.' : 'The invocation was cancelled before capability execution.',
          ),
        });
      }

      const capability = registry.get(capabilityId);
      if (!capability) {
        return complete({
          status: EXPERIMENTAL_RUNTIME_STATUS.FAILED,
          error: normalizedError('unavailable', EXPERIMENTAL_RUNTIME_ERROR.CAPABILITY_NOT_FOUND, 'The requested capability is not registered.'),
        });
      }

      observe('availability_started');
      let availability;
      try {
        availability = await capability.accepts({ input: request.input });
      } catch (error) {
        return complete({
          status: EXPERIMENTAL_RUNTIME_STATUS.FAILED,
          error: normalizedError(
            'unavailable',
            EXPERIMENTAL_RUNTIME_ERROR.AVAILABILITY_FAILED,
            error?.message || 'Capability availability failed.',
            safeDetails(error),
          ),
        });
      }
      observe('availability_checked', { accepted: availability?.accepted === true });
      if (availability?.accepted !== true) {
        const category = errorCategory(availability?.error);
        return complete({
          status: EXPERIMENTAL_RUNTIME_STATUS.FAILED,
          error: normalizedError(
            category === 'invalid_input' ? 'invalid_input' : 'unavailable',
            String(availability?.error?.code || EXPERIMENTAL_RUNTIME_ERROR.UNAVAILABLE),
            String(availability?.error?.message || 'The capability is unavailable for this input.'),
            safeDetails(availability?.error),
          ),
        });
      }

      const effects = normalizeEffects(availability);
      if (runtimeController.signal.aborted) {
        const timedOut = cancellationCause === 'deadline';
        return complete({
          status: timedOut ? EXPERIMENTAL_RUNTIME_STATUS.TIMED_OUT : EXPERIMENTAL_RUNTIME_STATUS.CANCELLED,
          effects,
          error: normalizedError(
            timedOut ? 'timed_out' : 'cancelled',
            timedOut ? EXPERIMENTAL_RUNTIME_ERROR.TIMED_OUT : EXPERIMENTAL_RUNTIME_ERROR.CANCELLED,
            timedOut ? 'The runtime deadline elapsed before capability execution.' : 'The invocation was cancelled before capability execution.',
          ),
        });
      }
      if (request.effects && !effectsMatch(request.effects, effects)) {
        return complete({
          status: EXPERIMENTAL_RUNTIME_STATUS.FAILED,
          effects,
          error: normalizedError(
            'effect_mismatch',
            EXPERIMENTAL_RUNTIME_ERROR.EFFECT_MISMATCH,
            'Capability effects do not match the invocation constraint.',
            Object.freeze({ expected: request.effects, actual: effects }),
          ),
        });
      }

      if (availability.approval?.required === true) {
        if (request.approval?.granted !== true) {
          return complete({
            status: EXPERIMENTAL_RUNTIME_STATUS.FAILED,
            effects,
            error: normalizedError('approval_required', EXPERIMENTAL_RUNTIME_ERROR.APPROVAL_REQUIRED, 'This invocation requires structured approval.'),
          });
        }
        if (availability.approval.requestHash
          && request.approval.requestHash !== availability.approval.requestHash) {
          return complete({
            status: EXPERIMENTAL_RUNTIME_STATUS.FAILED,
            effects,
            error: normalizedError('approval_mismatch', EXPERIMENTAL_RUNTIME_ERROR.APPROVAL_MISMATCH, 'Approval does not match the available invocation.'),
          });
        }
      }

      observe('capability_invocation_started');
      let capabilityResult;
      try {
        capabilityResult = await capability.invoke({
          input: request.input,
          approval: request.approval || null,
          invocationId,
          signal: runtimeController.signal,
          emit(event) {
            const type = typeof event?.type === 'string' && event.type ? event.type : 'capability_observation';
            observe(type, capabilityPayload(event));
          },
        });
      } catch (error) {
        return complete({
          status: EXPERIMENTAL_RUNTIME_STATUS.FAILED,
          effects,
          error: normalizedError(
            'capability_failed',
            EXPERIMENTAL_RUNTIME_ERROR.CAPABILITY_FAILED,
            error?.message || 'The capability threw during invocation.',
            safeDetails(error),
          ),
        });
      }

      if (!capabilityResult || !TERMINAL_STATUSES.has(capabilityResult.status)) {
        return complete({
          status: EXPERIMENTAL_RUNTIME_STATUS.FAILED,
          effects,
          error: normalizedError(
            'capability_failed',
            EXPERIMENTAL_RUNTIME_ERROR.INVALID_CAPABILITY_RESULT,
            'The capability returned an invalid operational result.',
          ),
        });
      }
      if (capabilityResult.status === EXPERIMENTAL_RUNTIME_STATUS.SUCCESS && capabilityResult.error) {
        return complete({
          status: EXPERIMENTAL_RUNTIME_STATUS.FAILED,
          effects,
          error: normalizedError(
            'capability_failed',
            EXPERIMENTAL_RUNTIME_ERROR.INVALID_CAPABILITY_RESULT,
            'A successful capability result cannot contain an operational error.',
            safeDetails(capabilityResult.error),
          ),
        });
      }

      let status = capabilityResult.status;
      let error = status === EXPERIMENTAL_RUNTIME_STATUS.SUCCESS
        ? null
        : normalizeCapabilityError(capabilityResult.error, status);
      if (cancellationCause === 'deadline' && status === EXPERIMENTAL_RUNTIME_STATUS.CANCELLED) {
        status = EXPERIMENTAL_RUNTIME_STATUS.TIMED_OUT;
        error = normalizedError('timed_out', EXPERIMENTAL_RUNTIME_ERROR.TIMED_OUT, 'The runtime deadline elapsed during capability execution.', safeDetails(capabilityResult.error));
      }
      return complete({
        status,
        output: capabilityResult.output ?? null,
        artifacts: capabilityResult.artifacts,
        effects,
        error,
      });
    },
  });
}
