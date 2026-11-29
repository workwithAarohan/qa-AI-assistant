import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  EXPERIMENTAL_CAPABILITY_STATUS,
  createExperimentalCapability,
} from './capability-spike.js';

export const RUN_COMMAND_STATUS = Object.freeze({
  ...EXPERIMENTAL_CAPABILITY_STATUS,
  TIMED_OUT: 'TIMED_OUT',
});

export const RUN_COMMAND_EFFECT = 'EXECUTE_SANDBOX';

export const RUN_COMMAND_ERROR = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  FIXTURE_NOT_ALLOWED: 'FIXTURE_NOT_ALLOWED',
  SANDBOX_NOT_ALLOWED: 'SANDBOX_NOT_ALLOWED',
  RUNTIME_UNAVAILABLE: 'RUNTIME_UNAVAILABLE',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  APPROVAL_MISMATCH: 'APPROVAL_MISMATCH',
  START_FAILED: 'START_FAILED',
  PROCESS_EXIT_NONZERO: 'PROCESS_EXIT_NONZERO',
  CANCELLED: 'CANCELLED',
  TIMED_OUT: 'TIMED_OUT',
});

const MIN_TIMEOUT_MS = 25;
const MAX_TIMEOUT_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 1_000;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024;
const DEFAULT_OBSERVATION_CHUNK_BYTES = 512;
const TERMINATION_GRACE_MS = 100;

const FIXTURES = Object.freeze({
  short_success: Object.freeze({
    approvalRequired: false,
    source: 'process.exit(0);',
  }),
  writes_stdout: Object.freeze({
    approvalRequired: false,
    source: `
      process.stdout.write('first line\\n');
      setTimeout(() => process.stdout.write('second line\\n'), 20);
      setTimeout(() => process.exit(0), 40);
    `,
  }),
  writes_stderr: Object.freeze({
    approvalRequired: false,
    source: `
      process.stderr.write('warning one\\n');
      setTimeout(() => process.stderr.write('warning two\\n'), 20);
      setTimeout(() => process.exit(0), 40);
    `,
  }),
  exits_nonzero: Object.freeze({
    approvalRequired: false,
    source: `
      process.stderr.write('controlled failure\\n');
      process.exit(7);
    `,
  }),
  long_running: Object.freeze({
    approvalRequired: true,
    source: `
      let count = 0;
      const timer = setInterval(() => {
        count += 1;
        process.stdout.write('progress:' + count + '\\n');
        if (count === 5) {
          clearInterval(timer);
          process.exit(0);
        }
      }, 40);
    `,
  }),
  hangs_until_cancelled: Object.freeze({
    approvalRequired: true,
    source: `
      process.stdout.write('ready:' + process.pid + '\\n');
      setInterval(() => process.stdout.write('working\\n'), 40);
    `,
  }),
  spawns_descendant: Object.freeze({
    approvalRequired: true,
    source: `
      import { spawn } from 'node:child_process';
      const child = spawn(process.execPath, ['--input-type=module', '--eval', 'setInterval(() => {}, 1000);'], {
        stdio: 'ignore',
      });
      process.stdout.write('parent:' + process.pid + ':child:' + child.pid + '\\n');
      setInterval(() => process.stdout.write('working\\n'), 40);
    `,
  }),
  bounded_output: Object.freeze({
    approvalRequired: true,
    source: `
      process.stdout.write('x'.repeat(65536));
      process.stderr.write('y'.repeat(65536));
      process.exit(0);
    `,
  }),
});

function hash(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

function operationalError(code, message) {
  return { code, message };
}

function result(status, { output = null, artifacts = [], error = null } = {}) {
  return { status, output, artifacts, error };
}

function failed(error) {
  return result(RUN_COMMAND_STATUS.FAILED, { error });
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`)
    && relative !== '..'
    && !path.isAbsolute(relative));
}

function normalizeInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: operationalError(RUN_COMMAND_ERROR.INVALID_INPUT, 'RunCommand input must be an object.') };
  }
  const fixture = typeof input.fixture === 'string' ? input.fixture.trim() : '';
  if (!fixture) {
    return { error: operationalError(RUN_COMMAND_ERROR.INVALID_INPUT, 'RunCommand requires a fixture identifier.') };
  }
  if (!Object.hasOwn(FIXTURES, fixture)) {
    return { error: operationalError(RUN_COMMAND_ERROR.FIXTURE_NOT_ALLOWED, 'The requested command fixture is not allowed.') };
  }
  const timeoutMs = input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : input.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    return {
      error: operationalError(
        RUN_COMMAND_ERROR.INVALID_INPUT,
        `RunCommand timeoutMs must be an integer from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}.`,
      ),
    };
  }
  return { fixture, timeoutMs };
}

function createBoundedCollector(limit) {
  let captured = Buffer.alloc(0);
  let observedBytes = 0;
  return {
    append(chunk) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      observedBytes += bytes.byteLength;
      const remaining = Math.max(0, limit - captured.byteLength);
      if (remaining > 0) captured = Buffer.concat([captured, bytes.subarray(0, remaining)]);
    },
    summary() {
      return {
        text: captured.toString('utf8'),
        observedBytes,
        capturedBytes: captured.byteLength,
        truncated: observedBytes > captured.byteLength,
        capturedHash: hash(captured),
      };
    },
  };
}

function terminateProcess(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return false;
  try {
    if (process.platform !== 'win32' && child.pid) {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  }
}

export function createRunCommandCapability({
  sandboxRoot,
  temporaryRoot = os.tmpdir(),
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  observationChunkBytes = DEFAULT_OBSERVATION_CHUNK_BYTES,
  spawnProcess = spawn,
  runtimePath = process.execPath,
  fileSystem = fs.promises,
  now = () => Date.now(),
  createInvocationId = () => crypto.randomUUID(),
} = {}) {
  if (!sandboxRoot) throw new Error('RunCommand requires an explicit sandboxRoot.');
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new Error('RunCommand maxOutputBytes must be a positive integer.');
  }
  if (!Number.isInteger(observationChunkBytes) || observationChunkBytes <= 0) {
    throw new Error('RunCommand observationChunkBytes must be a positive integer.');
  }
  if (typeof spawnProcess !== 'function') throw new Error('RunCommand requires a process spawn function.');
  for (const method of ['realpath', 'access']) {
    if (typeof fileSystem?.[method] !== 'function') {
      throw new Error(`RunCommand file system requires ${method}().`);
    }
  }

  const configuredRoot = path.resolve(String(sandboxRoot));
  const configuredTemporaryRoot = path.resolve(String(temporaryRoot));

  async function inspect(input) {
    const parsed = normalizeInput(input);
    if (parsed.error) return { accepted: false, error: parsed.error };

    let realTemporaryRoot;
    let realRoot;
    try {
      [realTemporaryRoot, realRoot] = await Promise.all([
        fileSystem.realpath(configuredTemporaryRoot),
        fileSystem.realpath(configuredRoot),
      ]);
    } catch (error) {
      return {
        accepted: false,
        error: operationalError(
          RUN_COMMAND_ERROR.SANDBOX_NOT_ALLOWED,
          error?.message || 'The command sandbox is unavailable.',
        ),
      };
    }
    if (realRoot === realTemporaryRoot || !isWithin(realTemporaryRoot, realRoot)) {
      return {
        accepted: false,
        error: operationalError(
          RUN_COMMAND_ERROR.SANDBOX_NOT_ALLOWED,
          'RunCommand is restricted to a dedicated temporary sandbox.',
        ),
      };
    }
    try {
      await fileSystem.access(runtimePath, fs.constants.X_OK);
    } catch (error) {
      return {
        accepted: false,
        error: operationalError(
          RUN_COMMAND_ERROR.RUNTIME_UNAVAILABLE,
          error?.message || 'The controlled command runtime is unavailable.',
        ),
      };
    }

    const fixture = FIXTURES[parsed.fixture];
    const effect = Object.freeze({ type: RUN_COMMAND_EFFECT, target: parsed.fixture });
    const requestHash = hash(JSON.stringify({
      effect,
      timeoutMs: parsed.timeoutMs,
      fixtureHash: hash(fixture.source),
    }));
    return {
      accepted: true,
      parsed,
      fixture,
      realRoot,
      effect,
      approval: Object.freeze({
        required: fixture.approvalRequired,
        ...(fixture.approvalRequired ? { requestHash } : {}),
      }),
    };
  }

  return createExperimentalCapability({
    id: 'run_command',
    async accepts({ input } = {}) {
      const availability = await inspect(input);
      return availability.accepted
        ? {
            accepted: true,
            effect: availability.effect,
            approval: availability.approval,
          }
        : { accepted: false, error: availability.error };
    },
    async invoke({ input, approval = null, signal = null, emit = null } = {}) {
      const invocationId = createInvocationId();
      const startedAt = now();
      let sequence = 0;
      let observationQueue = Promise.resolve();
      const observe = (type, payload = {}) => {
        const event = Object.freeze({
          invocationId,
          sequence: ++sequence,
          timestamp: new Date(now()).toISOString(),
          type,
          payload: Object.freeze({ ...payload }),
        });
        if (typeof emit === 'function') {
          observationQueue = observationQueue.then(async () => {
            try {
              await emit(event);
            } catch {
              // Observation consumers cannot alter process execution.
            }
          });
        }
      };
      const finish = async operationResult => {
        await observationQueue;
        return operationResult;
      };

      observe('validation_started');
      if (signal?.aborted) {
        observe('cancel_requested', { phase: 'before_start' });
        observe('cancelled', { phase: 'before_start' });
        return finish(result(RUN_COMMAND_STATUS.CANCELLED, {
          output: { invocationId, started: false, durationMs: Math.max(0, now() - startedAt) },
          error: operationalError(RUN_COMMAND_ERROR.CANCELLED, 'RunCommand was cancelled before the process started.'),
        }));
      }

      const availability = await inspect(input);
      if (!availability.accepted) return finish(failed(availability.error));
      if (signal?.aborted) {
        observe('cancel_requested', { phase: 'before_start' });
        observe('cancelled', { phase: 'before_start' });
        return finish(result(RUN_COMMAND_STATUS.CANCELLED, {
          output: { invocationId, started: false, durationMs: Math.max(0, now() - startedAt) },
          error: operationalError(RUN_COMMAND_ERROR.CANCELLED, 'RunCommand was cancelled before the process started.'),
        }));
      }
      if (availability.approval.required) {
        if (approval?.granted !== true) {
          return finish(failed(operationalError(
            RUN_COMMAND_ERROR.APPROVAL_REQUIRED,
            'This controlled command fixture requires invocation approval.',
          )));
        }
        if (approval.requestHash !== availability.approval.requestHash) {
          return finish(failed(operationalError(
            RUN_COMMAND_ERROR.APPROVAL_MISMATCH,
            'Approval does not match this command invocation.',
          )));
        }
      }

      const stdout = createBoundedCollector(maxOutputBytes);
      const stderr = createBoundedCollector(maxOutputBytes);
      let stdoutObservationBytes = 0;
      let stderrObservationBytes = 0;
      let stdoutTruncationObserved = false;
      let stderrTruncationObserved = false;
      let child;
      try {
        child = spawnProcess(runtimePath, ['--input-type=module', '--eval', availability.fixture.source], {
          cwd: availability.realRoot,
          detached: process.platform !== 'win32',
          env: Object.freeze({
            PATH: process.env.PATH || '',
            TMPDIR: availability.realRoot,
          }),
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        observe('process_completed', { started: false, error: error?.message || 'Process start failed.' });
        return finish(failed(operationalError(
          RUN_COMMAND_ERROR.START_FAILED,
          error?.message || 'The controlled process could not be started.',
        )));
      }

      observe('process_started', {
        fixture: availability.parsed.fixture,
        processId: child.pid || null,
      });

      const emitStream = (stream, chunk) => {
        const collector = stream === 'stdout' ? stdout : stderr;
        collector.append(chunk);
        let observed = stream === 'stdout' ? stdoutObservationBytes : stderrObservationBytes;
        let truncationObserved = stream === 'stdout' ? stdoutTruncationObserved : stderrTruncationObserved;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = Math.max(0, maxOutputBytes - observed);
        const observable = bytes.subarray(0, remaining);
        for (let offset = 0; offset < observable.byteLength; offset += observationChunkBytes) {
          const part = observable.subarray(offset, offset + observationChunkBytes);
          observe(stream, { text: part.toString('utf8') });
        }
        if (stream === 'stdout' && availability.parsed.fixture === 'long_running') {
          for (const match of bytes.toString('utf8').matchAll(/progress:(\d+)/g)) {
            observe('progress', { current: Number(match[1]), total: 5 });
          }
        }
        observed += observable.byteLength;
        if (bytes.byteLength > observable.byteLength && !truncationObserved) {
          observe('output_truncated', { stream, limitBytes: maxOutputBytes });
          truncationObserved = true;
        }
        if (stream === 'stdout') {
          stdoutObservationBytes = observed;
          stdoutTruncationObserved = truncationObserved;
        } else {
          stderrObservationBytes = observed;
          stderrTruncationObserved = truncationObserved;
        }
      };

      child.stdout?.on('data', chunk => emitStream('stdout', chunk));
      child.stderr?.on('data', chunk => emitStream('stderr', chunk));

      const completed = await new Promise(resolve => {
        let terminationReason = null;
        let forceTimer = null;
        let timeoutTimer = null;
        let settled = false;

        const requestTermination = reason => {
          if (terminationReason || settled) return;
          terminationReason = reason;
          observe(reason === 'timeout' ? 'timeout' : 'cancel_requested', {
            processId: child.pid || null,
          });
          terminateProcess(child, 'SIGTERM');
          forceTimer = setTimeout(() => terminateProcess(child, 'SIGKILL'), TERMINATION_GRACE_MS);
          forceTimer.unref?.();
        };
        const onAbort = () => requestTermination('cancelled');
        signal?.addEventListener('abort', onAbort, { once: true });
        timeoutTimer = setTimeout(() => requestTermination('timeout'), availability.parsed.timeoutMs);
        timeoutTimer.unref?.();

        child.once('error', error => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          clearTimeout(forceTimer);
          signal?.removeEventListener('abort', onAbort);
          resolve({ startError: error, terminationReason });
        });
        child.once('close', (exitCode, processSignal) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          clearTimeout(forceTimer);
          signal?.removeEventListener('abort', onAbort);
          resolve({ exitCode, processSignal, terminationReason });
        });
      });

      const durationMs = Math.max(0, now() - startedAt);
      const stdoutSummary = stdout.summary();
      const stderrSummary = stderr.summary();
      const output = {
        invocationId,
        fixture: availability.parsed.fixture,
        effect: availability.effect,
        started: true,
        exitCode: completed.exitCode ?? null,
        signal: completed.processSignal || null,
        durationMs,
        stdout: stdoutSummary,
        stderr: stderrSummary,
      };
      const artifacts = [{
        type: 'process_execution',
        invocationId,
        fixture: availability.parsed.fixture,
        effect: availability.effect,
        exitCode: output.exitCode,
        signal: output.signal,
        durationMs,
        streams: {
          stdout: {
            reference: `invocation:${invocationId}:stdout`,
            observedBytes: stdoutSummary.observedBytes,
            capturedBytes: stdoutSummary.capturedBytes,
            truncated: stdoutSummary.truncated,
            capturedHash: stdoutSummary.capturedHash,
          },
          stderr: {
            reference: `invocation:${invocationId}:stderr`,
            observedBytes: stderrSummary.observedBytes,
            capturedBytes: stderrSummary.capturedBytes,
            truncated: stderrSummary.truncated,
            capturedHash: stderrSummary.capturedHash,
          },
        },
      }];

      if (completed.startError) {
        observe('process_completed', { status: RUN_COMMAND_STATUS.FAILED, durationMs });
        return finish(result(RUN_COMMAND_STATUS.FAILED, {
          output,
          artifacts,
          error: operationalError(
            RUN_COMMAND_ERROR.START_FAILED,
            completed.startError.message || 'The controlled process could not be started.',
          ),
        }));
      }
      if (completed.terminationReason === 'cancelled') {
        observe('process_terminated', { reason: 'cancelled', signal: output.signal });
        observe('cancelled', { durationMs });
        return finish(result(RUN_COMMAND_STATUS.CANCELLED, {
          output,
          artifacts,
          error: operationalError(RUN_COMMAND_ERROR.CANCELLED, 'RunCommand was cancelled.'),
        }));
      }
      if (completed.terminationReason === 'timeout') {
        observe('process_terminated', { reason: 'timeout', signal: output.signal });
        observe('process_completed', { status: RUN_COMMAND_STATUS.TIMED_OUT, durationMs });
        return finish(result(RUN_COMMAND_STATUS.TIMED_OUT, {
          output,
          artifacts,
          error: operationalError(RUN_COMMAND_ERROR.TIMED_OUT, 'RunCommand exceeded its timeout.'),
        }));
      }
      if (completed.exitCode !== 0) {
        observe('process_completed', {
          status: RUN_COMMAND_STATUS.FAILED,
          exitCode: completed.exitCode ?? null,
          durationMs,
        });
        return finish(result(RUN_COMMAND_STATUS.FAILED, {
          output,
          artifacts,
          error: operationalError(
            RUN_COMMAND_ERROR.PROCESS_EXIT_NONZERO,
            `The controlled process exited with code ${completed.exitCode}.`,
          ),
        }));
      }

      observe('process_completed', {
        status: RUN_COMMAND_STATUS.SUCCESS,
        exitCode: completed.exitCode,
        durationMs,
      });
      return finish(result(RUN_COMMAND_STATUS.SUCCESS, { output, artifacts }));
    },
  });
}

export function listRunCommandFixtures() {
  return Object.keys(FIXTURES);
}
