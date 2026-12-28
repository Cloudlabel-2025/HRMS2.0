const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { LocalStore } = require('../desktop/store.cjs');
const { DesktopService, normalizeServer } = require('../desktop/service.cjs');
const { encryptedCodec } = require('../desktop/encryption.cjs');

test('new installations and legacy Vercel profiles select the new backend without deleting local data', t => {
  const store = new LocalStore(':memory:'); t.after(() => store.close());
  const create = () => new DesktopService({ store, transport: async () => { throw new Error('Unexpected network call'); } });
  assert.equal(create().server, 'https://hrms-2-0-gamma.vercel.app');
  store.put('device', 'server', 'https://hrms-2-0-one.vercel.app');
  store.put('old-owner', 'day:2026-12-18', { dirty: true });
  assert.equal(create().server, 'https://hrms-2-0-gamma.vercel.app');
  assert.equal(store.get('old-owner', 'day:2026-12-18').dirty, true);
  store.put('device', 'server', 'https://custom-hrms.example.invalid');
  assert.equal(create().server, 'https://custom-hrms.example.invalid');
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hrms-desktop-test-'));
  const filename = join(dir, 'test.sqlite');
  let store = new LocalStore(filename);
  const user = { _id: '507f1f77bcf86cd799439011', name: 'Test Employee', email: 'test@example.com', role: 'employee', joinDate: '2026-11-26' };
  const snapshot = { user, settings: { timezone: 'Asia/Kolkata' }, schedules: { '2026-12-18': { startTime: '10:00', endTime: '18:00', earlyLoginWindow: 120, breaks: [{ type: 'lunch', name: 'Lunch', maxCount: 1 }] } }, attendance: [], leaveTypes: [{ code: 'CL', name: 'Casual' }] };
  let now = new Date('2026-12-18T04:30:00Z'), offline = false, failAfterCommit = false, block = false;
  const calls = [], receipts = new Map();
  const transport = async (url, options) => {
    calls.push({ url, ...options });
    if (offline) throw new Error('Network unavailable');
    if (url.endsWith('/api/auth/login')) return { status: 200, json: { success: true, data: { user } } };
    if (url.endsWith('/api/auth/me')) return { status: 200, json: { success: true, data: user } };
    if (url.endsWith('/api/desktop/snapshot')) return { status: 200, json: { success: true, data: snapshot } };
    if (url.endsWith('/api/desktop/sync')) {
      if (block) return { status: 409, json: { success: false, error: 'Attendance changed on the server' } };
      const op = options.body;
      if (!receipts.has(op.id)) receipts.set(op.id, { operationId: op.id, result: op.kind === 'attendance' ? { version: now.toISOString(), record: { date: op.payload.date, status: 'present' } } : { _id: 'request-id', status: 'pending' } });
      if (failAfterCommit) { failAfterCommit = false; throw new Error('Connection lost after commit'); }
      return { status: 200, json: { success: true, data: receipts.get(op.id) } };
    }
    throw new Error('Unexpected URL ' + url);
  };
  const create = () => new DesktopService({ store, transport, server: 'https://hrms-2-0-one.vercel.app', clock: () => now });
  let service = create();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get service() { return service; }, get store() { return store; }, user, snapshot, calls, receipts,
    login: () => service.login({ email: user.email, password: 'never-persist-this', pin: '123456' }),
    time: value => { now = new Date(value); }, offline: value => { offline = value; },
    failAfterCommit: () => { failAfterCommit = true; }, block: () => { block = true; },
    restart: () => { store.close(); store = new LocalStore(filename); service = create(); },
  };
}

test('automatic clock-out is durable offline, closes breaks at the deadline and queues exactly once while locked',async t=>{
  const f=fixture(t);await f.login();f.service.clockIn();f.service.updateWork({taskDetails:'Keep unfinished work'});f.service.breakAction({ruleIdx:0});
  const owner=f.service.owner;f.offline(true);f.service.lock();f.calls.length=0;
  f.time('2026-12-18T18:29:59Z');assert.equal(f.service.applyAutomaticClockOuts(),0);
  f.time('2026-12-18T18:30:00Z');assert.equal(f.service.applyAutomaticClockOuts(),1);
  assert.equal(f.service.owner,null);assert.equal(f.calls.length,0);
  const day=f.store.get(owner,'day:2026-12-18');assert.equal(day.clockOutAt,'2026-12-18T18:30:00.000Z');assert.equal(day.autoLoggedOut,true);
  assert.equal(day.breaks[0].end,'00:00');assert.equal(day.workProgress[0].endTime,'00:00');assert.equal(day.workProgress[0].taskDetails,'Keep unfinished work');
  assert.equal(f.service.applyAutomaticClockOuts(),0);assert.equal(f.store.pending(owner).length,1);
  const id=f.store.pending(owner)[0].id;f.restart();assert.equal(f.service.applyAutomaticClockOuts(),0);assert.equal(f.store.pending(owner)[0].id,id);
  f.service.unlock({pin:'123456'});f.offline(false);await f.service.sync();assert.equal(f.store.pending(owner).length,0);assert.equal(f.service.state().lastSyncAttempt.status,'success');
});

test('automatic clock-out uses the pinned overnight shift, zero buffer, and catches up after restart',async t=>{
  const f=fixture(t);f.snapshot.schedules['2026-12-18']={startTime:'22:00',endTime:'06:00',autoLogoutAfterShiftEnd:0};
  f.time('2026-12-18T16:30:00Z');await f.login();f.service.clockIn();const owner=f.service.owner;
  f.snapshot.schedules={};f.restart();f.time('2026-12-19T03:30:00Z');assert.equal(f.service.applyAutomaticClockOuts(),1);
  assert.equal(f.store.get(owner,'day:2026-12-18').clockOutAt,'2026-12-19T00:30:00.000Z');
});

test('automatic clock-out preserves an existing manual clock-out',async t=>{
  const f=fixture(t);await f.login();f.service.clockIn();f.time('2026-12-18T12:30:00Z');await f.service.clockOut();
  f.time('2026-12-19T12:30:00Z');assert.equal(f.service.applyAutomaticClockOuts(),0);assert.equal(f.service.state().days[0].clockOutAt,'2026-12-18T12:30:00.000Z');
});

test('automatic clock-out never guesses a missing schedule or creates employer attendance',async t=>{
  const f=fixture(t);await f.login();f.service.clockIn();const owner=f.service.owner;
  let day=f.store.get(owner,'day:2026-12-18');delete day.scheduleSnapshot;f.store.put(owner,'day:'+day.date,day);
  f.store.put(owner,'snapshot',{...f.snapshot,schedules:{}});f.time('2026-12-19T12:30:00Z');assert.equal(f.service.applyAutomaticClockOuts(),0);
  f.store.put(owner,'snapshot',f.snapshot);const account=f.store.get(owner,'account');account.user.role='super_admin';f.store.put(owner,'account',account);
  assert.equal(f.service.applyAutomaticClockOuts(),0);assert.equal(f.store.pending(owner).length,0);
});

test('a persisted SQLite day survives restart without any server request', async t => {
  const f = fixture(t); await f.login(); f.calls.length = 0; f.offline(true);
  f.service.clockIn(); f.service.updateWork({ taskDetails: 'Offline task', remarks: 'Saved', note: 'Day note' });
  assert.equal(f.calls.length, 0);
  f.restart(); const result = f.service.unlock({ pin: '123456' });
  assert.equal(result.days[0].workProgress[0].taskDetails, 'Offline task');
  assert.equal(result.days[0].clockOutAt, null);
  assert.equal(JSON.stringify(f.store.get(f.store.get('device', 'lastAccount'), 'account')).includes('never-persist-this'), false);
});

test('clock-out persists before the network attempt and retries the same operation ID', async t => {
  const f = fixture(t); await f.login(); f.service.clockIn(); f.offline(true);
  f.time('2026-12-18T12:30:00Z'); const result = await f.service.clockOut();
  assert.equal(result.days[0].clockOutAt, '2026-12-18T12:30:00.000Z');
  const pending = result.pending[0]; assert.equal(pending.kind, 'attendance');
  f.restart(); f.service.unlock({ pin: '123456' }); f.offline(false);
  const synced = await f.service.sync();
  assert.equal(synced.pending.length, 0); assert.equal(synced.days[0].dirty, false);
  assert.ok(f.receipts.has(pending.id));
});

test('a lost acknowledgement cannot submit a request twice', async t => {
  const f = fixture(t); await f.login(); f.failAfterCommit();
  const result = await f.service.submit({ kind: 'leave', payload: { typeCode: 'CL', from: '2026-12-21', to: '2026-12-21', reason: 'Personal appointment' } });
  assert.equal(result.pending.length, 1); const id = result.pending[0].id;
  await f.service.sync();
  assert.equal(f.receipts.size, 1); assert.ok(f.receipts.has(id));
  assert.equal(f.service.state().pending.length, 0);
});

test('leave and permission send immediately without uploading the open attendance day', async t => {
  const f = fixture(t); await f.login(); f.service.clockIn();
  await f.service.submit({ kind: 'leave', payload: { typeCode: 'CL', from: '2026-12-21', to: '2026-12-21', reason: 'Personal appointment' } });
  await f.service.submit({ kind: 'permission', payload: { requestType: 'permission', reason: 'Medical appointment', payload: { date: '2026-12-22', startTime: '10:00', endTime: '11:00' } } });
  assert.deepEqual(f.calls.filter(row => row.url.endsWith('/api/desktop/sync')).map(row => row.body.kind), ['leave', 'permission']);
  assert.equal(f.service.state().days[0].dirty, true);
});

test('Sync Now uploads an open day, then clock-out uploads a rebased closed day', async t => {
  const f = fixture(t); await f.login(); f.service.clockIn();
  await f.service.sync(); const first = [...f.receipts.values()][0];
  assert.equal(f.service.state().days[0].baseUpdatedAt, first.result.version);
  f.time('2026-12-18T12:30:00Z'); await f.service.clockOut();
  assert.equal(f.receipts.size, 2);
  assert.equal(f.service.state().pending.length, 0);
  const operations = f.calls.filter(row => row.url.endsWith('/api/desktop/sync'));
  assert.equal(operations[1].body.payload.baseUpdatedAt, first.result.version);
});

test('clock-out drains an older pending open-day operation before sending its final revision', async t => {
  const f = fixture(t); await f.login(); f.service.clockIn(); f.failAfterCommit();
  await f.service.sync(); assert.equal(f.service.state().pending.length, 1);
  f.time('2026-12-18T12:30:00Z'); await f.service.clockOut();
  assert.equal(f.receipts.size, 2); assert.equal(f.service.state().pending.length, 0);
  assert.equal(f.service.state().days[0].dirty, false);
});

test('server conflicts preserve the local day and remain visible without repeated writes', async t => {
  const f = fixture(t); await f.login(); f.service.clockIn(); f.block();
  f.time('2026-12-18T12:30:00Z'); const result = await f.service.clockOut();
  assert.equal(result.pending[0].status, 'blocked'); assert.equal(result.days[0].dirty, true);
  const count = f.calls.filter(row => row.url.endsWith('/api/desktop/sync')).length;
  await f.service.sync(); assert.equal(f.calls.filter(row => row.url.endsWith('/api/desktop/sync')).length, count);
});

test('every sync attempt persists its outcome, while failed retries do not advance last success', async t=>{
  const f=fixture(t);await f.login();f.service.clockIn();await f.service.sync();
  const success=f.service.state().lastSyncAttempt;assert.equal(success.status,'success');assert.equal(success.uploaded,1);
  const lastSuccess=f.service.state().lastSync;f.time('2026-12-18T05:30:00Z');f.service.updateWork({taskDetails:'New unsent work'});f.block();
  await f.service.sync({retryBlocked:true});const failed=f.service.state().lastSyncAttempt;
  assert.equal(failed.status,'failed');assert.equal(failed.remaining,1);assert.equal(f.service.state().lastSync,lastSuccess);
  const previousCalls=f.calls.length;await f.service.sync({retryBlocked:true});assert.ok(f.calls.length>previousCalls,'Explicit retry rechecks blocked operations');
  f.restart();f.service.unlock({pin:'123456'});assert.equal(f.service.state().lastSyncAttempt.status,'failed');
});

test('explicit sync closes older pending attendance before retrying a newer blocked day',async t=>{
  const f=fixture(t);await f.login();const owner=f.service.owner,dates=['2026-12-18','2026-12-17'];
  for(const date of dates){const day={date,clockInAt:date+'T04:30:00.000Z',clockOutAt:date+'T12:30:00.000Z',reason:'',baseUpdatedAt:null,workProgress:[],breaks:[],note:'',revision:1,dirty:true};f.store.put(owner,'day:'+date,day);const id=f.store.enqueue(owner,'attendance',day,{date,revision:1});f.store.failed(owner,id,'Another attendance day is open on the server',true);}
  const order=[];f.service.transport=async(url,options)=>{
    if(url.endsWith('/api/auth/me'))return {status:200,json:{success:true,data:f.user}};
    if(url.endsWith('/api/desktop/snapshot'))return {status:200,json:{success:true,data:f.snapshot}};
    order.push(options.body.payload.date);if(options.body.payload.date==='2026-12-18'&&!order.includes('2026-12-17'))return {status:409,json:{success:false,error:'Another attendance day is open'}};
    return {status:200,json:{success:true,data:{operationId:options.body.id,result:{version:'2026-12-18T13:00:00.000Z',record:{date:options.body.payload.date}}}}};
  };
  await f.service.sync({retryBlocked:true});assert.deepEqual(order,['2026-12-17','2026-12-18']);assert.equal(f.service.state().lastSyncAttempt.status,'success');assert.equal(f.store.pending(owner).length,0);
});

test('request-only synchronization cannot claim all attendance was synchronized',async t=>{
  const f=fixture(t);await f.login();f.service.clockIn();await f.service.submit({kind:'leave',payload:{typeCode:'CL',from:'2026-12-19',to:'2026-12-19',reason:'Medical appointment'}});
  assert.equal(f.service.state().lastSync,null);assert.equal(f.service.state().lastSyncAttempt,null);assert.equal(f.service.activeDay().dirty,true);
});

test('two devices can adopt server attendance without losing their different local clock times or work', async t => {
  const devices=[fixture(t),fixture(t)];
  for(const [index,f] of devices.entries()) {
    await f.login();f.time(index?'2026-12-18T04:45:00Z':'2026-12-18T04:30:00Z');f.service.clockIn();
    f.service.updateWork({taskDetails:'Work on device '+index});f.block();f.time('2026-12-18T12:30:00Z');await f.service.clockOut();
    f.snapshot.attendance=[{date:'2026-12-18',clockIn:'10:10',clockOut:'18:00',updatedAt:'2026-12-18T12:31:00Z',workProgress:[]}];
    const day=f.service.state().days[0],row=f.store.pending(f.service.owner)[0];
    await f.service.resolveConflict({operationId:row.id,localRevision:day.revision,serverVersion:'2026-12-18T12:31:00.000Z'});
    assert.equal(f.service.state().pending.length,0);assert.equal(f.service.state().days.length,0);
    const backup=f.service.state().recoveryCopies[0];assert.equal(backup.localDay.clockInAt,index?'2026-12-18T04:45:00.000Z':'2026-12-18T04:30:00.000Z');
    assert.equal(backup.localDay.workProgress[0].taskDetails,'Work on device '+index);assert.equal(backup.uploads[0].id,row.id);
    assert.equal(f.snapshot.attendance[0].clockIn,'10:10');
    const count=f.calls.filter(call=>call.url.endsWith('/api/desktop/sync')).length;await f.service.sync();
    assert.equal(f.calls.filter(call=>call.url.endsWith('/api/desktop/sync')).length,count,'Recovery must not overwrite or re-upload attendance');
    f.restart();f.service.unlock({pin:'123456'});assert.equal(f.service.state().recoveryCopies.length,1,'Recovery work survives restart');
  }
});

test('automatic recovery archives impossible legacy times when all work is already online',async t=>{
  const f=fixture(t);await f.login();f.service.clockIn();f.service.updateWork({taskDetails:'Already saved work'});const owner=f.service.owner;
  const day=f.store.get(owner,'day:2026-12-18');day.clockOutAt='2026-12-21T04:30:00Z';f.service.saveDay(day);f.service.queueDays();const upload=f.store.pending(owner)[0];f.store.failed(owner,upload.id,'Invalid device clock times',true);
  f.snapshot.attendance=[{date:day.date,clockIn:'10:00',clockOut:'00:00',updatedAt:'2026-12-21T05:00:00Z',workProgress:structuredClone(day.workProgress),breaks:[]}];
  f.time('2026-12-21T06:00:00Z');await f.service.sync();
  const state=f.service.state();assert.equal(state.pending.length,0);assert.equal(state.lastSyncAttempt.recovered,1);assert.equal(state.lastSyncAttempt.status,'success');assert.equal(state.recoveryCopies[0].automatic,true);assert.equal(state.recoveryCopies[0].localDay.clockOutAt,day.clockOutAt);assert.equal(state.recoveryCopies[0].uploads[0].id,upload.id);
  assert.equal(f.calls.filter(call=>call.url.endsWith('/api/desktop/sync')).length,0,'Recovery does not rewrite server attendance');
  f.restart();f.service.unlock({pin:'123456'});assert.equal(f.service.state().recoveryCopies.length,1);
});

test('automatic recovery preserves an explicit post-clock-out task correction until its status is online',async t=>{
  const f=fixture(t);await f.login();f.service.clockIn();f.service.updateWork({taskDetails:'Completed after clock-out'});
  const owner=f.service.owner,day=f.store.get(owner,'day:2026-12-18');day.clockOutAt='2026-12-18T12:30:00Z';day.closedWorksheetEdit=true;
  day.workProgress[0]={...day.workProgress[0],endTime:'18:00',status:'completed',carriedForward:false,completedAt:'18:00',completedDate:day.date,tries:1};
  f.service.saveDay(day);f.service.queueDays();const upload=f.store.pending(owner)[0];f.store.failed(owner,upload.id,'Attendance changed on the server',true);
  f.snapshot.attendance=[{date:day.date,clockIn:'10:00',clockOut:'18:00',updatedAt:'2026-12-18T13:00:00Z',workProgress:[{...day.workProgress[0],status:'pending',carriedForward:true}],breaks:[]}];
  assert.equal((await f.service.recoverCoveredAttendance()).length,0);assert.equal(f.store.pending(owner).length,1);
  assert.equal(f.store.get(owner,'day:'+day.date).workProgress[0].status,'completed');assert.equal(f.service.state().recoveryCopies.length,0);
  f.snapshot.attendance[0].workProgress=structuredClone(day.workProgress);
  assert.equal((await f.service.recoverCoveredAttendance()).length,1);assert.equal(f.store.pending(owner).length,0);
});

test('automatic recovery refuses missing task text, notes, break edits and valid manual time conflicts',async t=>{
  for(const difference of ['task','note','break','clock','unknownRow']){
    const f=fixture(t);await f.login();f.service.clockIn();f.service.updateWork({taskDetails:'Saved task'});const owner=f.service.owner,day=f.store.get(owner,'day:2026-12-18');day.clockOutAt='2026-12-18T12:30:00Z';
    f.snapshot.attendance=[{date:day.date,clockIn:'10:00',clockOut:difference==='clock'?'19:00':'18:00',updatedAt:'2026-12-18T13:00:00Z',workProgress:structuredClone(day.workProgress),breaks:[],note:''}];
    if(difference==='task')day.workProgress[0].taskDetails='Unsent local task';if(difference==='note')day.note='Unsent note';if(difference==='break')day.breaks=[{type:'lunch',start:'13:00',end:'14:00'}];
    if(difference==='unknownRow')day.workProgress.push({type:'legacy',taskDetails:'Unsent work',startTime:'11:00'});
    f.service.saveDay(day);f.service.queueDays();f.store.failed(owner,f.store.pending(owner)[0].id,'Attendance changed on the server',true);
    await f.service.sync();assert.equal(f.store.pending(owner).length,1,difference);assert.equal(f.store.list(owner,'recovery:').length,0,difference);assert.ok(f.store.get(owner,'day:'+day.date));
  }
});

test('the first rejected upload automatically recovers when a newer closed server copy contains its work',async t=>{
  const f=fixture(t);await f.login();f.service.clockIn();f.service.updateWork({taskDetails:'Already online'});const day=f.store.get(f.service.owner,'day:2026-12-18');
  f.snapshot.attendance=[{date:day.date,clockIn:'10:00',clockOut:'18:00',updatedAt:'2026-12-18T13:00:00Z',workProgress:structuredClone(day.workProgress),breaks:[]}];
  f.block();await f.service.sync();const state=f.service.state();assert.equal(state.pending.length,0);assert.equal(state.lastSyncAttempt.recovered,1);assert.equal(state.lastSyncAttempt.status,'success');assert.equal(state.lastError,'');assert.equal(state.recoveryCopies.length,1);
});

test('automatic recovery preserves duplicate local tasks and stops on archive failure or a local edit during refresh',async t=>{
  for(const problem of ['duplicate','disk','edit','identity','offline']){
    const f=fixture(t);await f.login();f.service.clockIn();const owner=f.service.owner,day=f.store.get(owner,'day:2026-12-18');
    f.snapshot.attendance=[{date:day.date,clockIn:'10:00',clockOut:'18:00',updatedAt:'2026-12-18T13:00:00Z',workProgress:structuredClone(day.workProgress),breaks:[]}];
    if(problem==='duplicate'){day.workProgress.push(structuredClone(day.workProgress[0]));f.service.saveDay(day);}
    f.service.queueDays();f.store.failed(owner,f.store.pending(owner)[0].id,'Attendance changed on the server',true);
    if(problem==='disk'){const put=f.store.put.bind(f.store);f.store.put=(owner,key,value)=>{if(key.startsWith('recovery:'))throw Error('Disk full');return put(owner,key,value);};}
    if(problem==='identity')f.snapshot.user={...f.user,_id:'507f1f77bcf86cd799439099'};
    if(problem==='offline')f.offline(true);
    if(problem==='edit'){const transport=f.service.transport;f.service.transport=async(url,options)=>{if(url.endsWith('/api/desktop/snapshot'))f.service.updateWork({taskDetails:'Edited while refreshing'});return transport(url,options);};}
    await f.service.sync();assert.equal(f.store.pending(owner).length,1,problem);assert.equal(f.store.list(owner,'recovery:').length,0,problem);assert.ok(f.store.get(owner,'day:'+day.date));
  }
});

test('conflict recovery rejects stale server/local versions, another account and offline recovery', async t => {
  const f=fixture(t);await f.login();f.service.clockIn();f.block();await f.service.sync();
  const owner=f.service.owner,row=f.store.pending(owner)[0],revision=f.service.activeDay().revision;
  f.snapshot.attendance=[{date:'2026-12-18',clockIn:'10:00',clockOut:null,updatedAt:'2026-12-18T05:00:00Z'}];
  const options={operationId:row.id,localRevision:revision,serverVersion:'2026-12-18T05:00:00.000Z'};
  await assert.rejects(f.service.resolveConflict({...options,serverVersion:'2026-12-18T04:00:00.000Z'}),/server record changed/);
  await assert.rejects(f.service.resolveConflict({...options,localRevision:revision-1}),/Local work changed/);
  f.offline(true);await assert.rejects(f.service.resolveConflict(options),/Network/);f.offline(false);
  f.snapshot.user={...f.user,_id:'507f1f77bcf86cd799439099'};await assert.rejects(f.service.resolveConflict(options),/same employee/);
  assert.equal(f.store.pending(owner).length,1);assert.equal(f.store.list(owner,'recovery:').length,0);assert.ok(f.service.activeDay());
});

test('a failed recovery archive write rolls back the queue and active day together', async t => {
  const f=fixture(t);await f.login();f.service.clockIn();f.block();await f.service.sync();
  const owner=f.service.owner,row=f.store.pending(owner)[0],revision=f.service.activeDay().revision;
  f.snapshot.attendance=[{date:'2026-12-18',clockIn:'10:00',updatedAt:'2026-12-18T05:00:00Z'}];
  const original=f.store.put.bind(f.store);f.store.put=(owner,key,value)=>{if(key.startsWith('recovery:'))throw new Error('Disk full');return original(owner,key,value);};
  await assert.rejects(f.service.resolveConflict({operationId:row.id,localRevision:revision,serverVersion:'2026-12-18T05:00:00.000Z'}),/Disk full/);
  assert.equal(f.store.pending(owner)[0].status,'blocked');assert.ok(f.service.activeDay());assert.equal(f.service.state().recoveryCopies.length,0);
});

test('the local cache requires PIN unlock and blocks expired offline access', async t => {
  const f = fixture(t); await f.login(); f.service.lock();
  assert.throws(() => f.service.unlock({ pin: '000000' }), /Incorrect/);
  assert.throws(() => f.service.clockIn(), /Unlock/);
  f.time('2026-12-26T04:30:00Z'); assert.throws(() => f.service.unlock({ pin: '123456' }), /renew offline/);
});

test('a mismatched remote account cannot receive the SQLite outbox', async t => {
  const f = fixture(t); await f.login(); f.service.clockIn(); f.failAfterCommit();
  await f.service.sync(); f.user._id = '507f1f77bcf86cd799439099';
  const before = f.calls.filter(row => row.url.endsWith('/api/desktop/sync')).length;
  const result = await f.service.sync();
  assert.match(result.lastError, /same employee/);
  assert.equal(f.calls.filter(row => row.url.endsWith('/api/desktop/sync')).length, before);
});

test('local transactions roll back day and outbox together', t => {
  const f = fixture(t);
  assert.throws(() => f.store.transaction(() => { f.store.put('a', 'day:test', { note: 'must roll back' }); f.store.enqueue('a', 'leave', {}); throw new Error('disk action failed'); }));
  assert.equal(f.store.get('a', 'day:test'), null); assert.deepEqual(f.store.pending('a'), []);
});

test('SQLite records and queued writes are isolated by employee owner', t => {
  const f = fixture(t); f.store.put('alice', 'snapshot', { secret: 1 }); f.store.enqueue('alice', 'leave', { reason: 'private' });
  assert.equal(f.store.get('bob', 'snapshot'), null); assert.equal(f.store.pending('bob').length, 0);
});

test('server configuration rejects insecure and credential-bearing remote URLs', () => {
  assert.equal(normalizeServer('https://hrms.example.com/'), 'https://hrms.example.com');
  assert.throws(() => normalizeServer('http://hrms.example.com/'));
  assert.throws(() => normalizeServer('https://admin:password@hrms.example.com/'));
  assert.throws(() => normalizeServer('https://hrms.example.com/other'));
});

test('break limits and completed work persist locally without server traffic', async t => {
  const f = fixture(t); await f.login(); f.service.clockIn(); f.calls.length = 0;
  f.service.updateWork({ taskDetails: 'Finish monthly report' }); f.service.endTask();
  f.service.breakAction({ ruleIdx: 0 }); f.service.breakAction({ end: true });
  assert.throws(() => f.service.breakAction({ ruleIdx: 0 }), /daily limit/);
  assert.equal(f.service.state().days[0].workProgress[0].status, 'completed'); assert.equal(f.calls.length, 0);
});

test('overnight clock-in uses the previous downloaded shift day', async t => {
  const f = fixture(t); await f.login();
  const owner = f.store.get('device', 'lastAccount');
  f.snapshot.schedules['2026-12-17'] = { startTime: '22:00', endTime: '06:00' };
  f.store.put(owner, 'snapshot', f.snapshot); f.time('2026-12-17T20:30:00Z');
  assert.equal(f.service.clockIn().days[0].date, '2026-12-17');
});

test('local encryption survives reopening and detects tampered ciphertext', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hrms-crypto-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storage = { isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async text => Buffer.from(text), decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }) };
  const codec = await encryptedCodec(storage, join(dir, 'key'));
  const value = codec.encode({ task: 'Confidential work' });
  assert.equal(value.includes(Buffer.from('Confidential work')), false);
  assert.deepEqual(codec.decode(value), { task: 'Confidential work' });
  const reopened = await encryptedCodec(storage, join(dir, 'key'));
  assert.deepEqual(reopened.decode(value), { task: 'Confidential work' });
  const changed = Buffer.from(value); changed[changed.length - 1] ^= 1;
  assert.throws(() => reopened.decode(changed));
});

test('approved backend migration preserves pending attendance IDs and local work', async t => {
  const f = fixture(t); await f.login(); const previousOwner = f.service.owner;
  f.service.clockIn(); f.service.updateWork({ taskDetails: 'Work waiting on the old backend' });
  f.offline(true); f.time('2026-12-18T12:30:00Z'); await f.service.clockOut();
  const id = f.store.pending(previousOwner)[0].id;
  const oldServer = f.service.server; f.service.lock(); f.offline(false);
  f.snapshot.previousServerOrigins = [oldServer];
  const moved = await f.service.login({ email: f.user.email, password: 'test-only', pin: '123456', server: 'https://new-backend.example' });
  assert.notEqual(f.service.owner, previousOwner);
  assert.equal(moved.pending[0].id, id); assert.equal(moved.days[0].workProgress[0].taskDetails, 'Work waiting on the old backend');
  assert.equal(f.store.pending(previousOwner).length, 0);
  assert.equal(f.store.get(previousOwner, 'account').migratedTo, 'https://new-backend.example');
  await f.service.sync(); assert.equal(f.service.state().pending.length, 0); assert.ok(f.receipts.has(id));
});

test('a different backend cannot silently take pending local data without an approved origin', async t => {
  const f = fixture(t); await f.login(); const previousOwner = f.service.owner;
  f.service.clockIn(); f.offline(true); f.time('2026-12-18T12:30:00Z'); await f.service.clockOut();
  f.service.lock(); f.offline(false);
  const state = await f.service.login({ email: f.user.email, password: 'test-only', pin: '123456', server: 'https://different-backend.example' });
  assert.equal(state.pending.length, 0); assert.equal(f.store.pending(previousOwner).length, 1);
});
