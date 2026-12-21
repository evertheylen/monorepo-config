import type { ZodObject, input, output } from "zod";
import { ConfigError, ZodConfigError } from "./errors.js";
import { checkOverrideKeys, overridesFor } from "./overrides.js";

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
  input: ConfigInput<PackageName, ConfigSchema, SubSchemas>,
  output: output<ConfigSchema>,  // wrapped in proxy
  // status:
  isLoaded: boolean,
  loaded: Promise<void>,
  _resolve: (value: void) => void,
  _reject: (error: Error) => void,
}

export type AnyConfigDefinition = ConfigDefinition<string, ZodObject, any>;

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

type DependencyDefinitions<Definitions extends AnyConfigDefinition[]> =
  UnionToIntersection<Definitions[number]['dependencies']>;

type ToSubDefinitionObject<Definitions extends AnyConfigDefinition[]> = {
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
  const subDefinitionRegistry: Record<string, AnyConfigDefinition> = Object.create(null);

  const registerConfig = (definition: AnyConfigDefinition) => {
    const subPkg = definition.package;
    const prevRegisteredDefinition = subDefinitionRegistry[subPkg];
    if (prevRegisteredDefinition === undefined) {
      subDefinitionRegistry[subPkg] = definition;
    } else if (prevRegisteredDefinition !== definition) {
      throw new ConfigError(`Package name '${subPkg}' is used for two different config definitions`);
    }
  }

  for (const subConfig of args.dependencies) {
    registerConfig(subConfig);
    for (const subSubDefinition of Object.values(subConfig.dependencies)) {
      registerConfig(subSubDefinition);
    }
  }

  const definition = {
    ...args,
    package: args.package,
    schema: args.schema,
    dependencies: subDefinitionRegistry as any,
    // will be set later
    input: {} as any,
    output: {} as any,
    // promise-related:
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

// helper type for unified profiles
export type MergeConfigTypes<ConfigDefs extends AnyConfigDefinition[], OptionalConfigDefs extends AnyConfigDefinition[] = []> = (
  { [key in keyof ToSubDefinitionObject<ConfigDefs>]: input<ToSubDefinitionObject<ConfigDefs>[key]> }
  & { [key in keyof ToSubDefinitionObject<OptionalConfigDefs>]?: input<ToSubDefinitionObject<OptionalConfigDefs>[key]> }
);

function parseConfig(definition: AnyConfigDefinition, input: unknown, patch?: Record<string, unknown>) {
  let parsed;
  try {
    parsed = definition.schema.safeParse(input);
  } catch (error) {
    if (!patch) throw error;
    throw new ConfigError(`Invalid configuration at ${definition.package}`);
  }
  if (!parsed.success) throw new ZodConfigError(definition.package, parsed.error);
  if (patch && Object.hasOwn(patch, definition.package)) {
    checkOverrideKeys(patch[definition.package], definition.package, parsed.data, definition.schema);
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
  const contracts: AnyConfigDefinition[] = [definition, ...Object.values(definition.dependencies)];
  const pending = [];
  for (const contract of contracts) {
    const name = contract.package;
    if (!Object.hasOwn(inputData, name)) throw new ConfigError(`Expected config for package "${name}"`);
    const input = inputData[name];
    if (contract.isLoaded && contract.input[name] === input) continue;
    if (contract.isLoaded && !opts?.forceOverride) {
      throw new ConfigError(`Can't override config "${name}" as it is already set`);
    }
    pending.push({ contract, input, output: parseConfig(contract, input, patch) });
  }

  // Publish only after every contract has passed validation.
  for (const { contract, input, output } of pending) {
    if (contract.isLoaded) console.warn(`WARNING: Overriding config for "${contract.package}"!`);
    // Match typeof contract.input without exposing unrelated packages' secrets.
    contract.input = { [contract.package]: input };
    for (const name of Object.keys(contract.dependencies)) contract.input[name] = inputData[name];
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
