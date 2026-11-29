import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createExperimentalCapability,
  createExperimentalCapabilityRegistry,
  createReadFileCapability,
} from '../../scripts/experimental/capability-spike.js';
import {
  EDIT_FILE_EFFECT,
  createEditFileCapability,
} from '../../scripts/experimental/edit-file-capability-spike.js';
import {
  RUN_COMMAND_EFFECT,
  createRunCommandCapability,
} from '../../scripts/experimental/run-command-capability-spike.js';
import {
  EXPERIMENTAL_RUNTIME_ERROR,
  EXPERIMENTAL_RUNTIME_STATUS,
  createExperimentalInvocationRuntime,
} from '../../scripts/experimental/runtime-invocation-spike.js';

function digest(value) {
  return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

function fixture(t, content = 'alpha beta gamma\n') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-runtime-spike-'));
  const file = path.join(root, 'fixture.txt');
  fs.writeFileSync(file, content);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, file, content };
}

function setup(t, options = {}) {
  const state = fixture(t, options.content);
  const readFile = createReadFileCapability({ root: state.root });
  const editFile = createEditFileCapability({ sandboxRoot: state.root });
  const runCommand = createRunCommandCapability({ sandboxRoot: state.root });
  const registry = createExperimentalCapabilityRegistry({ capabilities: [readFile, editFile, runCommand] });
  const runtime = createExperimentalInvocationRuntime({ registry, ...options.runtime });
  return { ...state, readFile, editFile, runCommand, registry, runtime };
}

function editInput(content) {
  return {
    path: 'fixture.txt',
    expectedHash: digest(content),
    edit: { operation: 'replace_once', find: 'beta', replacement: 'delta' },
  };
}

async function approvalFor(capability, input) {
  const availability = await capability.accepts({ input });
  assert.equal(availability.accepted, true);
  assert.equal(availability.approval.required, true);
  return { granted: true, requestHash: availability.approval.requestHash };
}

test('runtime generates invocation identity and timestamps every result', async t => {
  let nextId = 0;
  const { runtime } = setup(t, {
    runtime: { createInvocationId: () => `generated-${++nextId}` },
  });

  const result = await runtime.invoke({ capabilityId: 'read_file', input: { path: 'fixture.txt' } });

  assert.equal(result.invocationId, 'generated-1');
  assert.equal(result.capabilityId, 'read_file');
  assert.ok(!Number.isNaN(Date.parse(result.timestamp)));
  assert.ok(!Number.isNaN(Date.parse(result.completedAt)));
  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.SUCCESS);
});

test('runtime prevents caller-defined invocation identity collisions', async t => {
  const { runtime } = setup(t);
  const request = {
    invocationId: 'caller-operation-1',
    capabilityId: 'read_file',
    input: { path: 'fixture.txt' },
  };

  const first = await runtime.invoke(request);
  const collision = await runtime.invoke(request);

  assert.equal(first.invocationId, 'caller-operation-1');
  assert.notEqual(collision.invocationId, first.invocationId);
  assert.equal(collision.status, EXPERIMENTAL_RUNTIME_STATUS.FAILED);
  assert.equal(collision.error.code, EXPERIMENTAL_RUNTIME_ERROR.INVOCATION_ID_COLLISION);
  assert.equal(collision.error.details.requestedInvocationId, 'caller-operation-1');
});

test('runtime preserves requested capability identity and reports an unknown capability as unavailable', async t => {
  const { runtime } = setup(t);

  const result = await runtime.invoke({ capabilityId: 'not_registered', input: {} });

  assert.equal(result.capabilityId, 'not_registered');
  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.FAILED);
  assert.equal(result.error.category, 'unavailable');
  assert.equal(result.error.code, EXPERIMENTAL_RUNTIME_ERROR.CAPABILITY_NOT_FOUND);
});

test('runtime stops on availability failure and preserves its specific reason', async t => {
  const { runtime } = setup(t);

  const result = await runtime.invoke({
    capabilityId: 'read_file',
    input: { path: 'missing.txt' },
  });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.FAILED);
  assert.equal(result.error.category, 'unavailable');
  assert.equal(result.error.code, 'NOT_FOUND');
  assert.equal(result.error.details.code, 'NOT_FOUND');
  assert.equal(result.observations.some(event => event.type === 'capability_invocation_started'), false);
});

test('runtime performs one availability check immediately before capability invocation', async () => {
  const calls = [];
  const capability = createExperimentalCapability({
    id: 'ordered',
    accepts: async () => { calls.push('availability'); return { accepted: true }; },
    invoke: async () => {
      calls.push('invoke');
      return { status: 'SUCCESS', output: { ordered: true }, artifacts: [], error: null };
    },
  });
  const registry = createExperimentalCapabilityRegistry({ capabilities: [capability] });
  const runtime = createExperimentalInvocationRuntime({ registry });

  const result = await runtime.invoke({ capabilityId: 'ordered', input: {} });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.SUCCESS);
  assert.deepEqual(calls, ['availability', 'invoke']);
  assert.deepEqual(result.observations.filter(event => event.type.startsWith('availability')).map(event => event.type), [
    'availability_started',
    'availability_checked',
  ]);
});

test('runtime normalizes invalid capability input without losing its error code', async t => {
  const { runtime } = setup(t);

  const result = await runtime.invoke({ capabilityId: 'read_file', input: null });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.FAILED);
  assert.equal(result.error.category, 'invalid_input');
  assert.equal(result.error.code, 'INVALID_INPUT');
  assert.match(result.error.message, /object/i);
});

test('ReadFile executes successfully through the runtime and retains its output', async t => {
  const { runtime, content } = setup(t);

  const result = await runtime.invoke({
    capabilityId: 'read_file',
    input: { path: 'fixture.txt' },
    effects: [],
  });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.SUCCESS);
  assert.equal(result.output.content, content);
  assert.deepEqual(result.effects, []);
  assert.equal(result.error, null);
});

test('runtime blocks an approval-required EditFile invocation before mutation', async t => {
  const { runtime, file, content } = setup(t);

  const result = await runtime.invoke({
    capabilityId: 'edit_file',
    input: editInput(content),
    effects: [{ type: EDIT_FILE_EFFECT, target: 'fixture.txt' }],
  });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.FAILED);
  assert.equal(result.error.category, 'approval_required');
  assert.equal(result.error.code, EXPERIMENTAL_RUNTIME_ERROR.APPROVAL_REQUIRED);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('EditFile executes through runtime with matching structured approval and effects', async t => {
  const { runtime, editFile, file, content } = setup(t);
  const input = editInput(content);
  const approval = await approvalFor(editFile, input);

  const result = await runtime.invoke({
    capabilityId: 'edit_file',
    input,
    approval,
    effects: [{ target: 'fixture.txt', type: EDIT_FILE_EFFECT }],
  });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.SUCCESS);
  assert.deepEqual(result.effects, [{ type: EDIT_FILE_EFFECT, target: 'fixture.txt' }]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'alpha delta gamma\n');
  assert.equal(result.output.changed, true);
});

test('runtime rejects mismatched explicit effects without invoking EditFile', async t => {
  const { runtime, editFile, file, content } = setup(t);
  const input = editInput(content);
  const approval = await approvalFor(editFile, input);

  const result = await runtime.invoke({
    capabilityId: 'edit_file',
    input,
    approval,
    effects: [{ type: 'READ', target: 'fixture.txt' }],
  });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.FAILED);
  assert.equal(result.error.code, EXPERIMENTAL_RUNTIME_ERROR.EFFECT_MISMATCH);
  assert.deepEqual(result.effects, [{ type: EDIT_FILE_EFFECT, target: 'fixture.txt' }]);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('runtime rejects mismatched approval before capability invocation', async t => {
  const { runtime, file, content } = setup(t);

  const result = await runtime.invoke({
    capabilityId: 'edit_file',
    input: editInput(content),
    approval: { granted: true, requestHash: 'sha256:not-the-request' },
  });

  assert.equal(result.error.category, 'approval_mismatch');
  assert.equal(result.error.code, EXPERIMENTAL_RUNTIME_ERROR.APPROVAL_MISMATCH);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('runtime cancellation before availability prevents capability invocation', async () => {
  let availabilityCalls = 0;
  let invocationCalls = 0;
  const capability = createExperimentalCapability({
    id: 'never_started',
    accepts: async () => { availabilityCalls += 1; return { accepted: true }; },
    invoke: async () => { invocationCalls += 1; return { status: 'SUCCESS', output: null, artifacts: [], error: null }; },
  });
  const registry = createExperimentalCapabilityRegistry({ capabilities: [capability] });
  const runtime = createExperimentalInvocationRuntime({ registry });
  const controller = new AbortController();
  controller.abort();

  const result = await runtime.invoke({ capabilityId: 'never_started', input: {}, signal: controller.signal });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.CANCELLED);
  assert.equal(result.error.category, 'cancelled');
  assert.equal(availabilityCalls, 0);
  assert.equal(invocationCalls, 0);
});

test('runtime forwards cancellation during a RunCommand invocation', async t => {
  const { runtime, runCommand } = setup(t);
  const controller = new AbortController();
  const input = { fixture: 'hangs_until_cancelled', timeoutMs: 2_000 };
  const approval = await approvalFor(runCommand, input);

  const result = await runtime.invoke({
    capabilityId: 'run_command',
    input,
    approval,
    signal: controller.signal,
    emit(event) {
      if (event.type === 'stdout' && event.payload.text.includes('ready:')) controller.abort();
    },
  });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.CANCELLED);
  assert.equal(result.error.category, 'cancelled');
  assert.match(result.output.stdout.text, /ready:/);
  assert.ok(result.observations.some(event => event.type === 'cancellation_requested'));
});

test('cancellation after runtime completion does not change the terminal result', async t => {
  const { runtime } = setup(t);
  const controller = new AbortController();

  const result = await runtime.invoke({
    capabilityId: 'read_file',
    input: { path: 'fixture.txt' },
    signal: controller.signal,
  });
  const observationCount = result.observations.length;
  controller.abort();

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.SUCCESS);
  assert.equal(result.observations.length, observationCount);
  assert.equal(result.observations.at(-1).type, 'invocation_completed');
});

test('runtime deadline normalizes cooperative RunCommand cancellation as TIMED_OUT', async t => {
  const { runtime, runCommand } = setup(t);
  const input = { fixture: 'hangs_until_cancelled', timeoutMs: 2_000 };
  const approval = await approvalFor(runCommand, input);

  const result = await runtime.invoke({
    capabilityId: 'run_command',
    input,
    approval,
    deadlineMs: 90,
  });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.TIMED_OUT);
  assert.equal(result.error.category, 'timed_out');
  assert.equal(result.error.code, EXPERIMENTAL_RUNTIME_ERROR.TIMED_OUT);
  assert.equal(result.timing.deadlineExceeded, true);
  assert.ok(result.observations.some(event => event.type === 'deadline_reached'));
});

test('capability timeout remains distinct when it expires before the runtime deadline', async t => {
  const { runtime, runCommand } = setup(t);
  const input = { fixture: 'hangs_until_cancelled', timeoutMs: 70 };
  const approval = await approvalFor(runCommand, input);

  const result = await runtime.invoke({
    capabilityId: 'run_command',
    input,
    approval,
    deadlineMs: 500,
  });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.TIMED_OUT);
  assert.equal(result.error.code, 'TIMED_OUT');
  assert.equal(result.timing.deadlineExceeded, false);
  assert.equal(result.observations.some(event => event.type === 'deadline_reached'), false);
});

test('runtime decorates raw and already-decorated capability observations consistently', async t => {
  const events = [];
  const { runtime } = setup(t);

  const read = await runtime.invoke({
    capabilityId: 'read_file',
    input: { path: 'fixture.txt' },
    emit: event => events.push(event),
  });
  const run = await runtime.invoke({
    capabilityId: 'run_command',
    input: { fixture: 'writes_stdout', timeoutMs: 500 },
    emit: event => events.push(event),
  });

  for (const result of [read, run]) {
    assert.ok(result.observations.length > 3);
    assert.deepEqual(result.observations.map(event => event.sequence), result.observations.map((_, index) => index + 1));
    assert.ok(result.observations.every(event => event.invocationId === result.invocationId));
    assert.ok(result.observations.every(event => event.capabilityId === result.capabilityId));
  }
  assert.equal(events.some(event => !event.invocationId || !event.timestamp), false);
});

test('observer failures never become capability failures', async t => {
  const { runtime } = setup(t);

  const result = await runtime.invoke({
    capabilityId: 'read_file',
    input: { path: 'fixture.txt' },
    emit() {
      throw new Error('telemetry unavailable');
    },
  });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.SUCCESS);
  assert.equal(result.error, null);
  assert.ok(result.observations.length > 0);
});

test('runtime ignores capability observations emitted after terminal completion', async () => {
  const delivered = [];
  const capability = createExperimentalCapability({
    id: 'late_observer',
    accepts: async () => ({ accepted: true }),
    invoke: async ({ emit }) => {
      setTimeout(() => emit({ type: 'too_late', value: true }), 10);
      return { status: 'SUCCESS', output: { done: true }, artifacts: [], error: null };
    },
  });
  const registry = createExperimentalCapabilityRegistry({ capabilities: [capability] });
  const runtime = createExperimentalInvocationRuntime({ registry });

  const result = await runtime.invoke({ capabilityId: 'late_observer', input: {}, emit: event => delivered.push(event) });
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.SUCCESS);
  assert.equal(result.observations.some(event => event.type === 'too_late'), false);
  assert.equal(delivered.some(event => event.type === 'too_late'), false);
});

test('runtime propagates ReadFile, EditFile, and RunCommand artifacts without interpreting them', async t => {
  const { runtime, editFile, runCommand, content } = setup(t);
  const edit = editInput(content);
  const editApproval = await approvalFor(editFile, edit);
  const runInput = { fixture: 'long_running', timeoutMs: 1_000 };
  const runApproval = await approvalFor(runCommand, runInput);

  const readResult = await runtime.invoke({ capabilityId: 'read_file', input: { path: 'fixture.txt' } });
  const editResult = await runtime.invoke({ capabilityId: 'edit_file', input: edit, approval: editApproval });
  const runResult = await runtime.invoke({ capabilityId: 'run_command', input: runInput, approval: runApproval });

  assert.equal(readResult.artifacts[0].type, 'file');
  assert.equal(editResult.artifacts[0].type, 'file_change');
  assert.equal(runResult.artifacts[0].type, 'process_execution');
  assert.equal('meaning' in readResult.artifacts[0], false);
  assert.equal('quality' in editResult.artifacts[0], false);
  assert.equal('defect' in runResult.artifacts[0], false);
});

test('runtime preserves capability-specific failures without assigning domain semantics', async t => {
  const { runtime } = setup(t);

  const result = await runtime.invoke({
    capabilityId: 'run_command',
    input: { fixture: 'exits_nonzero', timeoutMs: 500 },
  });

  assert.equal(result.status, EXPERIMENTAL_RUNTIME_STATUS.FAILED);
  assert.equal(result.error.category, 'capability_failed');
  assert.equal(result.error.code, 'PROCESS_EXIT_NONZERO');
  assert.equal(result.error.details.code, 'PROCESS_EXIT_NONZERO');
  assert.doesNotMatch(JSON.stringify(result), /FUNCTIONAL_DEFECT|requirement satisfied|approval was correct/i);
});

test('runtime normalizes thrown and malformed capability results operationally', async () => {
  const throws = createExperimentalCapability({
    id: 'throws',
    accepts: async () => ({ accepted: true }),
    invoke: async () => { throw new Error('controlled throw'); },
  });
  const malformed = createExperimentalCapability({
    id: 'malformed',
    accepts: async () => ({ accepted: true }),
    invoke: async () => ({ status: 'MAYBE' }),
  });
  const contradictory = createExperimentalCapability({
    id: 'contradictory',
    accepts: async () => ({ accepted: true }),
    invoke: async () => ({ status: 'SUCCESS', output: null, artifacts: [], error: { code: 'IMPOSSIBLE', message: 'contradiction' } }),
  });
  const registry = createExperimentalCapabilityRegistry({ capabilities: [throws, malformed, contradictory] });
  const runtime = createExperimentalInvocationRuntime({ registry });

  const thrown = await runtime.invoke({ capabilityId: 'throws', input: {} });
  const invalid = await runtime.invoke({ capabilityId: 'malformed', input: {} });
  const contradiction = await runtime.invoke({ capabilityId: 'contradictory', input: {} });

  assert.equal(thrown.error.code, EXPERIMENTAL_RUNTIME_ERROR.CAPABILITY_FAILED);
  assert.equal(thrown.error.category, 'capability_failed');
  assert.equal(invalid.error.code, EXPERIMENTAL_RUNTIME_ERROR.INVALID_CAPABILITY_RESULT);
  assert.equal(contradiction.status, EXPERIMENTAL_RUNTIME_STATUS.FAILED);
  assert.equal(contradiction.error.code, EXPERIMENTAL_RUNTIME_ERROR.INVALID_CAPABILITY_RESULT);
});

test('concurrent invocations remain correlated and cancellation is isolated', async t => {
  const { runtime, runCommand } = setup(t);
  const cancelledController = new AbortController();
  const cancelledInput = { fixture: 'hangs_until_cancelled', timeoutMs: 2_000 };
  const successfulInput = { fixture: 'long_running', timeoutMs: 1_000 };
  const [cancelledApproval, successfulApproval] = await Promise.all([
    approvalFor(runCommand, cancelledInput),
    approvalFor(runCommand, successfulInput),
  ]);

  const cancelledPromise = runtime.invoke({
    capabilityId: 'run_command',
    input: cancelledInput,
    approval: cancelledApproval,
    signal: cancelledController.signal,
    emit(event) {
      if (event.type === 'stdout' && event.payload.text.includes('ready:')) cancelledController.abort();
    },
  });
  const successfulPromise = runtime.invoke({
    capabilityId: 'run_command',
    input: successfulInput,
    approval: successfulApproval,
  });
  const [cancelled, successful] = await Promise.all([cancelledPromise, successfulPromise]);

  assert.equal(cancelled.status, EXPERIMENTAL_RUNTIME_STATUS.CANCELLED);
  assert.equal(successful.status, EXPERIMENTAL_RUNTIME_STATUS.SUCCESS);
  assert.notEqual(cancelled.invocationId, successful.invocationId);
  assert.ok(cancelled.observations.every(event => event.invocationId === cancelled.invocationId));
  assert.ok(successful.observations.every(event => event.invocationId === successful.invocationId));
  assert.deepEqual(successful.observations.filter(event => event.type === 'progress').map(event => event.payload.current), [1, 2, 3, 4, 5]);
});

test('experimental runtime has no LLM, policy, recovery, memory, or QA dependency', () => {
  const source = fs.readFileSync(
    new URL('../../scripts/experimental/runtime-invocation-spike.js', import.meta.url),
    'utf8',
  );

  assert.doesNotMatch(source, /from\s+['"].*(?:agent|llm|recovery|policy|memory|ui-testing)['"]/i);
  assert.doesNotMatch(source, /AttemptLedger|RecoveryCoordinator|decideRecovery|generateContent|FUNCTIONAL_DEFECT/i);
});
