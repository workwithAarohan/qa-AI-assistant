import crypto from 'node:crypto';
import { CAPABILITY_STATUS } from './capability.js';

export const INVOCATION_ERROR = Object.freeze({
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

const TERMINAL_STATUSES = new Set(Object.values(CAPABILITY_STATUS));
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_MAX_OBSERVATIONS = 1_000;

function isoTime(value) {
  return new Date(value).toISOString();
}

function errorDetails(error) {
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
  const details = {};
  for (const [key, value] of Object.entries(error)) {
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) details[key] = value;
  }
  return Object.keys(details).length ? Object.freeze(details) : null;
}

function runtimeError(category, code, message, details = null) {
  return Object.freeze({ category, code, message, ...(details ? { details } : {}) });
}

function capabilityErrorCategory(error, status = CAPABILITY_STATUS.FAILED) {
  const code = String(error?.code || '').toUpperCase();
  if (status === CAPABILITY_STATUS.CANCELLED || code === 'CANCELLED') return 'cancelled';
  if (status === CAPABILITY_STATUS.TIMED_OUT || code === 'TIMED_OUT') return 'timed_out';
  if (code === 'INVALID_INPUT') return 'invalid_input';
  if (code === 'APPROVAL_REQUIRED') return 'approval_required';
  if (code === 'APPROVAL_MISMATCH') return 'approval_mismatch';
  return 'capability_failed';
}

function normalizedCapabilityError(error, status) {
  const category = capabilityErrorCategory(error, status);
  const fallbackCode = category === 'cancelled'
    ? INVOCATION_ERROR.CANCELLED
    : category === 'timed_out'
      ? INVOCATION_ERROR.TIMED_OUT
      : INVOCATION_ERROR.CAPABILITY_FAILED;
  return runtimeError(
    category,
    String(error?.code || fallbackCode),
    String(error?.message || 'Capability invocation failed.'),
    errorDetails(error),
  );
}

function normalizedEffects(availability) {
  if (Array.isArray(availability?.effects)) return availability.effects.filter(Boolean);
  return availability?.effect ? [availability.effect] : [];
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

function sameEffects(expected, actual) {
  const keys = values => values.map(value => JSON.stringify(stableValue(value))).sort();
  return JSON.stringify(keys(expected)) === JSON.stringify(keys(actual));
}

function validateRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return runtimeError('invalid_request', INVOCATION_ERROR.INVALID_REQUEST, 'Invocation request must be an object.');
  }
  if (typeof request.capabilityId !== 'string' || !request.capabilityId.trim()) {
    return runtimeError('invalid_request', INVOCATION_ERROR.INVALID_REQUEST, 'Invocation requires a capabilityId.');
  }
  if (request.invocationId !== undefined
    && (typeof request.invocationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(request.invocationId))) {
    return runtimeError('invalid_request', INVOCATION_ERROR.INVALID_REQUEST, 'Caller invocationId is invalid.');
  }
  if (request.deadlineMs !== undefined
    && (!Number.isInteger(request.deadlineMs) || request.deadlineMs <= 0 || request.deadlineMs > MAX_TIMER_MS)) {
    return runtimeError('invalid_request', INVOCATION_ERROR.INVALID_REQUEST, 'deadlineMs must be a positive timer-safe integer.');
  }
  if (request.effects !== undefined
    && (!Array.isArray(request.effects)
      || request.effects.some(effect => !effect || typeof effect !== 'object' || typeof effect.type !== 'string'))) {
    return runtimeError('invalid_request', INVOCATION_ERROR.INVALID_REQUEST, 'effects must be structured declarations.');
  }
  return null;
}

function observationPayload(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return { value: event ?? null };
  if (event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)) return { ...event.payload };
  const payload = { ...event };
  for (const key of ['invocationId', 'capabilityId', 'sequence', 'timestamp', 'type']) delete payload[key];
  return payload;
}

export function createInvocationRuntime({
  registry,
  createInvocationId = () => crypto.randomUUID(),
  now = () => Date.now(),
  maxObservations = DEFAULT_MAX_OBSERVATIONS,
} = {}) {
  if (!registry || typeof registry.get !== 'function') {
    throw new Error('Invocation runtime requires a capability registry.');
  }
  if (typeof createInvocationId !== 'function') throw new Error('Invocation runtime requires an ID factory.');
  if (typeof now !== 'function') throw new Error('Invocation runtime requires a clock.');
  if (!Number.isInteger(maxObservations) || maxObservations <= 0) {
    throw new Error('Invocation runtime maxObservations must be a positive integer.');
  }

  const issuedIds = new Set();

  function nextGeneratedId() {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = String(createInvocationId() || '').trim();
      if (/^[A-Za-z0-9._:-]{1,128}$/.test(candidate) && !issuedIds.has(candidate)) return candidate;
    }
    let candidate = crypto.randomUUID();
    while (issuedIds.has(candidate)) candidate = crypto.randomUUID();
    return candidate;
  }

  function allocateId(requestedId) {
    if (requestedId && !issuedIds.has(requestedId)) {
      issuedIds.add(requestedId);
      return { id: requestedId, collision: false };
    }
    const id = nextGeneratedId();
    issuedIds.add(id);
    return { id, collision: Boolean(requestedId) };
  }

  return Object.freeze({
    async invoke(request = {}) {
      const requestValidation = validateRequest(request);
      const identity = allocateId(requestValidation ? null : request.invocationId);
      const invocationId = identity.id;
      const capabilityId = typeof request.capabilityId === 'string' ? request.capabilityId.trim() : null;
      const startedAtMs = now();
      const observations = [];
      const observer = typeof request.emit === 'function' ? request.emit : null;
      const controller = new AbortController();
      let sequence = 0;
      let terminal = false;
      let observationsTruncated = false;
      let cancellationCause = null;
      let deadlineTimer = null;
      let externalAbortListener = null;

      const observe = (type, payload = {}) => {
        if (terminal) return;
        const event = Object.freeze({
          invocationId,
          capabilityId,
          sequence: ++sequence,
          timestamp: isoTime(now()),
          type,
          payload: Object.freeze({ ...payload }),
        });
        if (observations.length < maxObservations) observations.push(event);
        else observationsTruncated = true;
        if (observer) {
          try {
            Promise.resolve(observer(event)).catch(() => {});
          } catch {
            // Telemetry failure cannot become operation failure.
          }
        }
      };

      const cancel = cause => {
        if (terminal || controller.signal.aborted) return;
        cancellationCause = cause;
        observe(cause === 'deadline' ? 'deadline_reached' : 'cancellation_requested');
        controller.abort(cause);
      };

      const cleanup = () => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (externalAbortListener) request.signal?.removeEventListener('abort', externalAbortListener);
      };

      const complete = ({ status, output = null, artifacts = [], effects = [], error = null }) => {
        observe('invocation_completed', { status });
        terminal = true;
        cleanup();
        const completedAtMs = now();
        return Object.freeze({
          invocationId,
          capabilityId,
          timestamp: isoTime(startedAtMs),
          completedAt: isoTime(completedAtMs),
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

      const completeCancellation = (effects = []) => {
        const timedOut = cancellationCause === 'deadline';
        return complete({
          status: timedOut ? CAPABILITY_STATUS.TIMED_OUT : CAPABILITY_STATUS.CANCELLED,
          effects,
          error: runtimeError(
            timedOut ? 'timed_out' : 'cancelled',
            timedOut ? INVOCATION_ERROR.TIMED_OUT : INVOCATION_ERROR.CANCELLED,
            timedOut ? 'The invocation deadline elapsed.' : 'The invocation was cancelled.',
          ),
        });
      };

      observe('invocation_started');
      if (requestValidation) return complete({ status: CAPABILITY_STATUS.FAILED, error: requestValidation });
      if (identity.collision) {
        return complete({
          status: CAPABILITY_STATUS.FAILED,
          error: runtimeError(
            'identity_collision',
            INVOCATION_ERROR.INVOCATION_ID_COLLISION,
            'The requested invocationId has already been issued.',
            Object.freeze({ requestedInvocationId: request.invocationId }),
          ),
        });
      }

      if (request.signal?.aborted) cancel('caller');
      else if (request.signal) {
        externalAbortListener = () => cancel('caller');
        request.signal.addEventListener('abort', externalAbortListener, { once: true });
      }
      if (request.deadlineMs !== undefined && !controller.signal.aborted) {
        deadlineTimer = setTimeout(() => cancel('deadline'), request.deadlineMs);
      }
      if (controller.signal.aborted) return completeCancellation();

      const capability = registry.get(capabilityId);
      if (!capability) {
        return complete({
          status: CAPABILITY_STATUS.FAILED,
          error: runtimeError('unavailable', INVOCATION_ERROR.CAPABILITY_NOT_FOUND, 'The requested capability is not registered.'),
        });
      }

      observe('availability_started');
      let availability;
      try {
        availability = await capability.accepts({ input: request.input });
      } catch (error) {
        return complete({
          status: CAPABILITY_STATUS.FAILED,
          error: runtimeError(
            'unavailable',
            INVOCATION_ERROR.AVAILABILITY_FAILED,
            error?.message || 'Capability availability failed.',
            errorDetails(error),
          ),
        });
      }
      observe('availability_checked', { accepted: availability?.accepted === true });
      if (availability?.accepted !== true) {
        const category = capabilityErrorCategory(availability?.error);
        return complete({
          status: CAPABILITY_STATUS.FAILED,
          error: runtimeError(
            category === 'invalid_input' ? category : 'unavailable',
            String(availability?.error?.code || INVOCATION_ERROR.UNAVAILABLE),
            String(availability?.error?.message || 'The capability is unavailable for this input.'),
            errorDetails(availability?.error),
          ),
        });
      }

      const effects = normalizedEffects(availability);
      if (controller.signal.aborted) return completeCancellation(effects);
      if (request.effects && !sameEffects(request.effects, effects)) {
        return complete({
          status: CAPABILITY_STATUS.FAILED,
          effects,
          error: runtimeError('effect_mismatch', INVOCATION_ERROR.EFFECT_MISMATCH, 'Capability effects do not match the invocation constraint.'),
        });
      }
      if (availability.approval?.required === true) {
        if (request.approval?.granted !== true) {
          return complete({
            status: CAPABILITY_STATUS.FAILED,
            effects,
            error: runtimeError('approval_required', INVOCATION_ERROR.APPROVAL_REQUIRED, 'This invocation requires structured approval.'),
          });
        }
        if (availability.approval.requestHash
          && request.approval.requestHash !== availability.approval.requestHash) {
          return complete({
            status: CAPABILITY_STATUS.FAILED,
            effects,
            error: runtimeError('approval_mismatch', INVOCATION_ERROR.APPROVAL_MISMATCH, 'Approval does not match this invocation.'),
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
          signal: controller.signal,
          emit(event) {
            observe(
              typeof event?.type === 'string' && event.type ? event.type : 'capability_observation',
              observationPayload(event),
            );
          },
        });
      } catch (error) {
        return complete({
          status: CAPABILITY_STATUS.FAILED,
          effects,
          error: runtimeError(
            'capability_failed',
            INVOCATION_ERROR.CAPABILITY_FAILED,
            error?.message || 'The capability threw during invocation.',
            errorDetails(error),
          ),
        });
      }

      if (!capabilityResult || !TERMINAL_STATUSES.has(capabilityResult.status)
        || (capabilityResult.status === CAPABILITY_STATUS.SUCCESS && capabilityResult.error)) {
        return complete({
          status: CAPABILITY_STATUS.FAILED,
          effects,
          error: runtimeError('capability_failed', INVOCATION_ERROR.INVALID_CAPABILITY_RESULT, 'The capability returned an invalid operational result.'),
        });
      }

      let status = capabilityResult.status;
      let error = status === CAPABILITY_STATUS.SUCCESS
        ? null
        : normalizedCapabilityError(capabilityResult.error, status);
      if (cancellationCause === 'deadline' && status === CAPABILITY_STATUS.CANCELLED) {
        status = CAPABILITY_STATUS.TIMED_OUT;
        error = runtimeError(
          'timed_out',
          INVOCATION_ERROR.TIMED_OUT,
          'The invocation deadline elapsed during capability execution.',
          errorDetails(capabilityResult.error),
        );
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
