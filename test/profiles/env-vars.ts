import { z } from 'zod';
import { defineEnvironment } from 'monorepo-config/env-vars.js';

export const secrets = defineEnvironment({
  API_KEY: z.string().min(1),
  PASSWORD: z.string(),
  PRIVATE_KEY: z.string(),
  UNUSED: z.string(),
});
