import type { output, ZodType } from "zod";
import { ProfileLoadError } from "./errors.js";

type Source = Record<string, string | undefined>;
type Schemas = Record<string, ZodType>;

declare const environment: unique symbol;
export interface Environment {
  readonly [environment]: true;
}

// Once initialized, only the original inputs are needed to check other loaders.
const declarations = new WeakMap<Environment, { schemas: Schemas } | { raw: Source }>();

/** Declare inputs without reading process.env. Missing values stay undefined. */
export function defineEnvironment<T extends Schemas>(schemas: T) {
  const env: Environment & { readonly [K in keyof T]: output<T[K]> | undefined } = Object.create(null);
  declarations.set(env, { schemas });
  return env;
}

/** @internal Validate all declarations before publishing any of them to profiles. */
export function initializeEnvironment(inputs: readonly Environment[], source: Readonly<Source>) {
  const read = (key: string) => Object.hasOwn(source, key) ? source[key] : undefined;
  const pending = [];
  for (const env of new Set(inputs)) {
    const state = declarations.get(env);
    if (!state) throw new ProfileLoadError('Expected an environment created by defineEnvironment()');

    if ('raw' in state) {
      for (const [key, previous] of Object.entries(state.raw)) {
        if (read(key) !== previous) throw new ProfileLoadError(`Conflicting environment variable ${key}`);
      }
      continue;
    }

    const raw: Source = Object.create(null);
    const parsed: Record<string, unknown> = Object.create(null);
    for (const [key, schema] of Object.entries(state.schemas)) {
      const value = read(key);
      raw[key] = value;
      if (value === undefined) continue;
      try {
        parsed[key] = schema.parse(value);
      } catch {
        throw new ProfileLoadError(`Invalid environment variable ${key}`);
      }
    }
    pending.push({ env, raw, parsed });
  }

  for (const { env, raw, parsed } of pending) {
    Object.assign(env, parsed);
    Object.freeze(env);
    declarations.set(env, { raw });
  }
}
