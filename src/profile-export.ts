import { isDeepStrictEqual } from "node:util";
import { type AnyConfigDefinition, type ConfigInputsOf, collectContracts, parseConfig } from "./basic.js";
import { ConfigError, ProfileLoadError } from "./errors.js";
import { isUnsafeOverrideKey, overridesFor } from "./overrides.js";

/** Resolve and validate profile inputs without publishing any configuration. */
export async function exportProfile<const Contracts extends readonly AnyConfigDefinition[]>(
  contracts: Contracts,
  loader: () => Promise<object>,
): Promise<ConfigInputsOf<Contracts>> {
  const included = collectContracts(contracts);
  let data;
  try {
    data = await loader();
  } catch (error) {
    throw new ConfigError(error instanceof ProfileLoadError ? error.publicMessage : 'Cannot resolve profile for export');
  }
  const patch = overridesFor(data) ?? {};
  const result: Record<string, JsonValue> = {};
  for (const [name, contract] of Object.entries(included)) {
    const unsafe = `Configuration at ${name} cannot safely round-trip through JSON`;
    const field = redact(unsafe, () => Object.getOwnPropertyDescriptor(data, name));
    if (!field) throw new ConfigError(`Expected config for package "${name}"`);
    if (!('value' in field) || isUnsafeOverrideKey(name)) throw new ConfigError(unsafe);

    const state = { omitted: false, parents: new WeakSet<object>() };
    const serialized = redact(unsafe, () => copyJsonInput(field.value, state));
    const roundTrips = redact(`Invalid configuration at ${name}`, () => {
      const replay = parseConfig(contract, structuredClone(serialized), { [name]: serialized });
      if (!state.omitted) return true;
      const original = parseConfig(contract, structuredClone(field.value), patch);
      return isDeepStrictEqual(withoutUndefinedFields(original), withoutUndefinedFields(replay));
    });
    if (!roundTrips) throw new ConfigError(unsafe);
    result[name] = serialized;
  }
  return result as ConfigInputsOf<Contracts>;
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
function copyJsonInput(value: unknown, state: { omitted: boolean; parents: WeakSet<object> }): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0))) return value;
  if (typeof value !== 'object' || state.parents.has(value)) throw new Error('Expected JSON data');
  state.parents.add(value);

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
    if (!array && field.value === undefined) {
      state.omitted = true;
      continue;
    }
    const item = copyJsonInput(field.value, state);
    if (Array.isArray(copy)) copy.push(item);
    else copy[key] = item;
  }
  state.parents.delete(value);
  return copy;
}

// Zod can preserve an explicitly undefined optional field in the output. Treat
// that as equivalent to omission without JSON-coercing other output types.
function withoutUndefinedFields(value: unknown, seen = new WeakMap<object, object>()) {
  if (value === null || typeof value !== 'object') return value;
  const prior = seen.get(value);
  if (prior) return prior;
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) return value;
  const copy = array ? [] : {};
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field) continue;
    if ('value' in field) {
      if (!array && field.enumerable && field.value === undefined) continue;
      field.value = withoutUndefinedFields(field.value, seen);
    }
    Object.defineProperty(copy, key, field);
  }
  return copy;
}
