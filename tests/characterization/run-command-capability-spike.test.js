import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createExperimentalCapabilityRegistry,
  createReadFileCapability,
} from '../../scripts/experimental/capability-spike.js';
import { createEditFileCapability } from '../../scripts/experimental/edit-file-capability-spike.js';
import {
  RUN_COMMAND_EFFECT,
  RUN_COMMAND_ERROR,
  RUN_COMMAND_STATUS,
  createRunCommandCapability,
  listRunCommandFixtures,
} from '../../scripts/experimental/run-command-capability-spike.js';
import { createRecoveryCapability } from '../../scripts/ui-testing/recovery-capability.js';

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-run-command-'));
  fs.writeFileSync(path.join(root, 'fixture.txt'), 'alpha beta gamma\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function approved(capability, input, overrides = {}) {
  const availability = await capability.accepts({ input });
  assert.equal(availability.accepted, true);
  assert.equal(availability.approval.required, true);
  return capability.invoke({
    input,
    approval: { granted: true, requestHash: availability.approval.requestHash },
    ...overrides,
  });
}

async function waitForProcessExit(pid, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') return true;
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

test('RunCommand executes a controlled short fixture successfully', async t => {
  const capability = createRunCommandCapability({ sandboxRoot: sandbox(t) });

  const result = await capability.invoke({ input: { fixture: 'short_success', timeoutMs: 500 } });

  assert.equal(capability.id, 'run_command');
  assert.equal(Object.isFrozen(capability), true);
  assert.equal(result.status, RUN_COMMAND_STATUS.SUCCESS);
  assert.equal(result.output.fixture, 'short_success');
  assert.deepEqual(result.output.effect, { type: RUN_COMMAND_EFFECT, target: 'short_success' });
  assert.equal(result.output.exitCode, 0);
  assert.equal(result.output.signal, null);
  assert.match(result.output.invocationId, /^[0-9a-f-]{36}$/);
});

test('RunCommand reports a nonzero exit without assigning domain meaning', async t => {
  const capability = createRunCommandCapability({ sandboxRoot: sandbox(t) });

  const result = await capability.invoke({ input: { fixture: 'exits_nonzero', timeoutMs: 500 } });

  assert.equal(result.status, RUN_COMMAND_STATUS.FAILED);
  assert.equal(result.error.code, RUN_COMMAND_ERROR.PROCESS_EXIT_NONZERO);
  assert.equal(result.output.exitCode, 7);
  assert.match(result.output.stderr.text, /controlled failure/);
  assert.doesNotMatch(result.error.message, /defect|functional/i);
});

test('RunCommand streams stdout through multiple correlated observations', async t => {
  const events = [];
  const capability = createRunCommandCapability({ sandboxRoot: sandbox(t) });

  const result = await capability.invoke({
    input: { fixture: 'writes_stdout', timeoutMs: 500 },
    emit: event => events.push(event),
  });

  const stdoutEvents = events.filter(event => event.type === 'stdout');
  assert.equal(result.status, RUN_COMMAND_STATUS.SUCCESS);
  assert.match(result.output.stdout.text, /first line/);
  assert.match(result.output.stdout.text, /second line/);
  assert.ok(stdoutEvents.length >= 2);
  assert.equal(stdoutEvents.map(event => event.payload.text).join(''), result.output.stdout.text);
});

test('RunCommand streams stderr independently from stdout', async t => {
  const events = [];
  const capability = createRunCommandCapability({ sandboxRoot: sandbox(t) });

  const result = await capability.invoke({
    input: { fixture: 'writes_stderr', timeoutMs: 500 },
    emit: event => events.push(event),
  });

  assert.equal(result.status, RUN_COMMAND_STATUS.SUCCESS);
  assert.match(result.output.stderr.text, /warning one/);
  assert.match(result.output.stderr.text, /warning two/);
  assert.ok(events.filter(event => event.type === 'stderr').length >= 2);
  assert.equal(events.some(event => event.type === 'stdout'), false);
});

test('RunCommand observations carry invocation identity, sequence, timestamp, and progress', async t => {
  const events = [];
  const capability = createRunCommandCapability({ sandboxRoot: sandbox(t) });
  const input = { fixture: 'long_running', timeoutMs: 1_000 };

  const result = await approved(capability, input, { emit: event => events.push(event) });

  assert.equal(result.status, RUN_COMMAND_STATUS.SUCCESS);
  assert.ok(events.length > 5);
  assert.deepEqual([...new Set(events.map(event => event.invocationId))], [result.output.invocationId]);
  assert.deepEqual(events.map(event => event.sequence), events.map((_, index) => index + 1));
  assert.ok(events.every(event => !Number.isNaN(Date.parse(event.timestamp))));
  assert.deepEqual(events.filter(event => event.type === 'progress').map(event => event.payload.current), [1, 2, 3, 4, 5]);
  assert.equal(events.at(0).type, 'validation_started');
  assert.equal(events.at(-1).type, 'process_completed');
});

test('RunCommand times out distinctly, preserves partial output, and terminates the process', async t => {
  const events = [];
  const capability = createRunCommandCapability({ sandboxRoot: sandbox(t) });
  const input = { fixture: 'hangs_until_cancelled', timeoutMs: 90 };

  const result = await approved(capability, input, { emit: event => events.push(event) });
  const pid = Number(result.output.stdout.text.match(/ready:(\d+)/)?.[1]);

  assert.equal(result.status, RUN_COMMAND_STATUS.TIMED_OUT);
  assert.equal(result.error.code, RUN_COMMAND_ERROR.TIMED_OUT);
  assert.ok(Number.isInteger(pid));
  assert.equal(await waitForProcessExit(pid), true);
  assert.ok(events.some(event => event.type === 'timeout'));
  assert.ok(events.some(event => event.type === 'process_terminated'));
});

test('RunCommand cancellation before start is distinct and never spawns', async t => {
  let spawnCalls = 0;
  const controller = new AbortController();
  controller.abort();
  const capability = createRunCommandCapability({
    sandboxRoot: sandbox(t),
    spawnProcess(...args) {
      spawnCalls += 1;
      throw new Error(`Unexpected spawn: ${args.length}`);
    },
  });

  const result = await capability.invoke({
    input: { fixture: 'short_success', timeoutMs: 500 },
    signal: controller.signal,
  });

  assert.equal(result.status, RUN_COMMAND_STATUS.CANCELLED);
  assert.equal(result.error.code, RUN_COMMAND_ERROR.CANCELLED);
  assert.equal(result.output.started, false);
  assert.equal(spawnCalls, 0);
});

test('RunCommand cancellation during execution terminates the child and preserves partial output', async t => {
  const events = [];
  const controller = new AbortController();
  const capability = createRunCommandCapability({ sandboxRoot: sandbox(t) });
  const input = { fixture: 'hangs_until_cancelled', timeoutMs: 2_000 };
  const availability = await capability.accepts({ input });
  let pid = null;

  const invocation = capability.invoke({
    input,
    signal: controller.signal,
    approval: { granted: true, requestHash: availability.approval.requestHash },
    emit(event) {
      events.push(event);
      if (event.type === 'stdout' && event.payload.text.includes('ready:')) {
        pid = Number(event.payload.text.match(/ready:(\d+)/)?.[1]);
        controller.abort();
      }
    },
  });
  const result = await invocation;

  assert.equal(result.status, RUN_COMMAND_STATUS.CANCELLED);
  assert.equal(result.error.code, RUN_COMMAND_ERROR.CANCELLED);
  assert.match(result.output.stdout.text, /ready:/);
  assert.ok(Number.isInteger(pid));
  assert.equal(await waitForProcessExit(pid), true);
  assert.ok(events.some(event => event.type === 'cancel_requested'));
  assert.ok(events.some(event => event.type === 'process_terminated'));
  assert.equal(events.at(-1).type, 'cancelled');
});

test('RunCommand cancellation terminates a controlled descendant process on POSIX', {
  skip: process.platform === 'win32' ? 'POSIX process-group behavior' : false,
}, async t => {
  const controller = new AbortController();
  const capability = createRunCommandCapability({ sandboxRoot: sandbox(t) });
  const input = { fixture: 'spawns_descendant', timeoutMs: 2_000 };
  const availability = await capability.accepts({ input });
  let parentPid = null;
  let childPid = null;

  const result = await capability.invoke({
    input,
    signal: controller.signal,
    approval: { granted: true, requestHash: availability.approval.requestHash },
    emit(event) {
      const match = event.type === 'stdout'
        ? event.payload.text.match(/parent:(\d+):child:(\d+)/)
        : null;
      if (match) {
        parentPid = Number(match[1]);
        childPid = Number(match[2]);
        controller.abort();
      }
    },
  });

  assert.equal(result.status, RUN_COMMAND_STATUS.CANCELLED);
  assert.ok(Number.isInteger(parentPid));
  assert.ok(Number.isInteger(childPid));
  assert.equal(await waitForProcessExit(parentPid), true);
  assert.equal(await waitForProcessExit(childPid), true);
});

test('cancellation after RunCommand completion does not rewrite its terminal result', async t => {
  const controller = new AbortController();
  const events = [];
  const capability = createRunCommandCapability({ sandboxRoot: sandbox(t) });

  const result = await capability.invoke({
    input: { fixture: 'short_success', timeoutMs: 500 },
    signal: controller.signal,
    emit: event => events.push(event),
  });
  controller.abort();

  assert.equal(result.status, RUN_COMMAND_STATUS.SUCCESS);
  assert.equal(events.at(-1).type, 'process_completed');
  assert.equal(events.some(event => event.type === 'cancel_requested'), false);
});

test('RunCommand bounds captured output and emits reference-style artifact metadata', async t => {
  const capability = createRunCommandCapability({
    sandboxRoot: sandbox(t),
    maxOutputBytes: 1_024,
    observationChunkBytes: 256,
  });

  const result = await approved(capability, { fixture: 'bounded_output', timeoutMs: 1_000 });
  const artifact = result.artifacts[0];

  assert.equal(result.status, RUN_COMMAND_STATUS.SUCCESS);
  assert.equal(result.output.stdout.capturedBytes, 1_024);
  assert.equal(result.output.stderr.capturedBytes, 1_024);
  assert.equal(result.output.stdout.truncated, true);
  assert.equal(result.output.stderr.truncated, true);
  assert.equal(Buffer.byteLength(result.output.stdout.text), 1_024);
  assert.equal(artifact.type, 'process_execution');
  assert.deepEqual(artifact.effect, { type: RUN_COMMAND_EFFECT, target: 'bounded_output' });
  assert.equal(artifact.invocationId, result.output.invocationId);
  assert.equal(artifact.streams.stdout.reference, `invocation:${result.output.invocationId}:stdout`);
  assert.equal('text' in artifact.streams.stdout, false);
  assert.match(artifact.streams.stdout.capturedHash, /^sha256:[a-f0-9]{64}$/);
});

test('RunCommand exposes a request-specific effect and selective approval context', async t => {
  const capability = createRunCommandCapability({ sandboxRoot: sandbox(t) });
  const allowed = await capability.accepts({ input: { fixture: 'short_success', timeoutMs: 500 } });
  const guardedInput = { fixture: 'long_running', timeoutMs: 1_000 };
  const guarded = await capability.accepts({ input: guardedInput });

  assert.deepEqual(allowed.effect, { type: RUN_COMMAND_EFFECT, target: 'short_success' });
  assert.deepEqual(allowed.approval, { required: false });
  assert.deepEqual(guarded.effect, { type: RUN_COMMAND_EFFECT, target: 'long_running' });
  assert.equal(guarded.approval.required, true);
  assert.match(guarded.approval.requestHash, /^sha256:[a-f0-9]{64}$/);

  const missing = await capability.invoke({ input: guardedInput });
  const mismatched = await capability.invoke({
    input: guardedInput,
    approval: { granted: true, requestHash: 'sha256:wrong' },
  });
  assert.equal(missing.error.code, RUN_COMMAND_ERROR.APPROVAL_REQUIRED);
  assert.equal(mismatched.error.code, RUN_COMMAND_ERROR.APPROVAL_MISMATCH);
});

test('RunCommand rejects invalid input and unknown fixtures without starting a process', async t => {
  let spawnCalls = 0;
  const capability = createRunCommandCapability({
    sandboxRoot: sandbox(t),
    spawnProcess() {
      spawnCalls += 1;
      throw new Error('should not execute');
    },
  });

  for (const input of [
    null,
    {},
    { fixture: 'short_success', timeoutMs: 0 },
    { fixture: 'short_success', timeoutMs: 10_001 },
  ]) {
    const result = await capability.invoke({ input });
    assert.equal(result.error.code, RUN_COMMAND_ERROR.INVALID_INPUT);
  }
  const unknown = await capability.invoke({ input: { fixture: 'rm -rf /', timeoutMs: 500 } });
  assert.equal(unknown.error.code, RUN_COMMAND_ERROR.FIXTURE_NOT_ALLOWED);
  assert.equal(spawnCalls, 0);
  assert.deepEqual(listRunCommandFixtures().sort(), [
    'bounded_output',
    'exits_nonzero',
    'hangs_until_cancelled',
    'long_running',
    'short_success',
    'spawns_descendant',
    'writes_stderr',
    'writes_stdout',
  ]);
});

test('RunCommand refuses a sandbox outside the dedicated temporary root', async () => {
  const capability = createRunCommandCapability({ sandboxRoot: process.cwd() });

  const availability = await capability.accepts({
    input: { fixture: 'short_success', timeoutMs: 500 },
  });

  assert.equal(availability.accepted, false);
  assert.equal(availability.error.code, RUN_COMMAND_ERROR.SANDBOX_NOT_ALLOWED);
});

test('RunCommand reports an unavailable controlled runtime without spawning', async t => {
  let spawnCalls = 0;
  const capability = createRunCommandCapability({
    sandboxRoot: sandbox(t),
    runtimePath: path.join(os.tmpdir(), 'aegis-runtime-does-not-exist'),
    spawnProcess() {
      spawnCalls += 1;
      throw new Error('should not execute');
    },
  });

  const availability = await capability.accepts({
    input: { fixture: 'short_success', timeoutMs: 500 },
  });

  assert.equal(availability.accepted, false);
  assert.equal(availability.error.code, RUN_COMMAND_ERROR.RUNTIME_UNAVAILABLE);
  assert.equal(spawnCalls, 0);
});

test('RunCommand availability is side-effect free and registry resolution never invokes it', async t => {
  let spawnCalls = 0;
  const root = sandbox(t);
  const capability = createRunCommandCapability({
    sandboxRoot: root,
    spawnProcess() {
      spawnCalls += 1;
      throw new Error('availability must not spawn');
    },
  });
  const registry = createExperimentalCapabilityRegistry({ capabilities: [capability] });
  const input = { fixture: 'short_success', timeoutMs: 500 };

  const availability = await capability.accepts({ input });
  const resolved = await registry.resolve('run_command', { input });

  assert.equal(availability.accepted, true);
  assert.equal(resolved, capability);
  assert.equal(spawnCalls, 0);
  assert.deepEqual(fs.readdirSync(root).sort(), ['fixture.txt']);
});

test('ReadFile, EditFile, RunCommand, and RecoveryCapability preserve their domain boundaries', async t => {
  const root = sandbox(t);
  const readFile = createReadFileCapability({ root });
  const editFile = createEditFileCapability({ sandboxRoot: root });
  const runCommand = createRunCommandCapability({ sandboxRoot: root });
  const recovery = createRecoveryCapability({
    id: 'fixture_recovery',
    canHandle: ({ enabled }) => enabled === true,
    execute: async () => ({ status: 'success' }),
  });

  assert.deepEqual(
    [readFile.id, editFile.id, runCommand.id, recovery.id],
    ['read_file', 'edit_file', 'run_command', 'fixture_recovery'],
  );
  assert.equal(typeof readFile.invoke, 'function');
  assert.equal(typeof editFile.rollback, 'function');
  assert.equal(typeof runCommand.invoke, 'function');
  assert.equal(typeof recovery.execute, 'function');
  assert.equal('rollback' in runCommand, false);
  assert.equal('timeout' in recovery, false);
  assert.equal('recordsAttempts' in runCommand, false);
  assert.equal('decisions' in runCommand, false);
});

test('RunCommand has no LLM, policy, recovery, or memory dependency', () => {
  const source = fs.readFileSync(
    new URL('../../scripts/experimental/run-command-capability-spike.js', import.meta.url),
    'utf8',
  );

  assert.doesNotMatch(source, /from\s+['"].*(?:agent|llm|recovery|policy|memory)['"]/i);
  assert.doesNotMatch(source, /AttemptLedger|RecoveryCoordinator|decideRecovery|generateContent/i);
});
