import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
const sensitiveNames = new Set(['MONGODB_URI','JWT_SECRET','IDENTITY_FIELD_ENCRYPTION_KEY','CRON_SECRET','SMTP_PASSWORD','CLOUDINARY_API_SECRET']);
const secrets = new Map();
for (const filename of ['.env.local','.env.production-cutover.local','.env.vercel-recovery.local']) {
  try { for (const line of (await readFile(filename,'utf8')).split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)$/);
    if (match && sensitiveNames.has(match[1])) { const value = match[2].replace(/^(['"])(.*)\1$/,'$2'); if (value.length >= 12) secrets.set(value,match[1]); }
  } } catch {}
}
let count=0;
for (const root of ['desktop-release/win-unpacked/resources','mobile/dist','android/app/src/main/assets/public']) await inspect(path.resolve(root),path.resolve(root));
async function inspect(directory,root) {
  for (const entry of await readdir(directory,{withFileTypes:true})) {
    const filename=path.join(directory,entry.name),relative=path.relative(root,filename);
    if (/^\.env(?:\.|$)/.test(entry.name) || /\.keystore$|\.jks$|^release\.properties$/.test(entry.name)) throw new Error('A private configuration/signing file entered an app package.');
    if (entry.isDirectory()) { if (entry.name==='uploads') throw new Error('Uploaded HR files entered an app package.'); await inspect(filename,root); }
    else if (/\.(?:js|cjs|mjs|json|html)$/.test(entry.name)) {
      const text=await readFile(filename,'utf8');
      for (const [secret,name] of secrets) if (text.includes(secret)) throw new Error(`A private deployment variable was embedded: ${name}`);
      count++;
    }
  }
}
console.log(`Audited ${count} packaged text files: no private environment values, signing files or uploaded HR files.`);
