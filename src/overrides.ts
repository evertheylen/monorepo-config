import { isDeepStrictEqual } from "node:util";
import type { core } from "zod";
import { ConfigError, ProfileLoadError } from "./errors.js";

type Fields = Record<string, unknown>;

function isPlainObject(value: unknown): value is Fields {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isUnsafeOverrideKey(key: string) {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function parseOverrides(name: string, raw: string): Fields {
  let patch: unknown;
  try {
    patch = JSON.parse(raw, (key, value) => {
      if (isUnsafeOverrideKey(key)) {
        throw new ProfileLoadError(`Unsafe key ${key} in ${name}`);
      }
      return value;
    });
  } catch (error) {
    if (error instanceof ProfileLoadError) throw error;
    // JSON.parse errors can include the offending input.
    throw new ProfileLoadError(`Invalid JSON in ${name}`);
  }
  if (!isPlainObject(patch)) throw new ProfileLoadError(`Expected a JSON object in ${name}`);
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
const patches = new WeakMap<object, Fields>();

export function applyOverrides(base: unknown, name: string, raw: string | undefined) {
  if (!isPlainObject(base)) throw new ProfileLoadError(`Expected a configuration object before applying ${name}`);
  const patch = raw === undefined ? {} : parseOverrides(name, raw);
  for (const pkg of Object.keys(patch)) {
    if (!Object.hasOwn(base, pkg)) {
      throw new ProfileLoadError(`Unknown package ${pkg} in ${name}`, `Unknown package in ${name}`);
    }
  }
  const result = merge(base, patch);
  patches.set(result, patch);
  return result;
}

// Keep original inputs only as long as their @empty sections are in use.
const emptySections = new WeakMap<object, unknown>();

export function loadOverridesOnly(name: string, raw: string | undefined) {
  if (raw === undefined) throw new ProfileLoadError(`Expected a JSON object in ${name}`);
  const patch = parseOverrides(name, raw);
  const result = structuredClone(patch);
  for (const [name, section] of Object.entries(result)) {
    if (isPlainObject(section)) emptySections.set(section, patch[name]);
  }
  patches.set(result, patch);
  return result;
}

export function sameEmptySection(previous: unknown, input: unknown) {
  return isPlainObject(previous) && isPlainObject(input) &&
    emptySections.has(previous) && emptySections.has(input) &&
    isDeepStrictEqual(emptySections.get(previous), emptySections.get(input));
}

export function overridesFor(config: unknown) {
  if (config !== null && typeof config === 'object') return patches.get(config);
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

function unionOption(def: core.$ZodUnionDef, input: unknown) {
  const discriminator = 'discriminator' in def ? def.discriminator : undefined;
  if (typeof discriminator === 'string' && isPlainObject(input)) {
    const tagged = def.options.filter(option => {
      const values: ReadonlySet<unknown> | undefined = option._zod.propValues?.[discriminator];
      return values?.has(input[discriminator]);
    });
    if (tagged.length === 1) return tagged[0];
  }
  if (def.options.length === 1) return def.options[0];
  // Select using the full merged input. A partial patch can omit fields the
  // branch requires, and the parsed output can have an entirely different shape.
  return def.options.find(option => {
    const result = option._zod.run({ value: input, issues: [] }, { async: false });
    return !(result instanceof Promise) && result.issues.length === 0;
  });
}

// z.object() silently drops typos. Check only keys supplied in the override, not
// unrelated fields in the profile.
export function checkOverrideKeys(patch: unknown, path: string, input: unknown, parsed: unknown, schema?: core.$ZodType): void {
  if (patch === null || typeof patch !== 'object') return;
  const def = inputDefinition(schema);
  if (def?.type === 'union') {
    const option = unionOption(def, input);
    if (option) return checkOverrideKeys(patch, path, input, parsed, option);
  }
  const raw = input as Fields | undefined;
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
    checkOverrideKeys(value, field, raw?.[key], result?.[key], child);
  }
}
