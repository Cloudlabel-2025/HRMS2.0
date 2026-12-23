const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {DesktopUpdates,FEED}=require('../desktop/updates.cjs');
const {backupBeforeUpdate}=require('../desktop/update-backup.cjs');
const {LocalStore}=require('../desktop/store.cjs');
const {encryptedCodec}=require('../desktop/encryption.cjs');

function fakeUpdater(){const updater=new EventEmitter();updater.setFeedURL=value=>{updater.feed=value;};updater.checkForUpdates=async()=>{updater.emit('update-not-available');};updater.quitAndInstall=(...args)=>{updater.installArguments=args;};return updater;}
test('updates use the fixed public HTTPS feed and never install upon download',async()=>{
  const updater=fakeUpdater(),updates=new DesktopUpdates({updater,version:'1.4.7',enabled:true});
  assert.equal(updater.feed.url,FEED);assert.equal(updater.autoDownload,true);assert.equal(updater.autoInstallOnAppQuit,false);
  assert.equal(updater.allowDowngrade,false);assert.equal(updater.allowPrerelease,false);assert.equal(updater.disableWebInstaller,true);
  assert.throws(()=>updates.install(),/No downloaded update/);
  updater.emit('update-available',{version:'1.4.8'});assert.equal(updates.status().phase,'downloading');
  updater.emit('download-progress',{percent:42.5});assert.equal(updates.status().percent,43);
  updater.emit('update-downloaded',{version:'1.4.8'});assert.equal(updates.ready(),true);assert.equal(updater.installArguments,undefined);
  await updates.check();assert.equal(updates.ready(),true);
  updates.install();assert.deepEqual(updater.installArguments,[true,false]);
  updates.install(true);assert.deepEqual(updater.installArguments,[true,true]);
});
test('offline update failures do not throw or prevent a later successful retry',async()=>{
  const updater=fakeUpdater(),updates=new DesktopUpdates({updater,version:'1.4.7',enabled:true});
  updater.checkForUpdates=async()=>{throw Error('offline');};await updates.check();assert.equal(updates.status().phase,'error');
  updater.checkForUpdates=async()=>updater.emit('update-not-available');await updates.check();assert.equal(updates.status().phase,'current');
  updater.emit('error',Error('checksum mismatch'));assert.equal(updates.ready(),false);assert.throws(()=>updates.install());
});
test('concurrent checks share a request; unpackaged runs never fetch',async()=>{
  const updater=fakeUpdater();let release,count=0;
  updater.checkForUpdates=()=>{count++;return new Promise(resolve=>release=resolve);};
  const updates=new DesktopUpdates({updater,version:'1.4.7',enabled:true});
  const a=updates.check(),b=updates.check();assert.equal(count,1);release();await Promise.all([a,b]);
  const dev=new DesktopUpdates({updater:null,version:'1.4.7',enabled:false});await dev.check();assert.equal(dev.status().phase,'disabled');
});
test('pre-update backup restores every account, encrypted work, queued IDs and recovery copies from WAL',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'hrms-update-backup-'));
  const safeStorage={isAsyncEncryptionAvailable:async()=>true,encryptStringAsync:async value=>Buffer.from('protected:'+value),decryptStringAsync:async value=>({result:value.toString().slice(10)})};
  const key=path.join(dir,'storage.key'),codec=await encryptedCodec(safeStorage,key);
  let store=new LocalStore(path.join(dir,'hrms.sqlite'),codec),restored;
  try{
    store.db.exec('PRAGMA wal_autocheckpoint=0');
    const ids=[];
    for(const owner of ['employee-one','employee-two']){
      store.put(owner,'account',{name:owner});store.put(owner,'day:2026-12-21',{dirty:true,note:'private employee work'});
      store.put(owner,'recovery:one',{original:'complete local record'});ids.push(store.enqueue(owner,'attendance',{date:'2026-12-21',note:'unsent'}));
    }
    store.failed('employee-one',ids[0],'conflict',true);
    const saved=await backupBeforeUpdate({store,userData:dir,fromVersion:'1.4.7',toVersion:'1.4.8'});
    const bytes=await fs.readFile(path.join(saved,'hrms.sqlite'));assert.equal(bytes.includes(Buffer.from('private employee work')),false);
    assert.deepEqual(await fs.readFile(path.join(saved,'storage.key')),await fs.readFile(key));
    const metadata=JSON.parse(await fs.readFile(path.join(saved,'backup.json'),'utf8'));assert.equal(metadata.toVersion,'1.4.8');
    store.close();store=null;
    restored=new LocalStore(path.join(saved,'hrms.sqlite'),await encryptedCodec(safeStorage,path.join(saved,'storage.key')));
    assert.equal(restored.accounts().length,2);
    for(const [index,owner] of ['employee-one','employee-two'].entries()){
      assert.equal(restored.get(owner,'day:2026-12-21').note,'private employee work');
      assert.equal(restored.pending(owner)[0].id,ids[index]);assert.equal(restored.list(owner,'recovery:').length,1);
    }
    assert.equal(restored.pending('employee-one')[0].status,'blocked');
  }finally{store?.close();restored?.close();await fs.rm(dir,{recursive:true,force:true});}
});
test('missing protected key blocks completion of an update backup',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'hrms-update-no-key-')),store=new LocalStore(path.join(dir,'hrms.sqlite'));
  try{
    store.put('employee','day:test',{dirty:true});
    await assert.rejects(backupBeforeUpdate({store,userData:dir,fromVersion:'1.4.7',toVersion:'1.4.8'}),/ENOENT/);
    assert.equal(store.get('employee','day:test').dirty,true);
  }finally{store.close();await fs.rm(dir,{recursive:true,force:true});}
});
