import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

test('desktop API uses the actual attendance rules and atomic MongoDB receipts', { timeout: 240000 }, async t => {
  const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.11' }, replSet: { count: 1, storageEngine: 'wiredTiger' }, instanceOpts: [{ ip: '127.0.0.1' }] });
  const dir = await mkdtemp(path.resolve('node_modules/.hrms-desktop-test-'));
  t.after(async () => { await mongoose.disconnect(); await repl.stop(); await rm(dir, { recursive: true, force: true }); });
  process.env.MONGODB_URI = repl.getUri('hrms_desktop_test');
  process.env.JWT_SECRET = 'desktop-integration-test-secret-only-not-production';
  process.env.NODE_ENV = 'test';
  const outfile = path.join(dir, 'routes.cjs');
  await build({ stdin: { contents: `
    export { POST as sync } from './src/app/api/desktop/sync/route.js';
    export { GET as snapshot } from './src/app/api/desktop/snapshot/route.js';
    export { signToken } from './src/lib/jwt.js';
    export { default as connect } from './src/lib/db.js';
    export { default as User } from './src/lib/models/User.js';
    export { default as Shift } from './src/lib/models/Shift.js';
    export { default as Attendance } from './src/lib/models/Attendance.js';
    export { default as Receipt } from './src/lib/models/DesktopReceipt.js';
    export { Leave, SelfServiceRequest, SystemConfig } from './src/lib/models/index.js';
  `, resolveDir: path.resolve('.') }, bundle: true, platform: 'node', format: 'cjs', target: 'node22', packages: 'external', outfile, logLevel: 'silent' });
  const api = createRequire(import.meta.url)(outfile);
  await api.connect();
  // Ensure model collection creation and indexes complete outside transactions.
  for (const model of Object.values(mongoose.models)) {
    await model.createCollection(); await model.createIndexes();
  }
  await api.SystemConfig.create({ key: 'global_config', value: { timezone: 'Asia/Kolkata', weeklyOffs: [], workingDays: ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'] } });
  const shift = await api.Shift.create({ name: 'Desktop integration shift', startTime: '10:00', endTime: '18:00', lateThreshold: 15, earlyLoginWindow: 120, breaks: [{ name: 'Lunch', type: 'lunch', maxDuration: 60, maxCount: 1 }] });
  const user = await api.User.create({ name: 'Desktop Test', email: 'desktop@example.invalid', password: 'test-password-only', status: 'active', role: 'employee', joinDate: '2020-01-01', shiftId: shift._id, shift: shift.name, isFirstLogin: false });
  const token = api.signToken({ id: String(user._id), role: user.role });
  let date = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  while ([0,6].includes(new Date(date+'T12:00:00Z').getUTCDay())) date=new Date(Date.parse(date+'T12:00:00Z')-86400000).toISOString().slice(0,10);
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const operation = () => ({ id: randomUUID(), kind: 'attendance', payload: {
    date, clockInAt: date + 'T04:30:00.000Z', clockOutAt: date + 'T12:30:00.000Z', reason: '', baseUpdatedAt: null,
    workProgress: [{ type: 'task', taskDetails: 'Offline completed work', startTime: '10:00', endTime: '18:00', status: 'completed', remarks: '' }],
    breaks: [{ type: 'lunch', name: 'Lunch', ruleIdx: 0, start: '13:00', end: '13:30' }], note: 'Saved offline',
  } });
  const send = op => api.sync(new Request('https://hrms.example.invalid/api/desktop/sync', { method: 'POST', headers, body: JSON.stringify(op) }));

  await t.test('unauthenticated clients cannot sync or download personal snapshots', async () => {
    assert.equal((await api.sync(new Request('https://hrms.example.invalid/api/desktop/sync', { method: 'POST', body: '{}' }))).status, 401);
    assert.equal((await api.snapshot(new Request('https://hrms.example.invalid/api/desktop/snapshot'))).status, 401);
  });
  const good = operation();
  await t.test('a completed offline day can replace system absence without changing a newer open session',async()=>{
    const historical=new Date(Date.parse(date+'T12:00:00Z')-12*86400000).toISOString().slice(0,10);
    const newer=new Date(Date.parse(historical+'T12:00:00Z')+86400000).toISOString().slice(0,10);
    const open=await api.Attendance.create({userId:user._id,date:newer,clockIn:'10:00',clockOut:null,status:'present'});
    await api.Attendance.create({userId:user._id,date:historical,status:'absent',absentSource:'system',absenceReason:'No clock-in'});
    const op=operation();Object.assign(op.payload,{date:historical,clockInAt:historical+'T04:30:00.000Z',clockOutAt:historical+'T12:30:00.000Z'});
    const response=await send(op);assert.equal(response.status,200,JSON.stringify(await response.json()));
    const recovered=await api.Attendance.findOne({userId:user._id,date:historical}).lean();assert.equal(recovered.clockOut,'18:00');assert.notEqual(recovered.status,'absent');
    assert.equal(recovered.absenceReason,'');assert.equal(recovered.absentSource,null);
    assert.equal((await api.Attendance.findById(open._id).lean()).clockOut,null);
    const overlap=operation();Object.assign(overlap.payload,{date:newer,clockInAt:newer+'T04:30:00.000Z',clockOutAt:null});
    // An unrelated earlier open day still blocks an open upload.
    const earlier=await api.Attendance.create({userId:user._id,date:new Date(Date.parse(historical+'T12:00:00Z')-86400000).toISOString().slice(0,10),clockIn:'10:00',clockOut:null,status:'present'});
    overlap.payload.baseUpdatedAt=open.updatedAt.toISOString();assert.equal((await send(overlap)).status,409);
    await api.Attendance.deleteMany({_id:{$in:[open._id,recovered._id,earlier._id]}});await api.Receipt.deleteMany({operationId:op.id});
  });
  await t.test('offline automatic clock-out validates the shift deadline and retains automatic payroll semantics',async()=>{
    const auto=operation(),autoDate=new Date(Date.parse(date+'T12:00:00Z')-10*86400000).toISOString().slice(0,10);
    Object.assign(auto.payload,{date:autoDate,clockInAt:autoDate+'T04:30:00.000Z',clockOutAt:autoDate+'T18:30:00.000Z',autoLoggedOut:true});
    const invalid=structuredClone(auto);invalid.id=randomUUID();invalid.payload.clockOutAt=autoDate+'T12:30:00.000Z';
    assert.equal((await send(invalid)).status,409);assert.equal(await api.Attendance.countDocuments({userId:user._id,date:autoDate}),0);
    const response=await send(auto);assert.equal(response.status,200,JSON.stringify(await response.json()));
    const saved=await api.Attendance.findOne({userId:user._id,date:autoDate}).lean();assert.equal(saved.autoLoggedOut,true);assert.equal(saved.clockOut,'00:00');
    assert.equal((await send(auto)).status,200);
    await api.Attendance.deleteOne({_id:saved._id});await api.Receipt.deleteMany({operationId:auto.id});
  });
  await t.test('non-working day sync does not dereference missing leave and retains approval', async () => {
    let sunday=date;
    while (new Date(sunday+'T12:00:00Z').getUTCDay() !== 0) sunday=new Date(Date.parse(sunday+'T12:00:00Z')-86400000).toISOString().slice(0,10);
    const op=operation();op.payload.date=sunday;op.payload.clockInAt=sunday+'T04:30:00.000Z';op.payload.clockOutAt=sunday+'T12:30:00.000Z';
    const response=await send(op);assert.equal(response.status,200,JSON.stringify(await response.json()));
    const row=await api.Attendance.findOne({userId:user._id,date:sunday}).lean();
    assert.equal(row.nonWorkingDayType,'weekly_off');assert.equal(row.leaveOverride.status,'pending');
    // Isolate this scenario from the existing receipt-count assertions below.
    await api.Attendance.deleteOne({_id:row._id});await api.Receipt.deleteOne({operationId:op.id});
  });
  await t.test('a closed offline day is calculated centrally and committed with one receipt', async () => {
    const response = await send(good); const json = await response.json();
    assert.equal(response.status, 200, JSON.stringify(json));
    assert.equal(json.data.operationId, good.id);
    const record = await api.Attendance.findOne({ userId: user._id, date }).lean();
    assert.equal(record.clockIn, '10:00'); assert.equal(record.clockOut, '18:00');
    assert.equal(record.status, 'present'); assert.equal(record.workProgress[0].taskDetails, 'Offline completed work');
    assert.ok(record.hoursWorked > 0); assert.equal(await api.Receipt.countDocuments({ userId: user._id }), 1);
  });
  await t.test('replaying the exact operation returns its receipt without changing the record', async () => {
    const before = await api.Attendance.findOne({ userId: user._id, date }).lean();
    assert.equal((await send(good)).status, 200);
    const after = await api.Attendance.findOne({ userId: user._id, date }).lean();
    assert.equal(String(after.updatedAt), String(before.updatedAt)); assert.equal(await api.Receipt.countDocuments({ userId: user._id }), 1);
  });
  await t.test('an operation ID cannot be reused with changed content', async () => {
    const changed = structuredClone(good); changed.payload.note = 'Different payload';
    assert.equal((await send(changed)).status, 409);
  });
  await t.test('a concurrent server attendance edit is preserved', async () => {
    const response = await send(operation());
    assert.equal(response.status, 409);
    assert.equal(await api.Attendance.countDocuments({ userId: user._id, date }), 1);
  });
  await t.test('a subsequent worksheet edit syncs a closed day without clocking out twice', async () => {
    await api.Attendance.updateOne({userId:user._id,date},{$set:{'workProgress.$[task].status':'pending','workProgress.$[task].carriedForward':true}},{arrayFilters:[{'task.type':'task'}]});
    const stored = await api.Attendance.findOne({ userId: user._id, date }).lean();
    const edit = operation(); edit.payload.baseUpdatedAt = stored.updatedAt.toISOString();
    edit.payload.workProgress=stored.workProgress.filter(row=>row.type==='task').map(row=>({type:'task',taskDetails:'Updated through the original closed-day worksheet',startTime:row.startTime,endTime:row.endTime,status:row.status,carriedForward:!!row.carriedForward,remarks:row.remarks || ''}));
    Object.assign(edit.payload.workProgress.at(-1),{status:'completed',carriedForward:false,completedAt:'18:00',completedDate:date,tries:1});
    const response = await send(edit); assert.equal(response.status, 200, JSON.stringify(await response.json()));
    const changed = await api.Attendance.findOne({ userId: user._id, date }).lean();
    assert.equal(changed.clockOut, '18:00'); assert.equal(changed.workProgress[0].taskDetails, edit.payload.workProgress[0].taskDetails);
    const lastTask=changed.workProgress.filter(row=>row.type==='task').at(-1);
    assert.equal(lastTask.status,'completed');assert.equal(lastTask.carriedForward,false);
  });
  await t.test('invalid break limits roll back clock-in, work edits and the receipt together', async () => {
    const broken = operation();
    const another = new Date(Date.parse(date + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
    broken.payload.date = another;
    broken.payload.clockInAt = another + 'T04:30:00.000Z'; broken.payload.clockOutAt = another + 'T12:30:00.000Z';
    broken.payload.breaks.push({ type: 'lunch', name: 'Lunch', ruleIdx: 0, start: '15:00', end: '15:30' });
    const response = await send(broken); assert.equal(response.status, 400, JSON.stringify(await response.json()));
    assert.equal(await api.Attendance.countDocuments({ userId: user._id, date: another }), 0);
    assert.equal(await api.Receipt.countDocuments({ operationId: broken.id }), 0);
  });
  await t.test('offline work can replace a sweep-created absent placeholder but not a manual correction', async () => {
    const op = operation();
    const day = new Date(Date.parse(date + 'T12:00:00Z') - 3 * 86400000).toISOString().slice(0, 10);
    op.payload.date = day; op.payload.clockInAt = day + 'T04:30:00.000Z'; op.payload.clockOutAt = day + 'T12:30:00.000Z';
    await api.Attendance.create({ userId: user._id, date: day, status: 'absent', absentSource: 'system', absentMarkedAt: new Date() });
    const response = await send(op); assert.equal(response.status, 200, JSON.stringify(await response.json()));
    assert.equal((await api.Attendance.findOne({ userId: user._id, date: day }).lean()).clockOut, '18:00');
    const manualDay = new Date(Date.parse(day + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
    op.id = randomUUID(); op.payload.date = manualDay; op.payload.clockInAt = manualDay + 'T04:30:00.000Z'; op.payload.clockOutAt = manualDay + 'T12:30:00.000Z';
    await api.Attendance.create({ userId: user._id, date: manualDay, status: 'absent', absentSource: 'manual' });
    assert.equal((await send(op)).status, 409);
  });
  await t.test('client-selected owners, money fields and approvals are rejected', async () => {
    const malicious = operation(); malicious.payload.userId = '507f1f77bcf86cd799439099'; malicious.payload.hoursWorked = 10000;
    assert.equal((await send(malicious)).status, 400);
    const permission = { id: randomUUID(), kind: 'permission', payload: { requestType: 'profile_update', reason: 'Not a permission request', payload: {} } };
    assert.equal((await send(permission)).status, 400);
  });
  await t.test('request submissions run the existing policy and identity validations', async () => {
    const invalidLeave = { id: randomUUID(), kind: 'leave', payload: { typeCode: 'CL', from: date, to: date, reason: 'x' } };
    assert.equal((await send(invalidLeave)).status, 400);
    const permission = { id: randomUUID(), kind: 'permission', payload: { requestType: 'permission', reason: 'Medical appointment', payload: { date, startTime: '10:00', endTime: '11:00' } } };
    assert.equal((await send(permission)).status, 404);
    assert.equal(await api.Receipt.countDocuments({ operationId: permission.id }), 0);
  });
  await t.test('snapshot includes only the signed-in employee even for admin roles', async () => {
    await api.User.updateOne({ _id: user._id }, { $set: { role: 'admin_full' } });
    const stranger = await api.User.create({ name: 'Other Person', email: 'other@example.invalid', password: 'test-password-only', status: 'active', role: 'employee', isFirstLogin: false });
    await api.Attendance.create({ userId: stranger._id, date, clockIn: '09:00', clockOut: '18:00', status: 'present' });
    const response = await api.snapshot(new Request('https://hrms.example.invalid/api/desktop/snapshot?userId=' + stranger._id, { headers }));
    const json = await response.json(); assert.equal(response.status, 200, JSON.stringify(json));
    assert.ok(json.data.attendance.length > 0); assert.ok(json.data.attendance.every(row => String(row.userId) === String(user._id)));
    assert.equal(json.data.user.password, undefined); assert.equal(json.data.requests.length, 0);
  });
  await t.test('a valid permission commits once with its receipt and preserves approval workflow', async () => {
    const identityId = new mongoose.Types.ObjectId(), profileId = new mongoose.Types.ObjectId();
    await mongoose.models.UsrIdentity.collection.insertOne({ _id: identityId, legalName: 'Desktop Test', status: 'active' });
    await mongoose.models.EmpProfile.collection.insertOne({ _id: profileId, identityId, employmentStatus: 'active', employmentType: 'full_time' });
    await api.User.updateOne({ _id: user._id }, { $set: { identityId, profileId } });
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const request = { id: randomUUID(), kind: 'permission', payload: { requestType: 'permission', reason: 'Medical appointment tomorrow', payload: { date: tomorrow, startTime: '10:00', endTime: '11:00' } } };
    const response = await send(request); assert.equal(response.status, 200, JSON.stringify(await response.json()));
    assert.equal((await send(request)).status, 200);
    assert.equal(await api.SelfServiceRequest.countDocuments({ identityId, requestType: 'permission' }), 1);
    assert.equal((await api.SelfServiceRequest.findOne({ identityId }).lean()).status, 'pending');
    assert.equal(await api.Receipt.countDocuments({ operationId: request.id }), 1);
  });
  await t.test('valid leave reuses the outer sync transaction when reconciling balances', async () => {
    const policyModel = mongoose.models.LeavePolicy;
    await policyModel.create({ name: 'Desktop test policy', status: 'active', effectiveFrom: new Date('2020-01-01'), isDefault: true, leaveTypeConfigs: [{ code: 'LOP', name: 'Loss of Pay', enabled: true, isPaid: false, annualAllocation: 0 }] });
    let leaveDate = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    while([0,6].includes(new Date(leaveDate+'T12:00:00Z').getUTCDay()))leaveDate=new Date(Date.parse(leaveDate+'T12:00:00Z')+86400000).toISOString().slice(0,10);
    const request = { id: randomUUID(), kind: 'leave', payload: { typeCode: 'LOP', from: leaveDate, to: leaveDate, reason: 'Personal appointment for integration test' } };
    const response = await send(request); assert.equal(response.status, 200, JSON.stringify(await response.json()));
    assert.equal((await send(request)).status, 200);
    assert.equal(await api.Leave.countDocuments({ userId: user._id, from: leaveDate }), 1);
    assert.equal(await api.Receipt.countDocuments({ operationId: request.id }), 1);
  });
});
