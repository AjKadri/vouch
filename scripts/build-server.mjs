import { build } from 'esbuild';
await build({
  entryPoints: ['src/server/index.ts'],
  bundle: true, platform: 'node', target: 'node22', format: 'esm',
  outfile: 'dist/server.mjs',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  external: ['node:*'],
  logLevel: 'info',
});
