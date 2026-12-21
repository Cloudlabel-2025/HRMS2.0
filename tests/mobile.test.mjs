import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import initSqlJs from 'sql.js';
import { mkdtemp, rm, readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes, createCipheriv, createDecipheriv, scryptSync } from 'node:crypto';

const directory = await mkdtemp(path.resolve('node_modules/.hrms-mobile-test-'));
const modulePath = path.join(directory,'runtime.mjs');
await build({ entryPoints:['mobile/runtime.js'], bundle:true, platform:'node', format:'esm', outfile:modulePath, packages:'external',
  alias:{'node:crypto':path.resolve('mobile/crypto.js'),'node:sqlite':path.resolve('mobile/sqlite.js')},
  plugins:[{name:'mobile-shared',setup(builder){builder.onResolve({filter:/^\.\/shared\.cjs$/},()=>({path:path.resolve('desktop/shared-entry.js')}));}}], logLevel:'silent' });
const { createMobileRuntime } = await import(pathToFileURL(modulePath));
const SQL = await initSqlJs();
test.after(async()=>{ await rm(directory,{recursive:true,force:true}); });

function fixture() {
  const key = randomBytes(32); let ciphertext, now = new Date('2026-12-19T04:30:00Z'), offline = false, failSave = false, loseAck = false;
  const calls=[], receipts=new Map();
  const user={_id:'507f1f77bcf86cd799439011',name:'Mobile Test',email:'mobile@example.invalid',role:'employee',joinDate:'2020-01-01'};
  const snapshot={user,settings:{timezone:'Asia/Kolkata'},schedules:{'2026-12-19':{_id:'shift',name:'Morning',startTime:'10:00',endTime:'18:00',earlyLoginWindow:120,breaks:[]}},attendance:[],requests:[],leaves:[],tasks:[],payrolls:[],leaveTypes:[{code:'CL',name:'Casual'}]};
  const decode=()=>{if(!ciphertext)return '';const decipher=createDecipheriv('aes-256-gcm',key,ciphertext.subarray(0,12));decipher.setAuthTag(ciphertext.subarray(12,28));return Buffer.concat([decipher.update(ciphertext.subarray(28)),decipher.final()]).toString('base64');};
  const native={
    loadDatabase:async()=>({data:decode()}),
    saveDatabase:async({data})=>{if(failSave)throw new Error('Disk full');const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv),encoded=Buffer.concat([cipher.update(Buffer.from(data,'base64')),cipher.final()]);ciphertext=Buffer.concat([iv,cipher.getAuthTag(),encoded]);},
    clearSession:async()=>{}, shareFile:async()=>{},
    request:async({url,method,body})=>{
      if(offline)throw new Error('No internet');
      const pathname=new URL(url).pathname,payload=body?JSON.parse(Buffer.from(body,'base64').toString()):{};
      calls.push({url,method,payload});
      let data;
      if(pathname==='/api/auth/login')data={user};
      else if(pathname==='/api/auth/me')data=user;
      else if(pathname==='/api/desktop/snapshot')data=snapshot;
      else if(pathname==='/api/desktop/sync') {
        // Inspect the persisted SQLite image at the network boundary.
        const image=new SQL.Database(Buffer.from(decode(),'base64'));
        assert.ok(image.exec("SELECT id FROM outbox WHERE id='"+payload.id+"'")[0]?.values.length,'Operation must be durable before upload');image.close();
        if(!receipts.has(payload.id))receipts.set(payload.id,{operationId:payload.id,result:payload.kind==='attendance'?{version:now.toISOString(),record:{date:payload.payload.date,status:'present'}}:{_id:'request',status:'pending'}});
        if(loseAck){loseAck=false;throw new Error('Connection lost after commit');}
        data=receipts.get(payload.id);
      } else if(pathname==='/api/announcements')data={announcements:[]};
      else if(pathname.startsWith('/api/self-service'))data={requests:[]};
      else data=[];
      return {status:200,headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify({success:true,data})).toString('base64')};
    },
  };
  const create=()=>createMobileRuntime({native,SQL,clock:()=>now,fetcher:()=>{throw new Error('Unexpected browser network request');}});
  const send=async(runtime,url,body,method=body?'POST':'GET')=>{
    const response=await runtime.handle({url,method,headers:{'content-type':'application/json'},body:Buffer.from(body?JSON.stringify(body):'')});
    const json=JSON.parse(response.body.toString());assert.ok(response.status >= 200 && response.status < 300,JSON.stringify(json));return json.data;
  };
  return {create,send,native,calls,receipts,user,snapshot,decode,get ciphertext(){return ciphertext;},time:value=>{now=new Date(value);},offline:value=>{offline=value;},failSave:value=>{failSave=value;},loseAck:()=>{loseAck=true;},
    login:runtime=>send(runtime,'/api/auth/login',{email:user.email,password:'test-only-password',desktopServer:'https://hrms-2-0-gamma.vercel.app'})};
}

test('Android SQLite survives restart, stores clock-out offline, and syncs to the new backend once',async t=>{
  const f=fixture();let app=await f.create();await f.login(app);
  const owner=app.service.owner, account=app.store.get(owner,'account');
  assert.equal(account.credential.hash,scryptSync('test-only-password',account.credential.salt,32).toString('hex'),'Password verifier interoperates with the existing engine');
  assert.equal(account.pin,undefined);
  const before=f.calls.length;
  f.offline(true);await f.send(app,'/api/attendance/clock',{action:'in',clientTime:'2026-12-19T04:30:00Z'});
  app.service.saveDay({...app.service.activeDay(),workProgress:[{type:'task',taskDetails:'Existing mobile worksheet task',startTime:'10:00',endTime:'18:00',status:'completed'}]});await app.flush();
  assert.equal(f.calls.length,before,'Clock-in and work do not contact Vercel');
  f.time('2026-12-19T12:30:00Z');await f.send(app,'/api/attendance/clock',{action:'out',clientTime:'2026-12-19T12:30:00Z'});
  const pending=app.store.pending(owner);assert.equal(pending.length,1);const id=pending[0].id;
  assert.ok(!app.service.activeDay());assert.ok(!f.ciphertext.includes(Buffer.from('Existing mobile worksheet task')));
  app.store.close();app=await f.create();t.after(()=>app.store.close());
  await f.send(app,'/api/auth/login',{desktopSaved:true,desktopAccount:owner,password:'test-only-password',desktopOffline:true});
  assert.equal(app.store.pending(owner)[0].id,id);
  assert.equal(app.store.get(owner,'day:2026-12-19').workProgress[0].taskDetails,'Existing mobile worksheet task');
  f.offline(false);f.loseAck();await app.invoke('sync');assert.equal(app.store.pending(owner).length,1);
  await app.invoke('sync');assert.equal(app.store.pending(owner).length,0);assert.equal(f.receipts.size,1);
  assert.ok(f.calls.every(call=>new URL(call.url).origin==='https://hrms-2-0-gamma.vercel.app'));
});

test('leave and permission submit immediately while attendance stays local',async t=>{
  const f=fixture(),app=await f.create();t.after(()=>app.store.close());await f.login(app);
  await f.send(app,'/api/attendance/clock',{action:'in',clientTime:'2026-12-19T04:30:00Z'});
  await f.send(app,'/api/leave',{typeCode:'CL',from:'2026-12-20',to:'2026-12-20',reason:'Family appointment'});
  await f.send(app,'/api/self-service/requests',{requestType:'permission',payload:{date:'2026-12-19',startTime:'11:00',endTime:'12:00'},reason:'Medical appointment'});
  assert.deepEqual(f.calls.filter(call=>call.url.endsWith('/api/desktop/sync')).map(call=>call.payload.kind),['leave','permission']);
  assert.equal(app.store.get(app.service.owner,'day:2026-12-19').dirty,true);
  assert.equal(app.store.pending(app.service.owner).length,0);
});

test('failed durable save cannot report success or upload an attendance operation',async t=>{
  const f=fixture(),app=await f.create();t.after(()=>app.store.close());await f.login(app);
  await f.send(app,'/api/attendance/clock',{action:'in',clientTime:'2026-12-19T04:30:00Z'});
  f.failSave(true);f.time('2026-12-19T12:30:00Z');
  await assert.rejects(f.send(app,'/api/attendance/clock',{action:'out',clientTime:'2026-12-19T12:30:00Z'}),/Disk full/);
  assert.equal(f.calls.filter(call=>call.url.endsWith('/api/desktop/sync')).length,0);
  f.failSave(false);await app.flush();await app.invoke('sync');assert.equal(app.store.pending(app.service.owner).length,0);
});

test('Android conflict recovery is durable and exported with the original unsynced work',async t=>{
  const f=fixture();let app=await f.create();await f.login(app);const owner=app.service.owner;
  app.service.clockIn();app.service.updateWork({taskDetails:'Preserve mobile recovery work'});app.service.queueDays();
  const row=app.store.pending(owner)[0];app.store.failed(owner,row.id,'Clock-in differs',true);
  f.snapshot.attendance=[{date:'2026-12-19',clockIn:'10:15',clockOut:'18:00',updatedAt:'2026-12-19T12:31:00Z'}];
  await app.flush();await app.invoke('resolveConflict',{operationId:row.id,localRevision:app.service.activeDay().revision,serverVersion:'2026-12-19T12:31:00.000Z'});
  app.store.close();app=await f.create();t.after(()=>app.store.close());
  await f.send(app,'/api/auth/login',{desktopSaved:true,desktopAccount:owner,password:'test-only-password',desktopOffline:true});
  assert.equal(app.store.pending(owner).length,0);assert.equal(app.service.state().recoveryCopies[0].localDay.workProgress[0].taskDetails,'Preserve mobile recovery work');
  let exported;f.native.shareFile=async payload=>{exported=JSON.parse(Buffer.from(payload.data,'base64').toString())};await app.exportBackup();
  assert.equal(exported.recoveryCopies[0].uploads[0].id,row.id);assert.equal(exported.recoveryCopies[0].localDay.workProgress[0].taskDetails,'Preserve mobile recovery work');
});

test('retired Android distribution has no app routes, runtime, network connection or enabled activity',async()=>{
  const manifest=JSON.parse(await readFile('mobile/dist/mobile-interface.json','utf8'));
  assert.equal(manifest.enabled,false);assert.deepEqual(manifest.routes,[]);
  assert.match(await readFile('android/app/src/main/AndroidManifest.xml','utf8'),/<application\s[\s\S]*?android:enabled="false"/);
  const index=await readFile('mobile/dist/index.html','utf8');assert.match(index,/connect-src 'none'/);assert.doesNotMatch(index,/sql-wasm/);
  const script=await readFile('mobile/dist/assets/app.js','utf8');assert.match(script,/Mobile application disabled/);assert.doesNotMatch(script,/createMobileRuntime|initSqlJs|SQLite|\/api\/auth/);
  assert.equal(manifest.backend,'https://hrms-2-0-gamma.vercel.app');
  assert.equal(JSON.parse(await readFile('capacitor.config.json','utf8')).server.url,undefined,'The app does not load its interface from Vercel');
  await assert.rejects(access('mobile/dist/uploads'),'Uploaded HR documents must not be bundled into every installation');
});
