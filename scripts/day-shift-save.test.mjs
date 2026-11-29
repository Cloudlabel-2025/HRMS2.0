// node --experimental-vm-modules --test scripts/day-shift-save.test.mjs
// Real model initialization and shift API with isolated database adapters.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';
import { createHash } from 'node:crypto';
import test from 'node:test';
import vm from 'node:vm';
import mongoose from 'mongoose';
register(new URL('./hrms-loader.mjs', import.meta.url));
const schedule = await import('../src/lib/shift-schedule.js');
const correction = await import('../src/lib/shift-correction.js');

async function evaluate(file, adapters) {
  const context = vm.createContext({ console, URL });
  const module = new vm.SourceTextModule(await readFile(new URL('../' + file, import.meta.url), 'utf8'), { context });
  await module.link(specifier => {
    const exports = adapters[specifier];
    assert.ok(exports, `Unexpected dependency: ${specifier}`);
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

test('override model can load before connecting and replaces an old poisoned init promise', async () => {
  for (const cached of [false, true]) {
    const isolated = new mongoose.Mongoose();
    isolated.set('bufferCommands', false);
    let previous;
    if (cached) {
      previous = isolated.model('ShiftDayOverride', new isolated.Schema({ date: String }));
      await assert.rejects(previous.init(), /createCollection/);
    }
    const module = await evaluate('src/lib/models/ShiftDayOverride.js', { mongoose: { default: isolated } });
    const model = module.default;
    assert.equal(model.db.readyState, 0);
    assert.equal(model.schema.options.autoCreate, false);
    assert.equal(model.schema.options.autoIndex, false);
    await model.init();
    if (previous) assert.notEqual(model, previous);
  }
});

const ids = [1, 2, 3, 4].map(n => String(n).padStart(24, '0'));
const date = '2026-10-26';
const shift = { _id: '000000000000000000000099', name: 'Shutdown Change', startTime: '14:00', endTime: '22:00', expectedHours: 480, absentThreshold: 240, halfDayThreshold: 180, lateThreshold: 15, breaks: [] };
const query = value => ({ session() { return this; }, lean: async () => value });
async function setup() {
  const events = [];
  const employees = ids.map((_id, i) => ({ _id, name: `Employee ${i + 1}`, status: 'active', joinDate: '2026-01-01' }));
  let records = ids.map((userId, i) => ({ _id: `attendance-${i}`, userId, date, clockIn: '14:00', clockOut: '22:00', status: 'late', breaks: [], workProgress: [], updatedAt: '2026-10-26T22:00:00Z' }));
  let overrides = [];
  const payrolls = ids.map(userId => ({ _id: `payroll-${userId}`, userId, month: '2026-11', status: 'approved', netPay: 25000 }));
  let failIndex = false;
  const model = {
    init: async () => { throw new Error('Old cached init must not be reused'); },
    createCollection: async () => { events.push('createCollection'); },
    createIndexes: async () => { events.push('createIndexes'); if (failIndex) { failIndex = false; throw new Error('Index creation failed'); } },
    findOne: filter => query(overrides.find(row => row.userId === filter.userId && row.date === filter.date) || null),
    findOneAndUpdate: async (filter, update) => {
      events.push('saveOverride');
      const row = { _id: `override-${filter.userId}`, ...filter, ...update.$set };
      overrides = overrides.filter(r => r.userId !== filter.userId).concat(row);
      return row;
    },
    db: { transaction: async work => {
      events.push('transaction');
      const before = structuredClone({ records, overrides });
      try { return await work({ testSession: true }); }
      catch (error) { ({ records, overrides } = before); throw error; }
    } },
  };
  const route = await evaluate('src/app/api/shifts/day/route.js', {
    mongoose: { default: mongoose }, 'node:crypto': { createHash },
    '@/lib/middleware': { requireAuth: async () => ({ user: { _id: 'admin', role: 'super_admin' } }) },
    '@/lib/db': { default: async () => { events.push('connect'); } },
    '@/lib/jwt': { ok: data => ({ status: 200, data }), fail: (error, status = 400) => ({ status, error }) },
    '@/lib/models/User': { default: { findById: id => query(employees.find(e => e._id === id)), collection: { updateOne: async () => { events.push('lock'); } } } },
    '@/lib/models/Attendance': { default: {
      findOne: filter => query(records.find(row => row.userId === filter.userId && row.date === filter.date) || null),
      updateOne: async (filter, update) => {
        events.push('saveAttendance');
        const record = records.find(row => row._id === filter._id && row.updatedAt === filter.updatedAt);
        if (!record) return { matchedCount: 0 };
        Object.assign(record, update.$set);
        return { matchedCount: 1 };
      },
    } },
    '@/lib/models/Shift': { default: { findById: () => query(shift) } },
    '@/lib/models/ShiftDayOverride': { default: model },
    '@/lib/models/Leave': { default: { findOne: () => query(null) } },
    '@/lib/models/index': { SelfServiceRequest: {}, Holiday: { find: () => query([]) }, AttendanceRegularization: { exists: () => ({ session: async () => false }) } },
    '@/lib/models/Payroll': { Payroll: { find: filter => query(payrolls.filter(p => p.userId === filter.userId)) } },
    '@/lib/payroll-cycle': { getGlobalConfig: async () => ({}), isWorkingDay: () => true },
    '@/lib/payroll-reopen': { affectedPayrollMonths: () => ['2026-11'] },
    '@/lib/timezone': { getTzDateStr: async () => '2026-11-29', getTzTime: async () => new Date() },
    '@/lib/shift-utils': { resolveShiftForDate: async () => ({ ...shift, name: 'Normal', startTime: '10:00', endTime: '19:00' }), resolveShiftAtTime: async () => null },
    '@/lib/shift-schedule': schedule,
    '@/lib/shift-correction': correction,
  });
  const post = body => route.POST(new Request('https://hrms.example/api/shifts/day', { method: 'POST', body: JSON.stringify(body) }));
  const body = { userIds: ids, date, shiftId: shift._id, action: 'replace', reason: 'Due to shutdown' };
  const preview = await post({ ...body, preview: true });
  assert.equal(preview.status, 200, preview.error);
  assert.equal(preview.data.canApply, true, JSON.stringify(preview.data));
  const saveBody = { ...body, previews: preview.data.results.map(({ userId, revision, previewToken }) => ({ userId, revision, previewToken })) };
  return { post, saveBody, events, payrolls, get records() { return records; }, get overrides() { return overrides; },
    failNextIndex: () => { failIndex = true; }, changeAttendance: () => { records[3].updatedAt = 'changed'; } };
}

test('four-employee save connects before creating collection/indexes and leaves payroll untouched', async () => {
  const app = await setup();
  const payrollBefore = JSON.stringify(app.payrolls);
  const result = await app.post(app.saveBody);
  assert.equal(result.status, 200, result.error);
  assert.equal(result.data.updated, 4);
  assert.equal(result.data.payrollsUpdated, 0);
  assert.equal(result.data.payrollsPendingRerun, 4);
  assert.deepEqual(app.events.slice(0, 4), ['connect', 'createCollection', 'createIndexes', 'transaction']);
  assert.equal(app.overrides.length, 4);
  assert.equal(app.records.every(r => r.status === 'present' && r.clockIn === '14:00' && r.clockOut === '22:00'), true);
  assert.equal(JSON.stringify(app.payrolls), payrollBefore);
});

test('initialization failure saves nothing and a retry can succeed', async () => {
  const app = await setup();
  app.failNextIndex();
  assert.equal((await app.post(app.saveBody)).status, 500);
  assert.equal(app.overrides.length, 0);
  assert.equal(app.events.includes('transaction'), false);
  assert.equal((await app.post(app.saveBody)).status, 200);
});

test('stale preview rejects the entire group without partial shift or attendance changes', async () => {
  const app = await setup();
  app.changeAttendance();
  const before = JSON.stringify(app.records);
  const result = await app.post(app.saveBody);
  assert.equal(result.status, 409);
  assert.match(result.error, /Preview the selected employees again/);
  assert.equal(app.overrides.length, 0);
  assert.equal(JSON.stringify(app.records), before);
});
