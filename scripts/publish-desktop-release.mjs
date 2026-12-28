// Maintainer-only publisher. No token is embedded in the employee application.
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url),yaml=require('js-yaml');
const repo='Cloudlabel-2025/HRMS2.0';
async function run(){
  const {version}=JSON.parse(await fs.readFile('desktop/package.json','utf8'));
  const manifest=yaml.load(await fs.readFile('desktop-release/latest.yml','utf8'));
  const installer=`HRMS-Desktop-Setup-${version}.exe`,filename='desktop-release/'+installer;
  if(manifest.version!==version || manifest.path!==installer)throw Error('Build the current desktop version first.');
  const binary=await fs.readFile(filename),sha512=createHash('sha512').update(binary).digest('base64');
  if(binary.length<100000000 || manifest.sha512!==sha512 || manifest.files?.[0]?.sha512!==sha512 || manifest.files?.[0]?.size!==binary.length)throw Error('Installer size/checksum does not match latest.yml.');
  const sha256=createHash('sha256').update(binary).digest('hex');
  await fs.writeFile(filename+'.sha256',`${sha256}  ${installer}\n`);
  const names=[installer,installer+'.blockmap',installer+'.sha256','latest.yml'];
  for(const name of names)await fs.access('desktop-release/'+name);
  if(!process.argv.includes('--publish')){console.log(JSON.stringify({validated:true,version,installer,sha256,bytes:binary.length}));return;}
  const git=(args,options={})=>{const result=spawnSync('git',args,{encoding:'utf8',windowsHide:true,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'Never'},...options});if(result.status!==0)throw Error('Git command failed; no interactive authentication will be opened.');return result.stdout.trim();};
  let token=process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if(!token){const credentials=Object.fromEntries(git(['credential','fill'],{input:'protocol=https\nhost=github.com\nusername=Cloudlabel-2025\n\n'}).split(/\r?\n/).map(line=>{const split=line.indexOf('=');return [line.slice(0,split),line.slice(split+1)];}));token=credentials.password;}
  if(!token)throw Error('GitHub authentication is required to publish.');
  const headers={Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'};
  const api=async(route,options={})=>{const response=await fetch('https://api.github.com/'+route,{...options,headers:{...headers,'Content-Type':'application/json',...options.headers},signal:AbortSignal.timeout(30000)});if(response.status===404 && options.optional)return null;if(!response.ok)throw Error('GitHub release request failed: HTTP '+response.status);return response.json();};
  const identity=await api('user');if(identity.login!=='Cloudlabel-2025')throw Error('Publish using Cloudlabel-2025.');
  const tag='v'+version,sha=git(['rev-parse','HEAD']);
  let release=await api(`repos/${repo}/releases/tags/${tag}`,{optional:true});
  if(release && !release.draft)throw Error('This version is already public. Publish a new version instead of replacing an installed update.');
  if(!release)release=await api(`repos/${repo}/releases`,{method:'POST',body:JSON.stringify({tag_name:tag,target_commitish:sha,name:'HRMS Desktop '+version,draft:true,prerelease:false,body:'Windows 10/11 x64 HRMS. Install over the existing app using the same Windows account. Saved accounts, pending uploads and recovery copies are retained. Version 1.4.8 saves the latest worksheet before clock-out and allows task-status corrections afterward, including offline. Existing 1.4.7 installations receive automatic updates with encrypted pre-install SQLite backups; older versions need a manual upgrade.'})});
  for(const name of names){
    const assetPath='desktop-release/'+name,stat=await fs.stat(assetPath),existing=release.assets?.find(asset=>asset.name===name);
    if(existing){const digest='sha256:'+createHash('sha256').update(await fs.readFile(assetPath)).digest('hex');if(existing.size===stat.size && existing.digest===digest)continue;throw Error('A different draft release asset already exists: '+name);}
    const response=await fetch(release.upload_url.replace(/\{.*$/,'')+'?name='+encodeURIComponent(name),{method:'POST',headers:{...headers,'Content-Type':'application/octet-stream','Content-Length':String(stat.size)},body:createReadStream(assetPath),duplex:'half',signal:AbortSignal.timeout(240000)});
    if(!response.ok)throw Error('Release asset upload failed: HTTP '+response.status+' ('+name+')');
    console.log('Uploaded '+name);
  }
  const complete=await api(`repos/${repo}/releases/${release.id}`);
  if(!names.every(name=>complete.assets.some(asset=>asset.name===name && asset.state==='uploaded')))throw Error('Release assets are incomplete; the release remains a draft.');
  release=await api(`repos/${repo}/releases/${release.id}`,{method:'PATCH',body:JSON.stringify({draft:false,make_latest:'true'})});
  console.log(JSON.stringify({published:true,version,url:release.html_url,commit:sha}));
}
run().catch(error=>{console.error(error.message);process.exitCode=1;});
