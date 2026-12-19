import { cp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
const root = process.cwd();
if (!process.argv.includes('--existing-build')) {
const child = spawn(process.execPath, ['--use-system-ca', 'node_modules/next/dist/bin/next', 'build', '--webpack'], {
  stdio: 'inherit', env: { ...process.env, HRMS_DESKTOP_BUILD: '1' },
});
const code = await new Promise(resolve => child.on('exit', resolve));
if (code !== 0) process.exit(code || 1);
}
const destination = path.join(root, 'desktop/interface');
await mkdir(destination, { recursive: true });
const allowed = source => !path.relative(root, source).split(path.sep).some(part => /^\.env(?:\.|$)/.test(part) || part === '.git');
await cp(path.join(root, '.next/standalone'), destination, { recursive: true, filter: allowed });
await cp(path.join(root, '.next/static'), path.join(destination, '.next/static'), { recursive: true });
const privateUploads = path.resolve(destination,'public/uploads');
if (!privateUploads.startsWith(path.resolve(root,'desktop/interface') + path.sep)) throw new Error('Unsafe generated uploads path');
await rm(privateUploads,{recursive:true,force:true});
await cp(path.join(root, 'public'), path.join(destination, 'public'), { recursive: true,
  filter:source=>!path.relative(path.join(root,'public'),source).split(path.sep).includes('uploads') });
// Bootstrap's existing dropdown/modal behavior must not depend on a CDN offline.
await cp(path.join(root, 'node_modules/bootstrap/dist/js/bootstrap.bundle.min.js'), path.join(destination, 'public/desktop-bootstrap.js'));
async function check(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (/^\.env(?:\.|$)/.test(entry.name)) throw new Error('A private environment file entered the desktop package');
    if (entry.isDirectory()) await check(path.join(dir, entry.name));
  }
}
await check(destination);
const manifest = JSON.parse(await readFile(path.join(root, '.next/server/app-paths-manifest.json'), 'utf8'));
await writeFile(path.join(destination, 'desktop-interface.json'), JSON.stringify({ source: 'existing Next.js HRMS', buildId: (await readFile(path.join(root, '.next/BUILD_ID'), 'utf8')).trim(), routes: Object.keys(manifest).filter(route => !route.startsWith('/api/')) }));
console.log('Packaged the existing HRMS interface without private environment files.');
