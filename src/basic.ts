import type { ZodObject, input, output } from "zod";
import { ConfigError, ZodConfigError } from "./errors.js";
import { checkOverrideKeys, overridesFor, sameEmptySection } from "./overrides.js";

export { ConfigError, ZodConfigError };

export type ConfigDefinition<
  PackageName extends string,
  ConfigSchema extends ZodObject,
  SubSchemas extends Record<string, ZodObject>,
> = {
  package: PackageName,
  schema: ConfigSchema,
  dependencies: {[packageName in keyof SubSchemas & string]: ConfigDefinition<packageName, SubSchemas[packageName], any>},
  // will be set later
  input: ProfileInput<ConfigInput<PackageName, ConfigSchema, SubSchemas>>,
  output: output<ConfigSchema>,  // wrapped in proxy
  // status:
  isLoaded: boolean,
  loaded: Promise<void>,
  _resolve: (value: void) => void,
  _reject: (error: Error) => void,
}

export type AnyConfigDefinition = ConfigDefinition<string, ZodObject, any>;

// Dependencies are already flattened when their contracts are defined.
function withDependencies(contract: AnyConfigDefinition): AnyConfigDefinition[] {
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

function wrapInProxy<T extends object>(data: T, definition: { isLoaded: boolean }) {
  return new Proxy(data, {
    get(target, prop, receiver) {
      if (!definition.isLoaded) {
        throw new Error("Tried to access config but it is not set yet. Did you forget to set or load the config?");
      }
      return Reflect.get(target, prop, receiver);
    }
  }) as T;
}

type UnionToIntersection<U> = (U extends any ? (k: U) => void : never) extends (k: infer I) => void ? I : never;

type SchemaOf<Definition> = Definition extends { schema: infer Schema extends ZodObject }
  ? Schema
  : never;

type DependencyDefinitions<Definitions extends readonly AnyConfigDefinition[]> =
  UnionToIntersection<Definitions[number]['dependencies']>;

type ToSubDefinitionObject<Definitions extends readonly AnyConfigDefinition[]> = {
  [Definition in Definitions[number] as Definition['package']]: SchemaOf<Definition>;
} & {
  // Include transitive dependencies as well as direct ones.
  [Package in keyof DependencyDefinitions<Definitions>]: SchemaOf<DependencyDefinitions<Definitions>[Package]>;
};

type ResultConfigDefinition<
  PackageName extends string,
  ConfigSchema extends ZodObject,
  SubDefinitionArray extends AnyConfigDefinition[]
> = ConfigDefinition<PackageName, ConfigSchema, ToSubDefinitionObject<SubDefinitionArray>>;

export function defineConfig<
  PackageName extends string,
  ConfigSchema extends ZodObject,
  SubDefinitionArray extends AnyConfigDefinition[],
  const Extra extends object = {}
>(args: {
  package: PackageName,
  schema: ConfigSchema,
  dependencies: SubDefinitionArray,
} & Extra): ResultConfigDefinition<PackageName, ConfigSchema, SubDefinitionArray> & Omit<Extra, keyof AnyConfigDefinition> {

  const { promise: loaded, resolve: _resolve, reject: _reject } = Promise.withResolvers<void>();
  const dependencies = collectContracts(args.dependencies);

  type Definition = ResultConfigDefinition<PackageName, ConfigSchema, SubDefinitionArray>;
  const definition = {
    ...args,
    dependencies: dependencies as Definition['dependencies'],
    input: {} as Definition['input'],
    output: {} as Definition['output'],
    isLoaded: false,
    loaded,
    _resolve,
    _reject,
  };
  
  definition.output = wrapInProxy(definition.output, definition);

  return definition;
}


type ConfigInput<
  PackageName extends string,
  ConfigSchema extends ZodObject,
  SubSchemas extends Record<string, ZodObject>,
> = (
  Record<PackageName, input<ConfigSchema>>
  & { [subPackageName in keyof SubSchemas]: input<SubSchemas[subPackageName]> }
);

// A profile can pass through missing env values without omitting required keys or packages.
// Direct setConfig calls still use the schema's strict input type.
type ProfileFields<T> = T extends Record<string, unknown> | readonly unknown[]
  ? { [K in keyof T]: ProfileFields<T[K]> | undefined }
  : T;

type ProfileInput<Sections> = { [P in keyof Sections]: ProfileFields<Sections[P]> };

// Each contract's input already includes its transitive dependencies.
type CombinedInputs<Defs extends AnyConfigDefinition[]> = UnionToIntersection<Defs[number]['input']>;

export type MergeConfigTypes<
  ConfigDefs extends AnyConfigDefinition[],
  OptionalConfigDefs extends AnyConfigDefinition[] = [],
> = CombinedInputs<ConfigDefs> & Partial<CombinedInputs<OptionalConfigDefs>>;

export type ConfigInputsOf<Defs extends readonly AnyConfigDefinition[]> = {
  [Name in keyof ToSubDefinitionObject<Defs>]: input<ToSubDefinitionObject<Defs>[Name]>;
};

export function parseConfig(definition: AnyConfigDefinition, input: unknown, patch?: Record<string, unknown>) {
  let parsed;
  try {
    parsed = definition.schema.safeParse(input);
  } catch (error) {
    if (!patch) throw error;
    throw new ConfigError(`Invalid configuration at ${definition.package}`);
  }
  if (!parsed.success) throw new ZodConfigError(definition.package, parsed.error);
  if (patch && Object.hasOwn(patch, definition.package)) {
    checkOverrideKeys(patch[definition.package], definition.package, input, parsed.data, definition.schema);
  }

  return parsed.data;
}

export function setConfig<
  PackageName extends string,
  ConfigSchema extends ZodObject,
  SubSchemas extends Record<string, ZodObject>,
>(
  definition: ConfigDefinition<PackageName, ConfigSchema, SubSchemas>,
  inputData: ConfigInput<PackageName, ConfigSchema, SubSchemas>,
  opts?: { forceOverride: boolean }
) {
  const patch = overridesFor(inputData);
  const pending = [];
  const sections: Record<string, unknown> = Object.create(null);
  for (const contract of withDependencies(definition)) {
    const name = contract.package;
    if (!Object.hasOwn(inputData, name)) throw new ConfigError(`Expected config for package "${name}"`);
    const input = inputData[name];
    if (contract.isLoaded) {
      const previous = contract.input[name];
      if (previous === input || sameEmptySection(previous, input)) {
        sections[name] = previous;
        continue;
      }
      if (!opts?.forceOverride) throw new ConfigError(`Can't override config "${name}" as it is already set`);
    }
    sections[name] = input;
    pending.push({ contract, output: parseConfig(contract, input, patch) });
  }

  // Publish only after every contract has passed validation.
  for (const { contract, output } of pending) {
    if (contract.isLoaded) console.warn(`WARNING: Overriding config for "${contract.package}"!`);
    // Match typeof contract.input without exposing unrelated packages' secrets.
    contract.input = { [contract.package]: sections[contract.package] };
    for (const name of Object.keys(contract.dependencies)) contract.input[name] = sections[name];
    Object.assign(contract.output, output);
    if (!contract.isLoaded) {
      contract.isLoaded = true;
      contract._resolve();
    }
  }
}

export async function getConfig<
  PackageName extends string,
  ConfigSchema extends ZodObject,
  SubSchemas extends Record<string, ZodObject>,
>(
  definition: ConfigDefinition<PackageName, ConfigSchema, SubSchemas>,
): Promise<output<ConfigSchema>> {
  await definition.loaded;
  return definition.output;
}
