import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { type AnyConfigDefinition, type SchemaInputs, setConfig } from "./basic.js";
import { type Environment, initializeEnvironment } from "./env-vars.js";
import { ProfileLoadError } from "./errors.js";
import { applyOverrides, parseOverrides } from "./overrides.js";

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
    if (profile === '@empty') return parseOverrides(key, shell[key]);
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

async function readProfileEnv(path: string, selector: string) {
  try {
    return parseEnv(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new ProfileLoadError(`Cannot read env file for ${selector}`);
  }
}

export async function loadConfigProfile<D extends AnyConfigDefinition>(
  config: D, loader: () => Promise<object>,
): Promise<D['output']> {
  if (typeof loader !== 'function') throw new ProfileLoadError(`Expected a loader for "${config.package}"`);
  setConfig(config, await loader() as SchemaInputs<D>);
  return config.output;
}
