import type { ZodError } from "zod";

export class ConfigError extends Error {}

/** An error from profile loading with a message safe to report during export. */
export class ProfileLoadError extends ConfigError {
  constructor(message: string, readonly publicMessage = message) {
    super(message);
  }
}

export class ZodConfigError extends ConfigError {
  constructor(public packageName: string, error: ZodError) {
    // Custom Zod messages can contain secrets. Report paths, not messages or inputs.
    const paths = error.issues.flatMap(issue => {
      const path = [packageName, ...issue.path.map(String)].join('.');
      return issue.code === 'unrecognized_keys' ? issue.keys.map(key => `${path}.${key}`) : [path];
    });
    super(`Invalid configuration at ${paths.join(', ')}`);
  }
}
