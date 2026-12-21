import type { output, ZodType } from "zod";
import { ConfigError } from "./errors.js";

type Source = Readonly<Record<string, string | undefined>>;
type Schemas = Record<string, ZodType>;
type Values = Map<string, { raw: string, parsed: unknown }>;
type Declaration = { schemas: Schemas, values?: Values };

const declaration = Symbol("environment");
export interface Environment {
  readonly [declaration]: Declaration;
}

/** Declare inputs without reading process.env. Only supplied inputs are parsed. */
export function defineEnvironment<T extends Schemas>(schemas: T) {
  const state: Declaration = { schemas };

  function lookup(key: string) {
    if (!state.values) throw new ConfigError(`Environment variable ${key} accessed before profile initialization`);
    return state.values.get(key);
  }

  // Keep the target empty so logging or spreading a declaration cannot expose secrets.
  return new Proxy(Object.freeze({}), {
    has(_, key) {
      return typeof key === 'string' && Object.hasOwn(schemas, key) && lookup(key) !== undefined;
    },
    get(_, key) {
      if (key === declaration) return state;
      if (typeof key !== 'string' || !Object.hasOwn(schemas, key)) return undefined;
      const entry = lookup(key);
      if (!entry) throw new ConfigError(`Missing environment variable ${key}`);
      return entry.parsed;
    },
  }) as Environment & { readonly [K in keyof T]: output<T[K]> };
}

/** @internal Validate all declarations before publishing any of them to profiles. */
export function initializeEnvironment(inputs: readonly Environment[], source: Source) {
  const pending = new Map<Declaration, Values>();
  for (const input of inputs) {
    const state = input[declaration];
    if (pending.has(state)) continue;
    const values: Values = new Map();
    for (const [key, schema] of Object.entries(state.schemas)) {
      const raw = Object.hasOwn(source, key) ? source[key] : undefined;
      // A second package may use the same declaration, but cannot change its inputs.
      if (state.values) {
        if (state.values.get(key)?.raw !== raw) throw new ConfigError(`Conflicting environment variable ${key}`);
        continue;
      }
      if (raw === undefined) continue;
      try {
        values.set(key, { raw, parsed: schema.parse(raw) });
      } catch {
        throw new ConfigError(`Invalid environment variable ${key}`);
      }
    }
    if (!state.values) pending.set(state, values);
  }
  for (const [state, values] of pending) state.values = values;
}
