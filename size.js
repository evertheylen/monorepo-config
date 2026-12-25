import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  minify: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['zod'],
  write: false,
});

const bundle = outputFiles[0].contents;
const gzip = gzipSync(bundle, { level: 9 });
console.log(`${bundle.length} bytes minified, ${gzip.length} bytes gzipped (target: < 3000)`);
