import { createInvocationRuntime } from './invocation-runtime.js';
import { createReadFileCapability } from './read-file.js';
import { createCapabilityRegistry } from './registry.js';

export function createReadFileCapabilitySystem({
  readFile: readFileOptions,
  runtime: runtimeOptions = {},
} = {}) {
  const readFile = createReadFileCapability(readFileOptions);
  const registry = createCapabilityRegistry({ capabilities: [readFile] });
  const runtime = createInvocationRuntime({ registry, ...runtimeOptions });
  return Object.freeze({ capability: readFile, registry, runtime });
}
