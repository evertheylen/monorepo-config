import { type AnyConfigDefinition, type SchemaInputs, collectContracts, parseConfig } from "./basic.js";
import { ConfigError, ProfileLoadError } from "./errors.js";
import { isUnsafeOverrideKey } from "./overrides.js";

/** Resolve and validate profile inputs without publishing any configuration. */
export async function exportProfile<const Contracts extends readonly AnyConfigDefinition[]>(
  contracts: Contracts,
  loader: () => Promise<object>,
): Promise<SchemaInputs<Contracts[number]>> {
  const included = collectContracts(contracts);
  let data;
  try {
    data = await loader();
  } catch (error) {
    throw new ConfigError(error instanceof ProfileLoadError ? error.publicMessage : 'Cannot resolve profile for export');
  }
  const result: Record<string, JsonValue> = {};
  for (const [name, contract] of Object.entries(included)) {
    const unsafe = `Configuration at ${name} cannot safely round-trip through JSON`;
    const field = redact(unsafe, () => Object.getOwnPropertyDescriptor(data, name));
    if (!field) throw new ConfigError(`Expected config for package "${name}"`);
    if (!('value' in field) || isUnsafeOverrideKey(name)) throw new ConfigError(unsafe);

    const serialized = redact(unsafe, () => copyJsonInput(field.value));
    // Validate what the receiver will see, without letting transforms mutate the export.
    redact(`Invalid configuration at ${name}`, () => parseConfig(contract, structuredClone(serialized)));
    result[name] = serialized;
  }
  return result as SchemaInputs<Contracts[number]>;
}

// Even validation paths can contain input-derived keys or custom refinement paths.
function redact<T>(message: string, operation: () => T): T {
  try {
    return operation();
  } catch {
    throw new ConfigError(message);
  }
}

type JsonValue = null | string | boolean | number | JsonValue[] | { [key: string]: JsonValue };

// Copy the JSON data directly without invoking getters or toJSON hooks.
function copyJsonInput(value: unknown, parents = new WeakSet<object>()): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0))) return value;
  if (typeof value !== 'object' || parents.has(value)) throw new Error('Expected JSON data');
  parents.add(value);

  const array = Array.isArray(value);
  const keys = Reflect.ownKeys(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype) ||
      (array && keys.length !== value.length + 1)) throw new Error('Expected plain JSON data');
  const copy: JsonValue[] | Record<string, JsonValue> = array ? [] : {};
  for (const [index, key] of keys.entries()) {
    if (array && key === 'length') continue;
    if (typeof key !== 'string' || isUnsafeOverrideKey(key) || (array && key !== String(index))) {
      throw new Error('Invalid JSON key');
    }
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !('value' in field)) throw new Error('Expected a JSON property');
    if (!array && field.value === undefined) continue;
    const item = copyJsonInput(field.value, parents);
    if (Array.isArray(copy)) copy.push(item);
    else copy[key] = item;
  }
  parents.delete(value);
  return copy;
}
