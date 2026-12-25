import { isDeepStrictEqual } from "node:util";
import type { ZodObject, input, output } from "zod";
import { ConfigError, ZodConfigError } from "./errors.js";

export { ConfigError, ZodConfigError };

export type ConfigDefinition<Name extends string, Schema extends ZodObject, Dependencies> = {
  package: Name;
  schema: Schema;
  dependencies: Dependencies;
  output: output<Schema>;
  isLoaded: boolean;
  loaded: Promise<output<Schema>>;
  _resolve(value: output<Schema>): void;
  _input?: unknown;
};

export interface AnyConfigDefinition extends ConfigDefinition<string, ZodObject, Record<string, AnyConfigDefinition>> {}

// Each dependency already includes its own flattened dependency map.
type WithDependencies<D extends AnyConfigDefinition> = D extends AnyConfigDefinition
  ? D | D['dependencies'][keyof D['dependencies']]
  : never;

type Contracts<D extends AnyConfigDefinition> = {
  [C in WithDependencies<D> as C['package']]: C;
};

export type SchemaInputs<D extends AnyConfigDefinition> = {
  [C in WithDependencies<D> as C['package']]: input<C['schema']>;
};

// A profile may pass through missing env values, but not omit required keys or packages.
type ProfileFields<T> = T extends Record<string, unknown> | readonly unknown[]
  ? { [K in keyof T]: ProfileFields<T[K]> | undefined }
  : T;

export type ConfigInput<D extends AnyConfigDefinition> = {
  [Name in keyof SchemaInputs<D>]: ProfileFields<SchemaInputs<D>[Name]>;
};

export type MergeConfigTypes<
  Required extends readonly AnyConfigDefinition[],
  Optional extends readonly AnyConfigDefinition[] = [],
> = ConfigInput<Required[number]> & Partial<ConfigInput<Optional[number]>>;

function withDependencies(contract: AnyConfigDefinition) {
  return [contract, ...Object.values(contract.dependencies)];
}

export function collectContracts(roots: readonly AnyConfigDefinition[]) {
  const contracts: Record<string, AnyConfigDefinition> = Object.create(null);
  for (const contract of roots.flatMap(withDependencies)) {
    const name = contract.package;
    if (contracts[name] && contracts[name] !== contract) {
      throw new ConfigError(`Package name '${name}' is used for two different config definitions`);
    }
    contracts[name] = contract;
  }
  return contracts;
}

export function defineConfig<
  Name extends string, Schema extends ZodObject, Deps extends readonly AnyConfigDefinition[],
  const Extra extends object = {},
>(args: { package: Name; schema: Schema; dependencies: Deps } & Extra):
  ConfigDefinition<Name, Schema, Contracts<Deps[number]>> & Omit<Extra, keyof AnyConfigDefinition> {
  const { promise: loaded, resolve: _resolve } = Promise.withResolvers<output<Schema>>();
  const definition = {
    ...args,
    dependencies: collectContracts(args.dependencies) as Contracts<Deps[number]>,
    isLoaded: false,
    loaded,
    _resolve,
    output: new Proxy({} as output<Schema>, {
      get(target, prop, receiver) {
        if (!definition.isLoaded) throw new ConfigError(`Configuration for "${args.package}" is not set yet`);
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
  return definition;
}

export function parseConfig(definition: AnyConfigDefinition, input: unknown) {
  let parsed;
  try {
    parsed = definition.schema.safeParse(input);
  } catch {
    throw new ConfigError(`Invalid configuration at ${definition.package}`);
  }
  if (!parsed.success) throw new ZodConfigError(definition.package, parsed.error);
  return parsed.data;
}

export function setConfig<D extends AnyConfigDefinition>(definition: D, inputData: SchemaInputs<NoInfer<D>>) {
  const pending = [];
  for (const contract of withDependencies(definition)) {
    const name = contract.package;
    if (!Object.hasOwn(inputData, name)) throw new ConfigError(`Expected config for package "${name}"`);
    const input = (inputData as Record<string, unknown>)[name];
    if (contract.isLoaded) {
      if (isDeepStrictEqual(contract._input, input)) continue;
      throw new ConfigError(`Conflicting configuration for package "${name}"`);
    }
    pending.push({ contract, input, output: parseConfig(contract, input) });
  }

  // Publish only after every contract has passed validation and consistency checks.
  for (const { contract, input, output } of pending) {
    contract._input = input;
    Object.assign(contract.output, output);
    contract.isLoaded = true;
    contract._resolve(contract.output);
  }
}

export function getConfig<D extends AnyConfigDefinition>(definition: D): Promise<D['output']> {
  return definition.loaded;
}
