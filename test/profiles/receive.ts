import assert from 'node:assert/strict';
import { loadConfigProfile, loadProfile } from 'monorepo-config';
import { api, worker, client, logger } from './transfer.ts';

const options = { profileEnvVar: 'TEST_CONFIG', importProfile: async () => assert.fail('unexpected import') };
const loader = loadProfile({ ...options, envFileDirectory: '/no-profile-files' });
const outputs = await Promise.all([
  loadConfigProfile(api, loader), loadConfigProfile(worker, loadProfile(options)),
  loadConfigProfile(client, loader), loadConfigProfile(logger, loader),
]);
console.log(JSON.stringify(outputs));
