import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { output, ZodObject } from "zod";
import { ConfigError, type ConfigDefinition, setConfig } from "./basic.js";
import { type Environment, initializeEnvironment } from "./env-vars.js";
import { applyOverrides } from "./overrides.js";

export type ProfileLoader = (profile: string) => Promise<object>;

const ProfileName: unique symbol = Symbol('monorepo-config:ProfileName');

export interface ProfileOptions {
  profileEnvVar: string;
  envFileDirectory?: string;
  env?: readonly Environment[];
  importProfile: ProfileLoader;
}

/** Build a lazy loader. The first call fixes its environment, including on failure. */
export function loadProfile({
  profileEnvVar, envFileDirectory, env = [], importProfile,
}: ProfileOptions): () => Promise<object> {
  async function initialize() {
    const shell = { ...process.env };
    const profile = shell[profileEnvVar];
    if (!profile || !/^[\w-][\w.-]*$/.test(profile)) {
      throw new ConfigError(`Expected a profile name in ${profileEnvVar}`);
    }

    const file = envFileDirectory === undefined
      ? {}
      : await readProfileEnv(join(envFileDirectory, `${profile}.env`), profileEnvVar);
    initializeEnvironment(env, { ...file, ...shell });

    const base = await importProfile(profile);
    const key = `${profileEnvVar}_OVERRIDES`;
    const data = applyOverrides(base, key, shell[key]);
    if (!Object.hasOwn(data, ProfileName)) Object.defineProperty(data, ProfileName, { value: profile });
    return data;
  }

  let pending: Promise<object> | undefined;
  return () => pending ??= initialize();
}

async function readProfileEnv(path: string, selector: string): Promise<NodeJS.ProcessEnv> {
  let source: string;
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new ConfigError(`Cannot read env file for ${selector}`);
  }
  return parseProfileEnv(source, selector);
}

// Node's parseEnv silently skips malformed assignments and accepts unclosed quotes.
// Check the boundaries of each assignment, then let Node decode the value.
function parseProfileEnv(source: string, selector: string) {
  const lines = source.split(/\r\n?|\n/);
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimStart();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(line);
    if (!match) throw new ConfigError(`Invalid env file for ${selector} at line ${i + 1}`);
    const key = match[1];
    let value = match[2];
    const quote = value[0];
    if (quote === '"' || quote === "'" || quote === '`') {
      while (!value.includes(quote, 1) && i + 1 < lines.length) value += '\n' + lines[++i];
      const end = value.indexOf(quote, 1);
      if (end < 0 || !/^\s*(?:#.*)?$/.test(value.slice(end + 1))) {
        throw new ConfigError(`Invalid environment variable ${key} in env file for ${selector}`);
      }
    }
    env[key] = parseEnv(`${key}=${value}`)[key];
  }
  return env;
}

export async function loadConfigProfile<
  PackageName extends string,
  ConfigSchema extends ZodObject,
  SubSchemas extends Record<string, ZodObject>,
>(
  config: ConfigDefinition<PackageName, ConfigSchema, SubSchemas> & { loader: () => Promise<object> },
  loader?: () => Promise<object>,
): Promise<output<ConfigSchema>>

export async function loadConfigProfile<
  PackageName extends string,
  ConfigSchema extends ZodObject,
  SubSchemas extends Record<string, ZodObject>,
>(
  config: ConfigDefinition<PackageName, ConfigSchema, SubSchemas>,
  loader: () => Promise<object>,
): Promise<output<ConfigSchema>>

export async function loadConfigProfile<
  PackageName extends string,
  ConfigSchema extends ZodObject,
  SubSchemas extends Record<string, ZodObject>,
>(
  config: ConfigDefinition<PackageName, ConfigSchema, SubSchemas> & { loader?: () => Promise<object> },
  loader?: () => Promise<object>,
): Promise<output<ConfigSchema>> {
  loader = loader ?? config.loader;
  if (loader === undefined) {
    throw new ConfigError(`Either give loader as an argument or set loader in the config metadata`);
  }
  
  const data = await loader();
  setConfig(config, data as any);

  if (!config.isLoaded) {
    const profileName = (data as any)[ProfileName];
    console.warn(`WARNING: Imported config (profile ${profileName}) for ${config.package} but config was still not marked as set`);
  }

  return config.output;
}

