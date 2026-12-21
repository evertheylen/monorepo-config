/// <reference types="node" />
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { inspect } from 'node:util';
import { z } from 'zod';
import { defineConfig, getConfig, type MergeConfigTypes } from 'monorepo-config';
import { defineEnvironment } from 'monorepo-config/env-vars.js';
import { loadConfigProfile, loadProfile } from 'monorepo-config/profile.js';
import { secrets } from './profiles/env-vars.ts';

const original = process.env;
const dir = mkdtempSync(join(tmpdir(), 'profiles-'));
after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => { process.env = { TEST_CONFIG: 'local' }; });
afterEach(() => { process.env = original; });
const options = { profileEnvVar: 'TEST_CONFIG' };
const withEnvFile = { ...options, envFileDirectory: dir };

function safeError(path: RegExp) {
  return (error: Error) => {
    assert.match(error.message, path);
    assert.doesNotMatch(inspect(error), /sensitive-value/);
    return true;
  };
}

test('loads proxy.env before a static base import; shell values win, even when empty', async () => {
  let imports = 0;
  const loader = loadProfile({
    ...options,
    envFileDirectory: join(import.meta.dirname, 'profiles'),
    env: [secrets],
    importProfile: async profile => {
      imports++;
      return (await import(`./profiles/${profile}.ts`)).default;
    },
  });
  assert.equal(secrets.API_KEY, undefined);
  assert.deepEqual(Object.keys(secrets), []);
  Object.assign(process.env, {
    TEST_CONFIG: 'proxy', API_KEY: 'shell', PASSWORD: '',
    TEST_CONFIG_OVERRIDES: '{"api":{"port":8082}}',
  });
  const first = loader();
  process.env.TEST_CONFIG = 'base';
  process.env.API_KEY = 'too late';
  delete process.env.TEST_CONFIG_OVERRIDES;
  assert.strictEqual(first, loader());
  const [a, b] = await Promise.all([first, loader()]);
  assert.strictEqual(a, b);
  assert.equal(imports, 1);
  assert.deepEqual(a, {
    api: { key: 'shell', password: '', privateKey: 'line 1\nline 2 # text', port: 8082 },
    logger: { pretty: true },
  });
  assert.equal((await import('./profiles/proxy.ts')).default.api.port, 8081);
  assert.equal(process.env.PRIVATE_KEY, undefined);
  assert.equal('PASSWORD' in secrets, true);
  assert.equal('UNUSED' in secrets, false);
  assert.equal(secrets.UNUSED, undefined);
});

test('a shared profile only requires secrets for the packages being loaded', async () => {
  const env = defineEnvironment({
    API_KEY: z.string().trim(),
    WORKER_KEY: z.string().default('not used'),
  });
  const api = defineConfig({
    package: 'api', dependencies: [],
    schema: z.object({ key: z.string() }),
  });
  const worker = defineConfig({
    package: 'worker', dependencies: [],
    schema: z.object({ auth: z.object({ key: z.string() }) }),
  });
  process.env.API_KEY = '  supplied  ';
  const loader = loadProfile({
    ...options,
    env: [env],
    importProfile: async () => ({
      api: { key: env.API_KEY },
      worker: { auth: { key: env.WORKER_KEY } },
    } satisfies MergeConfigTypes<[typeof api, typeof worker]>),
  });

  assert.equal((await loadConfigProfile(api, loader)).key, 'supplied');
  assert.equal(worker.isLoaded, false);
  assert.equal(env.WORKER_KEY, undefined);
  assert.deepEqual({ ...env }, { API_KEY: 'supplied' });
  assert.equal(JSON.stringify(env), '{"API_KEY":"supplied"}');
  assert.ok(Object.isFrozen(env));
  await assert.rejects(loadConfigProfile(worker, loader), /worker\.auth\.key/);
});

test('overrides and contract defaults can supply missing profile values', async () => {
  const env = defineEnvironment({ KEY: z.string(), PORT: z.coerce.number() });
  const app = defineConfig({
    package: 'app', dependencies: [],
    schema: z.object({ key: z.string(), port: z.number().default(8080) }),
  });
  process.env.TEST_CONFIG_OVERRIDES = '{"app":{"key":"overridden"}}';
  const loader = loadProfile({
    ...options,
    env: [env],
    importProfile: async () => ({ app: { key: env.KEY, port: env.PORT } } satisfies typeof app.input),
  });
  assert.deepEqual(await loadConfigProfile(app, loader), { key: 'overridden', port: 8080 });
});

test('.env supplies typed inputs but cannot select a profile or set overrides', async () => {
  writeFileSync(join(dir, 'file.env'), 'TEST_CONFIG=other\nTEST_CONFIG_OVERRIDES={"app":{"n":4}}\nN=3');
  process.env.TEST_CONFIG = 'file';
  const env = defineEnvironment({ N: z.coerce.number() });
  const loader = loadProfile({
    ...withEnvFile,
    env: [env],
    importProfile: async name => ({ app: { name, n: env.N } }),
  });
  assert.deepEqual(await loader(), { app: { name: 'file', n: 3 } });
  assert.equal(process.env.N, undefined);
});

test('a missing .env file is optional', async () => {
  const loader = loadProfile({ ...withEnvFile, importProfile: async () => ({}) });
  assert.deepEqual(await loader(), {});
});

test('an invalid .env input fails before import, without publishing other declarations', async () => {
  process.env.TEST_CONFIG = 'invalid';
  writeFileSync(join(dir, 'invalid.env'), 'VALID=ok\nSECRET=sensitive-value');
  const first = defineEnvironment({ VALID: z.string() });
  const second = defineEnvironment({ SECRET: z.string().refine(() => false, 'sensitive-value') });
  const loader = loadProfile({
    ...withEnvFile,
    env: [first, second],
    importProfile: async () => assert.fail('unexpected import'),
  });
  const failed = loader();
  await assert.rejects(failed, safeError(/SECRET/));
  assert.strictEqual(loader(), failed);
  assert.equal(first.VALID, undefined);
  assert.equal('VALID' in first, false);
});

test('an invalid shell value cannot fall back to a valid .env value', async () => {
  process.env.TEST_CONFIG = 'shadowed';
  process.env.PASSWORD = '';
  writeFileSync(join(dir, 'shadowed.env'), 'PASSWORD=from-file');
  const loader = loadProfile({
    ...withEnvFile,
    env: [defineEnvironment({ PASSWORD: z.string().min(1) })],
    importProfile: async () => assert.fail('unexpected import'),
  });
  await assert.rejects(loader(), /PASSWORD/);
});

test('reject missing or unsafe selectors, malformed .env files, and non-ENOENT read errors', async () => {
  writeFileSync(join(dir, 'bad.env'), 'sensitive-value');
  writeFileSync(join(dir, 'unclosed.env'), 'SECRET="sensitive-value');
  mkdirSync(join(dir, 'directory.env'));
  for (const name of [undefined, '', '../sensitive-value', 'bad', 'unclosed', 'directory']) {
    if (name === undefined) delete process.env.TEST_CONFIG;
    else process.env.TEST_CONFIG = name;
    const loader = loadProfile({ ...withEnvFile, importProfile: async () => assert.fail('unexpected import') });
    await assert.rejects(loader(), safeError(/TEST_CONFIG/));
  }
});

function contracts() {
  const logger = defineConfig({
    package: '@org/logger', dependencies: [],
    schema: z.object({ level: z.string(), pretty: z.boolean().optional() }),
  });
  const app = defineConfig({
    package: 'app', dependencies: [logger],
    schema: z.object({
      server: z.object({ host: z.string(), port: z.number(), tls: z.boolean().optional() }).optional(),
      targets: z.array(z.object({ id: z.number() })),
      title: z.string().nullable(),
    }),
  });
  return { app, logger };
}

const base = Object.freeze({
  app: { server: { host: 'local', port: 80 }, targets: [{ id: 1 }, { id: 2 }], title: 'test' },
  '@org/logger': { level: 'debug' },
});

test('package-local loaders reuse shared sections and validate after an immutable merge', async () => {
  const { app, logger } = contracts();
  process.env.TEST_CONFIG_OVERRIDES = JSON.stringify({
    app: { server: { port: 8080, tls: true }, targets: [{ id: 3 }], title: null },
    '@org/logger': { pretty: false },
  });
  const local = loadProfile({ ...options, importProfile: async () => base });
  const proxy = loadProfile({ ...options, importProfile: async () => ({ ...base }) });
  const [a, b, logs] = await Promise.all([
    loadConfigProfile(app, local), loadConfigProfile(app, local), loadConfigProfile(logger, proxy),
  ]);
  assert.strictEqual(a, b);
  assert.strictEqual(logs, await getConfig(logger));
  assert.strictEqual(app.input['@org/logger'], logger.input['@org/logger']);
  assert.equal('app' in logger.input, false);
  assert.deepEqual(logs, { level: 'debug', pretty: false });
  assert.deepEqual(a, { server: { host: 'local', port: 8080, tls: true }, targets: [{ id: 3 }], title: null });
  assert.equal(base.app.server.port, 80);
});

test('shared declarations validate once and reject inconsistent inputs from another loader', async () => {
  let parses = 0;
  const env = defineEnvironment({
    KEY: z.string().transform(value => { parses++; return value.length; }),
    EXTRA: z.string(),
  });
  const load = () => loadProfile({ ...options, env: [env], importProfile: async () => base })();
  process.env.KEY = 'first';
  const [a, b] = await Promise.all([load(), load()]);
  assert.strictEqual(a, b);
  assert.equal(parses, 1);
  process.env.EXTRA = 'sensitive-value';
  await assert.rejects(load(), safeError(/EXTRA/));
  delete process.env.EXTRA;
  process.env.KEY = 'sensitive-value';
  await assert.rejects(load(), safeError(/KEY/));
  assert.equal(env.KEY, 5);
});

test('validate override keys against inputs even when the schema transforms the object', async () => {
  const app = defineConfig({
    package: 'app', dependencies: [],
    schema: z.object({ server: z.object({ port: z.number() }).transform(server => server.port) }),
  });
  process.env.TEST_CONFIG_OVERRIDES = '{"app":{"server":{"port":8083}}}';
  const loader = loadProfile({ ...options, importProfile: async () => base });
  assert.equal((await loadConfigProfile(app, loader)).server, 8083);
});

test('only contracts being loaded are checked, without exposing custom validation messages', async () => {
  const { logger } = contracts();
  const app = defineConfig({
    package: 'app', dependencies: [logger],
    schema: z.object({ title: z.string().refine(() => false, 'sensitive-value') }),
  });
  process.env.TEST_CONFIG_OVERRIDES = '{"app":{"title":"sensitive-value"}}';
  const loader = loadProfile({ ...options, importProfile: async () => base });
  assert.equal((await loadConfigProfile(logger, loader)).level, 'debug');
  await assert.rejects(loadConfigProfile(app, loader), safeError(/app\.title/));
});

test('invalid patches cannot silently lose fields or partially publish a dependency graph', async () => {
  const { app, logger } = contracts();
  const cases: [string, RegExp][] = [
    ['', /TEST_CONFIG_OVERRIDES/], ['null', /TEST_CONFIG_OVERRIDES/], ['[]', /TEST_CONFIG_OVERRIDES/],
    ['{"bad":"sensitive-value"', /TEST_CONFIG_OVERRIDES/],
    ['{"unknown":{}}', /unknown/],
    ['{"app":{"__proto__":{"key":true}}}', /TEST_CONFIG_OVERRIDES/],
    ['{"app":{"server":{"prot":"sensitive-value"}}}', /app\.server\.prot/],
    ['{"app":{"server":{"port":"sensitive-value"}}}', /app\.server\.port/],
    ['{"app":{"targets":[{"id":1,"typo":true}]}}', /app\.targets\.0\.typo/],
    ['{"@org/logger":{"prety":false}}', /@org\/logger\.prety/],
  ];
  for (const [raw, path] of cases) {
    process.env.TEST_CONFIG_OVERRIDES = raw;
    const loader = loadProfile({ ...options, importProfile: async () => base });
    await assert.rejects(loadConfigProfile(app, loader), safeError(path));
    assert.equal(app.isLoaded, false);
    assert.equal(logger.isLoaded, false);
  }
});
