import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EXPERIMENTAL_CAPABILITY_STATUS,
  createExperimentalCapabilityRegistry,
  createReadFileCapability,
} from '../../scripts/experimental/capability-spike.js';
import {
  EDIT_FILE_EFFECT,
  EDIT_FILE_ERROR,
  createEditFileCapability,
} from '../../scripts/experimental/edit-file-capability-spike.js';
import { createRecoveryCapability } from '../../scripts/ui-testing/recovery-capability.js';

function digest(value) {
  return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

function fixture(t, content = 'alpha beta gamma\n') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-edit-capability-'));
  const file = path.join(root, 'fixture.txt');
  fs.writeFileSync(file, content);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, file, content };
}

function editInput(content = 'alpha beta gamma\n') {
  return {
    path: 'fixture.txt',
    expectedHash: digest(content),
    edit: {
      operation: 'replace_once',
      find: 'beta',
      replacement: 'delta',
    },
  };
}

async function approvedInvocation(capability, input, overrides = {}) {
  const availability = await capability.accepts({ input });
  assert.equal(availability.accepted, true);
  return capability.invoke({
    input,
    approval: { granted: true, requestHash: availability.approval.requestHash },
    ...overrides,
  });
}

test('EditFile performs one approved deterministic replacement inside its sandbox', async t => {
  const { root, file, content } = fixture(t);
  const capability = createEditFileCapability({ sandboxRoot: root });
  const input = editInput(content);

  const availability = await capability.accepts({ input });
  const result = await capability.invoke({
    input,
    approval: { granted: true, requestHash: availability.approval.requestHash },
  });

  assert.equal(capability.id, 'edit_file');
  assert.equal(Object.isFrozen(capability), true);
  assert.deepEqual(availability.effect, { type: EDIT_FILE_EFFECT, target: 'fixture.txt' });
  assert.equal(availability.approval.required, true);
  assert.equal(result.status, EXPERIMENTAL_CAPABILITY_STATUS.SUCCESS);
  assert.equal(fs.readFileSync(file, 'utf8'), 'alpha delta gamma\n');
  assert.equal(result.output.changed, true);
  assert.deepEqual(result.output.effect, { type: EDIT_FILE_EFFECT, target: 'fixture.txt' });
});

test('EditFile refuses non-temporary roots, traversal, absolute paths, and symlink escapes', async t => {
  const { root, file, content } = fixture(t);
  const outside = path.join(path.dirname(root), `${path.basename(root)}-outside.txt`);
  fs.writeFileSync(outside, content);
  fs.symlinkSync(outside, path.join(root, 'escape.txt'));
  t.after(() => fs.rmSync(outside, { force: true }));
  const capability = createEditFileCapability({ sandboxRoot: root });
  const repositoryCapability = createEditFileCapability({ sandboxRoot: process.cwd() });

  for (const input of [
    { ...editInput(content), path: '../outside.txt' },
    { ...editInput(content), path: outside },
    { ...editInput(content), path: 'escape.txt' },
  ]) {
    const availability = await capability.accepts({ input });
    assert.equal(availability.accepted, false, input.path);
    assert.equal(availability.error.code, EDIT_FILE_ERROR.PATH_NOT_ALLOWED, input.path);
  }
  const repositoryInput = {
    ...editInput(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')),
    path: 'package.json',
  };
  const repositoryAvailability = await repositoryCapability.accepts({ input: repositoryInput });
  assert.equal(repositoryAvailability.accepted, false);
  assert.equal(repositoryAvailability.error.code, EDIT_FILE_ERROR.PATH_NOT_ALLOWED);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('EditFile rejects malformed edits, missing files, and ambiguous replacements', async t => {
  const { root, content } = fixture(t, 'beta and beta\n');
  const capability = createEditFileCapability({ sandboxRoot: root });
  const invalidInputs = [
    null,
    {},
    { path: 'fixture.txt' },
    { ...editInput(content), edit: { operation: 'replace_all', find: 'beta', replacement: 'delta' } },
    { ...editInput(content), edit: { operation: 'replace_once', find: '', replacement: 'delta' } },
  ];

  for (const input of invalidInputs) {
    const result = await capability.invoke({ input });
    assert.equal(result.error.code, EDIT_FILE_ERROR.INVALID_INPUT);
  }
  const missing = await capability.invoke({
    input: { ...editInput(content), path: 'missing.txt' },
  });
  const ambiguous = await capability.invoke({ input: editInput(content) });
  assert.equal(missing.error.code, EDIT_FILE_ERROR.NOT_FOUND);
  assert.equal(ambiguous.error.code, EDIT_FILE_ERROR.MATCH_AMBIGUOUS);
});

test('EditFile revalidates the expected prior state before mutation', async t => {
  const { root, file, content } = fixture(t);
  const capability = createEditFileCapability({ sandboxRoot: root });
  const input = editInput(content);
  const availability = await capability.accepts({ input });
  fs.writeFileSync(file, 'changed by another operation\n');

  const result = await capability.invoke({
    input,
    approval: { granted: true, requestHash: availability.approval.requestHash },
  });

  assert.equal(result.status, EXPERIMENTAL_CAPABILITY_STATUS.FAILED);
  assert.equal(result.error.code, EDIT_FILE_ERROR.PRECONDITION_FAILED);
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed by another operation\n');
});

test('EditFile rejects a concurrent target change before atomic commit', async t => {
  const { root, file, content } = fixture(t);
  let injectedChange = false;
  const fileSystem = {
    ...fs.promises,
    async writeFile(target, bytes, options) {
      await fs.promises.writeFile(target, bytes, options);
      fs.writeFileSync(file, 'concurrent change\n');
      injectedChange = true;
    },
  };
  const capability = createEditFileCapability({ sandboxRoot: root, fileSystem });
  const input = editInput(content);
  const availability = await capability.accepts({ input });

  const result = await capability.invoke({
    input,
    approval: { granted: true, requestHash: availability.approval.requestHash },
  });

  assert.equal(injectedChange, true);
  assert.equal(result.status, EXPERIMENTAL_CAPABILITY_STATUS.FAILED);
  assert.equal(result.error.code, EDIT_FILE_ERROR.PRECONDITION_FAILED);
  assert.equal(fs.readFileSync(file, 'utf8'), 'concurrent change\n');
  assert.deepEqual(fs.readdirSync(root).sort(), ['fixture.txt']);
});

test('EditFile requires request-bound approval and never mutates before approval', async t => {
  const { root, file, content } = fixture(t);
  const capability = createEditFileCapability({ sandboxRoot: root });
  const input = editInput(content);
  const availability = await capability.accepts({ input });

  const missing = await capability.invoke({ input });
  const wrong = await capability.invoke({
    input,
    approval: { granted: true, requestHash: digest('another request') },
  });

  assert.equal(missing.error.code, EDIT_FILE_ERROR.APPROVAL_REQUIRED);
  assert.equal(wrong.error.code, EDIT_FILE_ERROR.APPROVAL_MISMATCH);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
  assert.match(availability.approval.requestHash, /^sha256:[a-f0-9]{64}$/);
});

test('EditFile returns bounded before/after evidence and a diff artifact', async t => {
  const { root, content } = fixture(t);
  const capability = createEditFileCapability({ sandboxRoot: root });

  const result = await approvedInvocation(capability, editInput(content));
  const artifact = result.artifacts[0];

  assert.equal(artifact.type, 'file_change');
  assert.equal(artifact.path, 'fixture.txt');
  assert.match(artifact.operationId, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(artifact.before, {
    hash: digest(content),
    size: Buffer.byteLength(content),
  });
  assert.deepEqual(artifact.after, {
    hash: digest('alpha delta gamma\n'),
    size: Buffer.byteLength('alpha delta gamma\n'),
  });
  assert.deepEqual(artifact.diff, {
    operation: 'replace_once',
    offset: 6,
    removed: 'beta',
    added: 'delta',
  });
  assert.equal('content' in artifact, false);
});

test('EditFile rollback restores the exact original sandbox state', async t => {
  const { root, file, content } = fixture(t);
  const capability = createEditFileCapability({ sandboxRoot: root });
  const edit = await approvedInvocation(capability, editInput(content));
  const reference = edit.output.rollbackReference;

  const withoutApproval = await capability.rollback({ reference });
  assert.equal(withoutApproval.error.code, EDIT_FILE_ERROR.APPROVAL_REQUIRED);
  assert.equal(fs.readFileSync(file, 'utf8'), 'alpha delta gamma\n');

  const rollback = await capability.rollback({
    reference,
    approval: { granted: true, requestHash: reference.approvalRequestHash },
  });

  assert.equal(rollback.status, EXPERIMENTAL_CAPABILITY_STATUS.SUCCESS);
  assert.equal(rollback.artifacts[0].type, 'file_rollback');
  assert.equal(rollback.output.rollbackReference, null);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('repeating an approved EditFile request fails its optimistic precondition deterministically', async t => {
  const { root, file, content } = fixture(t);
  const capability = createEditFileCapability({ sandboxRoot: root });
  const input = editInput(content);
  const availability = await capability.accepts({ input });
  const approval = { granted: true, requestHash: availability.approval.requestHash };

  const first = await capability.invoke({ input, approval });
  const second = await capability.invoke({ input, approval });

  assert.equal(first.status, EXPERIMENTAL_CAPABILITY_STATUS.SUCCESS);
  assert.equal(second.status, EXPERIMENTAL_CAPABILITY_STATUS.FAILED);
  assert.equal(second.error.code, EDIT_FILE_ERROR.PRECONDITION_FAILED);
  assert.equal(fs.readFileSync(file, 'utf8'), 'alpha delta gamma\n');
});

test('EditFile cancellation before invocation leaves the target unchanged', async t => {
  const { root, file, content } = fixture(t);
  const controller = new AbortController();
  controller.abort();
  const capability = createEditFileCapability({ sandboxRoot: root });

  const result = await capability.invoke({
    input: editInput(content),
    signal: controller.signal,
  });

  assert.equal(result.status, EXPERIMENTAL_CAPABILITY_STATUS.CANCELLED);
  assert.equal(result.error.code, EDIT_FILE_ERROR.CANCELLED);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('EditFile cancellation during temporary write leaves the target unchanged', async t => {
  const { root, file, content } = fixture(t);
  const controller = new AbortController();
  let writeStarted = false;
  const fileSystem = {
    ...fs.promises,
    async writeFile(target, bytes, options = {}) {
      writeStarted = true;
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          const error = new Error('The operation was aborted.');
          error.name = 'AbortError';
          error.code = 'ABORT_ERR';
          reject(error);
        };
        if (options.signal?.aborted) return onAbort();
        options.signal?.addEventListener('abort', onAbort, { once: true });
        setTimeout(resolve, 50);
      });
    },
  };
  const capability = createEditFileCapability({ sandboxRoot: root, fileSystem });
  const input = editInput(content);
  const availability = await capability.accepts({ input });
  const invocation = capability.invoke({
    input,
    approval: { granted: true, requestHash: availability.approval.requestHash },
    signal: controller.signal,
  });
  while (!writeStarted) await new Promise(resolve => setImmediate(resolve));
  controller.abort();

  const result = await invocation;

  assert.equal(result.status, EXPERIMENTAL_CAPABILITY_STATUS.CANCELLED);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('EditFile emits observations around validation and the commit point', async t => {
  const { root, content } = fixture(t);
  const events = [];
  const capability = createEditFileCapability({ sandboxRoot: root });
  const input = editInput(content);
  const availability = await capability.accepts({ input });

  const result = await capability.invoke({
    input,
    approval: { granted: true, requestHash: availability.approval.requestHash },
    emit: event => events.push(event),
  });

  assert.equal(result.status, EXPERIMENTAL_CAPABILITY_STATUS.SUCCESS);
  assert.deepEqual(events.map(event => event.type), [
    'validation_started',
    'precondition_checked',
    'before_state_captured',
    'edit_applied',
    'after_state_captured',
  ]);
});

test('experimental registry discovers EditFile through availability without invoking it', async t => {
  const { root, file, content } = fixture(t);
  const capability = createEditFileCapability({ sandboxRoot: root });
  const registry = createExperimentalCapabilityRegistry({ capabilities: [capability] });

  const resolved = await registry.resolve('edit_file', { input: editInput(content) });

  assert.equal(resolved, capability);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('ReadFile, EditFile, and RecoveryCapability share concepts without sharing domain metadata', async t => {
  const { root, content } = fixture(t);
  const readFile = createReadFileCapability({ root });
  const editFile = createEditFileCapability({ sandboxRoot: root });
  const recovery = createRecoveryCapability({
    id: 'fixture_recovery',
    canHandle: ({ enabled }) => enabled === true,
    execute: async () => ({ status: 'success' }),
  });

  assert.deepEqual([readFile.id, editFile.id, recovery.id], ['read_file', 'edit_file', 'fixture_recovery']);
  assert.equal((await readFile.accepts({ input: { path: 'fixture.txt' } })).accepted, true);
  assert.equal((await editFile.accepts({ input: editInput(content) })).accepted, true);
  assert.equal(recovery.canHandle({ enabled: true }), true);
  assert.equal(typeof readFile.invoke, 'function');
  assert.equal(typeof editFile.invoke, 'function');
  assert.equal(typeof recovery.execute, 'function');
  assert.equal('requiresApproval' in editFile, false);
  assert.equal('recordsAttempts' in editFile, false);
  assert.equal('phases' in editFile, false);
  assert.equal('decisions' in editFile, false);
});

test('EditFile spike has no LLM, policy, recovery, or memory dependency', () => {
  const source = fs.readFileSync(
    new URL('../../scripts/experimental/edit-file-capability-spike.js', import.meta.url),
    'utf8',
  );

  assert.doesNotMatch(source, /from\s+['"].*(?:agent|llm|recovery|policy|memory)['"]/i);
  assert.doesNotMatch(source, /AttemptLedger|RecoveryCoordinator|decideRecovery|generateContent/i);
});
