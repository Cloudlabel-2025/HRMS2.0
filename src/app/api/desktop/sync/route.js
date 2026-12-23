import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { requireAuth } from '@/lib/middleware';
import { ok, fail } from '@/lib/jwt';
import Attendance from '@/lib/models/Attendance';
import DesktopReceipt from '@/lib/models/DesktopReceipt';
import { desktopOperationSchema, desktopDaySchema, attendanceVersion } from '@/lib/desktop-protocol';
import { isBeforeEmployment } from '@/lib/employment-start';
import { toTzLocal } from '@/lib/timezone';
import { resolveShiftAtTime } from '@/lib/shift-utils';
import { POST as clock } from '@/app/api/attendance/clock/route';
import { PUT as updateAttendance } from '@/app/api/attendance/route';
import { POST as leave } from '@/app/api/leave/route';
import { POST as permission } from '@/app/api/self-service/requests/route';
import { desktopEvents, desktopReplay } from '@/lib/desktop-events';
import { publishAttendance } from '@/lib/sse';
import { closePermissionEarly } from '@/lib/permission-work';
import { autoClockOutDeadline } from '@/lib/auto-clock-out';
import { checkAndApplyAutoLogout } from '@/lib/attendance-utils';
import { getShiftConfig } from '@/lib/attendance-constants';
import { getGlobalConfig } from '@/lib/payroll-cycle';

export const runtime = 'nodejs';
export const maxDuration = 60;
// Documented Mongoose session propagation keeps existing business handlers and
// the receipt in one transaction. Ordinary requests outside it are unaffected.
mongoose.set('transactionAsyncLocalStorage', true);
let ready;
const plainRecord = record => record?.toObject ? record.toObject() : JSON.parse(JSON.stringify(record));
async function prepareReceipts() {
  if (!ready) ready = DesktopReceipt.createCollection().then(() => DesktopReceipt.createIndexes()).catch(e => { ready = null; throw e; });
  return ready;
}
class Rejected extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}

export async function POST(req) {
  try {
    const { user, error } = await requireAuth(req);
    if (error) return error;
    if (req.headers.get('x-impersonate')) return fail('Desktop sync cannot impersonate another employee', 403);
    if (Number(req.headers.get('content-length') || 0) > 300000) return fail('Sync operation is too large', 413);
    const raw = await req.text();
    if (Buffer.byteLength(raw) > 300000) return fail('Sync operation is too large', 413);
    const parsed = desktopOperationSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return fail('Invalid desktop operation', 400);
    const operation = parsed.data;
    const digest = createHash('sha256').update(JSON.stringify(operation)).digest('hex');
    await prepareReceipts();
    const execute = async (handler, path, body, method = 'POST') => {
      const headers = new Headers({ 'content-type': 'application/json' });
      for (const name of ['cookie', 'authorization', 'x-forwarded-for']) {
        if (req.headers.get(name)) headers.set(name, req.headers.get(name));
      }
      const response = await handler(new Request(new URL(path, req.url), { method, headers, body: JSON.stringify(body) }));
      const json = await response.json();
      if (!response.ok) throw new Rejected(json.error || 'Sync was rejected', response.status);
      return json.data;
    };
    let result;
    const events = [];
    await desktopEvents.run(events, () => desktopReplay.run({}, () => mongoose.connection.transaction(async () => {
      // A transaction retry must discard events from the rolled-back attempt.
      events.length = 0;
      const saved = await DesktopReceipt.findOne({ userId: user._id, operationId: operation.id }).lean();
      if (saved) {
        if (saved.digest !== digest) throw new Rejected('This operation ID was already used for different data');
        result = saved.result;
        return;
      }
      if (operation.kind === 'attendance') {
        if (user.role === 'super_admin') throw new Rejected('Employer accounts do not track attendance', 403);
        const day = desktopDaySchema.parse(operation.payload);
        const start = new Date(day.clockInAt);
        const end = day.clockOutAt ? new Date(day.clockOutAt) : null;
        if (start.getTime() > Date.now() + 300000 || (end && (end < start || end - start > 36 * 3600000 || end.getTime() > Date.now() + 300000))) {
          throw new Rejected('Invalid device clock times', 400);
        }
        const localStart = await toTzLocal(start);
        const schedule = await resolveShiftAtTime(user, localStart);
        if (schedule.date !== day.date || isBeforeEmployment(day.date, user)) throw new Rejected('Attendance date does not match the shift or joining date', 400);
        const autoConfig=day.autoLoggedOut ? await getGlobalConfig() : null;
        if(day.autoLoggedOut && (!end || autoClockOutDeadline(day.date,schedule.shift,autoConfig.timezone || 'Asia/Kolkata')!==end.toISOString())) {
          throw new Rejected('Automatic clock-out no longer matches the configured shift deadline. Review the local record.',409);
        }
        const stored = await Attendance.findOne({ userId: user._id, date: day.date }).lean();
        // A daily sweep may insert an automatic absent placeholder while the
        // device is offline. It contains no human edit and must not block the
        // subsequently uploaded clock events. Manual/imported rows still conflict.
        const automaticPlaceholder = day.baseUpdatedAt === null && stored?.absentSource === 'system' && stored.status==='absent'
          && !stored.clockIn && !stored.clockOut && !stored.importedPresence?.source
          && !stored.note && (!stored.absenceReason || stored.absenceReason==='No clock-in') && !stored.workProgress?.length && !stored.breaks?.length
          && !['approved','rejected'].includes(stored.leaveOverride?.status);
        if (attendanceVersion(stored) !== day.baseUpdatedAt && !automaticPlaceholder) throw new Rejected('Attendance changed on the server. Keep your local copy and ask an administrator to reconcile it.');
        const previouslyClosed = !!stored?.clockOut;
        if (previouslyClosed) {
          if (!end) throw new Rejected('This day is already closed on the server. Ask an administrator to reconcile it.');
          const localEnd = await toTzLocal(end);
          const endTime = String(localEnd.getHours()).padStart(2, '0') + ':' + String(localEnd.getMinutes()).padStart(2, '0');
          if (stored.clockOut !== endTime) throw new Rejected('The server clock-out differs. Ask an administrator to reconcile it.');
        }
        const otherOpen = previouslyClosed ? null : await Attendance.findOne({ userId: user._id, date: { $ne: day.date }, clockIn: { $ne: null }, clockOut: null }).sort({date:1}).lean();
        if (otherOpen) {
          const endWall=end?await toTzLocal(end):null;
          const otherStart=new Date(`${otherOpen.date}T${otherOpen.clockIn}:00`);
          if(!endWall || !Number.isFinite(otherStart.getTime()) || endWall>otherStart)throw new Rejected('Another attendance day is open on the server. Ask an administrator to reconcile it.');
        }
        Object.assign(desktopReplay.getStore(),{userId:String(user._id),date:day.date});
        if(automaticPlaceholder)await Attendance.updateOne({_id:stored._id},{$set:{absenceReason:'',absentSource:null,absentMarkedAt:null}});
        let record = stored;
        if (!record?.clockIn) {
          const opened = await execute(clock, '/api/attendance/clock', { action: 'in', clientTime: day.clockInAt, reason: day.reason });
          record = opened.record;
          if (record.date !== day.date) throw new Rejected('The attendance schedule changed. Please reconcile this day.');
        } else {
          const startTime = String(localStart.getHours()).padStart(2, '0') + ':' + String(localStart.getMinutes()).padStart(2, '0');
          if (record.clockIn !== startTime) throw new Rejected('Clock-in differs from the server record. Please reconcile this day.');
        }
        // Preserve centrally created permission rows; the client cannot set
        // permission approvals, feedback, monetary values or attendance status.
        const permissionRows = (record.workProgress || []).filter(row => row.type === 'permission');
        const workProgress = day.workProgress.map(row => ({ ...row,
          feedback: (record.workProgress || []).find(saved => saved.type === 'task' && saved.startTime === row.startTime)?.feedback || '',
        }));
        record = await execute(updateAttendance, '/api/attendance', {
          date: day.date, timelineRevision: record.timelineRevision || 0,
          workProgress: [...workProgress, ...permissionRows], breaks: day.breaks, note: day.note,
        }, 'PUT');
        if (day.permissionEnd) {
          const permissionRecord = plainRecord(record);
          const ended = closePermissionEarly(permissionRecord, day.permissionEnd);
          if (ended.error && !ended.already) throw new Rejected(ended.error, 400);
          if (!ended.already) {
            record = await Attendance.findByIdAndUpdate(record._id, { $set: { permission: permissionRecord.permission, workProgress: permissionRecord.workProgress } }, { returnDocument: 'after' });
            if (ended.touchedRequest && permissionRecord.permission?.requestId) {
              const { SelfServiceRequest } = await import('@/lib/models/index');
              await SelfServiceRequest.updateOne({ _id: permissionRecord.permission.requestId }, { $set: { 'payload.usedDuration': ended.usedDuration, 'payload.refundedMins': ended.refundedDuration } });
            }
          }
        }
        if (end && !previouslyClosed && day.autoLoggedOut) {
          const automatic=await Attendance.findById(record._id);
          if(!await checkAndApplyAutoLogout(automatic,await toTzLocal(end),getShiftConfig(schedule.shift,autoConfig),schedule.shift))throw new Rejected('Automatic clock-out deadline has not been reached');
          await automatic.save();record=automatic;
        } else if (end && !previouslyClosed) {
          const closed = await execute(clock, '/api/attendance/clock', { action: 'out', clientTime: day.clockOutAt });
          record = closed.record;
          if (record.date !== day.date) throw new Rejected('Clock-out resolved to another attendance day');
        }
        const summary = Object.fromEntries(['_id', 'date', 'clockIn', 'clockOut', 'status', 'hoursWorked', 'payableHours', 'shortHours', 'lateFlag'].map(key => [key, record[key]]));
        result = { record: summary, version: attendanceVersion(record), receivedAt: new Date().toISOString() };
      } else if (operation.kind === 'leave') {
        result = await execute(leave, '/api/leave', operation.payload);
      } else {
        if (operation.payload.requestType !== 'permission') throw new Rejected('Only permission requests can use this sync operation', 400);
        result = await execute(permission, '/api/self-service/requests', operation.payload);
      }
      await DesktopReceipt.create([{ userId: user._id, operationId: operation.id, digest, result }]);
    })));
    for (const event of events) publishAttendance(event);
    return ok({ operationId: operation.id, result });
  } catch (e) {
    if (e instanceof SyntaxError || e.name === 'ZodError') return fail('Invalid sync data', 400);
    if (e.code === 11000) return fail('This operation is already syncing. Retry with the same operation ID.', 503);
    return fail(e.message || 'Sync failed', e.status || 500);
  }
}
