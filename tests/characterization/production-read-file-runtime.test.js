import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITY_STATUS, createCapability } from '../../scripts/capabilities/capability.js';
import {
  INVOCATION_ERROR,
  createInvocationRuntime,
} from '../../scripts/capabilities/invocation-runtime.js';
import {
  READ_FILE_EFFECT,
  READ_FILE_ERROR,
  createReadFileCapability,
} from '../../scripts/capabilities/read-file.js';
import { createReadFileCapabilitySystem } from '../../scripts/capabilities/read-file-system.js';
import { createCapabilityRegistry } from '../../scripts/capabilities/registry.js';

function digest(value) {
  return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

function fixture(t, content = 'production capability fixture\n') {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-production-capability-'));
  const root = path.join(parent, 'root');
  const outside = path.join(parent, 'outside.txt');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'fixture.txt'), content);
  fs.writeFileSync(outside, 'outside\n');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return { parent, root, outside, content };
}

function setup(t, options = {}) {
  const state = fixture(t, options.content);
  const system = createReadFileCapabilitySystem({
    readFile: {
      root: state.root,
      ...(options.readFile || {}),
    },
    runtime: options.runtime,
  });
  return { ...state, ...system };
}

test('production registry discovers only ReadFile', async t => {
  const { registry, capability } = setup(t);

  assert.deepEqual(registry.list().map(item => item.id), ['read_file']);
  assert.equal(registry.get('read_file'), capability);
  assert.equal(registry.get('edit_file'), null);
  assert.equal(await registry.resolve('read_file', { input: { path: 'fixture.txt' } }), capability);
});

test('production runtime reads a valid relative file', async t => {
  const { runtime, content } = setup(t);

  const result = await runtime.invoke({ capabilityId: 'read_file', input: { path: 'fixture.txt' } });

  assert.equal(result.status, CAPABILITY_STATUS.SUCCESS);
  assert.deepEqual(result.output, { content, encoding: 'utf8' });
  assert.equal(result.error, null);
});

test('ReadFile rejects traversal and absolute paths', async t => {
  const { runtime, outside } = setup(t);

  const traversal = await runtime.invoke({ capabilityId: 'read_file', input: { path: '../outside.txt' } });
  const absolute = await runtime.invoke({ capabilityId: 'read_file', input: { path: outside } });

  assert.equal(traversal.status, CAPABILITY_STATUS.FAILED);
  assert.equal(traversal.error.code, READ_FILE_ERROR.PATH_NOT_ALLOWED);
  assert.equal(absolute.status, CAPABILITY_STATUS.FAILED);
  assert.equal(absolute.error.code, READ_FILE_ERROR.PATH_NOT_ALLOWED);
});

test('ReadFile rejects a symlink that escapes its configured root', async t => {
  const { root, outside, runtime } = setup(t);
  fs.symlinkSync(outside, path.join(root, 'escape.txt'));

  const result = await runtime.invoke({ capabilityId: 'read_file', input: { path: 'escape.txt' } });

  assert.equal(result.status, CAPABILITY_STATUS.FAILED);
  assert.equal(result.error.code, READ_FILE_ERROR.PATH_NOT_ALLOWED);
});

test('ReadFile reports a typed missing-file error', async t => {
  const { runtime } = setup(t);

  const result = await runtime.invoke({ capabilityId: 'read_file', input: { path: 'missing.txt' } });

  assert.equal(result.status, CAPABILITY_STATUS.FAILED);
  assert.equal(result.error.category, 'unavailable');
  assert.equal(result.error.code, READ_FILE_ERROR.NOT_FOUND);
});

test('ReadFile enforces its configured byte bound before reading', async t => {
  const state = fixture(t, '12345');
  let reads = 0;
  const fileSystem = {
    ...fs.promises,
    readFile: async (...args) => {
      reads += 1;
      return fs.promises.readFile(...args);
    },
  };
  const { runtime } = createReadFileCapabilitySystem({
    readFile: { root: state.root, maxBytes: 4, fileSystem },
  });

  const result = await runtime.invoke({ capabilityId: 'read_file', input: { path: 'fixture.txt' } });

  assert.equal(result.status, CAPABILITY_STATUS.FAILED);
  assert.equal(result.error.code, READ_FILE_ERROR.FILE_TOO_LARGE);
  assert.equal(reads, 0);
});

test('ReadFile returns bounded file artifact metadata with a SHA-256 digest', async t => {
  const { runtime, content } = setup(t);

  const result = await runtime.invoke({ capabilityId: 'read_file', input: { path: 'fixture.txt' } });

  assert.deepEqual(result.artifacts, [{
    type: 'file',
    path: 'fixture.txt',
    size: Buffer.byteLength(content),
    hash: digest(content),
  }]);
  assert.deepEqual(result.effects, [{ type: READ_FILE_EFFECT, target: 'fixture.txt' }]);
});

test('ReadFile supports cancellation during an in-flight read', async t => {
  const state = fixture(t);
  let readStarted;
  const started = new Promise(resolve => { readStarted = resolve; });
  const fileSystem = {
    ...fs.promises,
    readFile: async (_file, { signal } = {}) => new Promise((resolve, reject) => {
      readStarted();
      const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    }),
  };
  const { runtime } = createReadFileCapabilitySystem({ readFile: { root: state.root, fileSystem } });
  const controller = new AbortController();

  const invocation = runtime.invoke({
    capabilityId: 'read_file',
    input: { path: 'fixture.txt' },
    signal: controller.signal,
  });
  await started;
  controller.abort();
  const result = await invocation;

  assert.equal(result.status, CAPABILITY_STATUS.CANCELLED);
  assert.equal(result.error.code, INVOCATION_ERROR.CANCELLED);
});

test('runtime decorates ordered observations with invocation identity and timestamps', async t => {
  const { runtime } = setup(t, { runtime: { createInvocationId: () => 'observation-read' } });

  const result = await runtime.invoke({ capabilityId: 'read_file', input: { path: 'fixture.txt' } });

  assert.ok(result.observations.length >= 7);
  assert.deepEqual(result.observations.map(event => event.sequence),
    result.observations.map((_event, index) => index + 1));
  for (const event of result.observations) {
    assert.equal(event.invocationId, 'observation-read');
    assert.equal(event.capabilityId, 'read_file');
    assert.ok(!Number.isNaN(Date.parse(event.timestamp)));
  }
  assert.ok(result.observations.some(event => event.type === 'reading_started'));
  assert.ok(result.observations.some(event => event.type === 'reading_completed'));
});

test('observer failures do not change a successful ReadFile result', async t => {
  const { runtime, content } = setup(t);

  const result = await runtime.invoke({
    capabilityId: 'read_file',
    input: { path: 'fixture.txt' },
    emit() {
      throw new Error('observer unavailable');
    },
  });

  assert.equal(result.status, CAPABILITY_STATUS.SUCCESS);
  assert.equal(result.output.content, content);
});

test('runtime owns invocation identity and rejects caller ID reuse', async t => {
  const { runtime } = setup(t, { runtime: { createInvocationId: () => 'runtime-generated' } });
  const request = {
    invocationId: 'caller-read-1',
    capabilityId: 'read_file',
    input: { path: 'fixture.txt' },
  };

  const first = await runtime.invoke(request);
  const duplicate = await runtime.invoke(request);

  assert.equal(first.invocationId, 'caller-read-1');
  assert.equal(first.status, CAPABILITY_STATUS.SUCCESS);
  assert.equal(duplicate.invocationId, 'runtime-generated');
  assert.equal(duplicate.status, CAPABILITY_STATUS.FAILED);
  assert.equal(duplicate.error.code, INVOCATION_ERROR.INVOCATION_ID_COLLISION);
});

test('concurrent invocations retain isolated identities, observations, and outputs', async t => {
  let id = 0;
  const { root } = fixture(t, 'first\n');
  fs.writeFileSync(path.join(root, 'second.txt'), 'second\n');
  const { runtime } = createReadFileCapabilitySystem({
    readFile: { root },
    runtime: { createInvocationId: () => `concurrent-${++id}` },
  });

  const [first, second] = await Promise.all([
    runtime.invoke({ capabilityId: 'read_file', input: { path: 'fixture.txt' } }),
    runtime.invoke({ capabilityId: 'read_file', input: { path: 'second.txt' } }),
  ]);

  assert.equal(first.output.content, 'first\n');
  assert.equal(second.output.content, 'second\n');
  assert.notEqual(first.invocationId, second.invocationId);
  assert.ok(first.observations.every(event => event.invocationId === first.invocationId));
  assert.ok(second.observations.every(event => event.invocationId === second.invocationId));
});

test('runtime normalizes capability failures into the production result envelope', async t => {
  const { runtime } = setup(t);

  const invalid = await runtime.invoke({ capabilityId: 'read_file', input: null });
  const unavailable = await runtime.invoke({ capabilityId: 'not_registered', input: {} });

  assert.equal(invalid.status, CAPABILITY_STATUS.FAILED);
  assert.equal(invalid.error.category, 'invalid_input');
  assert.equal(invalid.error.code, READ_FILE_ERROR.INVALID_INPUT);
  assert.equal(invalid.output, null);
  assert.deepEqual(invalid.artifacts, []);
  assert.equal(unavailable.error.code, INVOCATION_ERROR.CAPABILITY_NOT_FOUND);
});

test('capability availability is side-effect free and evaluated before invocation', async t => {
  const state = fixture(t);
  let reads = 0;
  const fileSystem = {
    ...fs.promises,
    readFile: async (...args) => {
      reads += 1;
      return fs.promises.readFile(...args);
    },
  };
  const capability = createReadFileCapability({ root: state.root, fileSystem });

  const availability = await capability.accepts({ input: { path: 'fixture.txt' } });

  assert.equal(availability.accepted, true);
  assert.equal(reads, 0);
  const result = await capability.invoke({ input: { path: 'fixture.txt' } });
  assert.equal(result.status, CAPABILITY_STATUS.SUCCESS);
  assert.equal(reads, 1);
});

test('registry get, list, and availability resolution preserve capability identity', async t => {
  const { capability, registry } = setup(t);

  assert.equal(registry.get('read_file'), capability);
  assert.deepEqual(registry.list(), [capability]);
  assert.equal(await registry.resolve('read_file', { input: { path: 'fixture.txt' } }), capability);
  assert.equal(await registry.resolve('read_file', { input: { path: 'missing.txt' } }), null);
  assert.equal(await registry.resolve('missing', { input: {} }), null);
});

test('ReadFile declares a read-only effect and requires no approval', async t => {
  const { capability, runtime } = setup(t);
  const availability = await capability.accepts({ input: { path: 'fixture.txt' } });

  assert.deepEqual(availability.effect, { type: READ_FILE_EFFECT, target: 'fixture.txt' });
  assert.deepEqual(availability.approval, { required: false });
  const result = await runtime.invoke({
    capabilityId: 'read_file',
    input: { path: 'fixture.txt' },
    effects: [{ target: 'fixture.txt', type: READ_FILE_EFFECT }],
  });
  assert.equal(result.status, CAPABILITY_STATUS.SUCCESS);
});

test('runtime enforces effect constraints without invoking the capability', async () => {
  let invocations = 0;
  const capability = createCapability({
    id: 'read_only',
    accepts: async () => ({ accepted: true, effect: { type: 'READ', target: 'fixture.txt' } }),
    invoke: async () => {
      invocations += 1;
      return { status: CAPABILITY_STATUS.SUCCESS };
    },
  });
  const runtime = createInvocationRuntime({
    registry: createCapabilityRegistry({ capabilities: [capability] }),
  });

  const result = await runtime.invoke({
    capabilityId: 'read_only',
    input: {},
    effects: [{ type: 'WRITE', target: 'fixture.txt' }],
  });

  assert.equal(result.status, CAPABILITY_STATUS.FAILED);
  assert.equal(result.error.code, INVOCATION_ERROR.EFFECT_MISMATCH);
  assert.equal(invocations, 0);
});

test('runtime applies an optional cooperative deadline', async t => {
  const state = fixture(t);
  const fileSystem = {
    ...fs.promises,
    readFile: async (_file, { signal } = {}) => new Promise((resolve, reject) => {
      const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    }),
  };
  const { runtime } = createReadFileCapabilitySystem({ readFile: { root: state.root, fileSystem } });

  const result = await runtime.invoke({
    capabilityId: 'read_file',
    input: { path: 'fixture.txt' },
    deadlineMs: 10,
  });

  assert.equal(result.status, CAPABILITY_STATUS.TIMED_OUT);
  assert.equal(result.error.code, INVOCATION_ERROR.TIMED_OUT);
  assert.equal(result.timing.deadlineExceeded, true);
});

test('production capability modules have no experimental, recovery, QA, or LLM dependency', () => {
  const directory = fileURLToPath(new URL('../../scripts/capabilities/', import.meta.url));
  const source = fs.readdirSync(directory)
    .filter(name => name.endsWith('.js'))
    .map(name => fs.readFileSync(path.join(directory, name), 'utf8'))
    .join('\n');

  assert.doesNotMatch(source, /scripts\/experimental|\.\.\/experimental|recovery|feature-session|agent\.js|gemini|ollama|llm/i);
});
