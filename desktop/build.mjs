import { build } from 'esbuild';

await build({ entryPoints: ['desktop/shared-entry.js'], bundle: true, platform: 'node', target: 'node22',
  format: 'cjs', outfile: 'desktop/shared.cjs', minify: true, legalComments: 'eof' });
// Keep the updater's dependencies inside the app ASAR without bundling Electron.
await build({entryPoints:['electron-updater'],bundle:true,platform:'node',target:'node22',
  format:'cjs',outfile:'desktop/updater-runtime.cjs',external:['electron'],legalComments:'eof'});
