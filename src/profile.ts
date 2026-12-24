import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { output, ZodObject } from "zod";
import { ConfigError, type ConfigDefinition, setConfig } from "./basic.js";
import { type Environment, initializeEnvironment } from "./env-vars.js";
import { ProfileLoadError } from "./errors.js";
import { applyOverrides, loadOverridesOnly } from "./overrides.js";

export { exportProfile } from "./profile-export.js";

export type ProfileLoader = (profile: string) => Promise<object>;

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
    const key = `${profileEnvVar}_OVERRIDES`;
    if (profile === '@empty') return loadOverridesOnly(key, shell[key]);
    if (!profile || !/^[\w-][\w.-]*$/.test(profile)) {
      throw new ProfileLoadError(`Expected a profile name in ${profileEnvVar}`);
    }

    const file = envFileDirectory === undefined
      ? {}
      : await readProfileEnv(join(envFileDirectory, `${profile}.env`), profileEnvVar);
    initializeEnvironment(env, { ...file, ...shell });
    return applyOverrides(await importProfile(profile), key, shell[key]);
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
    throw new ProfileLoadError(`Cannot read env file for ${selector}`);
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
    if (!match) throw new ProfileLoadError(`Invalid env file for ${selector} at line ${i + 1}`);
    const key = match[1];
    let value = match[2];
    const quote = value[0];
    if (quote === '"' || quote === "'" || quote === '`') {
      while (!value.includes(quote, 1) && i + 1 < lines.length) value += '\n' + lines[++i];
      const end = value.indexOf(quote, 1);
      if (end < 0 || !/^\s*(?:#.*)?$/.test(value.slice(end + 1))) {
        throw new ProfileLoadError(
          `Invalid environment variable ${key} in env file for ${selector}`,
          `Invalid env file for ${selector}`,
        );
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
  loader ??= config.loader;
  if (loader === undefined) {
    throw new ConfigError(`Either give loader as an argument or set loader in the config metadata`);
  }

  const data = await loader();
  setConfig(config, data as any);
  return config.output;
}

