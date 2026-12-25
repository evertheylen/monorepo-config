/// <reference types="node" />
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { inspect } from 'node:util';
import { z } from 'zod';
import { defineConfig, exportProfile, getConfig, setConfig, type ConfigInput, type MergeConfigTypes } from 'monorepo-config';
import { defineEnvironment } from 'monorepo-config/env-vars.js';
import { loadConfigProfile, loadProfile } from 'monorepo-config/profile.js';
import { secrets } from './profiles/env-vars.ts';
import { api, client, logger as transferLogger, worker } from './profiles/transfer.ts';

const original = process.env;
const dir = mkdtempSync(join(tmpdir(), 'profiles-'));
after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => { process.env = { TEST_CONFIG: 'local' }; });
afterEach(() => { process.env = original; });
const options = { profileEnvVar: 'TEST_CONFIG' };
const withEnvFile = { ...options, envFileDirectory: dir };

function emptyLoader() {
  return loadProfile({ ...options, importProfile: async () => assert.fail('unexpected import') });
}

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
    importProfile: async () => ({ app: { key: env.KEY, port: env.PORT } } satisfies ConfigInput<typeof app>),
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

test('uses native .env parsing, including skipping malformed assignments', async () => {
  writeFileSync(join(dir, 'native.env'), 'not-an-assignment\nKEY=ok');
  process.env.TEST_CONFIG = 'native';
  const env = defineEnvironment({ KEY: z.string() });
  const loader = loadProfile({ ...withEnvFile, env: [env], importProfile: async () => ({ key: env.KEY }) });
  assert.deepEqual(await loader(), { key: 'ok' });
});

test('reject missing or unsafe selectors and non-ENOENT read errors', async () => {
  mkdirSync(join(dir, 'directory.env'));
  for (const name of [undefined, '', '../sensitive-value', 'directory']) {
    if (name === undefined) delete process.env.TEST_CONFIG;
    else process.env.TEST_CONFIG = name;
    const loader = loadProfile({ ...withEnvFile, importProfile: async () => assert.fail('unexpected import') });
    await assert.rejects(loader(), safeError(/TEST_CONFIG/));
  }
});

test('@empty requires overrides and skips env files, declarations, and imports', async () => {
  mkdirSync(join(dir, '@empty.env'));
  const env = defineEnvironment({ KEY: z.string().min(1) });
  Object.assign(process.env, { TEST_CONFIG: '@empty', KEY: '' });
  const load = () => loadProfile({
    ...withEnvFile, env: [env], importProfile: async () => assert.fail('unexpected import'),
  });
  for (const raw of [undefined, '', 'null', '[]', '{"sensitive-value"', '{"app":{"constructor":{}}}']) {
    if (raw === undefined) delete process.env.TEST_CONFIG_OVERRIDES;
    else process.env.TEST_CONFIG_OVERRIDES = raw;
    const loader = load();
    const failed = loader();
    await assert.rejects(failed, safeError(/TEST_CONFIG_OVERRIDES/));
    assert.strictEqual(loader(), failed);
  }
  process.env.TEST_CONFIG_OVERRIDES = '{"app":{"port":8080}}';
  const loader = load();
  const pending = loader();
  assert.deepEqual(await load()(), await pending);
  process.env.TEST_CONFIG_OVERRIDES = '{}';
  assert.strictEqual(loader(), pending);
  const app = defineConfig({
    package: 'app', dependencies: [],
    schema: z.object({ port: z.number(), enabled: z.boolean().default(true) }),
  });
  assert.deepEqual(await loadConfigProfile(app, loader), { port: 8080, enabled: true });
  assert.equal(Object.isFrozen(env), false);
  assert.deepEqual(await load()(), {});
});

test('@empty reuses equivalent loaded sections without retaining a global profile', async () => {
  const { app, logger } = contracts();
  process.env.TEST_CONFIG = '@empty';
  process.env.TEST_CONFIG_OVERRIDES = JSON.stringify(base);
  const logs = await loadConfigProfile(logger, emptyLoader());

  process.env.TEST_CONFIG_OVERRIDES = '{"unrelated":{}}';
  await emptyLoader()();
  process.env.TEST_CONFIG_OVERRIDES = JSON.stringify(base);
  await loadConfigProfile(app, emptyLoader());
  assert.strictEqual(await getConfig(logger), logs);

  process.env.TEST_CONFIG_OVERRIDES = '{"@org/logger":{"level":"info"}}';
  await assert.rejects(loadConfigProfile(logger, emptyLoader()), /Conflicting configuration.*@org\/logger/);
});

test('@empty respects strict schemas and requires every dependency', async () => {
  const { app, logger } = contracts();
  process.env.TEST_CONFIG = '@empty';
  for (const [raw, path] of [
    ['{"app":{"targets":[],"title":null}}', /Expected config for package "@org\/logger"/],
    ['{"app":{"targets":[{"id":1,"typo":"sensitive-value"}],"title":null}}', /app\.targets\.0\.typo/],
  ] as const) {
    process.env.TEST_CONFIG_OVERRIDES = raw;
    await assert.rejects(loadConfigProfile(app, emptyLoader()), safeError(path));
    assert.equal(app.isLoaded, false);
    assert.equal(logger.isLoaded, false);
  }
});

function contracts() {
  const logger = defineConfig({
    package: '@org/logger', dependencies: [],
    schema: z.strictObject({ level: z.string(), pretty: z.boolean().optional() }),
  });
  const app = defineConfig({
    package: 'app', dependencies: [logger],
    schema: z.object({
      server: z.strictObject({ host: z.string(), port: z.number(), tls: z.boolean().optional() }).optional(),
      targets: z.array(z.strictObject({ id: z.number() })),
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
  assert.deepEqual(logs, { level: 'debug', pretty: false });
  assert.deepEqual(a, { server: { host: 'local', port: 8080, tls: true }, targets: [{ id: 3 }], title: null });
  assert.equal(base.app.server.port, 80);
});

test('equal inputs reuse the proxy across loaders; a conflicting dependency prevents publication', async () => {
  let parses = 0;
  const shared = defineConfig({
    package: 'shared', dependencies: [],
    schema: z.object({ roles: z.array(z.string()).transform(roles => { parses++; return new Set(roles); }) }),
  });
  const app = defineConfig({ package: 'app', dependencies: [shared], schema: z.object({}) });
  const ref = shared.output;
  const pending = getConfig(shared);
  assert.throws(() => ref.roles, /not set yet/);
  setConfig(shared, { shared: { roles: ['read'] } });
  assert.strictEqual(await pending, ref);
  assert.deepEqual(ref.roles, new Set(['read']));
  await assert.rejects(loadConfigProfile(app, async () => ({ app: {}, shared: { roles: ['sensitive-value'] } })),
    safeError(/Conflicting configuration.*shared/));
  assert.equal(app.isLoaded, false);
  await loadConfigProfile(app, async () => ({ app: {}, shared: { roles: ['read'] } }));
  assert.strictEqual(await getConfig(shared), ref);
  assert.equal(parses, 1);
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
  assert.deepEqual(a, b);
  assert.equal(parses, 1);
  process.env.EXTRA = 'sensitive-value';
  await assert.rejects(load(), safeError(/EXTRA/));
  delete process.env.EXTRA;
  process.env.KEY = 'sensitive-value';
  await assert.rejects(load(), safeError(/KEY/));
  assert.equal(env.KEY, 5);
});

test('applies overrides before object transformations', async () => {
  const app = defineConfig({
    package: 'app', dependencies: [],
    schema: z.object({ server: z.object({ port: z.number() }).transform(server => server.port) }),
  });
  process.env.TEST_CONFIG_OVERRIDES = '{"app":{"server":{"port":8083}}}';
  const loader = loadProfile({ ...options, importProfile: async () => base });
  assert.equal((await loadConfigProfile(app, loader)).server, 8083);
});

test('Zod strips unknown fields in the winning union branch without rerunning transforms', async () => {
  let transforms = 0;
  const app = defineConfig({
    package: 'app', dependencies: [],
    schema: z.object({ endpoint: z.union([
      z.object({ host: z.string(), port: z.number() }).transform(({ port }) => { transforms++; return port; }),
      z.object({ host: z.string(), port: z.number(), mode: z.literal('auto') }),
    ]) }),
  });
  const load = () => loadProfile({
    ...options, importProfile: async () => ({ app: { endpoint: { host: 'local', port: 80 } } }),
  });
  process.env.TEST_CONFIG_OVERRIDES = '{"app":{"endpoint":{"port":8080}}}';
  const exported = await exportProfile([app], load());
  assert.deepEqual(exported, { app: { endpoint: { host: 'local', port: 8080 } } });

  assert.equal(transforms, 1);
  process.env.TEST_CONFIG_OVERRIDES = '{"app":{"endpoint":{"mode":"auto"}}}';
  assert.deepEqual(await loadConfigProfile(app, load()), { endpoint: 80 });
  assert.equal(transforms, 2);
});

test('honors union discriminators without rerunning the selected transform', async () => {
  let transforms = 0;
  const app = defineConfig({
    package: 'app', dependencies: [],
    schema: z.object({ endpoint: z.discriminatedUnion('type', [
      z.object({ type: z.literal('direct'), port: z.number() }).transform(({ port }) => { transforms++; return port; }),
      z.object({ type: z.literal('auto') }),
    ]) }),
  });
  process.env.TEST_CONFIG = '@empty';
  process.env.TEST_CONFIG_OVERRIDES = '{"app":{"endpoint":{"type":"direct","port":8080}}}';
  assert.equal((await loadConfigProfile(app, emptyLoader())).endpoint, 8080);
  assert.equal(transforms, 1);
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

test('exports typed schema inputs and dependencies that load in a fresh process', async () => {
  const env = defineEnvironment({ TRANSFER_KEY: z.string() });
  writeFileSync(join(dir, 'transfer.env'), 'TRANSFER_KEY=from-file');
  Object.assign(process.env, {
    TEST_CONFIG: 'transfer', TEST_CONFIG_OVERRIDES: '{"@example/api":{"server":{"port":"8080"}}}',
  });
  const loader = loadProfile({
    ...withEnvFile, env: [env],
    importProfile: async () => ({
      '@example/api': { server: { port: '80' }, key: env.TRANSFER_KEY },
      '@example/client': { url: undefined },
      '@example/logger': { level: undefined },
      '@example/worker': {},
      unrelated: { notSerializable: 1n },
    }),
  });
  const exported = await exportProfile([api, worker], loader);
  const port: string = exported['@example/api'].server.port;
  const level: string | undefined = exported['@example/logger'].level;
  assert.equal(port, '8080');
  assert.equal(level, undefined);
  // @ts-expect-error The export type does not include unrelated package sections.
  assert.equal(exported.unrelated, undefined);
  assert.deepEqual(exported, {
    '@example/api': { server: { port: '8080' }, key: 'from-file' },
    '@example/client': {}, '@example/logger': {}, '@example/worker': {},
  });
  for (const definition of [api, worker, client, transferLogger]) {
    assert.equal(definition.isLoaded, false);
    assert.equal('input' in definition, false);
  }

  const direct = await Promise.all([
    loadConfigProfile(api, loader), loadConfigProfile(worker, loader),
    loadConfigProfile(client, loader), loadConfigProfile(transferLogger, loader),
  ]);
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'profiles/receive.ts')], {
    encoding: 'utf8',
    env: { TEST_CONFIG: '@empty', TEST_CONFIG_OVERRIDES: JSON.stringify(exported) },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), JSON.parse(JSON.stringify(direct)));
  assert.deepEqual(direct, [{ server: 8080, key: 'from-file' }, { concurrency: 4 }, { url: undefined }, { level: 'info' }]);
});

test('export rejects conflicting contracts for one package before resolving the profile', async () => {
  const { app: first } = contracts();
  const { app: second } = contracts();
  await assert.rejects(exportProfile([first, second], async () => assert.fail('unexpected load')),
    /Package name 'app' is used for two different config definitions/);
});

test('export validates included dependencies and the supplied overrides, without setting config', async () => {
  const { app, logger } = contracts();
  await assert.rejects(exportProfile([app], async () => ({ app: base.app })), /Expected config for package "@org\/logger"/);
  await assert.rejects(exportProfile([app], async () => ({ ...base, '@org/logger': { level: 8 } })), /Invalid configuration at @org\/logger/);
  process.env.TEST_CONFIG_OVERRIDES = '{"app":{"server":{"sensitive-value":true}}}';
  const loader = loadProfile({ ...options, importProfile: async () => base });
  await assert.rejects(exportProfile([app], loader), safeError(/^Invalid configuration at app$/));
  await assert.rejects(exportProfile([app], async () => { throw new Error('sensitive-value'); }), safeError(/resolve profile/));
  assert.equal(app.isLoaded, false);
  assert.equal(logger.isLoaded, false);
});

test('export keeps safe profile loader diagnostics', async () => {
  const { app } = contracts();
  const load = () => loadProfile({ ...options, importProfile: async () => base });
  delete process.env.TEST_CONFIG;
  await assert.rejects(exportProfile([app], load()), /^Error: Expected a profile name in TEST_CONFIG$/);
  process.env.TEST_CONFIG = '@empty';
  process.env.TEST_CONFIG_OVERRIDES = '{"sensitive-value"';
  await assert.rejects(exportProfile([app], load()), safeError(/^Invalid JSON in TEST_CONFIG_OVERRIDES$/));
  process.env.TEST_CONFIG = 'local';
  process.env.TEST_CONFIG_OVERRIDES = '{"sensitive-value":{}}';
  await assert.rejects(exportProfile([app], load()), safeError(/^Unknown package in TEST_CONFIG_OVERRIDES$/));
});

test('export redacts input values embedded in custom validation paths', async () => {
  const app = defineConfig({
    package: 'app', dependencies: [],
    schema: z.object({ key: z.string() }).superRefine(({ key }, ctx) => {
      ctx.addIssue({ code: 'custom', path: [key], message: 'Invalid key' });
    }),
  });
  await assert.rejects(exportProfile([app], async () => ({ app: { key: 'sensitive-value' } })),
    safeError(/^Invalid configuration at app$/));
});

test('ordinary profiles accept rich inputs that cannot be exported', async () => {
  const app = defineConfig({ package: 'app', dependencies: [], schema: z.object({ expires: z.date() }) });
  const expires = new Date('2027-01-01');
  const loader = async () => ({ app: { expires } } satisfies ConfigInput<typeof app>);
  await assert.rejects(exportProfile([app], loader), /app.*JSON/);
  assert.deepEqual((await loadConfigProfile(app, loader)).expires, expires);
});

test('export rejects lossy JSON inputs without exposing their values', async () => {
  const app = defineConfig({ package: 'app', dependencies: [], schema: z.object({ value: z.unknown() }) });
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  let hooks = 0;
  const values = [
    1n, Infinity, NaN, -0, new Date(), new Map(), new Set(), Symbol('sensitive-value'),
    () => 'sensitive-value', [undefined], new Array(1), Object.assign([1], { extra: 2 }), cycle,
    JSON.parse('{"prototype":"sensitive-value"}'),
    { get key() { return hooks++; } },
    { toJSON() { return hooks++; } },
    { [Symbol('sensitive-value')]: true },
    Object.defineProperty({}, 'hidden', { value: 'sensitive-value' }),
  ];
  for (const value of values) {
    await assert.rejects(exportProfile([app], async () => ({ app: { value } })), safeError(/app.*JSON/));
  }
  assert.equal(hooks, 0);
});

test('export validates JSON inputs after omitting undefined properties', async () => {
  const app = defineConfig({
    package: 'app', dependencies: [],
    schema: z.object({ value: z.object({ optional: z.string().optional() }).transform(v => 'optional' in v) }),
  });
  const exported = await exportProfile([app], async () => ({ app: { value: { optional: undefined } } }));
  assert.deepEqual(exported, { app: { value: {} } });
  assert.deepEqual(await loadConfigProfile(app, async () => exported), { value: false });
});

test('invalid patches and strict schema errors cannot partially publish a dependency graph', async () => {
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
