# monorepo-config

JavaScript package to help with managing configs, primarily for monorepos. Requires Node.js 22.21+ and Zod 4 for validation.

We aim to keep the full runtime under **3 KB** bundled, minified and gzipped, excluding Zod. Run `pnpm size` to check.

## Basic usage

Always split your config in two parts: one which defines the format/types, and another that actually gets the config data.

First create a `config-def.ts` file:

```ts
import { defineConfig } from "monorepo-config";
import { z } from "zod";
import { otherConfigDef } from "some-dependency"; // optional

export const configDef = defineConfig({
  package: 'your-package',
  schema: z.object({
    foobar: z.string(),
  }),
  dependencies: [ otherConfigDef ]
});
```

In another file `config.ts` you can do:

```ts
import { getConfig } from "monorepo-config";
import { configDef } from "./config-def.ts";

export const config = await getConfig(configDef);
```

Actually setting the config happens in yet another place. Using `setConfig(configDef, { ... })` directly can be tricky because of await-deadlocks. You probably want to use "profiles", as discussed next.


## Profile-based usage

**Still being worked on!** TypeScript imports may lead to dependency cycles, which breaks some tools. Import types from `config-def.ts` in your profiles, not the `config.ts` that loads them.

This allows you to replace the mess of untyped, unchecked env vars across packages with something more manageable (inspired by [Django](https://docs.djangoproject.com/en/6.0/topics/settings/)). You can select a profile with a single environment variable and declare any secrets separately:

```ts
// env-vars.ts
import { defineEnvironment } from "monorepo-config/env-vars.js";
import { z } from "zod";

export const secrets = defineEnvironment({ API_KEY: z.string().min(1) });
```

```ts
// config.ts
import { loadConfigProfile, loadProfile } from "monorepo-config/profile.js";
import { configDef } from "./config-def.ts";
import { secrets } from "./env-vars.ts";

export const loader = loadProfile({
  profileEnvVar: "FOOBAR_CONFIG",
  envFileDirectory: import.meta.dirname,
  env: [secrets],
  importProfile: name => import(`./${name}.ts`).then(m => m.default),
});

export const FOOBAR_CONFIG = await loadConfigProfile(configDef, loader);
```

Read secrets in the profile, not in `env-vars.ts`. Missing values are `undefined`, so you only need secrets required by the packages you load. Supplied values must always pass their schemas.

Profiles are just TypeScript files like this:

```ts
// production.ts
import type { ConfigInput } from "monorepo-config";
import type { configDef } from "./config-def.ts";
import { secrets } from "./env-vars.ts";

export default {
  'your-package': { foobar: 'quuz' },
  'some-dependency': { apiKey: secrets.API_KEY, port: 8080 },
} satisfies ConfigInput<typeof configDef>;
```

Set `API_KEY` in the shell or in an untracked `production.env` beside `production.ts`. Node's `util.parseEnv()` handles file syntax, so malformed assignments may be skipped. Shell values take precedence. To change the port without editing the profile:

```sh
export FOOBAR_CONFIG=production
export FOOBAR_CONFIG_OVERRIDES='{"some-dependency":{"port":8081}}'
```

Overrides merge nested objects and replace arrays. Unknown package names are rejected. Zod decides what happens to unknown fields **after merging**: `z.object()` strips them, `z.strictObject()` rejects them and `z.looseObject()` preserves them. Use strict objects at each level where you want to catch typos.

You can split up the above as you wish. Each package can have its own loader. The idea is to use the same environment variable for all packages in your monorepo (this mirrors `DJANGO_SETTINGS_MODULE`). For a profile covering several independent configs, use `MergeConfigTypes<[typeof configDef, typeof otherConfigDef]>` from `monorepo-config`.


**Each config definition is initialized once.** Independent loaders can share a dependency. Its inputs must agree according to Node's `isDeepStrictEqual()`, before Zod defaults or transformations. Equal inputs reuse the existing output without parsing again. A conflict names the package and prevents publication of any new configuration in that call. Treat inputs as immutable after submission; the library retains each package's input by reference.

### Exporting a profile for another process

```ts
import { exportProfile } from "monorepo-config";

const exported = await exportProfile([apiConfigDef, workerConfigDef], loader);
const overrides = JSON.stringify(exported);
```

`exportProfile()` uses the supplied loader, including its overrides. It validates the requested contracts and their transitive dependencies without setting any package configuration. The result contains their **schema inputs**, so defaults and transformations run normally when the receiving process loads them.

In the receiving process, set `FOOBAR_CONFIG=@empty` and `FOOBAR_CONFIG_OVERRIDES` to the serialized object. Keep using `loadConfigProfile(configDef, loader)` as usual. The `@empty` profile requires a JSON object in `_OVERRIDES` and skips the environment file, environment declarations, and profile import. You can also supply that object directly without exporting a profile first. Without a base profile to check package names against, `@empty` ignores unused package sections. Loaded sections follow the same Zod rules as ordinary profiles.

Only the selected **inputs** must be JSON-compatible. Ordinary profiles and runtime outputs can use richer types. For example, `z.array(z.string()).transform(items => new Set(items))` transfers an array and produces a `Set` in each process. No codec is needed.

Export omits `undefined` object properties before validation. It rejects `undefined` array elements and non-JSON inputs such as `Date`, `Map` or `BigInt`. Use deterministic transforms without side effects: validation runs them during export as well as loading. If a transform distinguishes missing from explicitly `undefined`, its result may differ across processes. The export includes raw inputs, even fields Zod strips. It can contain secrets: pass it securely and don't log it.

### Migrating from 0.5

- Replace `typeof configDef.input` with `ConfigInput<typeof configDef>` imported from `monorepo-config`. There is no runtime `.input` map.
- Pass the loader explicitly: `loadConfigProfile(configDef, loader)`. Remove `forceOverride` from `setConfig()` calls; conflicting inputs now fail.
- Use `z.strictObject()` where override typos should fail. Check `.env` files for malformed assignments before switching to native parsing.


## Which to use?

You can mix both in your monorepo! Packages representing reusable libraries probably want to stick with the basic usage and let other packages define their config. Packages that represent apps probably want to define their own config using profiles.


## Common errors

### Package name '...' is used for two different config definitions

Your package manager may have included two different copies of the same code. Run `pnpm dedupe`, or manually inspect your lockfile to verify this. If not, add `console.trace()` calls to the `defineConfig` function to figure out exactly where the configs are defined.


## TODO

- [ ] Vite plugin
