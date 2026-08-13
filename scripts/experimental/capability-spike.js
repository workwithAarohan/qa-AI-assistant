import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const EXPERIMENTAL_CAPABILITY_STATUS = Object.freeze({
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});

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

function failed(error) {
  return {
    status: EXPERIMENTAL_CAPABILITY_STATUS.FAILED,
    output: null,
    artifacts: [],
    error,
  };
}

function cancelled() {
  return {
    status: EXPERIMENTAL_CAPABILITY_STATUS.CANCELLED,
    output: null,
    artifacts: [],
    error: operationalError(READ_FILE_ERROR.CANCELLED, 'ReadFile invocation was cancelled.'),
  };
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
    return { error: operationalError(READ_FILE_ERROR.INVALID_INPUT, 'ReadFile input requires a non-empty path.') };
  }
  if (path.isAbsolute(input.path)) {
    return { error: operationalError(READ_FILE_ERROR.PATH_NOT_ALLOWED, 'ReadFile accepts only paths relative to its allowed root.') };
  }
  return { path: input.path.trim() };
}

function fileSystemError(error, fallback = READ_FILE_ERROR.READ_FAILED) {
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

async function notify(emit, type, data = {}) {
  if (typeof emit !== 'function') return;
  try {
    await emit(Object.freeze({ type, ...data }));
  } catch {
    // Observation consumers are non-authoritative and must not change the operation.
  }
}

export function createExperimentalCapability({ id, accepts, invoke } = {}) {
  const capabilityId = String(id || '').trim();
  if (!capabilityId) throw new Error('Experimental capability requires an ID.');
  if (typeof accepts !== 'function') {
    throw new Error(`Experimental capability "${capabilityId}" requires an accepts function.`);
  }
  if (typeof invoke !== 'function') {
    throw new Error(`Experimental capability "${capabilityId}" requires an invoke function.`);
  }
  return Object.freeze({
    id: capabilityId,
    accepts(request = {}) {
      return accepts(request);
    },
    invoke(request = {}) {
      return invoke(request);
    },
  });
}

export function createReadFileCapability({
  root = process.cwd(),
  maxBytes = DEFAULT_MAX_BYTES,
  fileSystem = fs.promises,
} = {}) {
  const allowedRoot = path.resolve(String(root || ''));
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('ReadFile maxBytes must be a positive integer.');
  }
  for (const method of ['realpath', 'stat', 'access', 'readFile']) {
    if (typeof fileSystem?.[method] !== 'function') {
      throw new Error(`ReadFile file system requires ${method}().`);
    }
  }

  async function inspect(input) {
    const parsed = normalizedInput(input);
    if (parsed.error) return { accepted: false, error: parsed.error };

    const candidate = path.resolve(allowedRoot, parsed.path);
    if (!isWithin(allowedRoot, candidate)) {
      return {
        accepted: false,
        error: operationalError(READ_FILE_ERROR.PATH_NOT_ALLOWED, 'The requested path is outside the allowed root.'),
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
      return { accepted: false, error: fileSystemError(error) };
    }
    if (!isWithin(realRoot, realFile)) {
      return {
        accepted: false,
        error: operationalError(READ_FILE_ERROR.PATH_NOT_ALLOWED, 'The requested path resolves outside the allowed root.'),
      };
    }

    try {
      const metadata = await fileSystem.stat(realFile);
      if (!metadata.isFile()) {
        return {
          accepted: false,
          error: operationalError(READ_FILE_ERROR.NOT_FILE, 'The requested path is not a file.'),
        };
      }
      if (metadata.size > maxBytes) {
        return {
          accepted: false,
          error: operationalError(READ_FILE_ERROR.FILE_TOO_LARGE, `The requested file exceeds the ${maxBytes}-byte limit.`),
        };
      }
      await fileSystem.access(realFile, fs.constants.R_OK);
      return {
        accepted: true,
        realFile,
        artifactPath: path.relative(realRoot, realFile).split(path.sep).join('/'),
        size: metadata.size,
      };
    } catch (error) {
      return { accepted: false, error: fileSystemError(error) };
    }
  }

  return createExperimentalCapability({
    id: 'read_file',
    async accepts({ input } = {}) {
      const availability = await inspect(input);
      return availability.accepted
        ? { accepted: true }
        : { accepted: false, error: availability.error };
    },
    async invoke({ input, signal = null, emit = null } = {}) {
      if (signal?.aborted) return cancelled();
      await notify(emit, 'validation_started');
      const availability = await inspect(input);
      if (!availability.accepted) return failed(availability.error);
      if (signal?.aborted) return cancelled();

      await notify(emit, 'reading_started', { path: availability.artifactPath });
      if (signal?.aborted) return cancelled();

      let bytes;
      try {
        bytes = await fileSystem.readFile(availability.realFile, signal ? { signal } : undefined);
      } catch (error) {
        const operationError = fileSystemError(error);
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
      const artifact = {
        type: 'file',
        path: availability.artifactPath,
        size: buffer.byteLength,
        hash: `sha256:${crypto.createHash('sha256').update(buffer).digest('hex')}`,
      };
      await notify(emit, 'reading_completed', {
        path: artifact.path,
        size: artifact.size,
      });
      return {
        status: EXPERIMENTAL_CAPABILITY_STATUS.SUCCESS,
        output: {
          content: buffer.toString('utf8'),
          encoding: 'utf8',
        },
        artifacts: [artifact],
        error: null,
      };
    },
  });
}

export function createExperimentalCapabilityRegistry({ capabilities = [] } = {}) {
  const byId = new Map();
  for (const capability of capabilities) {
    if (!capability?.id || typeof capability.accepts !== 'function' || typeof capability.invoke !== 'function') {
      throw new Error('Experimental registry accepts only experimental capabilities.');
    }
    if (byId.has(capability.id)) {
      throw new Error(`Experimental capability "${capability.id}" is already registered.`);
    }
    byId.set(capability.id, capability);
  }
  return Object.freeze({
    list() {
      return [...byId.values()];
    },
    get(id) {
      return byId.get(String(id || '')) || null;
    },
    async resolve(id, request = {}) {
      const capability = byId.get(String(id || '')) || null;
      if (!capability) return null;
      const availability = await capability.accepts(request);
      return availability?.accepted === true ? capability : null;
    },
  });
}
