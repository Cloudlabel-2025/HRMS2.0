import { requireAuth } from '@/lib/middleware';
import { ok, fail } from '@/lib/jwt';
import Attendance from '@/lib/models/Attendance';
import { Leave, SelfServiceRequest, SystemConfig, Holiday } from '@/lib/models/index';
import { Payroll } from '@/lib/models/Payroll';
import { Task } from '@/lib/models/Task';
import { createAttendanceShiftResolver } from '@/lib/shift-utils';
import { adjacentDate } from '@/lib/shift-schedule';
import { getTzDateStr } from '@/lib/timezone';
import { resolvePolicyForUser } from '@/app/api/leave/balance/route';
import Department from '@/lib/models/Department';

export async function GET(req) {
  try {
    const { user, error } = await requireAuth(req);
    if (error) return error;
    const today = await getTzDateStr();
    const from = adjacentDate(today, -90);
    const through = adjacentDate(today, 14);
    // Every query is explicitly self-scoped, including privileged staff accounts.
    const [attendance, leaves, requests, payrolls, tasks, config, holidays] = await Promise.all([
      Attendance.find({ userId: user._id, date: { $gte: from } }).sort({ date: -1 }).lean(),
      Leave.find({ userId: user._id }).sort({ createdAt: -1 }).limit(100).lean(),
      user.identityId ? SelfServiceRequest.find({ identityId: user.identityId, requestType: 'permission' }).sort({ createdAt: -1 }).limit(100).lean() : [],
      Payroll.find({ userId: user._id }).sort({ month: -1 }).limit(24).populate('userId', 'name department designation').lean(),
      Task.find({ assignedTo: user._id }).sort({ createdAt: -1 }).limit(100).populate('projectId', 'name').lean(),
      SystemConfig.findOne({ key: 'global_config' }).select('value').lean(),
      Holiday.find({ date: { $gte: today, $lte: through } }).lean(),
    ]);
    const schedules = {};
    const resolver = await createAttendanceShiftResolver([user]);
    for (let i = -1; i <= 14; i++) {
      const date = adjacentDate(today, i);
      schedules[date] = resolver.forDate(user, date) || resolver.current(user);
    }
    const source = user.toObject();
    const safeUser = Object.fromEntries(['_id', 'name', 'email', 'role', 'department', 'designation', 'joinDate',
      'shift', 'shiftId', 'status', 'identityId', 'profileId', 'avatar', 'profilePhoto'].map(key => [key, source[key]]));
    const department = user.department ? await Department.findOne({ name: user.department }).select('visibleDepartments').lean() : null;
    safeUser.visibleDepartments = department?.visibleDepartments || [];
    const policy = user.role === 'super_admin' ? null : await resolvePolicyForUser(user);
    const leaveTypes = (policy?.leaveTypeConfigs || []).filter(type => type.enabled !== false).map(type => ({ code: type.code, name: type.name }));
    const previousServerOrigins = ['https://hrms-2-0-one.vercel.app', 'https://hrms-20.vercel.app', 'https://hrms-five-rho.vercel.app', ...(process.env.HRMS_PREVIOUS_ORIGINS || '').split(',')].map(value => {
      try { const url = new URL(value.trim()); return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null; } catch { return null; }
    }).filter((value, index, all) => value && all.indexOf(value) === index);
    return ok({ user: safeUser, attendance, leaves, requests, payrolls, tasks, leaveTypes, previousServerOrigins,
      schedules, holidays, settings: config?.value || {}, serverTime: new Date().toISOString() });
  } catch (e) { return fail(e.message, 500); }
}
