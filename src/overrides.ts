import { ProfileLoadError } from "./errors.js";

type Fields = Record<string, unknown>;

function isPlainObject(value: unknown): value is Fields {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isUnsafeOverrideKey(key: string) {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

export function parseOverrides(name: string, raw: string | undefined): Fields {
  if (raw === undefined) throw new ProfileLoadError(`Expected a JSON object in ${name}`);
  let patch: unknown;
  try {
    patch = JSON.parse(raw, (key, value) => {
      if (isUnsafeOverrideKey(key)) throw new ProfileLoadError(`Unsafe key ${key} in ${name}`);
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

function merge(base: Fields, patch: Fields): Fields {
  const result = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = base[key];
    result[key] = isPlainObject(current) && isPlainObject(value) ? merge(current, value) : value;
  }
  return result;
}

export function applyOverrides(base: unknown, name: string, raw: string | undefined) {
  if (!isPlainObject(base)) throw new ProfileLoadError(`Expected a configuration object before applying ${name}`);
  if (raw === undefined) return base;
  const patch = parseOverrides(name, raw);
  for (const pkg of Object.keys(patch)) {
    if (!Object.hasOwn(base, pkg)) {
      throw new ProfileLoadError(`Unknown package ${pkg} in ${name}`, `Unknown package in ${name}`);
    }
  }
  return merge(base, patch);
}
