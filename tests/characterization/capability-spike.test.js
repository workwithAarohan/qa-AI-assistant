import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EXPERIMENTAL_CAPABILITY_STATUS,
  READ_FILE_ERROR,
  createExperimentalCapabilityRegistry,
  createReadFileCapability,
} from '../../scripts/experimental/capability-spike.js';
import { createRecoveryCapability } from '../../scripts/ui-testing/recovery-capability.js';

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-capability-spike-'));
  const root = path.join(parent, 'allowed');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'notes.txt'), 'Grounded capability evidence.\n');
  fs.writeFileSync(path.join(parent, 'outside.txt'), 'Outside allowed scope.\n');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return { parent, root };
}

test('ReadFile validates input and returns content with a bounded file artifact', async t => {
  const { root } = fixture(t);
  const capability = createReadFileCapability({ root });

  const result = await capability.invoke({ input: { path: 'notes.txt' } });

  assert.equal(capability.id, 'read_file');
  assert.equal(Object.isFrozen(capability), true);
  assert.deepEqual(result, {
    status: EXPERIMENTAL_CAPABILITY_STATUS.SUCCESS,
    output: {
      content: 'Grounded capability evidence.\n',
      encoding: 'utf8',
    },
    artifacts: [{
      type: 'file',
      path: 'notes.txt',
      size: 30,
      hash: result.artifacts[0].hash,
    }],
    error: null,
  });
  assert.match(result.artifacts[0].hash, /^sha256:[a-f0-9]{64}$/);
  assert.equal('content' in result.artifacts[0], false);
});

test('ReadFile rejects invalid input without throwing', async t => {
  const { root } = fixture(t);
  const capability = createReadFileCapability({ root });

  for (const input of [null, {}, { path: '' }, { path: 42 }, { path: 'bad\0name' }]) {
    const availability = await capability.accepts({ input });
    const result = await capability.invoke({ input });
    assert.equal(availability.accepted, false);
    assert.equal(availability.error.code, READ_FILE_ERROR.INVALID_INPUT);
    assert.equal(result.status, EXPERIMENTAL_CAPABILITY_STATUS.FAILED);
    assert.equal(result.error.code, READ_FILE_ERROR.INVALID_INPUT);
  }
});

test('ReadFile rejects absolute, traversal, and symlink escape paths', async t => {
  const { parent, root } = fixture(t);
  fs.symlinkSync(path.join(parent, 'outside.txt'), path.join(root, 'escape.txt'));
  const capability = createReadFileCapability({ root });

  for (const unsafePath of [path.join(parent, 'outside.txt'), '../outside.txt', 'escape.txt']) {
    const availability = await capability.accepts({ input: { path: unsafePath } });
    const result = await capability.invoke({ input: { path: unsafePath } });
    assert.equal(availability.accepted, false, unsafePath);
    assert.equal(availability.error.code, READ_FILE_ERROR.PATH_NOT_ALLOWED, unsafePath);
    assert.equal(result.error.code, READ_FILE_ERROR.PATH_NOT_ALLOWED, unsafePath);
  }
});

test('ReadFile reports missing files and directories as operational errors', async t => {
  const { root } = fixture(t);
  fs.mkdirSync(path.join(root, 'folder'));
  const capability = createReadFileCapability({ root });

  const missing = await capability.invoke({ input: { path: 'missing.txt' } });
  const directory = await capability.invoke({ input: { path: 'folder' } });

  assert.equal(missing.error.code, READ_FILE_ERROR.NOT_FOUND);
  assert.equal(directory.error.code, READ_FILE_ERROR.NOT_FILE);
  assert.deepEqual(missing.artifacts, []);
  assert.deepEqual(directory.artifacts, []);
});

test('ReadFile distinguishes permission failure and enforces the content bound', async t => {
  const { root } = fixture(t);
  const permissionFileSystem = {
    ...fs.promises,
    access: async () => {
      const error = new Error('Permission denied');
      error.code = 'EACCES';
      throw error;
    },
  };
  const denied = createReadFileCapability({ root, fileSystem: permissionFileSystem });
  const bounded = createReadFileCapability({ root, maxBytes: 5 });

  const deniedResult = await denied.invoke({ input: { path: 'notes.txt' } });
  const boundedResult = await bounded.invoke({ input: { path: 'notes.txt' } });

  assert.equal(deniedResult.error.code, READ_FILE_ERROR.NOT_READABLE);
  assert.equal(boundedResult.error.code, READ_FILE_ERROR.FILE_TOO_LARGE);
});

test('ReadFile availability checks metadata without reading file contents or emitting observations', async t => {
  const { root } = fixture(t);
  let reads = 0;
  const events = [];
  const fileSystem = {
    ...fs.promises,
    async readFile(...args) {
      reads += 1;
      return fs.promises.readFile(...args);
    },
  };
  const capability = createReadFileCapability({ root, fileSystem });

  const availability = await capability.accepts({
    input: { path: 'notes.txt' },
    emit: event => events.push(event),
  });

  assert.deepEqual(availability, { accepted: true });
  assert.equal(reads, 0);
  assert.deepEqual(events, []);
});

test('ReadFile emits optional observations in operation order', async t => {
  const { root } = fixture(t);
  const events = [];
  const capability = createReadFileCapability({ root });

  const result = await capability.invoke({
    input: { path: 'notes.txt' },
    emit: event => events.push(event),
  });

  assert.equal(result.status, EXPERIMENTAL_CAPABILITY_STATUS.SUCCESS);
  assert.deepEqual(events.map(event => event.type), [
    'validation_started',
    'reading_started',
    'reading_completed',
  ]);
  assert.equal(events[1].path, 'notes.txt');
  assert.equal(events[2].size, result.artifacts[0].size);
});

test('ReadFile observes cancellation before invocation', async t => {
  const { root } = fixture(t);
  const controller = new AbortController();
  controller.abort();
  const capability = createReadFileCapability({ root });

  const result = await capability.invoke({
    input: { path: 'notes.txt' },
    signal: controller.signal,
  });

  assert.equal(result.status, EXPERIMENTAL_CAPABILITY_STATUS.CANCELLED);
  assert.equal(result.error.code, READ_FILE_ERROR.CANCELLED);
  assert.deepEqual(result.artifacts, []);
});

test('ReadFile observes cancellation during its asynchronous read', async t => {
  const { root } = fixture(t);
  const controller = new AbortController();
  let readStarted = false;
  const fileSystem = {
    ...fs.promises,
    async readFile(file, options = {}) {
      readStarted = true;
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          const error = new Error('The operation was aborted.');
          error.name = 'AbortError';
          error.code = 'ABORT_ERR';
          reject(error);
        };
        if (options.signal?.aborted) return onAbort();
        options.signal?.addEventListener('abort', onAbort, { once: true });
        setTimeout(() => resolve(Buffer.from('late result')), 50);
      });
    },
  };
  const capability = createReadFileCapability({ root, fileSystem });
  const invocation = capability.invoke({
    input: { path: 'notes.txt' },
    signal: controller.signal,
  });
  while (!readStarted) await new Promise(resolve => setImmediate(resolve));
  controller.abort();

  const result = await invocation;

  assert.equal(result.status, EXPERIMENTAL_CAPABILITY_STATUS.CANCELLED);
  assert.equal(result.error.code, READ_FILE_ERROR.CANCELLED);
});

test('experimental registry performs ID lookup and side-effect-free availability resolution', async t => {
  const { root } = fixture(t);
  const capability = createReadFileCapability({ root });
  const registry = createExperimentalCapabilityRegistry({ capabilities: [capability] });

  assert.deepEqual(registry.list().map(item => item.id), ['read_file']);
  assert.equal(registry.get('read_file'), capability);
  assert.equal(await registry.resolve('read_file', { input: { path: 'notes.txt' } }), capability);
  assert.equal(await registry.resolve('read_file', { input: { path: '../outside.txt' } }), null);
  assert.equal(await registry.resolve('unknown', { input: { path: 'notes.txt' } }), null);
});

test('experimental and recovery capabilities conform only on identity, availability, and invocation concepts', async t => {
  const { root } = fixture(t);
  const readFile = createReadFileCapability({ root });
  const recovery = createRecoveryCapability({
    id: 'fixture_recovery',
    canHandle: ({ enabled }) => enabled === true,
    execute: async () => ({ status: 'success' }),
  });

  assert.equal(typeof readFile.id, 'string');
  assert.equal(typeof recovery.id, 'string');
  assert.equal((await readFile.accepts({ input: { path: 'notes.txt' } })).accepted, true);
  assert.equal(recovery.canHandle({ enabled: true }), true);
  assert.equal((await readFile.invoke({ input: { path: 'notes.txt' } })).status, 'SUCCESS');
  assert.equal((await recovery.execute({})).status, 'success');

  assert.equal('phases' in readFile, false);
  assert.equal('decisions' in readFile, false);
  assert.equal('recordsAttempts' in readFile, false);
  assert.equal('requiresApproval' in readFile, false);
});

test('experimental capability source has no LLM, policy, recovery, or memory dependency', () => {
  const source = fs.readFileSync(
    new URL('../../scripts/experimental/capability-spike.js', import.meta.url),
    'utf8',
  );

  assert.doesNotMatch(source, /from\s+['"].*(?:agent|llm|recovery|policy|memory)['"]/i);
  assert.doesNotMatch(source, /AttemptLedger|RecoveryCoordinator|decideRecovery|generateContent/i);
});
