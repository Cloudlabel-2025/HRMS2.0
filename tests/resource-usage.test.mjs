import test from 'node:test';
import assert from 'node:assert/strict';
import { startVisiblePoll } from '../src/lib/visible-poll.js';
import { captureAttendanceStatus, changedAttendanceStatus } from '../src/lib/attendance-read-effects.js';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

function environment() {
  let time = 0, nextId = 0;
  const timers = new Map(), doc = new EventTarget(), win = new EventTarget();
  doc.visibilityState = 'visible'; win.navigator = { onLine: true };
  return { doc, win, timers, options: { intervalMs: 120000, document: doc, window: win, now: () => time,
    setTimer: (fn, ms) => { const id = ++nextId; timers.set(id, { fn, at: time + ms }); return id; }, clearTimer: id => timers.delete(id) },
    async advance(ms) { time += ms; for (const [id, timer] of [...timers]) if (timer.at <= time) { timers.delete(id); timer.fn(); } await new Promise(resolve => setImmediate(resolve)); },
  };
}

test('visible polling does no background/offline work and resists focus storms', async () => {
  const e = environment(); let requests = 0;
  const polling = startVisiblePoll(async () => { requests++; }, e.options);
  await e.advance(0); assert.equal(requests, 1);
  for (let i = 0; i < 10; i++) e.win.dispatchEvent(new Event('focus'));
  await e.advance(119999); assert.equal(requests, 1);
  await e.advance(1); assert.equal(requests, 2);
  e.doc.visibilityState = 'hidden'; e.doc.dispatchEvent(new Event('visibilitychange'));
  await e.advance(3600000); assert.equal(requests, 2); assert.equal(e.timers.size, 0);
  e.doc.visibilityState = 'visible'; e.doc.dispatchEvent(new Event('visibilitychange'));
  await e.advance(0); assert.equal(requests, 3);
  e.win.navigator.onLine = false; e.win.dispatchEvent(new Event('offline'));
  await e.advance(3600000); assert.equal(requests, 3);
  e.win.navigator.onLine = true; e.win.dispatchEvent(new Event('online'));
  await e.advance(0); assert.equal(requests, 4);
  polling.stop(); await e.advance(3600000); assert.equal(requests, 4); assert.equal(e.timers.size, 0);
});

test('slow requests do not overlap and failures back off', async () => {
  const e = environment(); let calls = 0, release;
  const polling = startVisiblePoll(async () => { calls++; await new Promise(resolve => { release = resolve; }); throw new Error('offline server'); }, e.options);
  await e.advance(600000); e.win.dispatchEvent(new Event('focus')); assert.equal(calls, 1);
  release(); await e.advance(0);
  await e.advance(120000); assert.equal(calls, 1);
  await e.advance(120000); assert.equal(calls, 2);
  polling.stop(); release(); await e.advance(0); assert.equal(e.timers.size, 0);
});

test('unchanged reads do not write; changed status uses the loaded record version', () => {
  const record = { _id: 'a', date: '2026-12-18', clockIn: '10:00', status: 'present', lateFlag: false, updatedAt: new Date() };
  const original = captureAttendanceStatus([record]);
  assert.equal(changedAttendanceStatus([record], original, record.date).length, 0);
  record.status = 'late'; record.lateFlag = true;
  const changes = changedAttendanceStatus([record], original, record.date);
  assert.equal(changes.length, 1); assert.equal(changes[0].updateOne.filter.updatedAt, record.updatedAt);
  assert.equal(changes[0].updateOne.update.$set.status, 'late');
  assert.equal(changedAttendanceStatus([record], original, '2026-12-19').length, 0);
});

test('real attendance refreshes keep timestamps stable and deduplicate alerts; badge only counts', { timeout: 180000 }, async t => {
  const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.11' }, replSet: { count: 1 }, instanceOpts: [{ ip: '127.0.0.1' }] });
  const dir = await mkdtemp(path.resolve('node_modules/.hrms-resource-test-'));
  t.after(async () => { mongoose.set('debug', false); await mongoose.disconnect(); await repl.stop(); await rm(dir, { recursive: true, force: true }); });
  process.env.MONGODB_URI = repl.getUri('resource_usage_test'); process.env.NODE_ENV = 'test'; process.env.JWT_SECRET = 'isolated-resource-usage-test-only-secret';
  process.env.VERCEL = '1';
  const outfile = path.join(dir, 'api.cjs');
  await build({ stdin: { contents: `
    export {GET as attendance} from './src/app/api/attendance/route.js';
    export {GET as events} from './src/app/api/attendance/events/route.js';
    export {GET as requests} from './src/app/api/core/self-service-requests/route.js';
    export {signToken} from './src/lib/jwt.js';
    export {default as User} from './src/lib/models/User.js';
    export {default as Attendance} from './src/lib/models/Attendance.js';
    export {default as Shift} from './src/lib/models/Shift.js';
    export {SystemConfig, Notification, SelfServiceRequest} from './src/lib/models/index.js';
  `, resolveDir: path.resolve('.') }, outfile, bundle: true, platform: 'node', format: 'cjs', packages: 'external', logLevel: 'silent' });
  const api = createRequire(import.meta.url)(outfile);
  await mongoose.connect(process.env.MONGODB_URI);
  for (const model of Object.values(mongoose.models)) { await model.createCollection(); await model.createIndexes(); }
  await api.SystemConfig.create({ key: 'global_config', value: { timezone: 'Asia/Kolkata' } });
  const shift = await api.Shift.create({ name: 'Usage test', startTime: '10:00', endTime: '18:00', lateThreshold: 15 });
  const employee = await api.User.create({ name: 'Usage Employee', email: 'usage@example.invalid', password: 'test-password', role: 'employee', status: 'active', joinDate: '2020-01-01', shiftId: shift._id, shift: shift.name });
  const manager = await api.User.create({ name: 'Usage Admin', email: 'usage-admin@example.invalid', password: 'test-password', role: 'super_admin', status: 'active' });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  for (let offset = 0; offset < 3; offset++) {
    const date = new Date(Date.parse(today + 'T12:00:00Z') - offset * 86400000).toISOString().slice(0, 10);
    await api.Attendance.create({ userId: employee._id, date, clockIn: '10:30', clockOut: '18:30', status: 'late', lateFlag: true, hoursWorked: 480, baseHoursWorked: 480, payableHours: 480 });
  }
  const headers = { authorization: 'Bearer ' + api.signToken({ id: String(manager._id), role: manager.role }) };
  const read = () => api.attendance(new Request('https://hrms.example.invalid/api/attendance?scope=team&date=' + today, { headers }));
  let response = await read(); assert.equal(response.status, 200, await response.text());
  const before = await api.Attendance.findOne({ userId: employee._id, date: today }).lean();
  let attendanceWrites = 0;
  mongoose.set('debug', (collection, method) => { if (collection === 'attendances' && ['bulkWrite','updateOne','findOneAndUpdate'].includes(method)) attendanceWrites++; });
  for (let i = 0; i < 3; i++) { response = await read(); assert.equal(response.status, 200, await response.text()); }
  const after = await api.Attendance.findById(before._id).lean();
  assert.equal(after.updatedAt.toISOString(), before.updatedAt.toISOString()); assert.equal(attendanceWrites, 0);
  const history = await api.attendance(new Request('https://hrms.example.invalid/api/attendance?scope=my&taskTries=1', { headers: { authorization: 'Bearer ' + api.signToken({ id: String(employee._id), role: employee.role }) } }));
  assert.equal(history.status, 200);
  const historyRows = (await history.json()).data;
  assert.equal(historyRows.length, 3); assert.equal(historyRows[0].clockIn, undefined); assert.equal(historyRows[0].userId, undefined);
  assert.equal(attendanceWrites, 0);
  assert.equal(await api.Notification.countDocuments({ userId: manager._id, title: 'Consecutive Late Days' }), 1);
  const stream = await api.events(new Request('https://hrms.example.invalid/api/attendance/events'));
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  assert.match(await stream.text(), /retry: 300000/); // finite, no hanging function
  // Old streams cannot be re-enabled accidentally on Vercel.
  process.env.HRMS_ENABLE_ATTENDANCE_STREAM = 'true';
  assert.match(await (await api.events(new Request('https://hrms.example.invalid/api/attendance/events'))).text(), /"mode":"polling"/);
  await api.SelfServiceRequest.collection.insertMany(Array.from({ length: 120 }, () => ({ status: 'pending', requestType: 'permission' })));
  let fullReads = 0;
  mongoose.set('debug', (collection, method) => { if (collection === 'self_service_requests' && method === 'find') fullReads++; });
  const counted = await api.requests(new Request('https://hrms.example.invalid/api/core/self-service-requests?status=pending&countOnly=1', { headers }));
  assert.equal(counted.status, 200); assert.equal((await counted.json()).data.count, 120); assert.equal(fullReads, 0);
  const denied = await api.requests(new Request('https://hrms.example.invalid/api/core/self-service-requests?countOnly=1', { headers: { authorization: 'Bearer ' + api.signToken({ id: String(employee._id), role: employee.role }) } }));
  assert.equal(denied.status, 403);
});
