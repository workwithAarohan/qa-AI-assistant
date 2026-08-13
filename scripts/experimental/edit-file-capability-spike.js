import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EXPERIMENTAL_CAPABILITY_STATUS,
  createExperimentalCapability,
} from './capability-spike.js';

export const EDIT_FILE_EFFECT = 'WRITE_SANDBOX';

export const EDIT_FILE_ERROR = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  PATH_NOT_ALLOWED: 'PATH_NOT_ALLOWED',
  NOT_FOUND: 'NOT_FOUND',
  NOT_READABLE: 'NOT_READABLE',
  NOT_FILE: 'NOT_FILE',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  PRECONDITION_FAILED: 'PRECONDITION_FAILED',
  MATCH_NOT_FOUND: 'MATCH_NOT_FOUND',
  MATCH_AMBIGUOUS: 'MATCH_AMBIGUOUS',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  APPROVAL_MISMATCH: 'APPROVAL_MISMATCH',
  WRITE_FAILED: 'WRITE_FAILED',
  INVALID_ROLLBACK: 'INVALID_ROLLBACK',
  CANCELLED: 'CANCELLED',
});

const DEFAULT_MAX_BYTES = 1024 * 1024;
const MAX_EDIT_TEXT = 16 * 1024;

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
  return result(EXPERIMENTAL_CAPABILITY_STATUS.FAILED, { error });
}

function cancelled() {
  return result(EXPERIMENTAL_CAPABILITY_STATUS.CANCELLED, {
    error: operationalError(EDIT_FILE_ERROR.CANCELLED, 'EditFile invocation was cancelled before commit.'),
  });
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`)
    && relative !== '..'
    && !path.isAbsolute(relative));
}

function normalizedInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: operationalError(EDIT_FILE_ERROR.INVALID_INPUT, 'EditFile input must be an object.') };
  }
  if (typeof input.path !== 'string' || !input.path.trim() || input.path.includes('\0')) {
    return { error: operationalError(EDIT_FILE_ERROR.INVALID_INPUT, 'EditFile requires a non-empty relative path.') };
  }
  if (path.isAbsolute(input.path)) {
    return { error: operationalError(EDIT_FILE_ERROR.PATH_NOT_ALLOWED, 'EditFile accepts only paths relative to its sandbox.') };
  }
  const edit = input.edit;
  if (!edit || typeof edit !== 'object' || Array.isArray(edit)
    || edit.operation !== 'replace_once'
    || typeof edit.find !== 'string' || !edit.find
    || typeof edit.replacement !== 'string'
    || edit.find === edit.replacement
    || Buffer.byteLength(edit.find) > MAX_EDIT_TEXT
    || Buffer.byteLength(edit.replacement) > MAX_EDIT_TEXT) {
    return {
      error: operationalError(
        EDIT_FILE_ERROR.INVALID_INPUT,
        'EditFile requires a replace_once edit with distinct, bounded find and replacement strings.',
      ),
    };
  }
  if (typeof input.expectedHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(input.expectedHash)) {
    return {
      error: operationalError(EDIT_FILE_ERROR.INVALID_INPUT, 'EditFile requires a SHA-256 expectedHash precondition.'),
    };
  }
  return {
    path: input.path.trim(),
    edit: {
      operation: 'replace_once',
      find: edit.find,
      replacement: edit.replacement,
    },
    expectedHash: input.expectedHash,
  };
}

function occurrences(content, search) {
  let count = 0;
  let offset = 0;
  let firstIndex = -1;
  while (offset <= content.length) {
    const index = content.indexOf(search, offset);
    if (index < 0) break;
    if (firstIndex < 0) firstIndex = index;
    count += 1;
    offset = index + search.length;
  }
  return { count, firstIndex };
}

function fileSystemError(error, fallback = EDIT_FILE_ERROR.WRITE_FAILED) {
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
    return operationalError(EDIT_FILE_ERROR.CANCELLED, 'EditFile invocation was cancelled before commit.');
  }
  if (error?.code === 'ENOENT') {
    return operationalError(EDIT_FILE_ERROR.NOT_FOUND, 'The requested file does not exist.');
  }
  if (['EACCES', 'EPERM'].includes(error?.code)) {
    return operationalError(EDIT_FILE_ERROR.NOT_READABLE, 'The requested file is not readable or writable.');
  }
  return operationalError(fallback, error?.message || 'The file operation failed.');
}

async function notify(emit, type, data = {}) {
  if (typeof emit !== 'function') return;
  try {
    await emit(Object.freeze({ type, ...data }));
  } catch {
    // Observers are not authoritative for the sandbox operation.
  }
}

async function removeTemporary(fileSystem, temporaryPath) {
  if (!temporaryPath) return;
  try {
    await fileSystem.unlink(temporaryPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export function createEditFileCapability({
  sandboxRoot,
  maxBytes = DEFAULT_MAX_BYTES,
  fileSystem = fs.promises,
  temporaryRoot = os.tmpdir(),
} = {}) {
  const configuredRoot = path.resolve(String(sandboxRoot || ''));
  const configuredTemporaryRoot = path.resolve(String(temporaryRoot || ''));
  if (!sandboxRoot) throw new Error('EditFile requires an explicit sandboxRoot.');
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('EditFile maxBytes must be a positive integer.');
  }
  for (const method of ['realpath', 'stat', 'access', 'readFile', 'writeFile', 'rename', 'unlink']) {
    if (typeof fileSystem?.[method] !== 'function') {
      throw new Error(`EditFile file system requires ${method}().`);
    }
  }

  async function inspect(input) {
    const parsed = normalizedInput(input);
    if (parsed.error) return { accepted: false, error: parsed.error };

    const candidate = path.resolve(configuredRoot, parsed.path);
    if (!isWithin(configuredRoot, candidate)) {
      return {
        accepted: false,
        error: operationalError(EDIT_FILE_ERROR.PATH_NOT_ALLOWED, 'The requested path is outside the sandbox.'),
      };
    }

    let realTemporaryRoot;
    let realRoot;
    let realFile;
    try {
      [realTemporaryRoot, realRoot, realFile] = await Promise.all([
        fileSystem.realpath(configuredTemporaryRoot),
        fileSystem.realpath(configuredRoot),
        fileSystem.realpath(candidate),
      ]);
    } catch (error) {
      return { accepted: false, error: fileSystemError(error) };
    }
    if (!isWithin(realTemporaryRoot, realRoot) || realRoot === realTemporaryRoot) {
      return {
        accepted: false,
        error: operationalError(EDIT_FILE_ERROR.PATH_NOT_ALLOWED, 'EditFile is restricted to a dedicated temporary sandbox.'),
      };
    }
    if (!isWithin(realRoot, realFile)) {
      return {
        accepted: false,
        error: operationalError(EDIT_FILE_ERROR.PATH_NOT_ALLOWED, 'The requested path resolves outside the sandbox.'),
      };
    }

    let metadata;
    let buffer;
    try {
      metadata = await fileSystem.stat(realFile);
      if (!metadata.isFile()) {
        return {
          accepted: false,
          error: operationalError(EDIT_FILE_ERROR.NOT_FILE, 'The requested path is not a file.'),
        };
      }
      if (metadata.size > maxBytes) {
        return {
          accepted: false,
          error: operationalError(EDIT_FILE_ERROR.FILE_TOO_LARGE, `The requested file exceeds the ${maxBytes}-byte limit.`),
        };
      }
      await fileSystem.access(realFile, fs.constants.R_OK | fs.constants.W_OK);
      buffer = await fileSystem.readFile(realFile);
    } catch (error) {
      return { accepted: false, error: fileSystemError(error) };
    }
    if (buffer.byteLength > maxBytes) {
      return {
        accepted: false,
        error: operationalError(EDIT_FILE_ERROR.FILE_TOO_LARGE, `The requested file exceeds the ${maxBytes}-byte limit.`),
      };
    }

    const beforeHash = hash(buffer);
    if (beforeHash !== parsed.expectedHash) {
      return {
        accepted: false,
        error: operationalError(EDIT_FILE_ERROR.PRECONDITION_FAILED, 'The file no longer matches the expected prior state.'),
      };
    }
    const beforeContent = buffer.toString('utf8');
    const match = occurrences(beforeContent, parsed.edit.find);
    if (match.count === 0) {
      return {
        accepted: false,
        error: operationalError(EDIT_FILE_ERROR.MATCH_NOT_FOUND, 'The requested text was not found in the current file state.'),
      };
    }
    if (match.count !== 1) {
      return {
        accepted: false,
        error: operationalError(EDIT_FILE_ERROR.MATCH_AMBIGUOUS, 'The requested text occurs more than once.'),
      };
    }

    const afterContent = beforeContent.slice(0, match.firstIndex)
      + parsed.edit.replacement
      + beforeContent.slice(match.firstIndex + parsed.edit.find.length);
    const afterBuffer = Buffer.from(afterContent, 'utf8');
    if (afterBuffer.byteLength > maxBytes) {
      return {
        accepted: false,
        error: operationalError(EDIT_FILE_ERROR.FILE_TOO_LARGE, `The edited file would exceed the ${maxBytes}-byte limit.`),
      };
    }
    const artifactPath = path.relative(realRoot, realFile).split(path.sep).join('/');
    const effect = Object.freeze({ type: EDIT_FILE_EFFECT, target: artifactPath });
    const requestHash = hash(JSON.stringify({
      effect,
      expectedHash: parsed.expectedHash,
      edit: parsed.edit,
    }));
    return {
      accepted: true,
      parsed,
      realFile,
      artifactPath,
      metadata,
      beforeContent,
      beforeBuffer: buffer,
      beforeHash,
      afterBuffer,
      afterHash: hash(afterBuffer),
      offset: match.firstIndex,
      effect,
      requestHash,
    };
  }

  async function commit({ state, signal, emit, operationType }) {
    if (signal?.aborted) return cancelled();
    const temporaryPath = path.join(
      path.dirname(state.realFile),
      `.${path.basename(state.realFile)}.aegis-${crypto.randomUUID()}.tmp`,
    );
    let committed = false;
    try {
      await fileSystem.writeFile(temporaryPath, state.afterBuffer, {
        flag: 'wx',
        mode: state.metadata.mode,
        ...(signal ? { signal } : {}),
      });
      if (signal?.aborted) {
        await removeTemporary(fileSystem, temporaryPath);
        return cancelled();
      }
      const currentBuffer = await fileSystem.readFile(state.realFile);
      if (hash(currentBuffer) !== state.beforeHash) {
        await removeTemporary(fileSystem, temporaryPath);
        return failed(operationalError(
          EDIT_FILE_ERROR.PRECONDITION_FAILED,
          'The file changed before the sandbox edit could be committed.',
        ));
      }
      await fileSystem.rename(temporaryPath, state.realFile);
      committed = true;
    } catch (error) {
      if (!committed) {
        try {
          await removeTemporary(fileSystem, temporaryPath);
        } catch {
          // The primary write error remains authoritative.
        }
      }
      const operationError = fileSystemError(error);
      return operationError.code === EDIT_FILE_ERROR.CANCELLED
        ? cancelled()
        : failed(operationError);
    }

    await notify(emit, operationType === 'rollback' ? 'rollback_completed' : 'edit_applied', {
      path: state.artifactPath,
    });
    await notify(emit, 'after_state_captured', {
      path: state.artifactPath,
      hash: state.afterHash,
    });

    const operationId = hash(`${operationType}:${state.requestHash}:${state.afterHash}`);
    const before = { hash: state.beforeHash, size: state.beforeBuffer.byteLength };
    const after = { hash: state.afterHash, size: state.afterBuffer.byteLength };
    const rollbackReference = operationType === 'rollback' ? null : {
      id: hash(`rollback:${operationId}`),
      path: state.artifactPath,
      expectedHash: state.afterHash,
      approvalRequestHash: hash(JSON.stringify({
        effect: state.effect,
        expectedHash: state.afterHash,
        edit: {
          operation: 'replace_once',
          find: state.parsed.edit.replacement,
          replacement: state.parsed.edit.find,
        },
      })),
      edit: {
        operation: 'replace_at',
        offset: state.offset,
        find: state.parsed.edit.replacement,
        replacement: state.parsed.edit.find,
      },
    };
    return result(EXPERIMENTAL_CAPABILITY_STATUS.SUCCESS, {
      output: {
        path: state.artifactPath,
        operationId,
        effect: state.effect,
        changed: true,
        before,
        after,
        rollbackReference,
      },
      artifacts: [{
        type: operationType === 'rollback' ? 'file_rollback' : 'file_change',
        path: state.artifactPath,
        operationId,
        before,
        after,
        diff: {
          operation: operationType,
          offset: state.offset,
          removed: state.parsed.edit.find,
          added: state.parsed.edit.replacement,
        },
        rollbackReferenceId: rollbackReference?.id || null,
      }],
    });
  }

  const base = createExperimentalCapability({
    id: 'edit_file',
    async accepts({ input } = {}) {
      const availability = await inspect(input);
      return availability.accepted
        ? {
            accepted: true,
            effect: availability.effect,
            approval: { required: true, requestHash: availability.requestHash },
          }
        : { accepted: false, error: availability.error };
    },
    async invoke({ input, approval = null, signal = null, emit = null } = {}) {
      if (signal?.aborted) return cancelled();
      await notify(emit, 'validation_started');
      const state = await inspect(input);
      if (!state.accepted) return failed(state.error);
      await notify(emit, 'precondition_checked', {
        path: state.artifactPath,
        hash: state.beforeHash,
      });
      await notify(emit, 'before_state_captured', {
        path: state.artifactPath,
        hash: state.beforeHash,
      });
      if (signal?.aborted) return cancelled();
      if (approval?.granted !== true) {
        return failed(operationalError(EDIT_FILE_ERROR.APPROVAL_REQUIRED, 'This exact sandbox edit requires approval.'));
      }
      if (approval.requestHash !== state.requestHash) {
        return failed(operationalError(EDIT_FILE_ERROR.APPROVAL_MISMATCH, 'Approval does not match the current edit request.'));
      }
      return commit({ state, signal, emit, operationType: 'replace_once' });
    },
  });

  return Object.freeze({
    ...base,
    async rollback({ reference, approval = null, signal = null, emit = null } = {}) {
      if (signal?.aborted) return cancelled();
      if (!reference || typeof reference !== 'object'
        || typeof reference.path !== 'string'
        || typeof reference.expectedHash !== 'string'
        || typeof reference.approvalRequestHash !== 'string'
        || reference.edit?.operation !== 'replace_at'
        || !Number.isInteger(reference.edit.offset)
        || reference.edit.offset < 0
        || typeof reference.edit.find !== 'string'
        || typeof reference.edit.replacement !== 'string') {
        return failed(operationalError(EDIT_FILE_ERROR.INVALID_ROLLBACK, 'The rollback reference is invalid.'));
      }
      await notify(emit, 'rollback_started', { path: reference.path });
      const currentInput = {
        path: reference.path,
        expectedHash: reference.expectedHash,
        edit: {
          operation: 'replace_once',
          find: reference.edit.find,
          replacement: reference.edit.replacement,
        },
      };
      const state = await inspect(currentInput);
      if (!state.accepted || state.offset !== reference.edit.offset) {
        return failed(state.error || operationalError(
          EDIT_FILE_ERROR.PRECONDITION_FAILED,
          'The file no longer matches the rollback reference.',
        ));
      }
      if (approval?.granted !== true) {
        return failed(operationalError(EDIT_FILE_ERROR.APPROVAL_REQUIRED, 'This exact sandbox rollback requires approval.'));
      }
      if (approval.requestHash !== reference.approvalRequestHash
        || approval.requestHash !== state.requestHash) {
        return failed(operationalError(EDIT_FILE_ERROR.APPROVAL_MISMATCH, 'Approval does not match the rollback operation.'));
      }
      return commit({ state, signal, emit, operationType: 'rollback' });
    },
  });
}
