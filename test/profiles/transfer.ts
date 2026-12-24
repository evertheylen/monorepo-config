import { defineConfig } from 'monorepo-config';
import { z } from 'zod';

export const logger = defineConfig({
  package: '@example/logger', dependencies: [],
  schema: z.object({ level: z.string().default('info') }),
});
export const client = defineConfig({
  package: '@example/client', dependencies: [logger],
  schema: z.object({ url: z.string().optional() }),
});
export const api = defineConfig({
  package: '@example/api', dependencies: [client],
  schema: z.object({
    server: z.object({ port: z.string().transform(Number) }).transform(server => server.port),
    key: z.string(),
  }),
});
export const worker = defineConfig({
  package: '@example/worker', dependencies: [logger],
  schema: z.object({ concurrency: z.number().default(4) }),
});
