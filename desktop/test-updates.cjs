// Actual bundled updater + HTTP/checksum/cache flow. Synthetic bytes are never
// executed. Uses an isolated temporary profile, not installed employee data.
const {app}=require('electron');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {listenLoopback}=require('./loopback.cjs');
const {DesktopUpdates}=require('./updates.cjs');
let server;
app.whenReady().then(async()=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'hrms-updater-http-'));app.setPath('userData',directory);
  let damaged=false,requests=0;
  const bytes=Buffer.alloc(65536,73),hash=createHash('sha512').update(bytes).digest('base64');
  server=http.createServer((request,response)=>{
    if(new URL(request.url,'http://localhost').pathname==='/latest.yml'){
      response.setHeader('Content-Type','text/yaml');response.end(`version: 99.0.0\nfiles:\n  - url: test-update.exe\n    sha512: ${hash}\n    size: ${bytes.length}\npath: test-update.exe\nsha512: ${hash}\nreleaseDate: '2026-12-23T00:00:00.000Z'\n`);
    }else{requests++;response.setHeader('Content-Length',bytes.length);response.end(damaged?Buffer.alloc(bytes.length,74):bytes);}
  });
  const port=await listenLoopback(server);
  const {NsisUpdater}=require('./updater-runtime.cjs');
  async function instance(name){
    const updater=new NsisUpdater();updater.forceDevUpdateConfig=true;
    const configPath=path.join(directory,name+'.yml');updater.updateConfigPath=configPath;
    await fs.writeFile(configPath,`provider: generic\nurl: http://127.0.0.1:${port}/\nupdaterCacheDirName: ${name}\n`);
    // Production always pins the GitHub feed; redirect only this test instance.
    const set=updater.setFeedURL.bind(updater);updater.setFeedURL=()=>set({provider:'generic',url:`http://127.0.0.1:${port}/`});
    updater.app={...updater.app,version:app.getVersion(),isPackaged:true,userDataPath:directory,baseCachePath:directory,whenReady:()=>app.whenReady()};
    const manager=new DesktopUpdates({updater,version:app.getVersion(),enabled:true});
    return {updater,manager};
  }
  const good=await instance('valid');
  const result=await good.updater.checkForUpdates();assert.ok(result.downloadPromise);await result.downloadPromise;
  assert.equal(good.manager.ready(),true);assert.equal(good.updater.autoInstallOnAppQuit,false);
  assert.deepEqual(await fs.readFile(good.updater.installerPath),bytes);
  const initialRequests=requests;
  const cached=await good.updater.checkForUpdates();await cached.downloadPromise;assert.equal(requests,initialRequests);
  damaged=true;
  const bad=await instance('invalid');const rejected=await bad.updater.checkForUpdates();
  await assert.rejects(rejected.downloadPromise,/checksum/i);
  assert.equal(bad.manager.ready(),false);assert.equal(bad.manager.status().phase,'error');
  assert.equal(bad.updater.installerPath,null);
  console.log(JSON.stringify({passed:true,bundledUpdater:true,downloadAndHash:true,cachedDownload:true,damagedUpdateRejected:true,noInstallerExecuted:true,isolatedProfile:true}));
  server.close();app.quit();
}).catch(error=>{console.error(error);server?.close();app.exit(1);});
