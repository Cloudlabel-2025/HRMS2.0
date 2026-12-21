import { spawn } from 'node:child_process';
import { readdir, mkdir, writeFile, readFile, cp, access } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
const root = process.cwd(), tools = path.join(root,'.tools');
const jdk = (await readdir(path.join(tools,'jdk'))).find(name=>name.startsWith('jdk-'));
if (!jdk) throw new Error('Run scripts/setup-android.ps1 before building.');
const env = { ...process.env, JAVA_HOME:path.join(tools,'jdk',jdk), ANDROID_HOME:path.join(tools,'android-sdk'), ANDROID_SDK_ROOT:path.join(tools,'android-sdk'), GRADLE_USER_HOME:path.join(tools,'gradle'), NODE_OPTIONS:'--use-system-ca' };
if (process.platform === 'win32') env.JAVA_TOOL_OPTIONS = '-Djavax.net.ssl.trustStoreType=Windows-ROOT -Djavax.net.ssl.trustStore=NONE';
env.PATH = path.join(env.JAVA_HOME,'bin') + path.delimiter + env.PATH;
async function run(command,args,options={}) {
  const child = spawn(command,args,{ cwd:root,env,stdio:'inherit',windowsHide:true,...options });
  const code = await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
  if (code !== 0) throw new Error(`Build step failed: ${path.basename(command)} (${code})`);
}
await run(process.execPath,['mobile/build.mjs']);
await run(process.execPath,['node_modules/@capacitor/cli/bin/capacitor','sync','android']);
const signingDir = path.join(tools,'signing'); await mkdir(signingDir,{recursive:true});
const keystore = path.join(signingDir,'hrms-release.keystore'), properties = path.join(signingDir,'release.properties');
try { await access(keystore); await access(properties); } catch {
  const password = randomBytes(32).toString('hex');
  // The private key and its password stay in ignored build tooling, never in
  // source control, the JavaScript bundle or the APK.
  await writeFile(properties,`storeFile=${keystore.replaceAll('\\','/')}\nstorePassword=${password}\nkeyPassword=${password}\nkeyAlias=hrms\n`);
  await run(path.join(env.JAVA_HOME,'bin/keytool.exe'),['-genkeypair','-keystore',keystore,'-storepass',password,'-keypass',password,'-alias','hrms','-keyalg','RSA','-keysize','3072','-validity','10000','-dname','CN=Cloudlabel HRMS, O=Cloudlabel, C=IN']);
}
await writeFile(path.join(root,'android/local.properties'),`sdk.dir=${env.ANDROID_HOME.replaceAll('\\','/')}\n`);
await run(path.join(process.env.SystemRoot || 'C:\\Windows','System32','cmd.exe'),['/d','/c','gradlew.bat','--no-daemon','--console=plain','testDebugUnitTest','assembleRelease'],{cwd:path.join(root,'android')});
await mkdir(path.join(root,'mobile-release'),{recursive:true});
const version=(await readFile(path.join(root,'android/app/build.gradle'),'utf8')).match(/^\s*versionName\s+"([^"]+)"/m)?.[1];
if (!version) throw new Error('Android versionName is missing.');
const manifest=await readFile(path.join(root,'android/app/src/main/AndroidManifest.xml'),'utf8');
if (!/<application\s[\s\S]*?android:enabled="false"/.test(manifest)) throw new Error('Mobile access is retired; refusing to distribute an enabled APK.');
const artifact = path.join(root,`mobile-release/HRMS-Android-Disabled-${version}.apk`);
await cp(path.join(root,'android/app/build/outputs/apk/release/app-release.apk'),artifact);
console.log(`Built ${artifact}`);
