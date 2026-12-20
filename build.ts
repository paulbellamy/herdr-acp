// Build the publishable package. `src/main.ts` is the CLI; `src/watchdog.ts` must be emitted
// next to it, because --on-exit close spawns it from dist/ at runtime.
// Run with bun: `bun run build.ts`. The only runtime import is the ACP SDK, which stays external.

import {build} from 'bun';
import {chmodSync, rmSync} from 'node:fs';

rmSync('dist', {recursive: true, force: true});

const result = await build({
  entrypoints: ['src/main.ts', 'src/watchdog.ts'],
  outdir: 'dist',
  target: 'node',
  format: 'esm',
  packages: 'external',
  naming: '[dir]/[name].[ext]',
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

chmodSync('dist/main.js', 0o755);
console.log('built dist/main.js and dist/watchdog.js');