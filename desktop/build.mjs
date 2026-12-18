import { build } from 'esbuild';

await build({ entryPoints: ['desktop/renderer-entry.js'], bundle: true, platform: 'browser', target: 'chrome130',
  format: 'iife', outfile: 'desktop/ui/renderer.js', minify: true, legalComments: 'eof' });
