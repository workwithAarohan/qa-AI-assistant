import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CAPABILITY_STATUS, createCapability } from './capability.js';

export const READ_FILE_EFFECT = 'READ';

export const READ_FILE_ERROR = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  PATH_NOT_ALLOWED: 'PATH_NOT_ALLOWED',
  NOT_FOUND: 'NOT_FOUND',
  NOT_READABLE: 'NOT_READABLE',
  NOT_FILE: 'NOT_FILE',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  READ_FAILED: 'READ_FAILED',
  CANCELLED: 'CANCELLED',
});

const DEFAULT_MAX_BYTES = 1024 * 1024;

function operationalError(code, message) {
  return { code, message };
}

function result(status, { output = null, artifacts = [], error = null } = {}) {
  return { status, output, artifacts, error };
}

function failed(error) {
  return result(CAPABILITY_STATUS.FAILED, { error });
}

function cancelled() {
  return result(CAPABILITY_STATUS.CANCELLED, {
    error: operationalError(READ_FILE_ERROR.CANCELLED, 'ReadFile invocation was cancelled.'),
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
    return { error: operationalError(READ_FILE_ERROR.INVALID_INPUT, 'ReadFile input must be an object.') };
  }
  if (typeof input.path !== 'string' || !input.path.trim() || input.path.includes('\0')) {
    return { error: operationalError(READ_FILE_ERROR.INVALID_INPUT, 'ReadFile requires a non-empty path.') };
  }
  if (path.isAbsolute(input.path)) {
    return { error: operationalError(READ_FILE_ERROR.PATH_NOT_ALLOWED, 'ReadFile accepts only paths relative to its root.') };
  }
  return { path: input.path.trim() };
}

function fileError(error, fallback = READ_FILE_ERROR.READ_FAILED) {
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
    return operationalError(READ_FILE_ERROR.CANCELLED, 'ReadFile invocation was cancelled.');
  }
  if (error?.code === 'ENOENT') {
    return operationalError(READ_FILE_ERROR.NOT_FOUND, 'The requested file does not exist.');
  }
  if (['EACCES', 'EPERM'].includes(error?.code)) {
    return operationalError(READ_FILE_ERROR.NOT_READABLE, 'The requested file is not readable.');
  }
  return operationalError(fallback, error?.message || 'The requested file could not be read.');
}

async function notify(emit, type, payload = {}) {
  if (typeof emit !== 'function') return;
  try {
    await emit({ type, ...payload });
  } catch {
    // Observation consumers are not authoritative for file reading.
  }
}

export function createReadFileCapability({
  root,
  maxBytes = DEFAULT_MAX_BYTES,
  fileSystem = fs.promises,
} = {}) {
  if (!root) throw new Error('ReadFile requires an explicit root.');
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('ReadFile maxBytes must be a positive integer.');
  }
  for (const method of ['realpath', 'stat', 'access', 'readFile']) {
    if (typeof fileSystem?.[method] !== 'function') {
      throw new Error(`ReadFile file system requires ${method}().`);
    }
  }
  const allowedRoot = path.resolve(String(root));

  async function inspect(input) {
    const parsed = normalizedInput(input);
    if (parsed.error) return { accepted: false, error: parsed.error };

    const candidate = path.resolve(allowedRoot, parsed.path);
    if (!isWithin(allowedRoot, candidate)) {
      return {
        accepted: false,
        error: operationalError(READ_FILE_ERROR.PATH_NOT_ALLOWED, 'The requested path is outside the ReadFile root.'),
      };
    }

    let realRoot;
    let realFile;
    try {
      [realRoot, realFile] = await Promise.all([
        fileSystem.realpath(allowedRoot),
        fileSystem.realpath(candidate),
      ]);
    } catch (error) {
      return { accepted: false, error: fileError(error) };
    }
    if (!isWithin(realRoot, realFile)) {
      return {
        accepted: false,
        error: operationalError(READ_FILE_ERROR.PATH_NOT_ALLOWED, 'The requested path resolves outside the ReadFile root.'),
      };
    }

    try {
      const metadata = await fileSystem.stat(realFile);
      if (!metadata.isFile()) {
        return { accepted: false, error: operationalError(READ_FILE_ERROR.NOT_FILE, 'The requested path is not a file.') };
      }
      if (metadata.size > maxBytes) {
        return {
          accepted: false,
          error: operationalError(READ_FILE_ERROR.FILE_TOO_LARGE, `The requested file exceeds the ${maxBytes}-byte limit.`),
        };
      }
      await fileSystem.access(realFile, fs.constants.R_OK);
      const artifactPath = path.relative(realRoot, realFile).split(path.sep).join('/');
      return {
        accepted: true,
        realFile,
        artifactPath,
        size: metadata.size,
        effect: Object.freeze({ type: READ_FILE_EFFECT, target: artifactPath }),
      };
    } catch (error) {
      return { accepted: false, error: fileError(error) };
    }
  }

  return createCapability({
    id: 'read_file',
    async accepts({ input } = {}) {
      const availability = await inspect(input);
      return availability.accepted
        ? {
            accepted: true,
            effect: availability.effect,
            approval: Object.freeze({ required: false }),
          }
        : { accepted: false, error: availability.error };
    },
    async invoke({ input, signal = null, emit = null } = {}) {
      if (signal?.aborted) return cancelled();
      await notify(emit, 'validation_started');
      const availability = await inspect(input);
      if (!availability.accepted) return failed(availability.error);
      if (signal?.aborted) return cancelled();

      await notify(emit, 'reading_started', { path: availability.artifactPath });
      let bytes;
      try {
        bytes = await fileSystem.readFile(availability.realFile, signal ? { signal } : undefined);
      } catch (error) {
        const operationError = fileError(error);
        return operationError.code === READ_FILE_ERROR.CANCELLED
          ? cancelled()
          : failed(operationError);
      }
      if (signal?.aborted) return cancelled();

      const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      if (buffer.byteLength > maxBytes) {
        return failed(operationalError(
          READ_FILE_ERROR.FILE_TOO_LARGE,
          `The requested file exceeds the ${maxBytes}-byte limit.`,
        ));
      }
      const artifact = Object.freeze({
        type: 'file',
        path: availability.artifactPath,
        size: buffer.byteLength,
        hash: `sha256:${crypto.createHash('sha256').update(buffer).digest('hex')}`,
      });
      await notify(emit, 'reading_completed', { path: artifact.path, size: artifact.size });
      return result(CAPABILITY_STATUS.SUCCESS, {
        output: { content: buffer.toString('utf8'), encoding: 'utf8' },
        artifacts: [artifact],
      });
    },
  });
}
