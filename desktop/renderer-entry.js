import { buildPayslipPdf } from '../src/lib/payslip-export.js';

let state = { locked: true }, tab = 'attendance', busy = false, autosave;
const app = document.getElementById('app');
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const stamp = value => value ? new Date(value).toLocaleString('en-IN') : 'Not synced yet';
const money = value => '₹' + Number(value || 0).toLocaleString('en-IN');
const badge = (value, type = '') => `<span class="badge ${type}">${escape(value)}</span>`;
const empty = text => `<div class="empty">${escape(text)}</div>`;
let noticeTimer;
function notice(text) { document.getElementById('notice').textContent = text; clearTimeout(noticeTimer); noticeTimer = setTimeout(() => { document.getElementById('notice').textContent = ''; }, 9000); }
async function invoke(action, data, message) {
  if (busy) return;
  busy = true;
  app.querySelectorAll('button').forEach(button => { button.disabled = true; });
  try { state = await window.hrms.invoke(action, data); render(); if (message) notice(message); if (state.lastError) notice(`Saved locally. Sync: ${state.lastError}`); }
  catch (e) { notice(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
  finally { busy = false; app.querySelectorAll('button').forEach(button => { button.disabled = false; }); }
  if (action === 'unlock' && !state.locked) await invoke('retryRequests');
}
function active() { return state.days?.find(day => day.clockInAt && !day.clockOutAt); }
function login() {
  app.innerHTML = `<main class="login-wrap"><section class="login-card"><div class="brand"><span class="brand-icon">H</span> HRMS DESKTOP</div><div class="eyebrow">Your work, saved on your device</div><h1>Welcome back</h1><p class="muted">Sign in online once, then use your app PIN to work offline.</p>
    ${state.hasAccount ? `<form id="unlock-form"><label for="unlock-pin">App PIN</label><input id="unlock-pin" type="password" inputmode="numeric" minlength="6" maxlength="12" required autocomplete="off"><button class="primary">Unlock saved account</button></form><p class="hint">Offline access lasts seven days after a successful online sync. Signing in again renews access.</p><hr>` : ''}
    <form id="login-form"><label for="server">HRMS server address</label><input id="server" type="url" value="${escape(state.server)}" required><label for="email">Work email</label><input id="email" type="email" autocomplete="username" required><label for="password">Password</label><input id="password" type="password" autocomplete="current-password" required><label for="pin">Set an app PIN (6–12 digits)</label><input id="pin" type="password" inputmode="numeric" pattern="[0-9]{6,12}" autocomplete="new-password" required><button class="primary">Sign in & download my data</button></form><p class="hint">Your password is sent securely to your HRMS server. Work records are encrypted on this Windows account.</p></section></main>`;
  document.getElementById('login-form').onsubmit = event => { event.preventDefault(); invoke('login', { server: value('server'), email: value('email'), password: value('password'), pin: value('pin') }); };
  const unlock = document.getElementById('unlock-form');
  if (unlock) unlock.onsubmit = event => { event.preventDefault(); invoke('unlock', { pin: value('unlock-pin') }); };
}
const value = id => document.getElementById(id)?.value || '';
function attendance() {
  const day = active(); const latest = day || state.days?.[0];
  const openTask = day?.workProgress.findLast(row => !row.endTime);
  const rules = state.snapshot.schedules?.[day?.date]?.breaks || [];
  return `<div class="cards"><section class="card"><div class="eyebrow">Attendance</div><div class="metric">${day ? 'Clocked in' : 'Clocked out'}</div><small>${day ? escape(day.date) : 'Ready for your next shift'}</small></section><section class="card"><div class="eyebrow">Local records waiting</div><div class="metric">${state.pending.length + state.days.filter(d => d.dirty && !state.pending.some(p => p.kind === 'attendance' && p.payload.date === d.date)).length}</div><small>Kept safely until acknowledged</small></section><section class="card"><div class="eyebrow">Last successful sync</div><div class="metric">${state.lastSync ? new Date(state.lastSync).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '—'}</div><small>${escape(stamp(state.lastSync))}</small></section></div>
    <div class="two-col"><section class="card"><h2>${day ? 'Today’s work' : 'Start your day'}</h2>${day ? `<p class="muted">Clocked in ${escape(stamp(day.clockInAt))}. Edits save automatically on this computer.</p><form id="work-form"><label for="task-details">Current task details</label><textarea id="task-details" maxlength="2000">${escape(openTask?.taskDetails || '')}</textarea><label for="remarks">Remarks</label><textarea class="compact" id="remarks" maxlength="2000">${escape(openTask?.remarks || '')}</textarea><label for="note">Day notes</label><textarea class="compact" id="note" maxlength="4000">${escape(day.note)}</textarea><div class="form-actions"><button class="primary">Save locally</button><button type="button" data-action="end-task">Complete task</button><button type="button" data-action="clock-out">Clock out & sync</button></div><p id="saved" class="saved">Saved on this device</p></form>` : `<p>Attendance and work updates stay on this device until you clock out or click Sync Now.</p><form id="clock-in-form"><label for="early-reason">Early clock-in reason, if applicable</label><textarea id="early-reason" maxlength="500" class="compact"></textarea><button class="primary spaced">Clock in locally</button></form>`}</section>
    <section class="card"><h2>Breaks</h2>${day ? `${day.breaks.some(row => !row.end) ? '<button data-action="end-break">End current break</button>' : rules.map((rule, i) => `<button data-break="${i}">${escape(rule.name || rule.type)}</button>`).join(' ')}${day.breaks.length ? table(['Break', 'Start', 'End'], day.breaks.map(row => [escape(row.name), escape(row.start), escape(row.end || 'Running')])) : empty('No breaks recorded yet.')}` : empty('Break controls appear after clock-in.')}<h3 class="spaced">Sync behaviour</h3><p class="hint">Clock-out uploads pending attendance. Leave and permission requests try immediately. Sync Now uploads work saved so far and downloads approvals, schedules and payslips.</p></section></div>
    <section class="card"><h2>Work saved on this device</h2>${latest?.workProgress?.length ? table(['Task', 'Start', 'End', 'Status'], latest.workProgress.map(row => [`<div class="text-wrap">${escape(row.taskDetails || 'Task details not entered')}</div>`, escape(row.startTime), escape(row.endTime || 'Running'), badge(row.status)])) : empty('Your work log will appear here.')}</section>`;
}
function table(head, rows) { return `<div class="table-wrap"><table><thead><tr>${head.map(h => `<th>${escape(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`; }
function requests() {
  const types = state.snapshot.leaveTypes || [];
  return `<div class="two-col"><section class="card"><h2>Request leave</h2><form id="leave-form"><label for="leave-type">Leave type</label><select id="leave-type" required><option value="">Select a leave type</option>${types.map(type => `<option value="${escape(type.code)}">${escape(type.name || type.code)}</option>`).join('')}</select>${types.length ? '' : '<p class="hint">No policy leave types downloaded. Connect and sync, or contact HR.</p>'}<div class="row"><div><label for="leave-from">From</label><input id="leave-from" type="date" required></div><div><label for="leave-to">To</label><input id="leave-to" type="date" required></div></div><label class="check-label"><input id="half-day" type="checkbox"> Half-day leave</label><label for="leave-half">Half-day period</label><select id="leave-half"><option value="first_half">First half</option><option value="second_half">Second half</option></select><label for="leave-reason">Reason</label><textarea id="leave-reason" minlength="5" maxlength="500" required></textarea><button class="primary spaced">Submit leave request</button></form></section>
    <section class="card"><h2>Request permission</h2><form id="permission-form"><label for="permission-date">Date</label><input id="permission-date" type="date" required><div class="row"><div><label for="permission-start">Start time</label><input id="permission-start" type="time" required></div><div><label for="permission-end">End time</label><input id="permission-end" type="time" required></div></div><label for="permission-reason">Reason</label><textarea id="permission-reason" minlength="10" maxlength="300" required></textarea><button class="primary spaced">Submit permission request</button></form><p class="hint">Requests are saved locally first and sent immediately when the server is available. Pending sync is not an approval.</p></section></div>
    <section class="card"><h2>Leave requests on the server</h2>${state.snapshot.leaves?.length ? table(['Type', 'From', 'To', 'Status'], state.snapshot.leaves.map(row => [escape(row.type || row.typeCode), escape(row.from), escape(row.to), badge(row.status)])) : empty('No leave requests downloaded.')}</section><section class="card"><h2>Permission requests on the server</h2>${state.snapshot.requests?.length ? table(['Date', 'Time', 'Reason', 'Status'], state.snapshot.requests.map(row => [escape(row.payload?.date), escape(`${row.payload?.startTime || ''}–${row.payload?.endTime || ''}`), escape(row.reason), badge(row.status)])) : empty('No permission requests downloaded.')}</section>`;
}
function history() {
  const local = state.days || [];
  const merged = new Map((state.snapshot.attendance || []).map(row => [row.date, { ...row, origin: 'Server' }]));
  for (const day of local) merged.set(day.date, { date: day.date, clockIn: stamp(day.clockInAt), clockOut: day.clockOutAt ? stamp(day.clockOutAt) : 'Open', status: day.serverRecord?.status || 'Awaiting sync', origin: day.dirty ? 'Saved locally' : 'Synced' });
  const rows = [...merged.values()].sort((a, b) => b.date.localeCompare(a.date));
  return `<section class="card"><h2>Attendance history</h2>${rows.length ? table(['Date', 'Clock in', 'Clock out', 'Status', 'Saved'], rows.map(row => [escape(row.date), escape(row.clockIn || '—'), escape(row.clockOut || '—'), badge(row.status), escape(row.origin)])) : empty('No attendance records downloaded.')}</section><section class="card"><h2>Pending uploads & conflicts</h2>${state.pending.length ? table(['Kind', 'Date', 'Status', 'Details'], state.pending.map(row => [escape(row.kind), escape(row.payload.date || row.payload.from || row.payload.payload?.date), badge(row.status === 'blocked' ? 'Needs review' : 'Pending sync', row.status === 'blocked' ? 'error' : 'warning'), `<div class="text-wrap">${escape(row.error || 'Waiting to upload')}</div>`])) : empty('All queued operations are acknowledged.')}<button data-action="backup">Export local backup</button><p class="hint">If a record needs review, your original local data is preserved. Export it for your administrator; conflicting server records are never silently overwritten.</p></section>`;
}
function payslips() {
  const slips = state.snapshot.payrolls || [];
  return `<section class="card"><h2>My payslips</h2><p class="muted">Downloaded during sync. PDFs can be saved while offline.</p>${slips.length ? table(['Month', 'Net pay', 'Status', ''], slips.map((slip, i) => [escape(slip.month), money(slip.netPay), badge(slip.status), `<button data-payslip="${i}">Download PDF</button>`])) : empty('No payslips downloaded yet.')}</section>`;
}
function tasks() {
  const rows = state.snapshot.tasks || [];
  return `<section class="card"><h2>My assigned tasks</h2><p class="muted">Your last synchronized assignments. Record task progress in Today’s work.</p>${rows.length ? table(['Task', 'Project', 'Due', 'Status'], rows.map(row => [escape(row.title || row.name), escape(row.projectId?.name), escape(row.due || '—'), badge(row.status)])) : empty('No assignments downloaded.')}</section>`;
}
function render() {
  clearTimeout(autosave);
  if (state.locked) return login();
  app.innerHTML = `<div class="layout"><aside class="sidebar"><div class="brand"><span class="brand-icon">H</span> HRMS</div><div class="eyebrow">Employee workspace</div><nav class="nav spaced">${[['attendance', 'Today’s work'], ['requests', 'Leave & permission'], ['tasks', 'My tasks'], ['payslips', 'My payslips'], ['history', 'History & sync']].map(([key, label]) => `<button data-tab="${key}" class="${tab === key ? 'active' : ''}">${label}</button>`).join('')}</nav><div class="sidebar-bottom"><strong>${escape(state.user.name)}</strong><div>${escape(state.user.department)}</div><button data-action="web">Open web HRMS</button><button data-action="lock">Lock app</button></div></aside><main class="content"><header class="topbar"><div><div class="eyebrow">Local-first HRMS</div><h1>${escape(({ attendance: 'Today’s work', requests: 'Leave & permission', tasks: 'My tasks', payslips: 'My payslips', history: 'History & sync' })[tab])}</h1><span class="muted">Saved on this computer · ${escape(state.server)}</span></div><div class="actions">${badge(state.pending.length ? `${state.pending.length} waiting` : 'Local storage ready', state.pending.length ? 'warning' : 'success')}<button class="primary" data-action="sync">Sync Now</button></div></header>${state.lastError ? `<div class="banner">${escape(state.lastError)}<br>Your local records are preserved. View History & sync for details.</div>` : ''}${({ attendance, requests, history, payslips, tasks })[tab]()}</main></div>`;
  app.querySelectorAll('[data-tab]').forEach(button => { button.onclick = async () => { if (await flushWork()) { tab = button.dataset.tab; render(); } }; });
  app.querySelectorAll('[data-action]').forEach(button => { button.onclick = async () => {
    if (!await flushWork()) return;
    const action = button.dataset.action;
    if (action === 'backup') { try { if (await window.hrms.exportBackup()) notice('Local backup exported. It contains personal data; keep it private.'); } catch (e) { notice(e.message); } return; }
    if (action === 'clock-out' && !confirm('Clock out and upload your saved day? Your work stays saved locally if syncing fails.')) return;
    const actionMap = { 'clock-out': 'clockOut', 'end-task': 'endTask', 'end-break': 'break' };
    await invoke(actionMap[action] || action, action === 'end-break' ? { end: true } : undefined, action === 'clock-out' ? 'Clock-out saved locally. Check sync status for confirmation.' : undefined);
  }; });
  app.querySelectorAll('[data-break]').forEach(button => { button.onclick = async () => { if (await flushWork()) invoke('break', { ruleIdx: Number(button.dataset.break) }); }; });
  app.querySelectorAll('[data-payslip]').forEach(button => { button.onclick = async () => {
    try { const { doc, filename } = await buildPayslipPdf(state.snapshot.payrolls[Number(button.dataset.payslip)], state.user, state.snapshot.settings); if (await window.hrms.savePdf(filename, doc.output('arraybuffer'))) notice('Payslip PDF saved.'); }
    catch (e) { notice(e.message); }
  }; });
  const work = document.getElementById('work-form');
  if (work) {
    work.onsubmit = async event => { event.preventDefault(); await flushWork(true); };
    work.oninput = () => { document.getElementById('saved').textContent = 'Saving…'; clearTimeout(autosave); autosave = setTimeout(() => { autosave = null; void flushWork(true); }, 450); };
  }
  const clockIn = document.getElementById('clock-in-form');
  if (clockIn) clockIn.onsubmit = event => { event.preventDefault(); invoke('clockIn', { reason: value('early-reason') }, 'Clock-in saved on this device.'); };
  const leave = document.getElementById('leave-form');
  if (leave) leave.onsubmit = event => { event.preventDefault(); const halfDay = document.getElementById('half-day').checked; invoke('submit', { kind: 'leave', payload: { typeCode: value('leave-type'), from: value('leave-from'), to: value('leave-to'), reason: value('leave-reason'), halfDay, ...(halfDay ? { halfDayType: value('leave-half') } : {}) } }, 'Request saved. Check History & sync for its delivery status.'); };
  const permission = document.getElementById('permission-form');
  if (permission) permission.onsubmit = event => { event.preventDefault(); invoke('submit', { kind: 'permission', payload: { requestType: 'permission', reason: value('permission-reason'), payload: { date: value('permission-date'), startTime: value('permission-start'), endTime: value('permission-end') } } }, 'Request saved. Check History & sync for its delivery status.'); };
}
let saving;
async function flushWork(force = false) {
  clearTimeout(autosave);
  autosave = null;
  if (saving) await saving;
  const form = document.getElementById('work-form');
  if (!form || !active()) return true;
  const data = { taskDetails: value('task-details'), remarks: value('remarks'), note: value('note') };
  const row = active().workProgress.findLast(item => !item.endTime);
  if (!force && data.taskDetails === (row?.taskDetails || '') && data.remarks === (row?.remarks || '') && data.note === active().note) return true;
  saving = window.hrms.invoke('saveWork', data);
  try { state = await saving; const label = document.getElementById('saved'); if (label) label.textContent = 'Saved on this device'; return true; }
  catch (e) { notice(`Could not save locally: ${e.message}`); return false; }
  finally { saving = null; }
}
window.addEventListener('beforeunload', event => { if (saving || autosave) { event.preventDefault(); void flushWork(); } });
window.addEventListener('online', () => { if (!state.locked && !busy) void invoke('retryRequests'); });
window.hrms.invoke('state').then(data => { state = data; render(); }).catch(e => notice(e.message));
