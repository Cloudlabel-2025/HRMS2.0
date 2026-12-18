import { build } from 'esbuild';

await build({ entryPoints: ['desktop/shared-entry.js'], bundle: true, platform: 'node', target: 'node22',
  format: 'cjs', outfile: 'desktop/shared.cjs', minify: true, legalComments: 'eof' });
