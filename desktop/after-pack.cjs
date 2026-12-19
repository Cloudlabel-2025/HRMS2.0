const fs = require('node:fs/promises');
const path = require('node:path');

module.exports = async function afterPack(context) {
  const project = path.resolve(context.packager.projectDir);
  const output = path.resolve(context.appOutDir);
  const allowed = path.join(project, 'desktop-release') + path.sep;
  if (!output.startsWith(allowed)) throw new Error('Refusing to modify a packaged runtime outside desktop-release.');
  const resources = path.join(output, 'resources');
  const uploadedFiles = path.resolve(resources,'interface/public/uploads');
  if (!uploadedFiles.startsWith(output + path.sep)) throw new Error('Unsafe packaged uploads path');
  await fs.rm(uploadedFiles,{recursive:true,force:true});
  // A custom unpacked Electron distribution retains this launcher; remove it
  // so the executable boots our app.asar rather than the default Electron app.
  await fs.rm(path.join(resources, 'default_app.asar'), { force: true });
  // electron-builder excludes node_modules from generic extraResources copies.
  // Restore the traced Next runtime explicitly, outside the desktop app ASAR.
  const source = path.join(project, 'desktop/interface/node_modules');
  const target = path.join(resources, 'interface/node_modules');
  await fs.cp(source, target, { recursive: true, dereference: true });
  await fs.access(path.join(target, 'next/package.json'));
  await fs.access(path.join(resources, 'interface/server.js'));
  console.log('Verified packaged HRMS launcher and traced Next.js runtime.');
};
