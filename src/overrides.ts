import { isDeepStrictEqual } from "node:util";
import type { core } from "zod";
import { ConfigError } from "./errors.js";

type Fields = Record<string, unknown>;

function isPlainObject(value: unknown): value is Fields {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseOverrides(name: string, raw: string): Fields {
  let patch: unknown;
  try {
    patch = JSON.parse(raw, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new ConfigError(`Unsafe key ${key} in ${name}`);
      }
      return value;
    });
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    // JSON.parse errors can include the offending input.
    throw new ConfigError(`Invalid JSON in ${name}`);
  }
  if (!isPlainObject(patch)) throw new ConfigError(`Expected a JSON object in ${name}`);
  return patch;
}

// Package-local loaders may share a whole ESM profile or just a section of a base
// profile. Reuse an identical merge so setConfig sees the same input by reference.
const lastMerge = new WeakMap<Fields, { patch: Fields, result: Fields }>();

function merge(base: Fields, patch: Fields): Fields {
  const previous = lastMerge.get(base);
  if (previous && isDeepStrictEqual(previous.patch, patch)) return previous.result;

  const result = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = base[key];
    result[key] = isPlainObject(current) && isPlainObject(value) ? merge(current, value) : value;
  }
  lastMerge.set(base, { patch, result });
  return result;
}

// Profiles have no contracts at import time. Keep the patch until each package loads,
// without putting metadata into the user's config or requiring a global contract list.
const patches = new WeakMap<Fields, Fields>();

export function applyOverrides(base: unknown, name: string, raw: string | undefined) {
  if (!isPlainObject(base)) throw new ConfigError(`Expected a configuration object before applying ${name}`);
  const patch = raw === undefined ? {} : parseOverrides(name, raw);
  for (const pkg of Object.keys(patch)) {
    if (!Object.hasOwn(base, pkg)) throw new ConfigError(`Unknown package ${pkg} in ${name}`);
  }
  const result = merge(base, patch);
  patches.set(result, patch);
  return result;
}

export function overridesFor(config: Fields) {
  return patches.get(config);
}

// For transformed fields the output may bear no resemblance to the input.
// Walk through Zod wrappers to the schema that actually accepts the patch.
function inputDefinition(schema?: core.$ZodType) {
  while (schema) {
    const def = (schema as core.$ZodTypes)._zod.def;
    if ('innerType' in def) schema = def.innerType;
    else if (def.type === 'pipe') schema = def.in;
    else if (def.type === 'lazy') schema = def.getter();
    else return def;
  }
}

// z.object() silently drops typos. Check only keys supplied in the override, not
// unrelated fields in the profile. For unions, use the result of the selected branch.
export function checkOverrideKeys(patch: unknown, path: string, parsed: unknown, schema?: core.$ZodType): void {
  if (patch === null || typeof patch !== 'object') return;
  const def = inputDefinition(schema);
  const result = parsed as Fields | undefined;
  for (const [key, value] of Object.entries(patch)) {
    const field = `${path}.${key}`;
    let child: core.$ZodType | undefined;
    switch (def?.type) {
      case 'object':
        child = Object.hasOwn(def.shape, key) ? def.shape[key] : def.catchall;
        if (!child) throw new ConfigError(`Unknown override at ${field}`);
        break;
      case 'array': child = def.element; break;
      case 'record': child = def.valueType; break;
      default:
        if (!Object.hasOwn(result ?? {}, key)) throw new ConfigError(`Unknown override at ${field}`);
    }
    checkOverrideKeys(value, field, result?.[key], child);
  }
}
