const { randomUUID } = require('node:crypto');
const rules = require('./shared.cjs');

const plain = value => JSON.parse(JSON.stringify(value));
const response = (data, status = 200, headers = {}) => ({ status, headers: { 'content-type': 'application/json', ...headers }, body: Buffer.from(JSON.stringify({ success: status < 400, ...(status < 400 ? { data } : { error: data }) })) });
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const ownId = value => String(value?._id || value?.id || value || '');

class InterfaceBridge {
  constructor(service, rawTransport) { this.service = service; this.store = service.store; this.rawTransport = rawTransport; this.inflight = new Map(); this.tail = Promise.resolve(); }
  mutate(fn) { const task = this.tail.then(fn); this.tail = task.catch(() => {}); return task; }
  handle(input) { return ['GET','HEAD'].includes(input.method || 'GET') ? this.dispatch(input) : this.mutate(() => this.dispatch(input)); }
  key(url, headers = {}) { return 'api-cache:' + (headers['x-impersonate'] || '') + ':' + url; }
  invalidate() { if (this.service.owner) this.store.put(this.service.owner, 'cacheEpoch', (this.store.get(this.service.owner, 'cacheEpoch', 0) + 1)); }
  status() {
    const state = this.service.state();
    return { locked: state.locked, server: state.server, pending: state.pending?.length || 0,
      dirtyDays: state.days?.filter(day => day.dirty).length || 0,
      recoveryCount: state.recoveryCopies?.length || 0,
      lastSyncAttempt:state.lastSyncAttempt || null,syncing:!!state.syncing,
      automaticClockOuts:(state.days || []).filter(day=>day.autoLoggedOut).map(day=>`${day.date}:${day.clockOutAt}`).sort().join('|'),
      conflicts: state.pending?.filter(row => row.status === 'blocked').map(row => {
        const day=state.days.find(day=>day.date===row.payload.date),server=state.snapshot.attendance?.find(day=>day.date===row.payload.date);
        return {...row,localRevision:day?.revision,queuedClockInAt:row.payload.clockInAt,queuedClockOutAt:row.payload.clockOutAt,
          serverOpenDays:(state.snapshot.attendance||[]).filter(record=>record.date!==row.payload.date && record.clockIn && !record.clockOut).map(record=>({date:record.date,clockIn:record.clockIn})),
          localClockIn:day?.clockInAt?this.service.wall(day.clockInAt).time:null,localClockOut:day?.clockOutAt?this.service.wall(day.clockOutAt).time:null,
          serverClockIn:server?.clockIn,serverClockOut:server?.clockOut,serverVersion:server?.updatedAt?new Date(server.updatedAt).toISOString():null};
      }) || [],
      lastSync: state.lastSync || null, lastError: state.lastError || '', hasAccount: state.hasAccount || false, accounts:state.accounts || this.service.savedAccounts() };
  }
  async warm() {
    for (const url of ['/api/dashboard', '/api/leave/balance', '/api/self-service/me', '/api/employees/me', '/api/notifications', '/api/announcements?recent=1', '/api/self-service/permission-balance']) {
      try { await this.remote(url, 'GET', {}, null, true); } catch { /* surfaced when the relevant feature is opened */ }
    }
  }
  async remote(url, method, headers, body, force = false) {
    const owner = this.service.owner;
    const cacheKey = this.key(url, headers);
    const epoch = owner ? this.store.get(owner, 'cacheEpoch', 0) : 0;
    const cached = owner && this.store.get(owner, cacheKey);
    if (method === 'GET' && cached && cached.epoch === epoch && !force) return { ...cached.response, body: Buffer.from(cached.response.body, 'base64') };
    const fetchRemote = async () => {
      let result = await this.rawTransport(this.service.server + url, { method, headers, body });
      if (result.status === 401 && !url.startsWith('/api/auth/')) {
        await this.service.refreshSession();
        result = await this.rawTransport(this.service.server + url, { method, headers, body });
      }
      if (result.status === 402) fail('HRMS hosting is paused (402). Restore hosting or configure an active server. Local records are preserved.', 503);
      if (owner !== this.service.owner) fail('The account changed during this request. Reload the page.', 401);
      if (result.status >= 500 && cached && method === 'GET') fail('The online service is unavailable.', result.status);
      if (method === 'GET' && result.status === 200 && owner) {
        this.store.put(owner, cacheKey, { epoch, response: { ...result, body: Buffer.from(result.body).toString('base64') } });
      }
      if (method !== 'GET' && result.status >= 200 && result.status < 300) this.invalidate();
      return result;
    };
    try {
      if (method !== 'GET') return await fetchRemote();
      const key = owner + '|' + cacheKey;
      if (!this.inflight.has(key)) this.inflight.set(key, fetchRemote().finally(() => this.inflight.delete(key)));
      return await this.inflight.get(key);
    } catch (e) {
      if (e.status === 401 && owner === this.service.owner) this.service.lock();
      if (method === 'GET' && cached && ![401,403].includes(e.status)) return { ...cached.response, body: Buffer.from(cached.response.body, 'base64'), headers: { ...cached.response.headers, 'x-hrms-local-cache': 'stale' } };
      fail(e.message || 'This action requires an online connection.', e.status || 503);
    }
  }
  record(day) {
    const snapshot = this.service.getSnapshot(), user = this.service.account().user;
    const base = { ...(snapshot.attendance?.find(row => row.date === day.date) || day.uiRecord || {}), ...(day.serverRecord || {}) };
    const shift = day.scheduleSnapshot || base.scheduleSnapshot || snapshot.schedules?.[day.date];
    const cfg = rules.getShiftConfig(shift, snapshot.settings || {});
    const clockIn = this.service.wall(day.clockInAt).time;
    const clockOut = day.clockOutAt ? this.service.wall(day.clockOutAt).time : null;
    const record = { ...base, _id: base._id || `local_${day.date}`, userId: user, date: day.date,
      clockIn, clockOut, autoLoggedOut:!!day.autoLoggedOut || !!base.autoLoggedOut, note: day.note || '', workProgress: plain(day.workProgress), breaks: plain(day.breaks),
      timelineRevision: day.timelineRevision ?? day.revision ?? 0, shiftId: shift?._id, shiftName: shift?.name, shiftStartTime: shift?.startTime,
      shiftEndTime: shift?.endTime, scheduleSnapshot: shift, effectiveShift: shift, _desktopPending: !!day.dirty };
    const permission = (snapshot.requests || []).find(row => row.status === 'approved' && row.payload?.date === day.date);
    if (!record.permission?.requestId && permission) record.permission = { ...permission.payload, requestId: permission._id, status: 'approved' };
    const leave = (snapshot.leaves || []).find(row => row.status === 'approved' && row.from <= day.date && row.to >= day.date);
    const holiday = (snapshot.holidays || []).some(row => row.date === day.date && !row.workingDayOverride);
    const nonWorkingDayType = holiday ? 'holiday' : rules.isWorkingDay(day.date, snapshot.settings || {}, snapshot.holidays || []) ? 'none' : 'weekly_off';
    const minute = time => Number(time?.slice(0,2) || 0) * 60 + Number(time?.slice(3) || 0);
    let sinceStart = minute(clockIn) - minute(shift?.startTime || '09:00');
    if (sinceStart < -720) sinceStart += 1440; if (sinceStart > 720) sinceStart -= 1440;
    Object.assign(record, rules.resolveDayStatus({ clockIn, permission: record.permission, approvedHalfDayLeave: !!leave?.halfDay,
      onApprovedLeave: !!leave && !leave.halfDay, nonWorkingDayType, leaveOverrideStatus: base.leaveOverride?.status || 'none',
      minutesSinceShiftStart: sinceStart, shiftStartMins: minute(shift?.startTime || '09:00'), cfg }), { nonWorkingDayType });
    record.workProgress = rules.reconcileBreakWorkProgress(record);
    if (day.permissionEnd) rules.closePermissionEarly(record, day.permissionEnd);
    else rules.reconcilePermissionWorkProgress(record, clockOut || this.service.wall().time);
    if (clockOut) {
      const deduction = rules.calculateBreakDeduction(day.breaks, cfg.breaks);
      const metrics = rules.calculateHoursWorked(rules.diffMins(clockIn, clockOut), deduction, cfg);
      Object.assign(record, metrics, { baseHoursWorked: metrics.baseHours, breakDeduction: deduction });
    }
    return record;
  }
  rows() {
    const rows = new Map((this.service.getSnapshot().attendance || []).map(row => [row.date, row]));
    for (const { value: day } of this.store.list(this.service.owner, 'day:')) rows.set(day.date, this.record(day));
    return [...rows.values()].sort((a,b) => b.date.localeCompare(a.date));
  }
  adopt(date, { allowClosed = false } = {}) {
    const existing = this.store.get(this.service.owner, 'day:' + date);
    if (existing) return existing;
    const record = this.service.getSnapshot().attendance?.find(row => row.date === date);
    if (!record?.clockIn || (record.clockOut && !allowClosed)) return null;
    const timezone = this.service.getSnapshot().settings?.timezone || 'Asia/Kolkata';
    const instant = wallInstant(record.date, record.clockIn, timezone);
    const endDate = record.clockOut && record.clockOut < record.clockIn ? new Date(Date.parse(record.date+'T00:00:00Z')+86400000).toISOString().slice(0,10) : record.date;
    const day = { date, clockInAt: instant, clockOutAt: record.clockOut ? wallInstant(endDate, record.clockOut, timezone) : null, reason: '', baseUpdatedAt: record.updatedAt ? new Date(record.updatedAt).toISOString() : null,
      workProgress: plain(record.workProgress || []), breaks: plain(record.breaks || []), note: record.note || '', revision: record.timelineRevision || 0, dirty: false, uiRecord: record };
    this.store.put(this.service.owner, 'day:' + date, day); return day;
  }
  own(url, headers) {
    if (headers['x-impersonate']) return false;
    const requested = url.searchParams.get('userId');
    return (!requested || requested === ownId(this.service.account().user)) && !['team','all','approvals'].includes(url.searchParams.get('scope'));
  }
  async dispatch({ url, method = 'GET', headers = {}, body = Buffer.alloc(0) }) {
    try {
      const parsed = new URL(url, 'http://localhost');
      if (!parsed.pathname.startsWith('/api/')) return response('Unsupported path', 404);
      const data = body.length ? (() => { try { return JSON.parse(body.toString()); } catch { return null; } })() : {};
      const pathname = parsed.pathname;
      if (pathname === '/api/auth/bootstrap') return response({ user: this.service.owner ? this.service.account().user : null, settings: this.service.owner ? this.service.getSnapshot().settings : null });
      if (pathname === '/api/auth/login' && method === 'POST') {
        if (data?.desktopSaved) {
          const state=await this.service.loginSaved({accountId:data.desktopAccount,password:data.password,offline:!!data.desktopOffline});
          if (!this.service.lastLogin?.desktopOffline) await this.warm();
          return response({...this.service.lastLogin,user:state.user});
        }
        if (data?.desktopOffline) {
          const state = this.service.unlock({ pin: data.desktopPin });
          return response({ user: state.user, desktopOffline: true });
        }
        const state = await this.service.login({ email: data?.email, password: data?.password, pin: data?.desktopPin, server: data?.desktopServer });
        await this.warm();
        return response({ ...this.service.lastLogin, user: state.user });
      }
      if (pathname === '/api/auth/logout' && method === 'POST') {
        try { await this.service.request(pathname, 'POST', {}); } catch { /* local lock must work offline */ }
        this.service.lock(); return response({ message: 'Signed out' });
      }
      if (pathname.startsWith('/api/auth/') && pathname !== '/api/auth/me') {
        const result=await this.remote(url,method,headers,body,true);
        if (['/api/auth/setup-password','/api/auth/change-password'].includes(pathname) && result.status >= 200 && result.status < 300 && this.service.owner && typeof data?.newPassword === 'string') {
          let verified;try {verified=JSON.parse(result.body.toString()).success === true;} catch {}
          if (verified) this.service.updatePassword(data.newPassword);
        }
        return result;
      }
      this.service.account();
      if (pathname === '/api/auth/me') return response(this.service.account().user);
      if (headers['x-impersonate'] && !['GET','HEAD'].includes(method)) return response('Impersonation sessions are read-only', 403);
      const own = this.own(parsed, headers) && (!data?.userId || String(data.userId) === ownId(this.service.account().user));
      if (own && pathname === '/api/attendance' && method === 'GET') {
        let rows = this.rows();
        for (const key of ['date','month','fromDate','toDate']) {
          const v = parsed.searchParams.get(key); if (!v) continue;
          rows = rows.filter(row => key === 'date' ? row.date === v : key === 'month' ? row.date.startsWith(v) : key === 'fromDate' ? row.date >= v : row.date <= v);
        }
        if (parsed.searchParams.get('openOnly') === '1') rows = rows.filter(row => row.clockIn && !row.clockOut);
        return response(rows);
      }
      if (own && pathname === '/api/attendance/clock' && method === 'POST') {
        if (data?.action === 'in' && !this.service.activeDay()) await this.service.refreshBeforeClockIn();
        const centralOpen = this.service.getSnapshot().attendance?.find(row => row.clockIn && !row.clockOut);
        if (!this.service.activeDay() && centralOpen) this.adopt(centralOpen.date);
        const alreadyClockedIn = data?.action === 'in' && !!this.service.activeDay();
        if (data?.action === 'in' && !alreadyClockedIn) this.service.clockIn({ reason: data.reason, clientTime: data.clientTime });
        else if (data?.action === 'out') await this.service.clockOut({ clientTime: data.clientTime });
        else if (alreadyClockedIn) { /* Preserve the existing clock-in. */ }
        else fail('Invalid clock action');
        const day = this.service.activeDay() || this.store.list(this.service.owner, 'day:')[0]?.value;
        const record = this.record(day);
        return response({ record, time: data.action === 'out' ? record.clockOut : record.clockIn, hoursWorked: record.hoursWorked,
          alreadyClockedIn, desktopPending: day.dirty, syncError: this.service.lastError || undefined });
      }
      if (own && pathname === '/api/attendance' && method === 'PUT' && !data?.recordId && !data?.attendanceId && !data?.action) {
        const day = this.store.get(this.service.owner, 'day:' + data?.date) || this.adopt(data?.date, { allowClosed: true });
        if (day) {
          const editsTimeline = 'workProgress' in data || 'breaks' in data;
          const timelineRevision = day.timelineRevision ?? day.revision ?? 0;
          if (editsTimeline && (data.timelineRevision ?? 0) !== timelineRevision) fail('Attendance was updated elsewhere. Reload the latest record and try again.', 409);
          // A closed attendance day still permits the existing worksheet edits.
          // Save them locally with the last acknowledged server version; sync
          // checks that version and preserves concurrent central corrections.
          if (day.clockOutAt) day.closedWorksheetEdit = true;
          for (const key of ['workProgress','breaks','note']) if (key in data) day[key] = plain(data[key]);
          day.timelineRevision = timelineRevision + (editsTimeline ? 1 : 0);
          this.service.saveDay(day); return response(this.record(day));
        }
      }
      if (own && pathname === '/api/attendance/continue-task' && method === 'POST') {
        const day = this.service.activeDay(); if (!day || !data?.taskDetails?.trim()) fail('Clock in and enter task details first.');
        const now = this.service.wall().time;
        for (const row of day.workProgress) if (row.type === 'task' && !row.endTime) { row.endTime = now; row.status = 'stopped'; }
        day.workProgress.push({ type: 'task', taskDetails: data.taskDetails.trim(), startTime: now, endTime: null, status: 'work_in_progress', remarks: '' });
        this.service.saveDay(day); return response({ added: true });
      }
      if (own && pathname === '/api/attendance/permission' && method === 'POST') {
        const day = this.service.activeDay(); if (!day) fail('Clock in first.');
        const record = this.record(day); const result = rules.closePermissionEarly(record, data?.endTime);
        if (result.error) fail(result.error);
        day.permissionEnd = data.endTime; day.uiRecord = record; this.service.saveDay(day);
        return response({ record: this.record(day), endedLate: !!result.endedLate, overrunMins: result.overrunMins || 0 });
      }
      if (own && method === 'GET' && pathname === '/api/shifts/day' && parsed.searchParams.get('current') === '1') {
        const wall = this.service.wall();
        const previous = new Date(Date.parse(wall.date + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
        const schedules = this.service.getSnapshot().schedules || {};
        const resolved = rules.scheduleDayAt(new Date(wall.date + 'T' + wall.time), wall.date, schedules[wall.date], schedules[previous]);
        const date = this.service.activeDay()?.date || resolved.date;
        const schedule = this.service.getSnapshot().schedules?.[date];
        if (!schedule) fail('No downloaded schedule for this day. Connect and click Sync Now.', 503);
        return response({ date, schedule });
      }
      if (!headers['x-impersonate'] && pathname === '/api/settings' && method === 'GET') {
        if (parsed.searchParams.get('type') === 'shifts' && !['super_admin','admin_full'].includes(this.service.account().user.role)) return response([...new Map(Object.values(this.service.getSnapshot().schedules || {}).filter(Boolean).map(row => [ownId(row._id) || row.name, row])).values()]);
        if (!parsed.search) return response(this.service.getSnapshot().settings || {});
      }
      if (own && pathname === '/api/leave' && method === 'POST' || own && pathname === '/api/self-service/requests' && method === 'POST' && data?.requestType === 'permission') {
        const kind = pathname === '/api/leave' ? 'leave' : 'permission';
        await this.service.submit({ kind, payload: data });
        const saved = this.store.operation(this.service.owner, this.service.lastSubmissionId);
        const pending = this.store.pending(this.service.owner).find(row => row.id === this.service.lastSubmissionId);
        if (pending) {
          if (pending.status === 'blocked') return response(pending.error, 409);
          return response({ _id: 'pending_' + pending.id, ...data, status: 'pending_sync', desktopPending: true }, 202);
        }
        return response(saved?.value || { ...data, status: 'pending' }, 201);
      }
      if (own && pathname === '/api/payroll' && method === 'GET' && (parsed.searchParams.get('scope') === 'my' || !['admin_full','super_admin'].includes(this.service.account().user.role))) {
        return response((this.service.getSnapshot().payrolls || []).filter(row => !parsed.searchParams.get('month') || row.month === parsed.searchParams.get('month')));
      }
      if (own && pathname === '/api/attendance/available-tasks' && method === 'GET') return response((this.service.getSnapshot().tasks || []).filter(row => ['To Do','In Progress'].includes(row.status)));
      if (own && pathname === '/api/attendance/carried-forward' && method === 'GET') return response([...new Set(this.rows().flatMap(row => (row.workProgress || []).filter(task => task.carriedForward && task.taskDetails).map(task => task.taskDetails)))]);
      if (own && method === 'GET' && (pathname === '/api/leave' || pathname === '/api/self-service/requests')) {
        const kind = pathname === '/api/leave' ? 'leave' : 'permission';
        const saved = plain(kind === 'leave' ? this.service.getSnapshot().leaves || [] : this.service.getSnapshot().requests || []);
        const queued = this.store.pending(this.service.owner).filter(row => row.kind === kind).map(row => ({ _id: 'pending_' + row.id, ...row.operation.payload, status: row.status === 'blocked' ? 'sync_rejected' : 'pending_sync', syncError: row.error, desktopPending: true }));
        return response(kind === 'leave' ? [...queued, ...saved] : { requests: [...queued, ...saved] });
      }
      if (pathname === '/api/attendance/events') return { status: 204, headers: {}, body: Buffer.alloc(0) };
      if (['/api/audit/page-view','/api/audit/action'].includes(pathname) && method === 'POST') {
        this.store.put(this.service.owner, 'activity:' + Date.now() + ':' + randomUUID(), { url, data, at: new Date().toISOString() });
        return response({ savedLocally: true });
      }
      // Every existing module and binary/multipart upload uses its original
      // central endpoint. Save write inputs locally before attempting it, but
      // never replay payroll/approval/administrative commands blindly offline.
      let draftKey;
      if (method !== 'GET' && method !== 'HEAD') {
        draftKey = 'online-draft:' + randomUUID();
        this.store.put(this.service.owner, draftKey, { url, method, headers: { 'content-type': headers['content-type'] },
          ...(data ? { data: redact(data) } : { body: body.toString('base64') }), savedAt: new Date().toISOString(), submitted: false });
      }
      const result = await this.remote(url, method, headers, body);
      if (pathname === '/api/profile/avatar' && result.status >= 200 && result.status < 300) {
        const updated = JSON.parse(result.body.toString()).data;
        if (typeof updated?.profilePhoto === 'string') {
          const account = this.service.account(); account.user.profilePhoto = updated.profilePhoto;
          this.store.put(this.service.owner,'account',account);
          const snapshot = this.service.getSnapshot(); snapshot.user.profilePhoto = updated.profilePhoto;
          this.store.put(this.service.owner,'snapshot',snapshot);
        }
      }
      if (draftKey && result.status < 300) this.store.put(this.service.owner, draftKey, { url, method, submitted: true, submittedAt: new Date().toISOString() });
      return result;
    } catch (e) { return response(e.message, e.status || 503); }
  }
}
function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, /password|secret|token|authorization/i.test(key) ? '[redacted]' : redact(entry)]));
}
function wallInstant(date, time, timezone) {
  const target = Date.parse(`${date}T${time}:00Z`);
  let value = target;
  for (let i = 0; i < 3; i++) {
    const fields = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value));
    const get = key => fields.find(field => field.type === key).value;
    const represented = Date.parse(`${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:00Z`);
    value += target - represented;
  }
  return new Date(value).toISOString();
}
module.exports = { InterfaceBridge, response, wallInstant };
