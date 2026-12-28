const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { LocalStore } = require('../desktop/store.cjs');
const { DesktopService } = require('../desktop/service.cjs');
const { InterfaceBridge, wallInstant } = require('../desktop/interface-bridge.cjs');
const { startGateway } = require('../desktop/gateway.cjs');

function fixture(t) {
  const store = new LocalStore(':memory:'); t.after(() => store.close());
  const user = { _id: '507f1f77bcf86cd799439011', role: 'employee', name: 'Existing UI employee', joinDate: '2020-01-01' };
  const snapshot = { user, settings: { timezone: 'Asia/Kolkata' }, schedules: { '2026-12-18': { _id: '507f1f77bcf86cd799439012', name: 'Morning', startTime: '10:00', endTime: '18:00', breaks: [{ type: 'lunch', name: 'Lunch', maxDuration: 60, maxCount: 1 }] } }, attendance: [], requests: [], leaves: [], payrolls: [] };
  const calls = [], receipts = new Map(); let offline = false;
  const transport = async (url, options) => {
    if (offline) throw new Error('Network unavailable');
    if (url.endsWith('/api/auth/me')) return { status: 200, json: { success: true, data: user } };
    if (url.endsWith('/api/desktop/snapshot')) return { status: 200, json: { success: true, data: snapshot } };
    if (url.endsWith('/api/desktop/sync')) {
      calls.push({ url, ...options }); const op = options.body;
      if (!receipts.has(op.id)) receipts.set(op.id, { operationId: op.id, result: op.kind === 'attendance' ? { version: new Date().toISOString(), record: { status: 'present' } } : { request: { _id: op.id, status: 'pending' }, warning: 'Original server warning' } });
      return { status: 200, json: { success: true, data: receipts.get(op.id) } };
    }
    return { status: 200, json: { success: true, data: {} } };
  };
  const service = new DesktopService({ store, transport, clock: () => new Date('2026-12-18T04:30:00Z') });
  service.owner = 'employee';
  store.put('employee', 'account', { user, validUntil: '2027-01-01', server: service.server });
  store.put('employee', 'snapshot', snapshot);
  const raw = async (url, options) => {
    calls.push({ url, ...options }); if (offline) throw new Error('Network unavailable');
    if (url.endsWith('/api/profile/avatar')) return { status:200,headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify({success:true,data:{profilePhoto:options.method === 'DELETE' ? '' : '/uploads/profile-photos/test.jpg'}})) };
    if (url.includes('/api/reports')) return { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=report.xlsx' }, body: Buffer.from([80,75,3,4,0,255]) };
    return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ success: true, data: { originalEndpoint: url } })) };
  };
  const bridge = new InterfaceBridge(service, raw);
  const send = (url, method = 'GET', payload, headers = {}) => bridge.handle({ url, method, headers: { 'content-type': 'application/json', ...headers }, body: payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload)) });
  return { store, service, bridge, snapshot, calls, receipts, send, offline: value => { offline = value; } };
}
const json = result => JSON.parse(result.body.toString()).data;

test('native sync and parallel page reads share a single rotating session refresh', async t => {
  const f=fixture(t);let authenticated=false,refreshes=0;
  f.service.transport=async url=>{
    if(url.endsWith('/api/auth/refresh')) {
      refreshes++;await new Promise(resolve=>setTimeout(resolve,20));
      if(refreshes>1)return {status:401,json:{success:false,error:'Refresh token replay'}};
      authenticated=true;return {status:200,json:{success:true,data:{}}};
    }
    return authenticated?{status:200,json:{success:true,data:f.snapshot.user}}:{status:401,json:{success:false,error:'Expired'}};
  };
  f.bridge.rawTransport=async()=>({status:authenticated?200:401,headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify(authenticated?{success:true,data:[]}:{success:false,error:'Expired'}))});
  await Promise.all([f.service.request('/api/auth/me'),f.bridge.remote('/api/dashboard','GET',{},null,true),f.bridge.remote('/api/tasks','GET',{},null,true)]);
  assert.equal(refreshes,1,'A rotating refresh token must only be used once');assert.equal(f.service.owner,'employee');
});

test('a fresh server clock-in is adopted instead of creating a different local clock-in', async t => {
  const f=fixture(t);
  f.snapshot.attendance=[{_id:'server-day',date:'2026-12-18',clockIn:'09:45',clockOut:null,updatedAt:'2026-12-18T04:15:00Z',workProgress:[],breaks:[]}];
  const result=await f.send('/api/attendance/clock','POST',{action:'in',clientTime:'2026-12-18T04:30:00Z'});
  assert.equal(result.status,200);assert.equal(json(result).alreadyClockedIn,true);
  assert.equal(f.service.wall(f.service.activeDay().clockInAt).time,'09:45');assert.equal(f.service.activeDay().dirty,false);
});

test('saved account names are available while an asynchronous sign-out finishes, without credential data', t => {
  const f=fixture(t),accounts=f.bridge.status().accounts;
  assert.equal(accounts.length,1);assert.equal(accounts[0].name,'Existing UI employee');
  assert.equal(accounts[0].credential,undefined);assert.equal(accounts[0].pin,undefined);
});

test('profile photo upload and removal refresh the local account before reloading the existing UI', async t => {
  const f=fixture(t);
  assert.equal((await f.send('/api/profile/avatar','POST')).status,200);
  assert.equal(f.service.account().user.profilePhoto,'/uploads/profile-photos/test.jpg');
  assert.equal(json(await f.send('/api/auth/bootstrap')).user.profilePhoto,'/uploads/profile-photos/test.jpg');
  assert.equal((await f.send('/api/profile/avatar','DELETE')).status,200);
  assert.equal(f.service.getSnapshot().user.profilePhoto,'');
});

test('the current attendance API saves worksheet rows in SQLite without cloud calls', async t => {
  const f = fixture(t); f.offline(true);
  const started = await f.send('/api/attendance/clock', 'POST', { action: 'in', clientTime: '2026-12-18T04:30:00Z' });
  assert.equal(started.status, 200); const record = json(started).record;
  assert.equal(record.clockIn, '10:00'); assert.ok(record.workProgress.length);
  const saved = await f.send('/api/attendance', 'PUT', { date: record.date, timelineRevision: record.timelineRevision, workProgress: [{ _id: 'ui-row', type: 'task', taskDetails: 'Existing worksheet', startTime: '10:00', endTime: null, status: 'work_in_progress', remarks: 'Local notes', feedback: '', carriedForward: false, completedAt: null }] });
  assert.equal(saved.status, 200);
  const rows = json(await f.send('/api/attendance?scope=my&date=2026-12-18'));
  assert.equal(rows[0].workProgress[0].taskDetails, 'Existing worksheet'); assert.equal(f.calls.length, 0);
  const finished = await f.send('/api/attendance/clock', 'POST', { action: 'out' }); assert.equal(finished.status, 200);
  const operation = f.store.pending('employee')[0].operation;
  assert.equal(operation.payload.workProgress[0]._id, undefined); assert.equal(operation.payload.workProgress[0].feedback, undefined);
  assert.equal(operation.payload.workProgress[0].carriedForward, false); assert.ok(operation.payload.clockOutAt);
});

test('a synchronized clock-out still permits local completion of its last task and later sync',async t=>{
  const f=fixture(t);const opened=json(await f.send('/api/attendance/clock','POST',{action:'in'})).record;
  const closed=json(await f.send('/api/attendance/clock','POST',{action:'out',clientTime:'2026-12-18T13:30:00Z'})).record;
  const saved=f.store.get('employee','day:'+opened.date);assert.equal(saved.dirty,false);const version=saved.baseUpdatedAt;
  f.offline(true);
  const rows=closed.workProgress.map(row=>({...row,status:'completed',carriedForward:false,completedAt:'19:00',completedDate:opened.date,tries:1}));
  const edited=await f.send('/api/attendance','PUT',{date:opened.date,timelineRevision:closed.timelineRevision,workProgress:rows});
  assert.equal(edited.status,200);assert.equal(json(edited).workProgress[0].status,'completed');
  assert.equal(json(edited).clockOut,closed.clockOut);assert.equal(f.service.activeDay(),undefined);
  const local=f.store.get('employee','day:'+opened.date);assert.equal(local.dirty,true);assert.equal(local.closedWorksheetEdit,true);
  f.service.queueDays();await f.service.sync();const queued=f.store.pending('employee')[0];assert.equal(queued.operation.payload.baseUpdatedAt,version);
  assert.equal(queued.operation.payload.workProgress[0].status,'completed');assert.equal(queued.operation.payload.workProgress[0].carriedForward,false);
  assert.equal(queued.operation.payload.clockOutAt,'2026-12-18T13:30:00.000Z');
  f.offline(false);await f.service.sync();assert.equal(f.store.pending('employee').length,0);
  assert.equal(f.calls.filter(call=>call.url.endsWith('/api/desktop/sync')).at(-1).body.payload.workProgress[0].status,'completed');
});

test('closed-day corrections preserve an immutable pending clock-out before uploading the newer task status',async t=>{
  const f=fixture(t);f.offline(true);const opened=json(await f.send('/api/attendance/clock','POST',{action:'in'})).record;
  const closed=json(await f.send('/api/attendance/clock','POST',{action:'out',clientTime:'2026-12-18T12:30:00Z'})).record;
  const original=f.store.pending('employee')[0];assert.equal(original.operation.payload.workProgress[0].status,'pending');
  const rows=closed.workProgress.map(row=>({...row,status:'completed',carriedForward:false}));
  assert.equal((await f.send('/api/attendance','PUT',{date:opened.date,timelineRevision:closed.timelineRevision,workProgress:rows})).status,200);
  assert.equal(f.store.pending('employee')[0].operation.payload.workProgress[0].status,'pending');
  f.offline(false);await f.service.sync();const uploads=f.calls.filter(call=>call.url.endsWith('/api/desktop/sync'));
  assert.equal(uploads.length,2);assert.equal(uploads[0].body.id,original.id);
  assert.equal(uploads[1].body.payload.workProgress[0].status,'completed');assert.equal(uploads[1].body.payload.clockOutAt,original.operation.payload.clockOutAt);
  assert.equal(f.store.pending('employee').length,0);
});

test('a downloaded closed overnight worksheet can be corrected offline without reopening attendance',async t=>{
  const f=fixture(t),date='2026-12-18',version='2026-12-19T04:00:00.000Z';
  f.snapshot.attendance=[{date,clockIn:'10:00',clockOut:'01:00',updatedAt:version,timelineRevision:7,workProgress:[{type:'task',taskDetails:'Last task',startTime:'18:00',endTime:'01:00',status:'pending',carriedForward:true}],breaks:[]}];
  f.store.put('employee','snapshot',f.snapshot);
  f.offline(true);const rows=f.snapshot.attendance[0].workProgress.map(row=>({...row,status:'completed',carriedForward:false}));
  const stale=await f.send('/api/attendance','PUT',{date,timelineRevision:6,workProgress:rows});assert.equal(stale.status,409);
  assert.equal(f.store.get('employee','day:'+date).workProgress[0].status,'pending');
  const edited=await f.send('/api/attendance','PUT',{date,timelineRevision:7,workProgress:rows});assert.equal(edited.status,200);
  const local=f.store.get('employee','day:'+date);assert.equal(local.clockOutAt,'2026-12-18T19:30:00.000Z');
  assert.equal(local.baseUpdatedAt,version);assert.equal(f.service.activeDay(),undefined);assert.equal(f.calls.length,0);
});

test('all existing module endpoints remain available and repeated reads use SQLite', async t => {
  const f = fixture(t);
  for (const url of ['/api/finance/clients','/api/inventory','/api/recruitment/jobs','/api/core/profiles','/api/projects','/api/performance/goals','/api/documents','/api/payroll?month=2026-11&scope=all']) {
    const initial = await f.send(url); assert.equal(initial.status, 200); const count = f.calls.length;
    f.offline(true); const cached = await f.send(url); assert.deepEqual(json(cached), json(initial)); assert.equal(f.calls.length, count); f.offline(false);
  }
});
test('saving notes retains the existing timeline revision for subsequent task saves', async t => {
  const f = fixture(t); const started = json(await f.send('/api/attendance/clock','POST',{action:'in'})).record;
  const notes = json(await f.send('/api/attendance','PUT',{date:started.date,note:'Day notes without timeline edits'}));
  assert.equal(notes.timelineRevision, started.timelineRevision);
  const task = await f.send('/api/attendance','PUT',{date:started.date,timelineRevision:started.timelineRevision,workProgress:started.workProgress});
  assert.equal(task.status,200); assert.equal(json(task).note,'Day notes without timeline edits');
});

test('approval and payroll writes require online service and are never blindly replayed', async t => {
  const f = fixture(t); f.offline(true);
  const result = await f.send('/api/payroll/run', 'POST', { month: '2026-11' }); assert.equal(result.status, 503);
  assert.equal(f.store.pending('employee').length, 0); assert.equal(f.store.list('employee','online-draft:').length, 1);
  f.offline(false); await f.service.sync(); assert.equal(f.calls.filter(call => call.url.endsWith('/api/payroll/run')).length, 1);
});

test('leave and permission preserve the original response and queue clearly while offline', async t => {
  const f = fixture(t);
  const submitted = await f.send('/api/self-service/requests','POST',{ requestType: 'permission', reason: 'Medical appointment', payload: { date: '2026-12-19', startTime: '10:00', endTime: '11:00' } });
  assert.equal(submitted.status, 201); assert.equal(json(submitted).request.status, 'pending'); assert.equal(json(submitted).warning, 'Original server warning');
  f.offline(true);
  const queued = await f.send('/api/leave','POST',{ typeCode: 'CL', from: '2026-12-21', to: '2026-12-21', reason: 'Personal appointment' });
  assert.equal(queued.status, 202); assert.equal(json(queued).status, 'pending_sync');
  assert.equal(json(await f.send('/api/leave?scope=my'))[0].desktopPending, true);
});

test('team reads and impersonation retain their central scope and cannot mutate locally', async t => {
  const f = fixture(t); f.service.clockIn();
  const team = await f.send('/api/attendance?scope=team'); assert.match(json(team).originalEndpoint, /scope=team/);
  const impersonated = await f.send('/api/attendance?scope=my', 'GET', undefined, { 'x-impersonate': 'another-user' });
  assert.ok(json(impersonated).originalEndpoint);
  const denied = await f.send('/api/attendance/clock', 'POST', { action: 'out' }, { 'x-impersonate': 'another-user' });
  assert.equal(denied.status, 403); assert.equal(f.service.activeDay().clockOutAt, null);
  const other = await f.send('/api/attendance','PUT',{ userId: 'another-user', date: '2026-12-18', note: 'Other employee edit' });
  assert.ok(json(other).originalEndpoint); assert.equal(f.service.activeDay().note, '');
});

test('binary exports and multipart uploads pass through without conversion', async t => {
  const f = fixture(t); const download = await f.send('/api/reports?type=xlsx');
  assert.deepEqual(download.body, Buffer.from([80,75,3,4,0,255])); assert.match(download.headers['content-disposition'], /report.xlsx/);
  const upload = Buffer.from('--boundary\r\nfile-bytes\0\xff');
  await f.bridge.handle({ url: '/api/documents', method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=boundary' }, body: upload });
  assert.deepEqual(f.calls.at(-1).body, upload); assert.match(f.calls.at(-1).headers['content-type'], /boundary=boundary/);
});

test('password recovery works before login and auth passwords never enter drafts', async t => {
  const f = fixture(t); f.service.lock();
  assert.equal((await f.send('/api/auth/forgot-password','POST',{ email: 'test@example.invalid' })).status, 200);
  assert.equal(f.store.list('employee','online-draft:').length, 0);
});

test('sensitive fields are redacted from offline drafts while the online payload remains intact', async t => {
  const f = fixture(t); f.offline(true);
  await f.send('/api/employees','POST',{ name: 'New Person', password: 'do-not-store', settings: { smtpSecret: 'private' } });
  const saved = f.store.list('employee','online-draft:')[0].value;
  assert.equal(saved.data.password, '[redacted]'); assert.equal(saved.data.settings.smtpSecret, '[redacted]');
  assert.equal(JSON.parse(f.calls.at(-1).body.toString()).password, 'do-not-store');
});

test('an existing web clock-in can continue in the same EXE worksheet', async t => {
  const f = fixture(t);
  f.snapshot.attendance.push({ _id: 'server-row', userId: f.snapshot.user._id, date: '2026-12-18', clockIn: '10:00', clockOut: null, updatedAt: '2026-12-18T04:30:00.000Z', timelineRevision: 5, workProgress: [], breaks: [] });
  f.store.put('employee','snapshot',f.snapshot);
  const result = await f.send('/api/attendance','PUT',{ date: '2026-12-18', timelineRevision: 5, workProgress: [] });
  assert.equal(result.status, 200); assert.equal(f.service.activeDay().clockInAt, '2026-12-18T04:30:00.000Z');
  assert.equal(wallInstant('2026-12-18','02:00','Asia/Kolkata'), '2026-12-17T20:30:00.000Z');
});

test('loopback gateway protects SQLite APIs and forwards the current UI routes only', async t => {
  const visited = [];
  const next = http.createServer((req,res) => { visited.push(req.url); res.end('Existing HRMS interface'); });
  await new Promise(resolve => next.listen(0,'127.0.0.1',resolve));
  const bridge = { service:{server:'https://hrms-2-0-gamma.vercel.app'}, handle: async () => ({ status: 200, headers: { 'content-type':'application/json' }, body: Buffer.from('{"local":true}') }) };
  const gateway = await startGateway({ nextPort: next.address().port, bridge });
  t.after(async () => { await new Promise(resolve => gateway.server.close(resolve)); await new Promise(resolve => next.close(resolve)); });
  assert.equal((await fetch(gateway.origin + '/api/dashboard')).status, 403);
  const started = await fetch(gateway.startUrl, { redirect: 'manual' });
  const cookie = started.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(gateway.origin + '/dashboard',{ headers:{cookie} })).status, 200);
  assert.equal((await fetch(gateway.origin + '/api/dashboard',{ headers:{cookie} })).status, 200);
  assert.equal((await fetch(gateway.origin + '/api/dashboard',{ headers:{cookie,origin:'https://unrelated.example'} })).status, 403);
  const uploaded = await fetch(gateway.origin+'/uploads/project-documents/example.pdf',{headers:{cookie},redirect:'manual'});
  assert.equal(uploaded.status,302);
  assert.equal(uploaded.headers.get('location'),'https://hrms-2-0-gamma.vercel.app/uploads/project-documents/example.pdf');
  assert.deepEqual(visited, ['/dashboard']);
});
