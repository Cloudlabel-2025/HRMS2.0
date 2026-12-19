import { cp } from 'node:fs/promises';
process.argv.push('--library');
const {buildMobile}=await import('./build.mjs');
await cp('mobile/dist','mobile/.test-dist',{recursive:true});
await buildMobile({entry:'mobile/test-entry.js',outdir:'mobile/.test-dist/assets'});
