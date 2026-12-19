import { build } from 'esbuild';
import { readdir, readFile, writeFile, mkdir, cp, rm } from 'node:fs/promises';
import path from 'node:path';
const root = process.cwd(), dist = path.join(root, 'mobile/dist');
await mkdir(path.join(dist, 'assets'), { recursive: true });
const pages = [];
async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'api') continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(file); else if (entry.name === 'page.js') pages.push(file);
  }
}
await walk(path.join(root, 'src/app'));
const items = [];
for (const page of pages) {
  const relative = path.relative(path.join(root, 'src/app'), path.dirname(page)).split(path.sep).filter(segment => !segment.startsWith('('));
  const route = '/' + relative.join('/');
  const parameters = relative.filter(segment => segment.startsWith('[')).map(segment => segment.slice(1,-1));
  const expression = '^/' + relative.map(segment => segment.startsWith('[') ? '([^/]+)' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/') + '$';
  const layouts = [];
  let cursor = path.dirname(page);
  while (cursor !== path.join(root, 'src/app')) {
    const layout = path.join(cursor, 'layout.js');
    try { const source = await readFile(layout, 'utf8'); if (!source.includes('PersistentAppShell')) layouts.unshift(layout); } catch {}
    cursor = path.dirname(cursor);
  }
  items.push({ source: path.relative(root,page).replaceAll('\\','/'), page, route, expression, parameters, layouts, protected: page.includes('(protected)') });
}
items.sort((a,b) => a.parameters.length - b.parameters.length || b.route.length - a.route.length);
const routeModule = `import React from 'react';\n${[...new Set(items.flatMap(item => item.layouts))].map((layout,index) => `import Layout${index} from ${JSON.stringify(layout)};`).join('\n')}\nexport const routes=[${items.map(item => {
  const layouts = [...new Set(items.flatMap(row => row.layouts))];
  return `{pattern:new RegExp(${JSON.stringify(item.expression)}),parameters:${JSON.stringify(item.parameters)},protected:${item.protected},layouts:[${item.layouts.map(layout=>'Layout'+layouts.indexOf(layout)).join(',')}],Component:React.lazy(()=>import(${JSON.stringify(item.page)}))}`;
}).join(',\n')}];`;
const aliases = { 'next/navigation': 'mobile/navigation.jsx', 'next/link': 'mobile/navigation.jsx', 'next/dynamic': 'mobile/dynamic.js', 'node:crypto': 'mobile/crypto.js', 'node:sqlite': 'mobile/sqlite.js' };
const appPlugin = {
  name: 'same-hrms-interface', setup(builder) {
    builder.onResolve({ filter: /^hrms:routes$/ }, () => ({ path: 'routes', namespace: 'hrms' }));
    builder.onLoad({ filter: /.*/, namespace: 'hrms' }, () => ({ contents: routeModule, loader: 'jsx', resolveDir: root }));
    builder.onResolve({ filter: /^(next\/|node:)/ }, args => aliases[args.path] ? { path: path.join(root, aliases[args.path]) } : undefined);
    builder.onResolve({ filter: /^\.\/shared\.cjs$/ }, args => args.importer.endsWith('interface-bridge.cjs') ? { path: path.join(root,'desktop/shared-entry.js') } : undefined);
    builder.onLoad({ filter: /src[\\/].*\.js$/ }, async args => {
      let contents = await readFile(args.path,'utf8');
      // Preserve the current screens' redirect/reload behavior without
      // destroying the native app's unlocked local session on navigation.
      contents = contents.replaceAll('window.location.replace(', 'window.hrms.navigate(').replaceAll('window.location.reload()', 'window.hrms.reload()');
      contents = contents.replace(/window\.location\.href\s*=\s*([^;]+);/g, 'window.hrms.navigate($1);');
      return { contents, loader: 'jsx', resolveDir: path.dirname(args.path) };
    });
  },
};
export async function buildMobile({ entry = 'mobile/entry.js', outdir = 'mobile/dist/assets' } = {}) {
  return build({ entryPoints: [entry], outdir, entryNames: 'app', chunkNames: 'chunk-[hash]', assetNames: 'asset-[hash]', bundle: true, splitting: true, format: 'esm', platform: 'browser',
    target: 'chrome100', jsx: 'automatic', loader: { '.woff2':'file','.woff':'file','.ttf':'file','.png':'file','.svg':'file' }, alias: { '@': path.join(root,'src') },
    inject: ['mobile/globals.js'], define: { 'process.env.NODE_ENV':'"production"' }, minify: true, metafile: true, legalComments:'eof', plugins:[appPlugin] });
}
if (!process.argv.includes('--library')) {
  const result = await buildMobile();
  await cp('node_modules/sql.js/dist/sql-wasm.js', path.join(dist,'assets/sql-wasm.js'));
  await cp('node_modules/sql.js/dist/sql-wasm.wasm', path.join(dist,'assets/sql-wasm.wasm'));
  const privateUploads = path.resolve(dist,'uploads');
  if (!privateUploads.startsWith(path.resolve(root,'mobile/dist') + path.sep)) throw new Error('Unsafe generated uploads path');
  await rm(privateUploads,{recursive:true,force:true});
  await cp('public',dist,{ recursive:true, filter:source=>!path.relative(path.resolve('public'),path.resolve(source)).split(path.sep).includes('uploads') });
  await writeFile(path.join(dist,'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https: blob:; frame-src 'none'; object-src 'none'; base-uri 'self'"><title>HRMS</title><link rel="stylesheet" href="/assets/app.css"><script src="/assets/sql-wasm.js"></script><script type="module" src="/assets/app.js"></script></head><body><div id="root"><div style="padding:32px">Opening HRMS local storage…</div></div></body></html>`);
  await writeFile(path.join(dist,'mobile-interface.json'), JSON.stringify({ source:'existing HRMS components', backend:'https://hrms-2-0-gamma.vercel.app', routes:items.map(({route,source})=>({route,source})), localDatabase:'SQLite WASM, native encrypted atomic persistence', files:Object.keys(result.metafile.outputs).length },null,2));
  console.log(`Bundled ${items.length} existing HRMS routes for Android; no remote UI or server secrets.`);
}
