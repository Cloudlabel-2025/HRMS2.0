'use client';
import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import Link from 'next/link';
import { useAuth } from '@/lib/auth';
import { api } from '@/lib/api';
import { useSettings, formatTime } from '@/lib/settings';
import AppShell from '@/components/AppShell';
import DateInput from '@/components/DateInput';
import Time from '@/components/Time';
import { getAttendanceDate } from '@/lib/attendance-date';
import { formatMins } from '@/lib/format';
import { STATUS_STYLE, MANAGER_ROLES } from '@/lib/constants';
import { computeAttendanceStats, reconciliationLine, displayStatusOf, showsAsPresentViaPermission, isLatePastThreshold } from '@/lib/attendance-stats';
import { getRuleAllowance, calculateBreakDeduction, isBreakType, breakStyle, matchBreakRule } from '@/lib/attendance-breaks';
import { formatTaskDuration, computeWorkRowDuration, closeExtraActiveRows } from '@/lib/attendance-constants';
import Pagination from '@/components/Pagination';
import { permissionOverrunMins } from '@/lib/permission-window';
import { createAttendanceSaveQueue } from '@/lib/attendance-save-queue';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const DEFAULT_BREAK_RULES = [
  { type: 'break', maxDuration: 30, maxCount: 1 },
  { type: 'lunch', maxDuration: 60, maxCount: 1 },
];
const WORK_STATUSES = [
  { value: 'pending', label: 'Pending' },
  { value: 'work_in_progress', label: 'Work in Progress' },
  { value: 'completed', label: 'Completed' },
  { value: 'task_blocked', label: 'Task Blocked' },
  { value: 'stopped', label: 'Stopped' },
];

function toMinutes(timeStr) {
  if (!timeStr) return 0;
  const [h, m] = timeStr.split(':').map(Number);
  return h * 60 + m;
}

// Shift-derived daily target (start -> end, wrap-aware), from the row's
// frozen shift snapshot. No fixed-hours target exists anywhere.
function shiftTargetOf(row) {
  const s = row?.shiftStartTime, e = row?.shiftEndTime;
  if (!s || !e) return null;
  const d = diffMins(s, e);
  return d > 0 ? formatMins(d) : null;
}

function nowTimeStr() {
  const n = new Date();
  return String(n.getHours()).padStart(2, '0') + ':' + String(n.getMinutes()).padStart(2, '0');
}

function diffMins(start, end) {
  if (!start || !end) return 0;
  const s = toMinutes(start), e = toMinutes(end);
  // Overnight-aware: e.g. break 23:30-00:30 = 60m (matches server attendance-constants.diffMins).
  if (e >= s) return e - s;
  return e + 24 * 60 - s;
}

function shortHoursTitle(row) {
  const parts = [];
  const shortfall = Number(row?.shortfallMins || 0);
  const excess = Number(row?.breakExcessMins || 0);
  const overrun = Number(row?.permission?.overrunMins || 0);
  if (shortfall > 0) parts.push(`clocked out ${formatMins(shortfall)} before shift end`);
  if (excess > 0) parts.push(`${formatMins(excess)} over break allowance`);
  if (overrun > 0) parts.push(`${formatMins(overrun)} past permission end`);
  return parts.length ? `Short hours: ${parts.join('; ')}` : 'Short hours';
}

export default function AttendancePage() {
  const { user } = useAuth();
  const { formatDate, settings, formatTime, formatDateTime } = useSettings();
  const [tab, setTab]                   = useState('today');
  const [todayRecord, setTodayRecord]   = useState(null);
  const [staleOpenSession, setStaleOpenSession] = useState(null);
  const [teamToday, setTeamToday]       = useState([]);
  const [employees, setEmployees]       = useState([]);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [clockLoading, setClockLoading] = useState(false);
  const [clockAction, setClockAction] = useState(null);
  const [confirmClockOut, setConfirmClockOut] = useState(false);
  const clockBusyRef = useRef(false);
  const [loading, setLoading]           = useState(true);
  const [refreshingToday, setRefreshingToday] = useState(false);
  const [refreshingTeam, setRefreshingTeam] = useState(false);
  const [regLoading, setRegLoading] = useState(false);
  const [showPendingPermissions, setShowPendingPermissions] = useState(false);
  const [toastQueue, setToastQueue] = useState([]);
  const [regRequests, setRegRequests]   = useState([]);
  const [showRegModal, setShowRegModal] = useState(false);
  const [regForm, setRegForm]           = useState({ date: '', requestedIn: '', requestedOut: '', requestedBreaks: [], requestedPermission: null, reason: '' });
  const [regSaving, setRegSaving]       = useState(false);
  // Whether an approved permission exists for the selected regularization date.
  // The "Include permission" checkbox stays disabled until this is true.
  const [hasApprovedPerm, setHasApprovedPerm] = useState(false);
  const [regPermLoading, setRegPermLoading]   = useState(false);
  const [todayPage, setTodayPage]       = useState(1);
  const [regPage, setRegPage]           = useState(1);
  const [highlightRegId, setHighlightRegId] = useState(null);
  const canReview = useMemo(() => MANAGER_ROLES.includes(user?.role), [user?.role]);
  const [regScope, setRegScope]         = useState(canReview ? 'approvals' : 'my');
  const [progressEmpPage, setProgressEmpPage] = useState(1);
  const [deleteConfirmIdx, setDeleteConfirmIdx] = useState(null);
  const [isDirty, setIsDirty] = useState(false);
  const [showEarlyClockModal, setShowEarlyClockModal] = useState(false);
  const [earlyClockReason, setEarlyClockReason] = useState('');
  const [workProgressDirty, setWorkProgressDirty] = useState(false);
  const pageSize = 10;

  useEffect(() => {
    setTodayPage(1);
    setRegPage(1);
    setProgressEmpPage(1);
  }, [tab]);

  // Deep link (?tab=regularize&scope=approvals&highlight=...) from
  // notifications / dashboard lands straight on the Timing requests tab.
  // Plain window.location parsing (no useSearchParams) so no Suspense
  // boundary is needed.
  useEffect(() => {
    try {
      const q = new URLSearchParams(window.location.search);
      if (q.get('tab') === 'regularize') {
        setTab('regularize');
        if (q.get('highlight')) setHighlightRegId(q.get('highlight'));
      }
    } catch { /* non-browser */ }
  }, []);

  // Scroll the highlighted timing request into view once its page is loaded.
  useEffect(() => {
    if (!highlightRegId || tab !== 'regularize' || !regRequests.length) return;
    const idx = regRequests.findIndex(r => String(r._id) === String(highlightRegId));
    if (idx === -1) return;
    setRegPage(Math.floor(idx / pageSize) + 1);
    const t = setTimeout(() => {
      document.getElementById('reg-' + highlightRegId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 150);
    return () => clearTimeout(t);
  }, [highlightRegId, regRequests, tab]);

  // Break / Lunch local state (client-side only — stored in todayRecord.breaks)
  const [breakRuleIdx, setBreakRuleIdx] = useState(0);
  const [breakLoading, setBreakLoading] = useState(false);
  const [permEnding, setPermEnding] = useState(false);

  const [shifts, setShifts] = useState([]);
  const [shiftConfig, setShiftConfig] = useState(null);
  const resolvedScheduleRef = useRef(null);
  const [shiftsLoaded, setShiftsLoaded] = useState(false);

  // Progress tab states
  const [progressSearch, setProgressSearch] = useState('');
  const [selectedProgressUserId, setSelectedProgressUserId] = useState('');
  const [progressRecord, setProgressRecord] = useState(null);
  const [progressLoading, setProgressLoading] = useState(false);

  // Available tasks (from Projects & Task Management)
  const [availableTasks, setAvailableTasks] = useState([]);
  const [carriedTasks, setCarriedTasks] = useState([]);
  const [showTaskPicker, setShowTaskPicker] = useState(false);
  const taskPickerRef = useRef(null);
  const workProgressRef = useRef([]);
  const workProgressSaveTimer = useRef(null);
  const triesRef = useRef(new Map());
  const pinRef = useRef(null);
  const todayRecordRef = useRef(null);
  const attendanceSaveQueue = useRef(null);
  if (!attendanceSaveQueue.current) attendanceSaveQueue.current = createAttendanceSaveQueue();
  const savedWorkProgressRef = useRef(null);

  // Work progress save
  const [saveWorkLoading, setSaveWorkLoading] = useState(false);
  const handleSaveWork = async () => {
    setSaveWorkLoading(true);
    try {
      const saved = await saveWorkProgress();
      if (!saved) return;
      showToast('Work progress saved');
    } catch (e) { showToast(e.message, 'error'); }
    finally { setSaveWorkLoading(false); }
  };

  const showToast = (msg, type = 'success') => {
    const id = Date.now() + Math.random();
    setToastQueue(prev => [...prev, { id, msg, type }]);
    setTimeout(() => setToastQueue(prev => prev.filter(t => t.id !== id)), 3000);
  };

  const buildDateQuery = (uid) => {
    let q = `?scope=team${uid ? '&userId=' + uid : ''}&month=${teamMonth}`;
    if (teamFromDate) q += `&fromDate=${teamFromDate}`;
    if (teamToDate) q += `&toDate=${teamToDate}`;
    return q;
  };

  const fetchEmployeeAttendance = async (empUserId) => {
    const q = buildDateQuery(empUserId);
    const records = await api.get('/api/attendance' + q);
    return Array.isArray(records) ? records : [];
  };

  // Super admins do not track attendance, so they are never a reportable
  // employee — not in the Team list, its counts, or any download. Keeping one
  // filter here means the screen and the file agree by construction.
  const reportableEmployees = employees.filter(e => e.role !== 'super_admin');

  const handleDownload = async (format) => {
    setDownloadLoading(true);
    try {
      let targets;
      if (showAllEmployees && !selectedUserId) {
        targets = reportableEmployees;
      } else if (selectedUserId) {
        targets = reportableEmployees.filter(e => e.userId === selectedUserId);
      } else if (user?.role === 'super_admin') {
        showToast('Super admin accounts do not track attendance', 'error');
        return;
      } else {
        targets = [{ userId: user?._id, name: user?.name, role: user?.role, department: user?.department }];
      }

      if (targets.length === 0) { showToast('No employee data to download', 'error'); return; }

      const allData = [];
      for (const emp of targets) {
        const records = await fetchEmployeeAttendance(emp.userId);
        allData.push({ emp, records });
      }

      const meta = { teamMonth, teamFromDate, teamToDate, formatTime };

      if (format === 'excel') {
        const { buildAttendanceExcel } = await import('@/lib/attendance-team-export');
        const buffer = await buildAttendanceExcel(allData, meta);
        const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const fileFrom = teamFromDate || (teamMonth ? `${teamMonth}-01` : 'report');
        const fileTo = teamToDate || (teamMonth ? `${teamMonth}` : '');
        a.download = fileTo && fileTo !== fileFrom ? `attendance_report_${fileFrom}_to_${fileTo}.xlsx` : `attendance_report_${fileFrom}.xlsx`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else {
        const { buildAttendancePdf } = await import('@/lib/attendance-team-export');
        const doc = await buildAttendancePdf(allData, meta);
        const fileFrom = teamFromDate || (teamMonth ? `${teamMonth}-01` : 'report');
        const fileTo = teamToDate || (teamMonth ? `${teamMonth}` : '');
        const fileName = fileTo && fileTo !== fileFrom ? `attendance_report_${fileFrom}_to_${fileTo}.pdf` : `attendance_report_${fileFrom}.pdf`;
        doc.save(fileName);
      }
      showToast('Downloaded successfully');
    } catch (e) { showToast('Download failed: ' + (e.message || String(e)), 'error'); }
    finally { setDownloadLoading(false); }
  };

  const isAdmin = canReview;
  const isSuperAdmin = useMemo(() => user?.role === 'super_admin', [user?.role]);

  useEffect(() => {
    if (isSuperAdmin) setRegScope('approvals');
  }, [isSuperAdmin]);

  const [today, setToday] = useState(() => {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
  });

  // Re-evaluate the shift-aware "today" every 60s and when the tab regains
  // visibility, so night-shift users don't get stuck on a stale date after
  // midnight (and don't get a spurious "clock in" on the calendar date).
  // While a session is open the date is pinned to the session date (no 12am
  // refresh); after clock-out it stays pinned for 10 minutes before rolling.
  const computeToday = useCallback((d, shiftsList, u) => {
    if (resolvedScheduleRef.current?.date) return resolvedScheduleRef.current.date;
    if ((u?.shift || u?.shiftId) && shiftsList.length > 0) {
      const matched = shiftsList.find(s => (u?.shiftId && s._id === u.shiftId) || s.name === u?.shift);
      if (matched?.startTime && matched?.endTime) {
        return getAttendanceDate(d, matched.startTime, matched.endTime);
      }
    }
    return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
  }, []);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    let pending = false;
    const refreshSchedule = async () => {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true;
      try {
        const result = await api.get('/api/shifts/day?current=1');
        if (cancelled) return;
        resolvedScheduleRef.current = result;
        const open = todayRecordRef.current;
        setShiftConfig(open?.clockIn && !open.clockOut && open.scheduleSnapshot ? open.scheduleSnapshot : result.schedule);
        if (!open?.clockIn || open.clockOut) {
          if (!pinRef.current || Date.now() >= pinRef.current.until) setToday(result.date);
        }
        setShiftsLoaded(true);
      } catch { /* keep the last display; server validates clock operations */ }
      finally { pending = false; }
    };
    const timer = setInterval(refreshSchedule, 60000);
    document.addEventListener('visibilitychange', refreshSchedule);
    return () => { cancelled = true; clearInterval(timer); document.removeEventListener('visibilitychange', refreshSchedule); };
  }, [user]);

  useEffect(() => {
    if (!user) return;
    const apply = () => {
      const rec = todayRecordRef.current;
      if (rec?.clockIn && !rec?.clockOut) {
        // Open session: pin today to the session's shift-aware date.
        setToday(prev => prev === rec.date ? prev : rec.date);
        return;
      }
      if (pinRef.current && Date.now() < pinRef.current.until) {
        // Post-clockout grace: keep showing the completed sheet.
        setToday(prev => prev === pinRef.current.date ? prev : pinRef.current.date);
        return;
      }
      pinRef.current = null;
      todayRecordRef.current = null;
      setTodayRecord(null);
      setStaleOpenSession(null);
      const next = computeToday(new Date(), shifts, user);
      setToday(prev => prev === next ? prev : next);
    };
    apply();
    const timer = setInterval(apply, 60000);
    document.addEventListener('visibilitychange', apply);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', apply); };
  }, [user, shifts, computeToday]);
  const month   = today.slice(0, 7);

  // Team tab filters
  const [teamMonth, setTeamMonth] = useState(month);
  const [teamFromDate, setTeamFromDate] = useState('');
  const [teamToDate, setTeamToDate] = useState('');
  const [teamFromDateError, setTeamFromDateError] = useState('');
  const [teamToDateError, setTeamToDateError] = useState('');
  const [regDateError, setRegDateError] = useState('');
  const teamDateRangeError = useMemo(() => {
    if (teamFromDate && teamToDate && teamToDate < teamFromDate) return 'To Date must be on or after From Date';
    return '';
  }, [teamFromDate, teamToDate]);
  const teamDateFiltersInvalid = Boolean(teamFromDateError || teamToDateError || teamDateRangeError);
  const [showAllEmployees, setShowAllEmployees] = useState(false);
  const [downloadLoading, setDownloadLoading] = useState(false);

  const loadTodayRecord = async (quiet = false) => {
    if (quiet) setRefreshingToday(true);
    try {
      const [todayRecs, openRecs] = await Promise.all([
        api.get('/api/attendance?date=' + today + '&scope=my'),
        api.get('/api/attendance?openOnly=1&scope=my'),
      ]);
      const todayRec = Array.isArray(todayRecs) && todayRecs.length > 0 ? todayRecs[0] : null;
      const openRec = Array.isArray(openRecs) && openRecs.length > 0 ? openRecs[0] : null;
      if (openRec && openRec.date !== today) {
        // Criteria 1: past approvals must not hijack today's worksheet.
        // Only pin to an open session when it matches the current shift-aware today
        // (legitimate overnight session). Past forgotten / regularizationOutOpen past
        // sessions past their grace deadline are treated as stale banners instead.
        const shiftAwareNow = computeToday(new Date(), shifts, user);
        if (openRec.date === shiftAwareNow) {
          setToday(openRec.date);
          pinRef.current = { date: openRec.date, until: Date.now() + 10 * 60 * 1000 };
          setTodayRecord(openRec);
          setStaleOpenSession(null);
          return;
        }
        // Past open session — do not hijack worksheet date
        setTodayRecord(todayRec);
        setStaleOpenSession(openRec);
        return;
      }
      setTodayRecord(todayRec);
      setStaleOpenSession(openRec && openRec.date !== today ? openRec : null);
    } catch { setTodayRecord(null); setStaleOpenSession(null); }
    finally { if (quiet) setRefreshingToday(false); }
  };

  const loadTeamToday = async (quiet = false) => {
    if (quiet) setRefreshingTeam(true);
    try {
      const now = new Date();
      const calToday = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(now.getDate()).padStart(2,'0');
      const yest = new Date(now); yest.setDate(yest.getDate() - 1);
      const calYesterday = yest.getFullYear() + '-' + String(yest.getMonth()+1).padStart(2,'0') + '-' + String(yest.getDate()).padStart(2,'0');
      
      const [r1, r2] = await Promise.all([
        api.get('/api/attendance?scope=team&date=' + calToday),
        api.get('/api/attendance?scope=team&date=' + calYesterday),
      ]);
      
      const merged = {};
      for (const r of (Array.isArray(r1) ? r1 : [])) {
        const uid = r.userId?._id?.toString() || r.userId?.toString();
        if (!uid) continue;
        const empShift = r.effectiveShift || shifts.find(s => s.name === r.userId?.shift);
        if (empShift?.startTime && empShift?.endTime) {
          const shiftAwareDate = getAttendanceDate(now, empShift.startTime, empShift.endTime);
          if (r.date !== shiftAwareDate) continue;
        }
        merged[uid] = r;
      }
      for (const r of (Array.isArray(r2) ? r2 : [])) {
        const uid = r.userId?._id?.toString() || r.userId?.toString();
        if (!uid) continue;
        if (merged[uid]) continue;
        const empShift = r.effectiveShift || shifts.find(s => s.name === r.userId?.shift);
        if (!(empShift?.startTime && empShift?.endTime)) continue;
        const shiftAwareDate = getAttendanceDate(now, empShift.startTime, empShift.endTime);
        if (r.date !== shiftAwareDate) continue;
        merged[uid] = r;
      }
      setTeamToday(Object.values(merged));
    } catch { setTeamToday([]); }
    finally { if (quiet) setRefreshingTeam(false); }
  };

  const loadEmployees = async () => {
    try { const r = await api.get('/api/employees'); setEmployees(Array.isArray(r) ? r : []); }
    catch { setEmployees([]); }
  };

  const loadRegRequests = async (scope) => {
    setRegLoading(true);
    try { const r = await api.get('/api/attendance/regularize?scope=' + scope); setRegRequests(Array.isArray(r) ? r : []); }
    catch { setRegRequests([]); }
    finally { setRegLoading(false); }
  };

  const loadProgressRecord = async (uid, quiet = false) => {
    if (!uid) { setProgressRecord(null); return; }
    if (!quiet) setProgressLoading(true);
    try {
      const records = await api.get('/api/attendance?scope=team&userId=' + uid + '&date=' + today);
      setProgressRecord(Array.isArray(records) && records.length > 0 ? records[0] : null);
    } catch { if (!quiet) setProgressRecord(null); }
    finally { setProgressLoading(false); }
  };

  // Keep a live copy of todayRecord so the 60s tick never reads a stale closure.
  useEffect(() => {
    todayRecordRef.current = todayRecord;
  }, [todayRecord]);

  // Latest handlers ref so SSE callbacks never act on stale closures.
  const latestHandlers = useRef({});
  useEffect(() => {
    latestHandlers.current = {
      loadTodayRecord,
      loadProgressRecord,
      loadTeamToday,
      user,
      isAdmin,
      selectedProgressUserId,
    };
  });

  // Live per-employee refresh: listen for clock in/out events pushed by the
  // server and refresh only the affected data.
  useEffect(() => {
    if (typeof window !== 'undefined' && window.hrms) return;
    if (!user) return;
    let es = null;
    let teamTimer = null;
    const debounceTeam = () => {
      if (teamTimer) clearTimeout(teamTimer);
      teamTimer = setTimeout(() => latestHandlers.current.loadTeamToday(true), 1000);
    };
    const connect = () => {
      es = new EventSource('/api/attendance/events');
      es.onmessage = (e) => {
        let evt;
        try { evt = JSON.parse(e.data); } catch { return; }
        if (!evt || !['clockin', 'clockout', 'timing_corrected', 'work_progress'].includes(evt.type)) return;
        const h = latestHandlers.current;
        if (evt.type !== 'work_progress' && String(evt.userId) === String(h.user?._id)) {
          if (evt.type === 'clockout') {
            // Keep the completed sheet visible for 10 minutes even when the
            // clock-out happened in another tab.
            pinRef.current = { date: evt.date, until: Date.now() + 10 * 60 * 1000 };
          }
          h.loadTodayRecord(true);
        }
        if (h.isAdmin && String(evt.userId) === String(h.selectedProgressUserId)) {
          h.loadProgressRecord(h.selectedProgressUserId, true);
        }
        if (h.isAdmin) debounceTeam();
      };
      es.onerror = () => {
        if (es && es.readyState === EventSource.CLOSED) {
          if (es) es.close();
          es = null;
          fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' })
            .then(() => connect())
            .catch(() => { /* stay disconnected; next reload retries */ });
        }
      };
    };
    connect();
    return () => {
      if (teamTimer) clearTimeout(teamTimer);
      if (es) es.close();
    };
  }, [user]);

  useEffect(() => {
    if (tab === 'progress' && selectedProgressUserId) {
      loadProgressRecord(selectedProgressUserId);
    }
    // No `today` dependency: new-day data for the selected employee arrives via
    // SSE and on re-selection, never from a midnight rollover.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProgressUserId, tab]);

  // SSE is process-local; poll the visible admin sheet as a fallback when
  // requests are served by different instances or a connection drops.
  useEffect(() => {
    if (tab !== 'progress' || !selectedProgressUserId) return;
    const refresh = () => {
      if (document.visibilityState === 'visible') latestHandlers.current.loadProgressRecord(selectedProgressUserId, true);
    };
    const timer = setInterval(refresh, 30000);
    window.addEventListener('focus', refresh);
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [selectedProgressUserId, tab]);

  useEffect(() => {
    const handleClick = (e) => {
      if (taskPickerRef.current && !taskPickerRef.current.contains(e.target)) {
        setShowTaskPicker(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  // Fire page-view audit exactly once per mount — useRef prevents double-fire in React Strict Mode
  const pageViewFired = useRef(false);
  useEffect(() => {
    if (!user || pageViewFired.current) return;
    pageViewFired.current = true;
    api.post('/api/audit/page-view', { module: 'Attendance', details: 'Opened Attendance module' }).catch(() => {});
  }, [user]);

  useEffect(() => {
    if (!user) return;
    Promise.all([api.get('/api/settings?type=shifts'), api.get('/api/shifts/day?current=1')]).then(([d, schedule]) => {
      const allShifts = Array.isArray(d) ? d : [];
      setShifts(allShifts);
      setShiftsLoaded(true);
      resolvedScheduleRef.current = schedule;
      setShiftConfig(schedule.schedule || null);
      setToday(schedule.date);
    }).catch(e => { setShiftsLoaded(false); showToast(e.message, 'error'); });
    Promise.all([
      isAdmin ? loadEmployees() : Promise.resolve(),
      (() => {
        // Deep-link scope: reviewers landing from a notification/dashboard
        // link start in the approvals queue instead of their own requests.
        let deepScope = null;
        try {
          const q = new URLSearchParams(window.location.search);
          if (q.get('tab') === 'regularize' && q.get('scope') === 'approvals' && MANAGER_ROLES.includes(user?.role)) {
            deepScope = 'approvals';
            setRegScope(deepScope);
          }
        } catch { /* non-browser */ }
        return loadRegRequests(deepScope || (isSuperAdmin ? 'approvals' : regScope));
      })(),
      api.get('/api/attendance/available-tasks').then(tasks => {
        setAvailableTasks(Array.isArray(tasks) ? tasks : []);
      }).catch(() => {}),
      api.get('/api/attendance/carried-forward').then(list => {
        if (Array.isArray(list)) setCarriedTasks(list);
      }).catch(() => {}),
      api.get('/api/attendance?scope=my').then(records => {
        const tries = new Map();
        (Array.isArray(records) ? records : []).forEach(rec => {
          (rec.workProgress || []).forEach(row => {
            if (row.type !== 'task' || !row.taskDetails) return;
            const title = String(row.taskDetails).trim();
            if (!title) return;
            if (!tries.has(title)) tries.set(title, new Set());
            tries.get(title).add(rec.date);
          });
        });
        triesRef.current = tries;
      }).catch(() => {}),
    ]).finally(() => setLoading(false));
  }, [user]);

  useEffect(() => {
    if (!user || !shiftsLoaded) return;
    loadTodayRecord();
    if (isAdmin) loadTeamToday();
    // Deliberately independent of `today`: this runs once context is ready, so
    // a midnight rollover never triggers a GET. New-day data comes from SSE
    // events and the explicit actions below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, shiftsLoaded]);

  // Warn on unsaved work progress
  useEffect(() => {
    if (!isDirty) return;
    const handler = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty]);

  useEffect(() => {
    workProgressRef.current = todayRecord?.workProgress || [];
  }, [todayRecord?.workProgress]);

  // Auto-save work progress every 2 minutes if dirty
  useEffect(() => {
    if (!workProgressDirty) return;
    const timer = setInterval(() => {
      if (workProgressDirty) saveWorkProgress();
    }, 120000);
    return () => clearInterval(timer);
  }, [workProgressDirty]);

  // Clear a pending task-detail save if the page is closed.
  useEffect(() => {
    return () => { if (workProgressSaveTimer.current) clearTimeout(workProgressSaveTimer.current); };
  }, []);

  useEffect(() => {
    const perm = todayRecord?.permission;
    if (!perm || perm.endedAt || todayRecord?.clockOut) return;
    const timer = setInterval(() => { loadTodayRecord(true); }, 45000);
    return () => clearInterval(timer);
  }, [todayRecord?.permission?.requestId, todayRecord?.permission?.endedAt, todayRecord?.clockOut]);

  const handleClock = async (action) => {
    if (clockBusyRef.current) return;
    clockBusyRef.current = true;
    setClockLoading(true);
    setClockAction(action);
    try {
      let payload = { action, clientTime: new Date().toISOString() };
      const result = await api.post('/api/attendance/clock', payload);
      setTodayRecord(result.record);
      if (action === 'out') {
        // Show the completed sheet for 10 minutes, then roll to the new day.
        pinRef.current = { date: result.record.date, until: Date.now() + 10 * 60 * 1000 };
      }
      if (action === 'in' && result.alreadyClockedIn) {
        showToast('You are already clocked in', 'info');
      } else if (action === 'in' && result.record?.lateFlag) {
        showToast('Late clock-in detected — your attendance has been marked as Late', 'warning');
      } else if (action === 'out' && result.deductionBreakdown) {
        showToast(
          `Clocked out — ${result.hoursWorked} min worked, ${result.deductionBreakdown.totalDeduction} min deducted for breaks`,
          'info'
        );
      } else if (action === 'in' && !result.record?.lateFlag) {
        showToast('Clocked in at ' + result.time);
      } else if (action === 'out') {
        showToast('Clocked out at ' + result.time);
      }
    } catch (e) {
      if (action === 'in' && e.message && e.message.includes('requires a reason')) {
        setEarlyClockReason('');
        setShowEarlyClockModal(true);
      } else {
        showToast(e.message, 'error');
      }
    }
    finally {
      setClockLoading(false);
      setClockAction(null);
      clockBusyRef.current = false;
    }
  };

  const handleClockButton = (action) => {
    if (action === 'out') { setConfirmClockOut(true); return; }
    handleClock('in');
  };

  const submitEarlyClock = async () => {
    const reason = earlyClockReason;
    if (!reason.trim()) {
      showToast('Reason is required for early clock-in.', 'error');
      return;
    }
    if (reason.trim().length < 10) {
      showToast('Please enter a detailed reason (at least 10 characters).', 'error');
      return;
    }
    setShowEarlyClockModal(false);
    if (clockBusyRef.current) return;
    clockBusyRef.current = true;
    setClockLoading(true);
    setClockAction('in');
    try {
      const result = await api.post('/api/attendance/clock', { action: 'in', reason, clientTime: new Date().toISOString() });
      setTodayRecord(result.record);
      showToast('Clocked in at ' + result.time);
    } catch (retryErr) {
      showToast(retryErr.message, 'error');
    }
    finally {
      setClockLoading(false);
      setClockAction(null);
      clockBusyRef.current = false;
    }
  };

  // ── Break / Lunch helpers ──────────────────────────────────────────────────
  // We store breaks in todayRecord locally; in a real app you'd persist via API.
  // Structure: todayRecord.breaks = [{ type, name, ruleIdx, start, end }]
  // A break entry is matched to its shift-config rule via ruleIdx (preferred),
  // then name+type, then type — so multiple same-type rules stay independent.

  const getRuleBreaks = (rule, ruleIdx) =>
    (todayRecord?.breaks || []).filter(b => matchBreakRule(b, breakRules)?.index === ruleIdx);

  const activeBreakForRule = (rule, ruleIdx) => getRuleBreaks(rule, ruleIdx).find(b => b.start && !b.end);
  const anyActiveBreak = () => (todayRecord?.breaks || []).find(b => b.start && !b.end);
  const getWorkProgress = () => todayRecord?.workProgress || [];
  const activeWorkIndex = () => getWorkProgress().findIndex(row => row.startTime && !row.endTime);

  const persistTodayRecord = (updates) => attendanceSaveQueue.current(JSON.stringify({ date: today, ...updates }), async () => {
    let updated;
    try {
      updated = await api.put('/api/attendance', { date: today, timelineRevision: todayRecordRef.current?.timelineRevision || 0, ...updates });
    } catch (error) {
      if (/Attendance timing was corrected|Attendance was updated elsewhere/.test(error.message)) {
        if (workProgressSaveTimer.current) clearTimeout(workProgressSaveTimer.current);
        setWorkProgressDirty(false);
        setIsDirty(false);
        await loadTodayRecord(true);
      }
      throw error;
    }
    savedWorkProgressRef.current = updated.workProgress;
    if (workProgressRef.current === updates.workProgress) {
      todayRecordRef.current = updated;
      workProgressRef.current = updated.workProgress || [];
      setTodayRecord(updated);
      setWorkProgressDirty(false);
      setIsDirty(false);
    } else {
      // Preserve text entered while a task/break action was saving too.
      todayRecordRef.current = { ...updated, workProgress: workProgressRef.current };
      setTodayRecord(prev => ({ ...updated, workProgress: prev?.workProgress || [] }));
    }
    return updated;
  });

  // Keep workProgressRef and the debounced auto-save in sync so a pending save
  // can never overwrite a newer change (e.g. a task resumed right after a break).
  const syncWorkRef = (rows) => {
    workProgressRef.current = rows;
    if (workProgressSaveTimer.current) clearTimeout(workProgressSaveTimer.current);
  };

  const buildTaskRow = (startTime, taskDetails = '') => ({
    type: 'task',
    taskDetails,
    startTime,
    endTime: null,
    status: 'work_in_progress',
    remarks: '',
    feedback: '',
  });

  const breakLabel = (type) => (shiftConfig?.breaks || []).find(b => b.type === type)?.name || type || 'Break';
  const breakLabelForRule = (rule) => rule?.name || rule?.type || 'Break';

  const buildBreakRow = (rule, startTime) => ({
    type: rule.type,
    taskDetails: breakLabelForRule(rule),
    startTime,
    endTime: null,
    status: 'work_in_progress',
    remarks: '',
    feedback: '',
  });

  const closeActiveWork = (rows, endTime, status = 'stopped') => {
    const idx = rows.findIndex(row => row.startTime && !row.endTime);
    if (idx === -1) return rows;
    return rows.map((row, i) => i === idx ? { ...row, endTime, status: row.status === 'work_in_progress' ? status : row.status } : row);
  };

  const updateWorkRow = (idx, patch) => {
    setTodayRecord(prev => {
      const workProgress = (prev?.workProgress || []).map((row, i) => i === idx ? { ...row, ...patch } : row);
      workProgressRef.current = workProgress;
      return { ...prev, workProgress };
    });
    setIsDirty(true);
    setWorkProgressDirty(true);
    if (workProgressSaveTimer.current) clearTimeout(workProgressSaveTimer.current);
    workProgressSaveTimer.current = setTimeout(() => saveWorkProgress(), 800);
  };

  const saveWorkProgress = async (rows = workProgressRef.current) => {
    if (workProgressSaveTimer.current) {
      clearTimeout(workProgressSaveTimer.current);
      workProgressSaveTimer.current = null;
    }
    try {
      return await attendanceSaveQueue.current(JSON.stringify({ date: today, workProgress: rows }), async () => {
        // Successful saves replace local rows with the canonical server rows.
        // Blurring an unchanged field must not create another timeline revision.
        if (rows === savedWorkProgressRef.current) return true;
        const updated = await api.put('/api/attendance', { date: today, timelineRevision: todayRecordRef.current?.timelineRevision || 0, workProgress: rows });
        todayRecordRef.current = { ...todayRecordRef.current, timelineRevision: updated.timelineRevision };
        // A user may keep typing while a request is in flight. Never replace their newer text.
        if (workProgressRef.current === rows) {
          todayRecordRef.current = updated;
          workProgressRef.current = updated.workProgress || [];
          savedWorkProgressRef.current = workProgressRef.current;
          setTodayRecord(updated);
          setIsDirty(false);
          setWorkProgressDirty(false);
        } else {
          setTodayRecord(prev => ({ ...prev, timelineRevision: updated.timelineRevision }));
        }
        return true;
      });
    } catch (e) {
      if (/Attendance timing was corrected|Attendance was updated elsewhere/.test(e.message)) {
        if (workProgressSaveTimer.current) clearTimeout(workProgressSaveTimer.current);
        setWorkProgressDirty(false);
        setIsDirty(false);
        await loadTodayRecord(true);
      }
      showToast(e.message, 'error');
      return false;
    }
  };

  useEffect(() => {
    if (!window.hrms) return;
    const flush = event => {
      if (!todayRecordRef.current?.clockIn || (!workProgressDirty && !isDirty)) return;
      event.detail.waitUntil(saveWorkProgress().then(saved => { if (!saved) throw new Error('Save the attendance worksheet before syncing.'); }));
    };
    window.addEventListener('hrms-before-sync', flush);
    return () => window.removeEventListener('hrms-before-sync', flush);
  });

  const computeTries = (title) => {
    const existing = triesRef.current.get(String(title || '').trim()) || new Set();
    const dates = new Set(existing);
    dates.add(today);
    return dates.size;
  };

  const applyCompletion = (rows, targetIdx) => {
    const completionTime = nowTimeStr();
    const completableStatuses = new Set(['pending', 'work_in_progress', 'stopped']);
    return rows.map((row, idx) => {
      const isTarget = idx === targetIdx && row.type === 'task';
      const shouldCascade = idx < targetIdx && row.type === 'task' && completableStatuses.has(row.status);
      if (!isTarget && !shouldCascade) return row;
      const needsMetadata = row.status !== 'completed' || !row.completedAt || !row.completedDate || row.tries == null;
      return {
        ...row,
        status: 'completed',
        carriedForward: false,
        endTime: row.endTime || completionTime,
        ...(needsMetadata ? {
          completedAt: completionTime,
          completedDate: today,
          tries: computeTries(row.taskDetails),
        } : {}),
      };
    });
  };

  const completionMetaText = (row) => {
    if (!row?.completedDate) return '';
    const tries = Number(row.tries) || 0;
    return `Completed ${formatDate(row.completedDate)} at ${row.completedAt || '--:--'} · ${tries} ${tries === 1 ? 'try' : 'tries'}`;
  };

  const renderCompletionMeta = (row) => {
    const text = completionMetaText(row);
    return text ? <div style={{ fontSize: 10.5, color: '#94a3b8', marginBottom: 4 }}>{text}</div> : null;
  };

  const commitWorkRow = async (idx, patch) => {
    const permOpen = !!todayRecord?.permission?.requestId && !todayRecord?.permission?.endedAt;
    if (permOpen) { showToast('Permission is active. End permission first.', 'error'); return; }
    const currentRows = todayRecord?.workProgress || [];
    const targetRow = currentRows[idx];
    const wasActive = !!(targetRow?.startTime && !targetRow?.endTime);
    let rows = patch.status === 'completed'
      ? applyCompletion(currentRows, idx)
      : currentRows.map((row, i) => i === idx ? { ...row, ...patch } : row);
    // If the active task was completed via the status dropdown, auto-start the
    // next task (mirrors End Current Task) so the End button never gets stuck
    // disabled. Pre-fill previous taskDetails per UX decision.
    if (patch.status === 'completed' && wasActive && targetRow?.type === 'task' && !clockedOut && !anyActiveBreak()) {
      const hasActive = rows.some(r => r.startTime && !r.endTime);
      if (!hasActive) {
        const completionTime = nowTimeStr();
        rows = [...rows, buildTaskRow(completionTime, targetRow?.taskDetails || '')];
      }
    }
    syncWorkRef(rows);
    try { await persistTodayRecord({ workProgress: rows }); }
    catch (e) { showToast(e.message, 'error'); }
  };

  const selectTask = (task) => {
    const projectLabel = task.projectId?.name ? `[${task.projectId.name}] ` : '';
    const taskTitle = projectLabel + task.title;
    const rows = todayRecord?.workProgress || [];
    const activeIdx = rows.findIndex(r => r.startTime && !r.endTime);

    if (activeIdx !== -1 && rows[activeIdx].type === 'task') {
      const updatedRows = rows.map((row, i) => i === activeIdx ? { ...row, taskDetails: taskTitle } : row);
      syncWorkRef(updatedRows);
      setTodayRecord(prev => ({
        ...prev,
        workProgress: updatedRows,
      }));
      saveWorkProgress(updatedRows);
    }
    setShowTaskPicker(false);
    showToast(`Task selected: ${task.title}`);
  };

  const endCurrentTask = async () => {
    const permOpen = !!todayRecord?.permission?.requestId && !todayRecord?.permission?.endedAt;
    if (permOpen) { showToast('Permission is active. End permission first.', 'error'); return; }
    if (!clockedIn) { showToast('Clock in first to end a task.', 'error'); return; }
    if (clockedOut) { showToast('You have already clocked out today.', 'error'); return; }
    if (anyActiveBreak()) { showToast('End your current break first.', 'error'); return; }
    const now = nowTimeStr();
    const currentRows = [...(todayRecord?.workProgress || [])];
    const activeIdx = currentRows.findIndex(row => row.startTime && !row.endTime);
    let rows = closeActiveWork(currentRows, now, 'completed');
    if (activeIdx !== -1 && currentRows[activeIdx]?.type === 'task') rows = applyCompletion(rows, activeIdx);
    rows.push(buildTaskRow(now));
    syncWorkRef(rows);
    try {
      await persistTodayRecord({ workProgress: rows });
      showToast('Task ended at ' + now);
    } catch (e) { showToast(e.message, 'error'); }
  };

  const deleteWorkRow = async (dbIdx) => {
    const permOpen = !!todayRecord?.permission?.requestId && !todayRecord?.permission?.endedAt;
    if (permOpen) { showToast('Permission is active. End permission first.', 'error'); return; }
    const rows = [...(todayRecord?.workProgress || [])];
    const deletedRow = rows[dbIdx];
    if (!deletedRow) return;
    if (deletedRow.type === 'permission') { showToast('Permission task cannot be deleted.', 'error'); return; }
    if (deletedRow.resumedAfter === 'break' || deletedRow.resumedAfter === 'permission') { showToast('Task created after break/permission cannot be deleted.', 'error'); return; }
    const isRunning = deletedRow.startTime && !deletedRow.endTime;

    rows.splice(dbIdx, 1);

    if (isRunning && dbIdx > 0) {
      const prevIdx = dbIdx - 1;
      rows[prevIdx] = { ...rows[prevIdx], endTime: null, status: 'work_in_progress' };
    }

    syncWorkRef(rows);
    try {
      await persistTodayRecord({ workProgress: rows });
      setDeleteConfirmIdx(null);
      showToast('Task deleted');
    } catch (e) { showToast(e.message, 'error'); }
  };

  const totalRuleMins = (rule, ruleIdx) =>
    getRuleBreaks(rule, ruleIdx).reduce((acc, b) => acc + (b.end ? diffMins(b.start, b.end) : 0), 0);

  const overMinsForRule = (rule, ruleIdx) => {
    const allowance = getRuleAllowance(rule);
    return Math.max(0, totalRuleMins(rule, ruleIdx) - allowance);
  };

  const handleBreakClock = async (rule, ruleIdx) => {
    const permOpen = !!todayRecord?.permission?.requestId && !todayRecord?.permission?.endedAt;
    if (permOpen) {
      showToast('Cannot start or end a break while permission is active. End permission first.', 'error');
      return;
    }
    setBreakLoading(true);
    // Success messages are shown only AFTER the save persists — never for a
    // write that then fails.
    let doneMsg = null;
    let doneType = 'success';
    try {
      const now = nowTimeStr();
      const type = rule.type;
      const label = breakLabelForRule(rule);
      const active = activeBreakForRule(rule, ruleIdx);
      let updatedBreaks = [...(todayRecord?.breaks || [])];

      let updatedWorkProgress = [...(todayRecord?.workProgress || [])];

      if (!active) {
        // Start break/lunch — never while a DIFFERENT break is running.
        // Starting one used to close the other break's sheet row without
        // ending its breaks entry, desyncing the two and permanently
        // wedging End Break with "Multiple active work rows".
        const otherActive = (todayRecord?.breaks || []).find(b => b.start && !b.end);
        if (otherActive) {
          const otherLabel = otherActive.name || breakLabel(otherActive.type);
          showToast(`End your ${otherLabel} break first.`, 'error');
          setBreakLoading(false);
          return;
        }
        const maxCount = rule.maxCount ?? 1;
        if (getRuleBreaks(rule, ruleIdx).length >= maxCount) {
          showToast(`You have already taken the maximum ${maxCount} ${label}(s) for today.`, 'error');
          setBreakLoading(false);
          return;
        }
        updatedBreaks.push({ type, name: rule.name || '', ruleIdx, start: now, end: null });
        updatedWorkProgress = closeActiveWork(updatedWorkProgress, now, 'stopped');
        updatedWorkProgress.push(buildBreakRow(rule, now));
        doneMsg = `${label} started at ${now}`;
      } else {
        // End break/lunch — bulletproof: whatever the prior state (stale
        // open rows, breaks/workProgress desync), finish with exactly one
        // open row so the save can never 400.
        // Match by rule first; fall back to any open break of the same type so a
        // stale ruleIdx (e.g. after a shift config change) can never wedge the day.
        let idx = updatedBreaks.findIndex(b => matchBreakRule(b, breakRules)?.index === ruleIdx && b.start && !b.end);
        if (idx === -1) idx = updatedBreaks.findIndex(b => b.type === type && b.start && !b.end);
        if (idx !== -1) updatedBreaks[idx] = { ...updatedBreaks[idx], end: now };
        let workIdx = updatedWorkProgress.findIndex(row => row.type === type && (rule.name ? row.taskDetails === rule.name : true) && row.startTime && !row.endTime);
        if (workIdx === -1) workIdx = updatedWorkProgress.findIndex(row => row.type === type && row.startTime && !row.endTime);
        if (workIdx !== -1) {
          updatedWorkProgress[workIdx] = { ...updatedWorkProgress[workIdx], endTime: now, status: 'completed' };
        }
        // else: desync — the breaks entry was open but its sheet row was
        // already closed/missing. The entry is ended above; collapse any
        // other open row below so the day is consistent again.
        const healed = closeExtraActiveRows(updatedWorkProgress, now);
        updatedWorkProgress = healed.rows;
        const lastTask = [...updatedWorkProgress].reverse().find(row => row.type === 'task' && row.taskDetails);
        if (!clockedOut && !updatedWorkProgress.some(row => row.startTime && !row.endTime)) {
          const t = buildTaskRow(now, lastTask?.taskDetails || '');
          t.resumedAfter = 'break';
          updatedWorkProgress.push(t);
        }
        const ruleMins = updatedBreaks.filter(b => matchBreakRule(b, breakRules)?.index === ruleIdx && b.end)
          .reduce((acc, b) => acc + diffMins(b.start, b.end), 0);
        const over = Math.max(0, ruleMins - getRuleAllowance(rule));
        if (over > 0) {
          doneMsg = `${label} ended — ${over} min over allowance. Working hours reduced.`;
          doneType = 'error';
        } else {
          doneMsg = `${label} ended at ${now}`;
        }
      }

      // Recalculate deduction: total over-time across all break rules
      const totalDeduction = calculateBreakDeduction(updatedBreaks, breakRules);

      // Recalculate effective hours (base hoursWorked minus deductions)
      const baseHours = todayRecord?.baseHoursWorked ?? todayRecord?.hoursWorked ?? 0;
      const effectiveHours = Math.max(0, baseHours - totalDeduction);

      syncWorkRef(updatedWorkProgress);
      await persistTodayRecord({
        breaks: updatedBreaks,
        workProgress: updatedWorkProgress,
        baseHoursWorked: todayRecord.baseHoursWorked ?? todayRecord.hoursWorked ?? 0,
        hoursWorked: effectiveHours,
        breakDeduction: totalDeduction,
      });
      if (doneMsg) showToast(doneMsg, doneType);
    } catch (e) { showToast((e.message || 'Failed to save break') + ' — not saved', 'error'); }
    finally { setBreakLoading(false); }
  };

  const handleEndPermission = async () => {
    setPermEnding(true);
    try {
      if (workProgressSaveTimer.current) { clearTimeout(workProgressSaveTimer.current); workProgressSaveTimer.current = null; }
      setWorkProgressDirty(false);
      const now = nowTimeStr();
      const res = await api.post('/api/attendance/permission', { endTime: now });
      const rec = res.record || res;
      workProgressRef.current = rec.workProgress || [];
      setTodayRecord(rec);
      if (res.endedLate) {
        showToast(`Permission ended at ${now} — time exceeded${res.overrunMins ? ` by ${res.overrunMins} min` : ''}, marked Late`, 'warning');
      } else {
        showToast('Permission ended at ' + now);
      }
    } catch (e) { showToast(e.message, 'error'); }
    finally { setPermEnding(false); }
  };

  const downloadExcel = () => {
    const dbRows = getWorkProgress();
    let exportRows = dbRows.map(r => ({ ...r }));
    if (todayRecord?.clockIn) {
      exportRows.unshift({
        type: 'clock_in',
        taskDetails: 'Clocked In',
        startTime: todayRecord.clockIn,
        endTime: todayRecord.clockIn,
        status: 'completed',
        remarks: '',
        feedback: ''
      });
    }
    if (todayRecord?.clockOut) {
      exportRows.push({
        type: 'clock_out',
        taskDetails: 'Clocked Out',
        startTime: todayRecord.clockOut,
        endTime: todayRecord.clockOut,
        status: 'completed',
        remarks: '',
        feedback: ''
      });
    }

    const headers = ['S.No', 'Type', 'Task Details', 'Start Time', 'End Time', 'Duration', 'Status', 'Remarks', 'Feedback'];
    const csvRows = [headers.join(',')];

    exportRows.forEach((row, idx) => {
      const values = [
        idx + 1,
        row.type || 'task',
        `"${(row.taskDetails || '').replace(/"/g, '""')}"`,
        row.startTime || '',
        row.endTime || '',
        computeWorkRowDuration(row) ?? '',
        (row.carriedForward ? 'pending' : row.status) || '',
        `"${(row.remarks || '').replace(/"/g, '""')}"`,
        `"${([completionMetaText(row), row.feedback].filter(Boolean).join(' ')).replace(/"/g, '""')}"`
      ];
      csvRows.push(values.join(','));
    });

    const csvContent = '\uFEFF' + csvRows.join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `work_progress_${todayRecord?.date || today}.csv`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // ── Regularization ──────────────────────────────────────────────────────────
  const EMPTY_REG_FORM = { date: '', requestedIn: '', requestedOut: '', requestedBreaks: [], requestedPermission: null, reason: '' };

  // Fetch the approved permission for the selected regularization date.
  // Returns true when one exists (start/end prefill locked); otherwise the
  // permission checkbox stays disabled — a permission must be applied and
  // approved first, it cannot be typed in manually here.
  // A token guards against stale responses when the date changes rapidly.
  const regPermTokenRef = useRef(0);
  const fetchRegPermission = async (date) => {
    if (!date) { setHasApprovedPerm(false); return false; }
    const token = ++regPermTokenRef.current;
    setRegPermLoading(true);
    try {
      const r = await api.get('/api/attendance/regularize?scope=permission&date=' + encodeURIComponent(date));
      if (token !== regPermTokenRef.current) return false;
      if (r?.permission?.startTime && r?.permission?.endTime) {
        setHasApprovedPerm(true);
        setRegForm(p => (p.date === date ? {
          ...p,
          requestedPermission: {
            startTime: r.permission.startTime,
            endTime: r.permission.endTime,
            actualEndTime: r.permission.actualEndTime || r.permission.endTime || '',
            source: 'fetched',
          },
        } : p));
        return true;
      }
    } catch { /* no approved permission — checkbox stays disabled */ }
    if (token !== regPermTokenRef.current) return false;
    setHasApprovedPerm(false);
    return false;
  };

  const handleRegDateChange = async (value) => {
    setRegForm(p => ({ ...p, date: value, requestedPermission: null }));
    setHasApprovedPerm(false);
    if (value) await fetchRegPermission(value);
  };

  const submitRegularization = async () => {
    if (!regForm.date || !regForm.reason) { showToast('Date and reason are required', 'error'); return; }
    if (regDateError) { showToast(regDateError, 'error'); return; }
    if (regForm.requestedIn && !TIME_RE.test(regForm.requestedIn)) { showToast('Clock in must be in HH:MM (24-hour) format', 'error'); return; }
    if (regForm.requestedOut && !TIME_RE.test(regForm.requestedOut)) { showToast('Clock out must be in HH:MM (24-hour) format', 'error'); return; }
    for (const b of (regForm.requestedBreaks || [])) {
      if ((b.start || b.end) && (!b.start || !b.end || !TIME_RE.test(b.start) || !TIME_RE.test(b.end))) {
        showToast('Each break must have both start and end in HH:MM (24-hour) format', 'error'); return;
      }
    }
    const p = regForm.requestedPermission;
    if (p) {
      if (!p.startTime || !p.endTime) { showToast('Permission start and end are required', 'error'); return; }
      if (!TIME_RE.test(p.startTime) || !TIME_RE.test(p.endTime)) { showToast('Permission times must be in HH:MM (24-hour) format', 'error'); return; }
      if (!p.actualEndTime || !TIME_RE.test(p.actualEndTime)) { showToast('Permission actual end time is required', 'error'); return; }
      const toM = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
      let dur = toM(p.endTime) - toM(p.startTime);
      if (dur < 0) dur += 1440;
      if (dur <= 0 || dur > 120) { showToast('Permission duration must be 1-120 minutes', 'error'); return; }
      if (toM(p.actualEndTime) < toM(p.startTime)) { showToast('Permission actual end must be on or after permission start', 'error'); return; }
    }
    setRegSaving(true);
    try {
      const { requestedOutNotYet: _drop, ...regPayload } = regForm;
      await api.post('/api/attendance/regularize', regPayload);
      showToast('Regularization request submitted');
      setShowRegModal(false);
      setRegForm(EMPTY_REG_FORM);
      setHasApprovedPerm(false);
      setRegDateError('');
      loadRegRequests(regScope);
    } catch (e) { showToast(e.message, 'error'); }
    finally { setRegSaving(false); }
  };

  const reviewRegularization = async (row, action) => {
    try {
      let result;
      if (row?.kind === 'permission') {
        // Standalone permission request: reviewed through the self-service
        // approval route (requires super_admin / admin_full — enforced below).
        result = await api.put('/api/core/self-service-requests', { id: row._id, action });
      } else {
        result = await api.put('/api/attendance/regularize', { id: row._id, action });
      }
      showToast('Request ' + action);
      loadRegRequests('approvals'); // always reload approvals after review
      // An approved timing change affects the live record — refresh it so
      // tasks become endable and the Clock Out button reflects the new state.
      if (result?.date === today) loadTodayRecord();
    } catch (e) { showToast(e.message, 'error'); }
  };

  // Standalone permission rows act through the self-service approval route,
  // which only super_admin / admin_full may call.
  const canActOnReg = (r) => {
    if (!canReview || regScope !== 'approvals' || r?.status !== 'pending') return false;
    if (r?.kind === 'permission') return ['super_admin', 'admin_full'].includes(user?.role);
    return true;
  };

  const handleOverrideAction = async (attendanceId, action) => {
    try {
      await api.put('/api/attendance', { attendanceId, action });
      showToast(action === 'approve_override' ? 'Override approved' : 'Override rejected');
      loadTeamToday();
    } catch (e) { showToast(e.message, 'error'); }
  };

  const clockedIn  = !!todayRecord?.clockIn;
  const clockedOut = !!todayRecord?.clockOut;
  const todayDetails = new Set((todayRecord?.workProgress || []).map(r => r.taskDetails));
  const pendingCarried = carriedTasks.filter(t => t && !todayDetails.has(t));
  const todayIncompleteTasks = [...new Set(
    (todayRecord?.workProgress || [])
      .filter(r => r.type === 'task' && r.status !== 'completed' && !r.carriedForward && !(r.startTime && !r.endTime) && r.taskDetails && String(r.taskDetails).trim())
      .map(r => String(r.taskDetails).trim())
  )];
  const todayStr = new Date().toLocaleDateString('en-CA');
  const breakRules = useMemo(() => (shiftConfig?.breaks?.length ? shiftConfig.breaks : DEFAULT_BREAK_RULES), [shiftConfig]);
  const activeRule = breakRules[breakRuleIdx] || breakRules[0];

  const breakInstances = useMemo(() => {
    const result = [];
    breakRules.forEach((rule, ruleIdx) => {
      const count = rule.maxCount || 1;
      const style = breakStyle(rule.type);
      for (let i = 0; i < count; i++) {
        result.push({
          key: `${ruleIdx}-${i}`,
          ruleIdx,
          type: rule.type,
          name: rule.name || '',
          label: rule.name || rule.type || 'Break',
          icon: style.icon,
          color: style.color,
          bgColor: style.bg,
          borderColor: style.borderColor,
          index: i,
        });
      }
    });
    return result;
  }, [breakRules]);

  const tabs = useMemo(() => ['today', 'team', 'regularize', ...(isAdmin ? ['progress'] : [])], [isAdmin]);
  const tabLabels = { today: 'Today', team: 'Team', regularize: 'Timing requests', progress: 'View Daily Progress' };

  const regBreakTypes = useMemo(
    () => [...new Set(regRequests.flatMap(r => (r.requestedBreaks || []).map(b => b.type).filter(Boolean)))],
    [regRequests]
  );

  // Break/Lunch UI helpers
  const renderBreakPanel = (rule, ruleIdx) => {
    const type      = rule.type;
    const label     = breakLabelForRule(rule);
    const style     = breakStyle(type);
    const allowance = getRuleAllowance(rule);
    const maxCount  = rule.maxCount ?? 1;
    const taken     = getRuleBreaks(rule, ruleIdx).length;
    const color     = style.color;
    const bgColor   = style.bg;
    const icon      = style.icon;
    const active    = activeBreakForRule(rule, ruleIdx);
    const totalMins = totalRuleMins(rule, ruleIdx);
    const over      = overMinsForRule(rule, ruleIdx);
    const history   = getRuleBreaks(rule, ruleIdx).filter(b => b.end);
    // A different break already running blocks STARTING this one (ending it
    // is always allowed). Prevents the breaks/workProgress desync that
    // wedges End Break with "Multiple active work rows".
    const otherRunningBreak = !active ? (todayRecord?.breaks || []).find(b => b.start && !b.end) : null;
    const otherRunningBreakLabel = otherRunningBreak ? (otherRunningBreak.name || breakLabel(otherRunningBreak.type)) : '';

    return (
      <div style={{ background: bgColor, border: `1px solid ${color}30`, borderRadius: 12, padding: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ width: 32, height: 32, borderRadius: 8, background: color + '20', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <i className={`bi ${icon}`} style={{ color, fontSize: 15 }} />
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14, color: '#1e293b' }}>{label}</div>
              <div style={{ fontSize: 11, color: '#64748b' }}>Allowance: {allowance} min · Taken: {taken}/{maxCount}</div>
            </div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: over > 0 ? '#ef4444' : '#10b981' }}>
              {totalMins} / {allowance} min
            </div>
            {over > 0 && <div style={{ fontSize: 11, color: '#ef4444', fontWeight: 600 }}>−{over} min deducted</div>}
          </div>
        </div>

        {/* Progress bar */}
        <div style={{ height: 6, borderRadius: 4, background: '#e2e8f0', marginBottom: 14, overflow: 'hidden' }}>
          <div style={{ height: '100%', borderRadius: 4, width: Math.min(100, (totalMins / allowance) * 100) + '%', background: over > 0 ? '#ef4444' : color, transition: 'width 0.3s' }} />
        </div>

        {/* Clock button */}
        {(() => { const activePerm = todayRecord?.workProgress?.some(r => r.type === 'permission' && r.startTime && !r.endTime) && !todayRecord?.permission?.endedAt; return activePerm ? <div style={{ fontSize: 12, color: '#64748b', background: '#f1f5f9', borderRadius: 8, padding: '6px 10px', textAlign: 'center' }}>Break unavailable while permission is active — end permission first</div> : null; })()}
        {!clockedOut && !todayRecord?.workProgress?.some(r => r.type === 'permission' && r.startTime && !r.endTime && !todayRecord?.permission?.endedAt) && (
          <button
            className="btn btn-sm w-100"
            disabled={breakLoading || (!active && !!otherRunningBreak)}
            title={!active && otherRunningBreak ? `End your ${otherRunningBreakLabel} break first` : (active ? `End ${label}` : `Start ${label}`)}
            onClick={() => handleBreakClock(rule, ruleIdx)}
            style={{ fontSize: 13, fontWeight: 600, background: active ? '#ef444415' : color + '15', color: active ? '#ef4444' : color, border: `1px solid ${active ? '#ef4444' : color}30` }}>
            {breakLoading
              ? <span className="spinner-border spinner-border-sm" />
              : active
                ? <><i className="bi bi-stop-circle me-2" />End {label} (started {formatTime(active.start)})</>
                : <><i className="bi bi-play-circle me-2" />Start {label}</>}
          </button>
        )}

        {/* History */}
        {history.length > 0 && (
          <div style={{ marginTop: 12 }}>
            {history.map((b, i) => {
              const dur = diffMins(b.start, b.end);
              const exceeded = dur > allowance;
              return (
                <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, color: '#64748b', padding: '4px 0', borderBottom: i < history.length - 1 ? '1px solid #e2e8f033' : 'none' }}>
                  <span><Time value={b.start} fallback="—" /> → <Time value={b.end} fallback="—" /></span>
                  <span style={{ fontWeight: 700, color: exceeded ? '#ef4444' : '#10b981' }}>{dur} min{exceeded ? ` (${dur - allowance} over)` : ''}</span>
                </div>
              );
            })}
          </div>
        )}

        {active && (
          <div style={{ marginTop: 10, fontSize: 12, color, background: color + '10', borderRadius: 8, padding: '6px 10px', display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="spinner-grow spinner-grow-sm" style={{ width: 8, height: 8, background: color }} />
            {label} in progress since {formatTime(active.start)}
          </div>
        )}
      </div>
    );
  };

  const renderWorkProgressSheet = () => {
    const dbRows = getWorkProgress();
    const activeIdx = activeWorkIndex();
    const canEndTask = clockedIn && !clockedOut && !anyActiveBreak() && activeIdx !== -1 && dbRows[activeIdx]?.type === 'task';
    const endTaskDisabledReason = !clockedIn
      ? 'Clock in first to end a task.'
      : clockedOut
        ? 'You have already clocked out today.'
        : anyActiveBreak()
          ? 'End your current break first.'
          : activeIdx === -1
            ? 'No active task — changing status to Completed auto-starts next task.'
            : dbRows[activeIdx]?.type !== 'task'
              ? 'No active task — changing status to Completed auto-starts next task.'
              : '';

    // Build virtual rows with dbIdx so edits point to the right array elements
    const rows = dbRows.map((row, dbIdx) => ({
      ...(row.toObject ? row.toObject() : row),
      dbIdx
    }));

    if (todayRecord?.clockIn) {
      rows.unshift({
        type: 'clock_in',
        taskDetails: 'Clocked In',
        startTime: todayRecord.clockIn,
        endTime: todayRecord.clockIn,
        status: 'completed',
        remarks: '',
        feedback: '',
        dbIdx: -1
      });
    }

    if (todayRecord?.clockOut) {
      rows.push({
        type: 'clock_out',
        taskDetails: 'Clocked Out',
        startTime: todayRecord.clockOut,
        endTime: todayRecord.clockOut,
        status: 'completed',
        remarks: '',
        feedback: '',
        dbIdx: -1
      });
    }

    // Pending permission as a synthetic, non-editable row (dbIdx -1 like the
    // virtual clock rows). It never counts as the active row, so End Current
    // Task is unaffected. Inserted in start-time order among the real rows.
    const pendingPerm = todayRecord?.pendingPermission;
    if (pendingPerm?.startTime) {
      const prow = {
        type: 'permission_pending',
        taskDetails: `Permission requested (${pendingPerm.startTime}-${pendingPerm.endTime || '—'})`,
        startTime: pendingPerm.startTime,
        endTime: pendingPerm.endTime || null,
        status: 'pending',
        remarks: '',
        feedback: '',
        dbIdx: -1
      };
      const at = rows.findIndex(r => r.dbIdx !== -1 && r.startTime && r.startTime > pendingPerm.startTime);
      if (at === -1) {
        const co = rows.findIndex(r => r.type === 'clock_out');
        if (co === -1) rows.push(prow);
        else rows.splice(co, 0, prow);
      } else {
        rows.splice(at, 0, prow);
      }
    }

    return (
      <div className="card" style={{ marginTop: 16 }}>
        <div style={{ padding: '14px 18px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <i className="bi bi-list-check" style={{ color: '#2563eb', fontSize: 16 }} />
          <span style={{ fontWeight: 750, fontSize: 14.5 }}>Daily Work Progress Sheet</span>
          <span className="badge" style={{ 
            background: clockedOut ? '#fee2e2' : clockedIn ? '#dcfce7' : '#f1f5f9', 
            color: clockedOut ? '#dc2626' : clockedIn ? '#16a34a' : '#64748b',
            fontSize: '11px',
            fontWeight: 700,
            marginLeft: 8
          }}>
            {clockedOut ? 'Clocked Out' : clockedIn ? 'Clocked In' : 'Not Clocked In'}
          </span>
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
            {(() => {
              // One context-aware action button: while a permission is open
              // it reads "End Permission"; otherwise "End Current Task".
              const perm = todayRecord?.permission;
              const permOpen = !!perm?.requestId && !perm?.endedAt && clockedIn && !clockedOut;
              if (permOpen) {
                return (
                  <button className="btn btn-sm btn-warning" style={{ fontSize: 12 }} disabled={permEnding} onClick={handleEndPermission}>
                    {permEnding ? <><span className="spinner-border spinner-border-sm me-1" style={{ width: 12, height: 12 }} />Ending...</> : <><i className="bi bi-pause-circle me-1" />End Permission</>}
                  </button>
                );
              }
              return (
                <span title={canEndTask ? 'End current task and start next' : endTaskDisabledReason} style={{ display: 'inline-flex' }}>
                  <button className="btn btn-sm btn-outline-primary" style={{ fontSize: 12, pointerEvents: canEndTask ? 'auto' : 'none' }} disabled={!canEndTask} onClick={endCurrentTask}>
                    <i className="bi bi-check2-circle me-1" />End Current Task
                  </button>
                </span>
              );
            })()}
            {clockedOut && (
              <button className="btn btn-sm btn-outline-success" style={{ fontSize: 12 }} onClick={downloadExcel}>
                <i className="bi bi-file-earmark-excel me-1" />Download Progress (Excel)
              </button>
            )}
            <button className="btn btn-sm btn-outline-primary" style={{ fontSize: 12 }} disabled={saveWorkLoading || !clockedIn} onClick={handleSaveWork}>
              {saveWorkLoading ? <><span className="spinner-border spinner-border-sm me-1" style={{ width: 12, height: 12 }} />Saving...</> : <><i className="bi bi-floppy me-1" />Save</>}
            </button>
          </div>
        </div>
        {(() => {
          const perm = todayRecord?.permission;
          const pending = todayRecord?.pendingPermission;
          // Pending and approved stack: a day can hold both (separate
          // requests), so neither suppresses the other.
          const banners = [];
          if (pending) {
            banners.push(
              <div key="pending" style={{ padding: '10px 14px', background: '#fef3c7', borderBottom: '1px solid #fde68a', display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#92400e' }}>
                <i className="bi bi-hourglass-split" />
                <span><strong>Permission Requested:</strong> {pending.startTime || '--:--'} – {pending.endTime || '--:--'} · Pending approval</span>
              </div>
            );
          }
          const hasPerm = !!(perm?.requestId || perm?.startTime);
          if (hasPerm) {
            const isEnded = !!perm.endedAt;
            const isLate = !!perm.endedLate;
            const openRow = (todayRecord?.workProgress || []).find(r => r.type === 'permission' && r.startTime && !r.endTime);
            const runningOver = !isEnded && !!openRow?.endedLate;
            if (isLate) {
              banners.push(
                <div key="late" style={{ padding: '10px 14px', background: '#fef2f2', borderBottom: '1px solid #fecaca', display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#b91c1c' }}>
                  <i className="bi bi-exclamation-triangle" />
                  <span><strong>Permission Ended Late:</strong> {perm.startTime || '--:--'} – {perm.endedAt || '--:--'} (scheduled end {perm.endTime || '--:--'}{Number(perm.endedLateMins) > 0 ? `, exceeded by ${perm.endedLateMins} min` : ''})</span>
                </div>
              );
            } else if (runningOver) {
              banners.push(
                <div key="over" style={{ padding: '10px 14px', background: '#fffbeb', borderBottom: '1px solid #fde68a', display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#92400e' }}>
                  <i className="bi bi-hourglass-bottom" />
                  <span><strong>Permission Time Exceeded:</strong> {perm.startTime || '--:--'} – {perm.endTime || '--:--'} · still running{openRow?.overrunMins ? ` (+${openRow.overrunMins} min over)` : ''} — end it now</span>
                </div>
              );
            } else if (perm.applied && perm.usedDuration != null) {
              banners.push(
                <div key="applied" style={{ padding: '10px 14px', background: '#eff6ff', borderBottom: '1px solid #bfdbfe', display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#1d4ed8' }}>
                  <i className="bi bi-patch-check" />
                  <span><strong>Permission Applied:</strong> {perm.startTime || '--:--'} – {perm.endTime || '--:--'} · Taken {perm.usedDuration} min{perm.actualClockIn ? ` (arrived ${perm.actualClockIn})` : ''}{perm.refundedDuration ? ` · Refunded ${perm.refundedDuration} min` : ''}</span>
                </div>
              );
            } else {
              banners.push(
                <div key="ok" style={{ padding: '10px 14px', background: '#eff6ff', borderBottom: '1px solid #bfdbfe', display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#1d4ed8' }}>
                  <i className="bi bi-patch-check" />
                  <span><strong>Permission {isEnded ? 'Ended' : 'Approved'}:</strong> {perm.startTime || '--:--'} – {perm.endedAt || perm.endTime || '--:--'}{perm.endedAt ? ` (ended at ${perm.endedAt})` : ''}</span>
                </div>
              );
            }
          }
          if (!banners.length) return null;
          return <>{banners}</>;
        })()}
        {rows.length === 0 ? (
          <div className="empty-state"><i className="bi bi-list-task" /><p>Clock in to start today&apos;s first task</p></div>
        ) : (
          <div className="table-responsive">
            <table className="table mb-0">
              <thead>
                <tr>
                  <th style={{ width: 56 }}>S.no</th>
                  <th style={{ minWidth: 220 }}>Task Details</th>
                  <th style={{ width: 110 }}>Start Time</th>
                  <th style={{ width: 110 }}>End Time</th>
                  <th style={{ width: 90 }}>Duration</th>
                  <th style={{ minWidth: 160 }}>Status</th>
                  <th style={{ minWidth: 190 }}>Remarks</th>
                  <th style={{ minWidth: 190 }}>Feedback</th>
                  <th style={{ width: 80 }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, idx) => {
                  const isVirtual = row.type === 'clock_in' || row.type === 'clock_out';
                  const isPendingRow = row.type === 'permission_pending';
                  const isBreakRow = !isVirtual && !isPendingRow && isBreakType(row.type);
                  const isPermissionRow = !isVirtual && !isPendingRow && row.type === 'permission';
                  const active = row.startTime && !row.endTime;
                  return (
                    <tr key={idx} style={{ background: isPermissionRow ? '#eff6ff' : isBreakRow ? '#f8fafc' : isVirtual ? '#f1f5f9' : 'transparent' }}>
                      <td style={{ fontSize: 13, fontWeight: 700 }}>{idx + 1}</td>
                      <td>
                        {row.type === 'permission_pending' ? (
                          <span className="badge" style={{ background: '#fef3c7', color: '#92400e' }}>
                            <i className="bi bi-hourglass-split me-1" />{row.taskDetails || 'Permission requested'}
                          </span>
                        ) : isVirtual ? (
                          row.type === 'clock_in' ? (
                            <span className="badge" style={{ background: '#dcfce7', color: '#16a34a', fontSize: '11.5px', fontWeight: 700 }}>
                              <i className="bi bi-box-arrow-in-right me-1" />Clocked In
                            </span>
                          ) : (
                            <span className="badge" style={{ background: '#fee2e2', color: '#dc2626', fontSize: '11.5px', fontWeight: 700 }}>
                              <i className="bi bi-box-arrow-right me-1" />Clocked Out
                            </span>
                          )
                        ) : isPermissionRow ? (
                          <>
                            <span className="badge" style={{ background: '#dbeafe', color: '#2563eb' }}>
                              <i className="bi bi-pause-circle me-1" />{row.taskDetails || `Permission (${row.startTime}-${row.endTime || 'Running'})`}
                            </span>
                            {row.endedLate && row.endTime ? (
                              <span className="badge ms-1" style={{ background: '#fee2e2', color: '#b91c1c' }}>
                                Ended Late{Number(row.overrunMins) > 0 ? ` +${row.overrunMins}m` : ''}
                              </span>
                            ) : row.endedLate && !row.endTime ? (
                              <span className="badge ms-1" style={{ background: '#fef3c7', color: '#92400e' }}>
                                Time Exceeded{Number(row.overrunMins) > 0 ? ` +${row.overrunMins}m` : ''}
                              </span>
                            ) : null}
                          </>
                        ) : isBreakRow ? (
                          <span className="badge" style={{ background: breakStyle(row.type).bg, color: breakStyle(row.type).color }}>
                            <i className={`bi ${breakStyle(row.type).icon} me-1`} />{row.taskDetails || breakLabel(row.type)}
                          </span>
                        ) : (
                          <div style={{ display: 'flex', gap: 4, alignItems: 'flex-start' }}>
                            <textarea
                              className="form-control hide-scrollbar"
                              rows={2}
                              placeholder={active ? 'Enter current task details' : 'Task details'}
                              value={row.taskDetails || ''}
                              onChange={e => updateWorkRow(row.dbIdx, { taskDetails: e.target.value })}
                              onBlur={() => saveWorkProgress()}
                              style={{ fontSize: 12, minWidth: 210 }}
                            />
                            {active && clockedIn && (availableTasks.length > 0 || pendingCarried.length > 0 || todayIncompleteTasks.length > 0) && (
                              <span ref={taskPickerRef} style={{ position: 'relative', flexShrink: 0 }}>
                                {pendingCarried.length > 0 && (
                                  <span
                                    title={`${pendingCarried.length} incomplete task(s) carried forward`}
                                    style={{
                                      position: 'absolute', top: -3, right: -3, width: 8, height: 8,
                                      borderRadius: '50%', background: '#ef4444', border: '1.5px solid #fff',
                                      zIndex: 2,
                                    }}
                                  />
                                )}
                                <button
                                  className="btn btn-outline-primary"
                                  style={{ padding: '0 4px', fontSize: 11, lineHeight: '18px', borderRadius: 3, minWidth: 22, height: 22 }}
                                  onClick={(e) => { e.stopPropagation(); setShowTaskPicker(p => !p); }}
                                  title="Select from assigned tasks"
                                >
                                  <i className="bi bi-plus" style={{ fontSize: 12 }} />
                                </button>
                                {showTaskPicker && (
                                  <div style={{
                                    position: 'absolute', top: '100%', left: 0, zIndex: 1050,
                                    background: '#fff', border: '1px solid #e2e8f0', borderRadius: 8,
                                    boxShadow: '0 8px 24px rgba(0,0,0,0.12)', minWidth: 280,
                                    maxHeight: 260, overflowY: 'auto', marginTop: 4,
                                  }}>
                                    <div style={{ padding: '8px 12px', fontSize: 11, fontWeight: 600, color: '#64748b', borderBottom: '1px solid #f1f5f9' }}>
                                      Select a task
                                    </div>
                                    {pendingCarried.map((t, i) => (
                                      <div
                                        key={'carried-' + i}
                                        onClick={() => selectTask({ title: t })}
                                        style={{
                                          padding: '10px 12px', cursor: 'pointer', fontSize: 12,
                                          borderBottom: '1px solid #f8fafc', transition: 'background 0.1s',
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = '#f8fafc'}
                                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                      >
                                        <div style={{ fontWeight: 600, color: '#1e293b' }}>
                                          {t}
                                          <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 700, color: '#ef4444', verticalAlign: 'middle' }}>
                                            <span style={{ display: 'inline-block', width: 7, height: 7, borderRadius: '50%', background: '#ef4444', marginRight: 3 }} />
                                            Carried
                                          </span>
                                        </div>
                                      </div>
                                    ))}
                                    {todayIncompleteTasks.length > 0 && (
                                      <>
                                        <div style={{ padding: '6px 12px', fontSize: 10, fontWeight: 700, color: '#94a3b8', borderBottom: '1px solid #f1f5f9', background: '#f8fafc' }}>
                                          Today's incomplete tasks
                                        </div>
                                        {todayIncompleteTasks.map((t, i) => (
                                          <div
                                            key={'today-' + i}
                                            onClick={() => selectTask({ title: t })}
                                            style={{
                                              padding: '10px 12px', cursor: 'pointer', fontSize: 12,
                                              borderBottom: '1px solid #f8fafc', transition: 'background 0.1s',
                                            }}
                                            onMouseEnter={e => e.currentTarget.style.background = '#f8fafc'}
                                            onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                          >
                                            <div style={{ fontWeight: 600, color: '#1e293b' }}>{t}</div>
                                          </div>
                                        ))}
                                      </>
                                    )}
                                    {availableTasks.map(task => (
                                      <div
                                        key={task._id}
                                        onClick={() => selectTask(task)}
                                        style={{
                                          padding: '10px 12px', cursor: 'pointer', fontSize: 12,
                                          borderBottom: '1px solid #f8fafc', transition: 'background 0.1s',
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = '#f8fafc'}
                                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                      >
                                        <div style={{ fontWeight: 600, color: '#1e293b' }}>
                                          {task.projectId?.name && <span style={{ color: '#3b82f6' }}>[{task.projectId.name}] </span>}
                                          {task.title}
                                        </div>
                                        <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                                          <span className="badge" style={{
                                            background: task.priority === 'high' ? '#fee2e2' : task.priority === 'medium' ? '#fef3c7' : '#f1f5f9',
                                            color: task.priority === 'high' ? '#dc2626' : task.priority === 'medium' ? '#d97706' : '#64748b',
                                            fontSize: 9,
                                          }}>{task.priority}</span>
                                          <span className="badge" style={{
                                            background: task.status === 'In Progress' ? '#dbeafe' : '#f1f5f9',
                                            color: task.status === 'In Progress' ? '#2563eb' : '#64748b',
                                            fontSize: 9,
                                          }}>{task.status}</span>
                                          {task.due && <span style={{ fontSize: 10, color: '#94a3b8' }}>Due: {formatDate(task.due)}</span>}
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td style={{ fontSize: 13, fontWeight: 600 }}><Time value={row.startTime} fallback="--:--" /></td>
                      <td style={{ fontSize: 13, fontWeight: 600 }}><Time value={row.endTime} fallback={active ? 'Running' : '--:--'} /></td>
                      <td style={{ fontSize: 13, fontWeight: 600 }}>{isVirtual || isPendingRow ? '—' : formatTaskDuration(row)}</td>
                      <td>
                        <select
                          className="form-select form-select-sm"
                          value={row.carriedForward ? 'pending' : (row.status || (active ? 'work_in_progress' : 'pending'))}
                          disabled={isBreakRow || isPermissionRow || isVirtual || isPendingRow}
                          onChange={e => commitWorkRow(row.dbIdx, { status: e.target.value })}
                          style={{ fontSize: 12 }}>
                          {isPendingRow ? <option value="pending">Pending</option> : isVirtual ? <option value="completed">Completed</option> : WORK_STATUSES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
                        </select>
                      </td>
                      <td>
                        {isVirtual || isPendingRow ? null : (
                          <textarea
                            className="form-control hide-scrollbar"
                            rows={2}
                            placeholder="Remarks"
                            value={row.remarks || ''}
                            onChange={e => updateWorkRow(row.dbIdx, { remarks: e.target.value })}
                            onBlur={() => saveWorkProgress()}
                            style={{ fontSize: 12 }}
                          />
                        )}
                      </td>
                      <td>
                        {isVirtual || isPendingRow ? null : (
                          <>
                            {renderCompletionMeta(row)}
                            <textarea
                              className="form-control hide-scrollbar"
                              rows={2}
                              placeholder="Feedback"
                              value={row.feedback || ''}
                              onChange={e => updateWorkRow(row.dbIdx, { feedback: e.target.value })}
                              onBlur={() => saveWorkProgress()}
                              style={{ fontSize: 12 }}
                            />
                          </>
                        )}
                      </td>
                      <td>
                        {isVirtual || isPendingRow ? null : isBreakRow ? null : row.resumedAfter === 'break' || row.resumedAfter === 'permission' ? (
                          <i className="bi bi-lock-fill" style={{ color: '#94a3b8', fontSize: 14 }} title={row.resumedAfter === 'permission' ? 'Task after permission cannot be deleted' : 'Task after break cannot be deleted'} />
                        ) : (
                          row.dbIdx === 0 && row.type === 'task' ? (
                            <i className="bi bi-lock-fill" style={{ color: '#94a3b8', fontSize: 14 }} title="First task cannot be deleted" />
                          ) : deleteConfirmIdx === row.dbIdx ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                              {row.startTime && !row.endTime && (
                                <span style={{ fontSize: 10, color: '#ef4444', marginBottom: 2 }}>Previous task will resume</span>
                              )}
                              <span style={{ fontSize: 11, color: '#64748b', marginBottom: 2 }}>Delete?</span>
                              <div style={{ display: 'flex', gap: 4 }}>
                                <button className="btn btn-sm btn-danger" style={{ fontSize: 10, padding: '2px 6px' }} onClick={() => deleteWorkRow(row.dbIdx)}>Yes</button>
                                <button className="btn btn-sm btn-outline-secondary" style={{ fontSize: 10, padding: '2px 6px' }} onClick={() => setDeleteConfirmIdx(null)}>No</button>
                              </div>
                            </div>
                          ) : (
                            <button className="btn btn-sm btn-outline-danger" style={{ fontSize: 11, padding: '3px 6px' }} onClick={() => setDeleteConfirmIdx(row.dbIdx)} title="Delete task">
                              <i className="bi bi-trash" />
                            </button>
                          )
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  };

  return (
    <AppShell title="Attendance">
      {toastQueue.length > 0 && (
        <div className="toast-container-custom" role="alert" aria-live="polite">
          {toastQueue.map(t => (
            <div key={t.id} className={'toast-custom ' + t.type}>
              <i className={'bi ' + (t.type === 'success' ? 'bi-check-circle' : 'bi-exclamation-circle')} /> {t.msg}
            </div>
          ))}
        </div>
      )}

      {clockLoading && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 99999,
          background: 'rgba(15, 23, 42, 0.55)',
          display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16,
        }} onClick={e => e.stopPropagation()}>
          <div className="spinner-border" role="status" style={{ width: 48, height: 48, borderWidth: 4, color: '#fff' }} />
          <div style={{ color: '#fff', fontSize: 16, fontWeight: 600 }}>
            {clockAction === 'out' ? 'Clocking out...' : 'Clocking in...'}
          </div>
        </div>
      )}

      {loading ? (
        <div style={{ textAlign: 'center', padding: 80 }}>
          <div className="spinner-border text-primary" />
        </div>
      ) : (
        <>
      <div className="page-header">
        <div>
          <h4>Time & Attendance{shiftConfig ? <span className="badge bg-secondary ms-2" style={{ fontSize: 11, fontWeight: 400, verticalAlign: 'middle' }}>{shiftConfig.name} (<Time value={shiftConfig.startTime} fallback="?" />-<Time value={shiftConfig.endTime} fallback="?" />)</span> : ''}</h4>
          <p>{isSuperAdmin ? 'Team-wide attendance overview' : 'Track daily attendance, shifts, and working hours'}</p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {!isSuperAdmin && (
            <>
              {!clockedIn && !clockedOut && (
                <button className="btn btn-success" onClick={() => handleClockButton('in')} disabled={clockLoading || !shiftsLoaded}>
                  {clockLoading ? <><span className="spinner-border spinner-border-sm me-2" />Clocking in...</> : !shiftsLoaded ? <span className="spinner-border spinner-border-sm me-2" /> : <i className="bi bi-play-circle me-2" />}Clock In
                </button>
              )}
              {clockedIn && !clockedOut && (
                <button className="btn btn-danger" onClick={() => handleClockButton('out')} disabled={clockLoading || !shiftsLoaded}>
                  {clockLoading ? <><span className="spinner-border spinner-border-sm me-2" />Clocking out...</> : !shiftsLoaded ? <span className="spinner-border spinner-border-sm me-2" /> : <i className="bi bi-stop-circle me-2" />}Clock Out
                </button>
              )}
              {clockedIn && clockedOut && (
                <>
                  <span className="badge bg-success d-flex align-items-center px-3" style={{ fontSize: 13 }}>
                    <i className="bi bi-check-circle me-2" />Attendance Complete
                  </span>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {/* Tabs */}
      <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch', marginBottom: 20 }}>
        <div style={{ display: 'flex', gap: 4, background: '#f8fafc', borderRadius: 10, padding: 4, width: 'max-content', minWidth: '100%' }}>
          {tabs.map(t => (
            <button key={t} onClick={() => { setTab(t); if (t !== 'regularize') setHighlightRegId(null); }} style={{
              padding: '8px 16px', borderRadius: 8, border: 'none', fontWeight: 600,
              fontSize: 13, cursor: 'pointer', whiteSpace: 'nowrap',
              background: tab === t ? '#fff' : 'transparent',
              color: tab === t ? '#1e293b' : '#64748b',
              boxShadow: tab === t ? '0 1px 4px rgba(0,0,0,0.08)' : 'none',
            }}>
              {tabLabels[t]}
            </button>
          ))}
        </div>
      </div>

      {/* TODAY TAB */}
      {tab === 'today' && (
        <>
          {isSuperAdmin ? (
            // Super Admin: Team overview stats
            <>
              <div className="row g-3 mb-4">
                {[
                  { label: 'Present', value: teamToday.filter(r => r.status === 'present').length, icon: 'bi-person-check', color: '#10b981' },
                  { label: 'Absent', value: teamToday.filter(r => r.status === 'absent').length, icon: 'bi-person-x', color: '#ef4444' },
                  { label: 'On Leave', value: teamToday.filter(r => r.status === 'leave' || r.status === 'half_day').length, icon: 'bi-person-dash', color: '#3b82f6' },
                  { label: 'Late', value: teamToday.filter(r => r.status === 'late' && !r.halfDayThresholdExceeded).length, icon: 'bi-clock', color: '#f59e0b' },
                  { label: 'Half Day', value: teamToday.filter(r => r.halfDayThresholdExceeded && r.status === 'late').length, icon: 'bi-sun', color: '#ea580c' },
                  { label: 'Short Hours', value: teamToday.filter(r => r.shortHours && !(r.permission?.requestId || r.permission?.startTime)).length, icon: 'bi-hourglass-split', color: '#7c3aed' },
                ].map((s, i) => (
                  <div key={i} className="col-6 col-xl">
                    <div className="stat-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div>
                          <div style={{ fontSize: 11, color: '#64748b', fontWeight: 600, marginBottom: 4 }}>{s.label}</div>
                          <div style={{ fontSize: 28, fontWeight: 800, color: s.color }}>{s.value}</div>
                        </div>
                        <div className="stat-icon" style={{ background: s.color + '15', flexShrink: 0 }}>
                          <i className={'bi ' + s.icon} style={{ color: s.color }} />
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
              {(teamToday.some(r => r._permissionStatus === 'pending' || r.pendingPermission)) && !showPendingPermissions && (
                <div className="alert alert-warning py-2 px-3 mb-3 d-flex align-items-center justify-content-between flex-wrap gap-2" style={{ fontSize: 12 }}>
                  <span>{teamToday.filter(r => r._permissionStatus === 'pending' || r.pendingPermission).length} employee(s) with pending permission hidden — shown as Late + Pending when enabled.</span>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, cursor: 'pointer', margin: 0 }}>
                    <input type="checkbox" checked={showPendingPermissions} onChange={e => { setShowPendingPermissions(e.target.checked); setTodayPage(1); }} />
                    Show Late + Pending
                  </label>
                </div>
              )}
              {showPendingPermissions && teamToday.some(r => r._permissionStatus === 'pending' || r.pendingPermission) && (
                <div className="mb-2">
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
                    <input type="checkbox" checked={showPendingPermissions} onChange={e => { setShowPendingPermissions(e.target.checked); setTodayPage(1); }} />
                    Hide pending permissions
                  </label>
                </div>
              )}
              <div className="card">
                <div style={{ padding: '14px 18px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 10 }}>
                  <i className="bi bi-people" style={{ color: '#3b82f6', fontSize: 15 }} />
                  <span style={{ fontWeight: 750, fontSize: 14.5 }}>Today's Attendance — {formatDate(today)}</span>
                  {refreshingTeam && <span className="spinner-border spinner-border-sm text-primary" role="status" aria-label="Refreshing today's attendance" />}
                  <span className="badge" style={{ background: '#eff6ff', color: '#2563eb', fontSize: 11, marginLeft: 'auto' }}>{teamToday.length} employees</span>
                </div>
                <div className="table-responsive">
                  <table className="table mb-0">
                    <thead><tr><th>Employee</th><th>Department</th><th>Status</th><th>Clock In</th><th>Clock Out</th><th>Hours</th><th>Flag</th></tr></thead>
                    <tbody>
                      {(showPendingPermissions ? teamToday : teamToday.filter(r => !(r._permissionStatus === 'pending' || r.pendingPermission))).slice((todayPage - 1) * pageSize, todayPage * pageSize).map(row => {
                        const isApprovedPerm = !!(row.permission?.requestId || row.permission?.startTime) || row._permissionStatus === 'approved';
                        const isPendingPerm = !isApprovedPerm && (!!row.pendingPermission || row._permissionStatus === 'pending');
                        const isHalfDayLeave = !!(row.approvedHalfDayLeave || row.status === 'half_day');
                        const displayStatus = isApprovedPerm ? 'present' : isHalfDayLeave ? 'leave' : row.status;
                        const s = STATUS_STYLE[displayStatus] || STATUS_STYLE.present;
                        const hasClockOut = !!row.clockOut && !isApprovedPerm;
                        return (
                          <tr key={row._id}>
                            <td>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <div style={{ width: 32, height: 32, borderRadius: '50%', background: 'linear-gradient(135deg,#3b82f6,#1e293b)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 11, fontWeight: 700 }}>
                                  {row.userId?.avatar || (row.userId?.name || '?').slice(0, 2).toUpperCase()}
                                </div>
                                <span style={{ fontSize: 13, fontWeight: 600 }}>{row.userId?.name || '—'}</span>
                              </div>
                            </td>
                            <td style={{ fontSize: 13, color: '#64748b' }}>{row.userId?.department || '—'}</td>
                            <td>
                              {hasClockOut ? (
                                <span className="badge" style={{ background: '#f1f5f9', color: '#64748b', fontSize: 11 }}>
                                  <i className="bi bi-box-arrow-right me-1" />Logged Out
                                </span>
                              ) : (
                                <span className="badge" style={{ background: s.bg, color: s.color }}>{s.label}</span>
                              )}
                            </td>
                            <td style={{ fontSize: 13 }}><Time value={row.clockIn} fallback="—" /></td>
                            <td style={{ fontSize: 13 }}><Time value={row.clockOut} fallback="—" /></td>
                            <td style={{ fontSize: 13, fontWeight: isApprovedPerm ? 700 : 400, color: isApprovedPerm ? '#1d4ed8' : undefined }}>{row.hoursWorked ? `${formatMins(row.hoursWorked)}${isApprovedPerm && shiftTargetOf(row) ? ` / ${shiftTargetOf(row)}` : ''}` : '—'}</td>
                            <td>
                              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                                {(row.lateFlag || isPendingPerm) && !isApprovedPerm && (!row.halfDayThresholdExceeded || row.approvedHalfDayLeave) && <span className="badge" style={{ background: '#fef3c7', color: '#d97706', fontSize: 10 }}><i className="bi bi-exclamation-triangle me-1" />Late</span>}
                                {row.halfDayThresholdExceeded && !isApprovedPerm && <span className="badge" style={{ background: '#ffedd5', color: '#ea580c', fontSize: 10 }}><i className="bi bi-sun me-1" />Half Day</span>}
                                {row.shortHours && (!isApprovedPerm || row.permission?.endedLate) && <span className="badge" title={shortHoursTitle(row)} style={{ background: '#f3e8ff', color: '#7c3aed', fontSize: 10 }}><i className="bi bi-hourglass-split me-1" />Short Hours</span>}
                                {isApprovedPerm && <span className="badge" style={{ background: '#eff6ff', color: '#1d4ed8', fontSize: 10 }}><i className="bi bi-patch-check me-1" />Permission · Approved{row.permission?.startTime ? ` (${row.permission.startTime}-${row.permission.endedAt || row.permission.endTime})` : ''}</span>}
                                {isApprovedPerm && row.permission?.endedLate && <span className="badge" style={{ background: '#fef2f2', color: '#b91c1c', fontSize: 10 }}><i className="bi bi-exclamation-triangle me-1" />Time Exceeded{Number(row.permission?.overrunMins) > 0 ? ` +${row.permission.overrunMins}m` : ''}</span>}
                                {isPendingPerm && <span className="badge" style={{ background: '#fef3c7', color: '#92400e', fontSize: 10 }}><i className="bi bi-hourglass-split me-1" />Permission · Pending{row.pendingPermission?.startTime ? ` (${row.pendingPermission.startTime}-${row.pendingPermission.endTime})` : ''}</span>}
                                {row.approvedHalfDayLeave && <span className="badge" style={{ background: '#dbeafe', color: '#2563eb', fontSize: 10 }}>On Leave · Half-day{row.workedHalf ? (row.workedHalf === 'first_half' ? ' · 1st half worked' : ' · 2nd half worked') : ''}</span>}
                                {row.autoLoggedOut && <span className="badge" style={{ background: '#fffbeb', color: '#d97706', fontSize: 10 }}><i className="bi bi-clock-history me-1" />Auto Logout</span>}
                                {row.leaveOverride?.status === 'pending' && (
                                  <span className="badge bg-warning text-dark" style={{ fontSize: 11 }}>Pending Review</span>
                                )}
                              </div>
                              {row.leaveOverride?.status === 'pending' && isAdmin && (
                                <div className="mt-1">
                                  <button className="btn btn-sm btn-success me-1" style={{ fontSize: 11 }}
                                    onClick={() => handleOverrideAction(row._id, 'approve_override')}>
                                    <i className="bi bi-check-lg" />
                                  </button>
                                  <button className="btn btn-sm btn-danger" style={{ fontSize: 11 }}
                                    onClick={() => handleOverrideAction(row._id, 'reject_override')}>
                                    <i className="bi bi-x-lg" />
                                  </button>
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {(showPendingPermissions ? teamToday : teamToday.filter(r => !(r._permissionStatus === 'pending' || r.pendingPermission))).length > 0 && (
                  <Pagination
                    currentPage={todayPage}
                    totalPages={Math.ceil((showPendingPermissions ? teamToday : teamToday.filter(r => !(r._permissionStatus === 'pending' || r.pendingPermission))).length / pageSize)}
                    onPageChange={setTodayPage}
                    totalItems={(showPendingPermissions ? teamToday : teamToday.filter(r => !(r._permissionStatus === 'pending' || r.pendingPermission))).length}
                    pageSize={pageSize}
                  />
                )}
              </div>
            </>
          ) : (
            // Regular user: personal attendance
            <div className="row g-3">
              <div className={clockedIn ? 'col-lg-6' : 'col-12'}>
                <div className="card p-3 p-md-4">
                  {todayRecord ? (
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 16 }}>Today — {formatDate(today)}{refreshingToday && <span className="spinner-border spinner-border-sm text-primary ms-2" role="status" aria-label="Refreshing" />}</div>
                      <div className="row g-3">
                        {[
                          ['Status',    (() => { const isAp = !!((todayRecord.permission?.requestId || todayRecord.permission?.startTime) || todayRecord._permissionStatus === 'approved'); if (todayRecord.approvedHalfDayLeave) return <span key="st" className="badge" style={{ background: '#dbeafe', color: '#1e40af' }}>On Leave · Half-day{todayRecord.workedHalf ? (todayRecord.workedHalf === 'first_half' ? ' · 1st half worked' : ' · 2nd half worked') : ''}</span>; if (todayRecord.halfDayThresholdExceeded && !isAp) return <span key="st" className="badge" style={{ background: '#ffedd5', color: '#ea580c' }}>Half Day</span>; const st = isAp ? 'present' : todayRecord.status; return <span key="st" className="badge" style={{ background: STATUS_STYLE[st]?.bg, color: STATUS_STYLE[st]?.color }}>{STATUS_STYLE[st]?.label || st}</span>; })()],
                          ['Clock In',  formatTime(todayRecord.clockIn)  || '—'],
                          ['Clock Out', formatTime(todayRecord.clockOut) || '—'],
                          ['Hours',     todayRecord.hoursWorked ? formatMins(todayRecord.hoursWorked) : '—'],
                        ].map(([label, val]) => (
                          <div key={label} className="col-6 col-md-3">
                            <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 4 }}>{label}{label === 'Hours' ? ` (target ${shiftTargetOf(todayRecord) || '—'})` : ''}</div>
                            <div style={{ fontSize: 14, fontWeight: 600 }}>{val}</div>
                          </div>
                        ))}
                      </div>
                      <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>
                        Shift target is informational only — short hours never create payroll deduction (day-based payroll).
                      </div>
                      {todayRecord?.earlyLogin && (
                        <span className="badge bg-info ms-2" style={{ fontSize: 11 }}>
                          <i className="bi bi-clock-history me-1" />Early Logged In
                        </span>
                      )}
                      {todayRecord?.permission?.startTime && (
                        <div style={{ marginTop: 12, padding: '10px 14px', background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 10, fontSize: 13, color: '#1d4ed8' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <i className="bi bi-patch-check" />
                            <span><strong>Permission Approved:</strong> <Time value={todayRecord.permission.startTime} fallback={todayRecord.permission.startTime} /> – <Time value={todayRecord.permission.endTime} fallback={todayRecord.permission.endTime} />{(() => { const g = todayRecord.permission.grantedDuration ?? todayRecord.permission.duration; return g ? ` (Granted ${g} min)` : ''; })()}{todayRecord.permission.usedDuration != null ? ` · Used ${todayRecord.permission.usedDuration} min` : ''}{todayRecord.permission.refundedDuration ? ` · Refunded ${todayRecord.permission.refundedDuration} min` : ''}{todayRecord.permission.isMidDay ? ' · Mid-day (late judged by shift)' : todayRecord.permission.applied ? ' · Applied' : todayRecord.clockIn ? ' · Outside window' : ''}</span>
                          </div>
                          {todayRecord?.permission?.actualClockIn && (
                            <div style={{ fontSize: 12, color: '#1e40af', marginTop: 4, marginLeft: 22 }}>Actual clock-in: <Time value={todayRecord.permission.actualClockIn} fallback={todayRecord.permission.actualClockIn} />{todayRecord.permission.effectiveClockIn ? <> · Effective: <Time value={todayRecord.permission.effectiveClockIn} fallback={todayRecord.permission.effectiveClockIn} /></> : null}</div>
                          )}
                          {todayRecord?.note && (
                            <div style={{ fontSize: 12, color: '#3b82f6', marginTop: 4, marginLeft: 22 }}>{todayRecord.note}</div>
                          )}
                        </div>
                      )}
                      {clockedIn && !clockedOut && shiftConfig?.endTime && (
                        <div style={{ marginTop: 10, fontSize: 12, color: '#64748b' }}>
                          <i className="bi bi-clock me-1" />
                          Expected clock-out by <strong>{formatTime(shiftConfig.endTime)}</strong>
                        </div>
                      )}
                      {(todayRecord.breakDeduction > 0) && (
                        <div style={{ marginTop: 14, padding: '10px 14px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 10, fontSize: 13, color: '#dc2626' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                            <i className="bi bi-dash-circle" />
                            <span><strong>{todayRecord.breakDeduction} min</strong> deducted from working hours (excess break/lunch time)</span>
                          </div>
                          <div style={{ fontSize: 12, color: '#ef4444', marginLeft: 22 }}>
                            {(() => {
                              const ded = todayRecord.deductionBreakdown || {};
                              const parts = [];
                              if (ded.breakDeduction) parts.push(`Break: ${ded.breakDeduction}m`);
                              if (ded.lunchDeduction) parts.push(`Lunch: ${ded.lunchDeduction}m`);
                              return parts.length ? parts.join(' | ') : '';
                            })()}
                          </div>
                        </div>
                      )}
                      {(todayRecord.pendingPermission || todayRecord._permissionStatus === 'pending') && (
                        <div className="alert alert-warning mt-3 py-2" style={{ fontSize: 13 }}>
                          <i className="bi bi-hourglass-split me-2" />Permission requested for today{todayRecord.pendingPermission?.startTime ? ` (${todayRecord.pendingPermission.startTime}–${todayRecord.pendingPermission.endTime})` : ''} — pending approval, still marked Late.
                        </div>
                      )}
                      {todayRecord.halfDayThresholdExceeded && todayRecord._permissionStatus !== 'approved' && (
                        <div className="alert mt-3 py-2" style={{ fontSize: 13, background: '#ffedd5', color: '#9a3412', border: '1px solid #fed7aa' }}>
                          <i className="bi bi-sun me-2" />Half day — clocked in after half-day threshold
                        </div>
                      )}
                      {todayRecord.lateFlag && !todayRecord.halfDayThresholdExceeded && todayRecord._permissionStatus !== 'approved' && (
                        <div className="alert alert-warning mt-3 py-2" style={{ fontSize: 13 }}>
                          <i className="bi bi-exclamation-triangle me-2" />Late login detected
                        </div>
                      )}
                      {todayRecord.approvedHalfDayLeave && (
                        <div className="alert mt-3 py-2" style={{ fontSize: 13, background: '#dbeafe', color: '#1e40af', border: '1px solid #bfdbfe' }}>
                          <i className="bi bi-calendar-check me-2" />On leave — half day
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="empty-state">
                      {staleOpenSession && (
                        <div className="alert alert-warning" style={{ fontSize: 13, width: '100%' }}>
                          <i className="bi bi-exclamation-triangle me-2" />
                          You have an active session from {staleOpenSession.date} at {formatTime(staleOpenSession.clockIn)}. Clocking in will close it automatically.
                        </div>
                      )}
                      <i className="bi bi-clock" />
                      <h6>No attendance record for today</h6>
                      <p>Click &quot;Clock In&quot; to mark your attendance</p>
                    </div>
                  )}
                </div>
              </div>
              {/* Mobile-optimized clock widget */}
              <div className="d-md-none" style={{ marginTop: 12 }}>
                <div className="card p-3" style={{ textAlign: 'center' }}>
                  <div style={{ fontSize: 28, fontWeight: 800, color: '#1e293b', marginBottom: 4 }}>
                    {formatTime(nowTimeStr(), settings?.timeFormat || '24h')}
                  </div>
                  <div style={{ fontSize: 12, color: '#94a3b8', marginBottom: 12 }}>
                    {todayRecord?.clockIn ? `Clocked in at ${formatTime(todayRecord.clockIn)}` : 'Not clocked in yet'}
                  </div>
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
                    {!clockedIn && (
                      <button className="btn btn-success btn-lg" style={{ flex: 1, borderRadius: 12, fontWeight: 700, fontSize: 16 }} onClick={() => handleClockButton('in')} disabled={clockLoading || !shiftsLoaded}>
                        {clockLoading ? <><span className="spinner-border spinner-border-sm me-2" />Clocking in...</> : <><i className="bi bi-play-circle me-2" />Clock In</>}
                      </button>
                    )}
                    {clockedIn && !clockedOut && (
                      <button className="btn btn-danger btn-lg" style={{ flex: 1, borderRadius: 12, fontWeight: 700, fontSize: 16 }} onClick={() => handleClockButton('out')} disabled={clockLoading || !shiftsLoaded}>
                        {clockLoading ? <><span className="spinner-border spinner-border-sm me-2" />Clocking out...</> : <><i className="bi bi-stop-circle me-2" />Clock Out</>}
                      </button>
                    )}
                    {clockedIn && clockedOut && (
                      <div className="py-2">
                        <i className="bi bi-check-circle text-success" style={{ fontSize: 24 }} />
                        <div style={{ fontSize: 13, color: '#10b981', fontWeight: 600, marginTop: 4 }}>Complete</div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
              {clockedIn && (
                <div className="col-lg-6">
                  <div className="card" style={{ borderRadius: 14, overflow: 'hidden' }}>
                    <div style={{ display: 'flex', background: '#f8fafc', borderBottom: '1px solid #f1f5f9' }}>
                      {breakRules.map((rule, idx) => {
                        const style = breakStyle(rule.type);
                        const sameTypeCount = breakRules.filter(b => b.type === rule.type).length;
                        const key = rule.type + '-' + idx;
                        const label = (rule.name || rule.type || 'Break') + (sameTypeCount > 1 ? ` #${idx + 1}` : '');
                        return (
                           <button key={key} onClick={() => setBreakRuleIdx(idx)}
                          style={{
                            flex: 1, padding: '12px 8px', border: 'none', fontWeight: 700, fontSize: 13, cursor: 'pointer',
                            background: 'transparent',
                            color: breakRuleIdx === idx ? style.color : '#94a3b8',
                            borderBottom: breakRuleIdx === idx ? `3px solid ${style.color}` : '3px solid transparent',
                            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                            transition: 'all 0.15s',
                          }}>
                          <i className={`bi ${style.icon}`} style={{ fontSize: 14 }} />{label}
                          {overMinsForRule(rule, idx) > 0 && (
                            <span style={{ fontSize: 10, background: '#fef2f2', color: '#ef4444', padding: '1px 6px', borderRadius: 10, fontWeight: 700 }}>
                              −{overMinsForRule(rule, idx)}m
                            </span>
                          )}
                        </button>
                      );
                    })}
                    </div>
                    <div style={{ padding: 16 }}>
                      {renderBreakPanel(activeRule, breakRuleIdx)}
                    </div>
                  </div>
                </div>
              )}
              <div className="col-12">
                {renderWorkProgressSheet()}
              </div>
            </div>
          )}
        </>
      )}

      {/* TEAM TAB — unified monthly view for all roles */}
      {tab === 'team' && (
        <div>
          {/* Employee selector (only for admins; non-admins see their own data) */}
          {isAdmin ? (
            <div className="mb-3">
              <select className="form-select" style={{ fontSize: 13, maxWidth: 300 }} value={showAllEmployees ? 'all' : selectedUserId} onChange={e => { const val = e.target.value; if (val === 'all') { setShowAllEmployees(true); setSelectedUserId(''); } else if (val === '') { setShowAllEmployees(false); setSelectedUserId(''); } else { setShowAllEmployees(false); setSelectedUserId(val); setTeamMonth(month); setTeamFromDate(''); setTeamToDate(''); } }}>
                <option value="">— Select Employee —</option>
                <option value="all">All Employees</option>
                {reportableEmployees.map(e => <option key={e.userId} value={e.userId}>{e.name} ({e.department || 'No Dept'})</option>)}
              </select>
            </div>
          ) : null}

          {/* Filters row */}
          <div className="card mb-3" style={{ borderRadius: 12 }}>
            <div style={{ padding: '12px 18px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 10 }}>
              <i className="bi bi-funnel" style={{ color: '#3b82f6', fontSize: 14 }} />
              <span style={{ fontWeight: 750, fontSize: 13.5 }}>Filters</span>
            </div>
            <div style={{ padding: '12px 18px' }}>
              <div className="row g-2 align-items-end">
                <div className="col-md-3">
                  <label className="form-label" style={{ fontSize: 11, fontWeight: 600 }}>Month</label>
                  <input type="month" className="form-control" style={{ fontSize: 13 }} value={teamMonth} onChange={e => { setTeamMonth(e.target.value); setTeamFromDate(''); setTeamToDate(''); }} />
                </div>
                <div className="col-md-3">
                  <label className="form-label" style={{ fontSize: 11, fontWeight: 600 }}>From Date</label>
                   <DateInput className="form-control" style={{ fontSize: 13 }} value={teamFromDate} onChange={e => setTeamFromDate(e.target.value)} max={teamToDate || undefined} allowTyping showHint onErrorChange={setTeamFromDateError} />
                </div>
                <div className="col-md-3">
                  <label className="form-label" style={{ fontSize: 11, fontWeight: 600 }}>To Date</label>
                   <DateInput className="form-control" style={{ fontSize: 13 }} value={teamToDate} onChange={e => setTeamToDate(e.target.value)} min={teamFromDate || undefined} allowTyping showHint onErrorChange={setTeamToDateError} />
                </div>
                <div className="col-md-3">
                  <label className="form-label" style={{ fontSize: 11, fontWeight: 600 }}>&nbsp;</label>
                  <button className="btn btn-outline-secondary w-100" style={{ fontSize: 13 }} onClick={() => { setTeamMonth(month); setTeamFromDate(''); setTeamToDate(''); setTeamFromDateError(''); setTeamToDateError(''); setShowAllEmployees(false); setSelectedUserId(''); }}>
                    <i className="bi bi-arrow-counterclockwise me-1" />Reset
                  </button>
                </div>
              </div>
              {teamDateRangeError && (
                <div style={{ fontSize: 12, color: '#dc2626', marginTop: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <i className="bi bi-exclamation-circle-fill" style={{ fontSize: 11 }} />{teamDateRangeError}
                </div>
              )}
            </div>
          </div>

          {/* All Employees list panel */}
          {isAdmin && showAllEmployees && !selectedUserId && (
            <div className="card mb-3" style={{ borderRadius: 12 }}>
              <div style={{ padding: '12px 18px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <i className="bi bi-people" style={{ color: '#3b82f6', fontSize: 14 }} />
                  <span style={{ fontWeight: 750, fontSize: 13.5 }}>All Employees ({reportableEmployees.length})</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 12, color: '#64748b' }}>Click an employee to view their attendance</span>
                  <div className="dropdown">
                    <button className="btn btn-sm btn-outline-success dropdown-toggle" style={{ fontSize: 12 }} disabled={downloadLoading} data-bs-toggle="dropdown">
                      {downloadLoading ? <span className="spinner-border spinner-border-sm me-1" /> : <i className="bi bi-download me-1" />}
                      Download
                    </button>
                    <ul className="dropdown-menu dropdown-menu-end" style={{ fontSize: 13 }}>
                      <li><button className="dropdown-item" onClick={() => handleDownload('excel')}><i className="bi bi-file-earmark-excel me-2 text-success" />Excel (.xlsx)</button></li>
                      <li><button className="dropdown-item" onClick={() => handleDownload('pdf')}><i className="bi bi-file-earmark-pdf me-2 text-danger" />PDF (.pdf)</button></li>
                    </ul>
                  </div>
                </div>
              </div>
              <div style={{ padding: '12px 18px' }}>
                <div className="row g-2">
                  {reportableEmployees.map(emp => (
                    <div key={emp.userId} className="col-6 col-md-4 col-lg-3">
                      <div
                        className="card"
                        style={{
                          cursor: 'pointer',
                          transition: 'all 0.15s',
                          border: '1px solid #e2e8f0',
                          borderRadius: 10,
                          padding: '10px 12px',
                        }}
                        onMouseEnter={e => { e.currentTarget.style.borderColor = '#3b82f6'; e.currentTarget.style.boxShadow = '0 2px 8px rgba(59,130,246,0.15)'; }}
                        onMouseLeave={e => { e.currentTarget.style.borderColor = '#e2e8f0'; e.currentTarget.style.boxShadow = 'none'; }}
                        onClick={() => { setSelectedUserId(emp.userId); setShowAllEmployees(false); }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <div style={{ width: 36, height: 36, borderRadius: '50%', background: 'linear-gradient(135deg,#3b82f6,#1e293b)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 13, fontWeight: 700, flexShrink: 0 }}>
                            {emp.name?.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase()}
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{emp.name}</div>
                            <div style={{ fontSize: 11, color: '#64748b', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{emp.department || 'No Dept'}</div>
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Data */}
          {(() => {
            const uid = isAdmin ? selectedUserId : user?._id;
            if (!uid) {
              if (showAllEmployees && isAdmin) return null;
              return (
                <div className="card"><div className="empty-state"><i className="bi bi-person" /><p>Select an employee to view attendance</p></div></div>
              );
            }

            // Build date filter query params
            let query = `?scope=team&userId=${uid}&month=${teamMonth}`;
            if (teamFromDate) query += `&fromDate=${teamFromDate}`;
            if (teamToDate) query += `&toDate=${teamToDate}`;

            return (
              <>
                {isAdmin && selectedUserId && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
                    <button
                      className="btn btn-link btn-sm p-0"
                      style={{ fontSize: 13, textDecoration: 'none' }}
                      onClick={() => { setSelectedUserId(''); setShowAllEmployees(true); }}
                    >
                      <i className="bi bi-arrow-left me-1" />Back to All Employees
                    </button>
                    <div className="dropdown">
                      <button className="btn btn-sm btn-outline-success dropdown-toggle" style={{ fontSize: 12 }} disabled={downloadLoading} data-bs-toggle="dropdown">
                        {downloadLoading ? <span className="spinner-border spinner-border-sm me-1" /> : <i className="bi bi-download me-1" />}
                        Download
                      </button>
                      <ul className="dropdown-menu" style={{ fontSize: 13 }}>
                        <li><button className="dropdown-item" onClick={() => handleDownload('excel')}><i className="bi bi-file-earmark-excel me-2 text-success" />Excel (.xlsx)</button></li>
                        <li><button className="dropdown-item" onClick={() => handleDownload('pdf')}><i className="bi bi-file-earmark-pdf me-2 text-danger" />PDF (.pdf)</button></li>
                      </ul>
                    </div>
                  </div>
                )}
                {!isAdmin && (
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
                    <div className="dropdown">
                      <button className="btn btn-sm btn-outline-success dropdown-toggle" style={{ fontSize: 12 }} disabled={downloadLoading} data-bs-toggle="dropdown">
                        {downloadLoading ? <span className="spinner-border spinner-border-sm me-1" /> : <i className="bi bi-download me-1" />}
                        Download
                      </button>
                      <ul className="dropdown-menu dropdown-menu-end" style={{ fontSize: 13 }}>
                        <li><button className="dropdown-item" onClick={() => handleDownload('excel')}><i className="bi bi-file-earmark-excel me-2 text-success" />Excel (.xlsx)</button></li>
                        <li><button className="dropdown-item" onClick={() => handleDownload('pdf')}><i className="bi bi-file-earmark-pdf me-2 text-danger" />PDF (.pdf)</button></li>
                      </ul>
                    </div>
                  </div>
                )}
                <TeamAttendanceView
                  query={query}
                  uid={uid}
                  month={teamMonth}
                  formatDate={formatDate}
                  formatMins={formatMins}
                  STATUS_STYLE={STATUS_STYLE}
                  DAYS={DAYS}
                  isAdmin={isAdmin}
                  handleOverrideAction={handleOverrideAction}
                />
              </>
            );
          })()}
        </div>
      )}

      {/* REGULARIZE TAB */}
      {tab === 'regularize' && (
        <>
          {canReview ? (
            <div style={{ display: 'flex', gap: 12, marginBottom: 16 }}>
              {!isSuperAdmin && (
                <div onClick={() => { setRegScope('my'); loadRegRequests('my'); }} style={{
                  flex: 1, padding: '12px 16px', borderRadius: 10, cursor: 'pointer', transition: 'all 0.15s',
                  background: regScope === 'my' ? '#f0f4ff' : '#f8fafc',
                  border: regScope === 'my' ? '1.5px solid #3b82f6' : '1.5px solid #e2e8f0',
                  boxShadow: regScope === 'my' ? '0 1px 6px rgba(59,130,246,0.1)' : 'none',
                }}>
                  <div style={{ fontSize: 12, color: regScope === 'my' ? '#3b82f6' : '#64748b', fontWeight: 600, marginBottom: 2 }}>
                    <i className="bi bi-person me-1" />My Requests
                  </div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: '#1e293b' }}>
                    {regRequests.filter(r => r.userId?._id?.toString() === user?._id?.toString()).length}
                  </div>
                </div>
              )}
              <div onClick={() => { setRegScope('approvals'); loadRegRequests('approvals'); }} style={{
                flex: 1, padding: '12px 16px', borderRadius: 10, cursor: 'pointer', transition: 'all 0.15s',
                background: regScope === 'approvals' ? '#fffbeb' : '#f8fafc',
                border: regScope === 'approvals' ? '1.5px solid #d97706' : '1.5px solid #e2e8f0',
                boxShadow: regScope === 'approvals' ? '0 1px 6px rgba(217,119,6,0.1)' : 'none',
              }}>
                <div style={{ fontSize: 12, color: regScope === 'approvals' ? '#d97706' : '#64748b', fontWeight: 600, marginBottom: 2 }}>
                  <i className="bi bi-inbox me-1" />Pending Approvals
                </div>
                <div style={{ fontSize: 20, fontWeight: 800, color: '#1e293b' }}>
                  {regRequests.filter(r => r.status === 'pending').length}
                </div>
              </div>
            </div>
          ) : (
            <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 16 }}>My Regularization Requests</div>
          )}
          <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
            {user?.role !== 'super_admin' && (
              <button className="btn btn-primary btn-sm" onClick={async () => { setRegForm({ ...EMPTY_REG_FORM, date: today }); setHasApprovedPerm(false); setShowRegModal(true); await fetchRegPermission(today); }}>
                <i className="bi bi-plus-lg me-1" />New Request
              </button>
            )}
            <Link href="/attendance/regularization-history" className="btn btn-outline-secondary btn-sm">
              <i className="bi bi-clock-history me-1" />History
            </Link>
          </div>
          {regLoading ? (
            <div className="card"><div style={{ textAlign: 'center', padding: 40 }}><div className="spinner-border text-primary" role="status" aria-label="Loading regularization requests" /><div style={{ fontSize: 12, color: '#64748b', marginTop: 8 }}>Loading requests…</div></div></div>
          ) : regRequests.length === 0 ? (
            <div className="card"><div className="empty-state"><i className="bi bi-clock-history" /><p>No regularization requests</p></div></div>
          ) : (
            <>
              <div className="card d-none d-md-block">
                <div className="table-responsive">
                  <table className="table mb-0">
                    <thead>
                      <tr>
                        {canReview && <th>Employee</th>}
                        <th>Date</th><th>Shift</th><th>Req. In</th><th>Req. Out</th>
                        {regBreakTypes.map(type => <th key={type}>Req. {type}</th>)}
                        <th>Permission</th><th>Reason</th><th>Status</th>
                        {canReview && regScope === 'approvals' && regRequests.some(r => canActOnReg(r)) && <th>Actions</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {regRequests.slice((regPage - 1) * pageSize, regPage * pageSize).map(r => (
                        <tr key={r._id} id={`reg-${r._id}`} style={highlightRegId && String(r._id) === String(highlightRegId) ? { outline: '2px solid #f59e0b', outlineOffset: -2, background: '#fffbeb' } : undefined}>
                          {canReview && (
                            <td>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <div style={{ width: 28, height: 28, borderRadius: '50%', background: 'linear-gradient(135deg,#3b82f6,#1e293b)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 10, fontWeight: 700 }}>{r.userId?.avatar}</div>
                                <span style={{ fontSize: 13, fontWeight: 600 }}>{r.userId?.name}</span>
                              </div>
                            </td>
                          )}
                          <td style={{ fontSize: 13 }}>{formatDate(r.date)}
                            <div style={{ marginTop: 3 }}>
                              <span className="badge" style={{ background: '#f1f5f9', color: '#475569', fontSize: 10 }} title="When this request was filed">Applied {formatDateTime(r.createdAt) || '—'}</span>
                              {String(r.date || '') < String(r.createdAt || '').slice(0, 10) && (
                                <span className="badge ms-1" style={{ background: '#fef3c7', color: '#b45309', fontSize: 10 }} title="Target date is before the filed date">Backdated</span>
                              )}
                            </div>
                          </td>
                          <td style={{ fontSize: 12 }}>{r.shift?.startTime && r.shift?.endTime ? <span style={{ fontWeight: 600 }}>{r.shift.name ? `${r.shift.name} ` : ''}{formatTime(r.shift.startTime)}–{formatTime(r.shift.endTime)}</span> : <span style={{ color: '#cbd5e1' }}>—</span>}</td>
                          <td style={{ fontSize: 13 }}>{formatTime(r.requestedIn)  || '—'}</td>
                          <td style={{ fontSize: 13 }}>{r.requestedOutNotYet ? 'Not yet' : (formatTime(r.requestedOut) || '—')}</td>
                          {regBreakTypes.map(type => (
                            <td key={type} style={{ fontSize: 13 }}>
                              {(() => {
                                const typeBreaks = (r.requestedBreaks || []).filter(b => b.type === type);
                                if (typeBreaks.length === 0) return '—';
                                return typeBreaks.map((b, i) => {
                                  if (b.notYet) return <span key={i} style={{ color: breakStyle(type).color, fontStyle: 'italic' }}>Not yet</span>;
                                  return `${formatTime(b.start) || '—'} → ${formatTime(b.end) || '—'}`;
                                }).reduce((acc, el, i) => i === 0 ? [el] : [...acc, ', ', el], []);
                              })()}
                            </td>
                          ))}
                          <td style={{ fontSize: 12 }}>{(() => {
                            const p = r.requestedPermission;
                            if (!p?.startTime || !p?.endTime) return <span style={{ color: '#cbd5e1' }}>—</span>;
                            const late = permissionOverrunMins(p.startTime, p.endTime, p.actualEndTime);
                            return (
                              <span style={{ display: 'inline-flex', flexDirection: 'column', gap: 3 }}>
                                <span style={{ fontWeight: 600 }}><i className="bi bi-box-arrow-in-right" style={{ marginRight: 4, color: '#3b82f6' }} />{formatTime(p.startTime)} – {formatTime(p.endTime)}</span>
                                <span style={{ color: '#64748b' }}>Actual end: {formatTime(p.actualEndTime) || '—'}</span>
                                {late > 0 && <span className="badge" style={{ background: '#fef3c7', color: '#b45309', fontSize: 10, fontWeight: 700, width: 'fit-content' }}>+{late} min over</span>}
                                {r.kind === 'permission' && <span className="badge" style={{ background: '#f1f5f9', color: '#64748b', fontSize: 10, fontWeight: 700, width: 'fit-content' }}>Standalone permission</span>}
                                {Number(r.shiftExcessMins) > 0 && <span className="badge" style={{ background: '#ffedd5', color: '#c2410c', fontSize: 10, fontWeight: 700, width: 'fit-content' }}>Beyond shift +{r.shiftExcessMins}m</span>}
                              </span>
                            );
                          })()}</td>
                          <td style={{ fontSize: 12, color: '#64748b', maxWidth: 160 }}>{r.reason}</td>
                          <td>
                            <span className="badge" style={{ background: STATUS_STYLE[r.status]?.bg, color: STATUS_STYLE[r.status]?.color, fontWeight: 600, fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                              <i className={`bi ${r.status === 'pending' ? 'bi-clock' : r.status === 'approved' ? 'bi-check-circle-fill' : 'bi-x-circle-fill'}`} />
                              {r.status}
                            </span>
                          </td>
                          {canActOnReg(r) && (
                            <td>
                              {r.status === 'pending' && (
                                <div style={{ display: 'flex', gap: 4 }}>
                                  <button className="btn btn-sm btn-success" style={{ fontSize: 11, padding: '3px 8px' }} onClick={() => reviewRegularization(r, 'approved')}>Approve</button>
                                  <button className="btn btn-sm btn-danger"  style={{ fontSize: 11, padding: '3px 8px' }} onClick={() => reviewRegularization(r, 'rejected')}>Reject</button>
                                </div>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              <div className="d-md-none" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {regRequests.slice((regPage - 1) * pageSize, regPage * pageSize).map(r => (
                  <div key={r._id} id={`reg-${r._id}`} className="card p-3" style={highlightRegId && String(r._id) === String(highlightRegId) ? { outline: '2px solid #f59e0b', background: '#fffbeb' } : undefined}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10 }}>
                      <div>
                        {canReview && <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 2 }}>{r.userId?.name}</div>}
                        <div style={{ fontSize: 13, color: '#64748b' }}>{formatDate(r.date)}</div>
                        <div style={{ marginTop: 3 }}>
                          <span className="badge" style={{ background: '#f1f5f9', color: '#475569', fontSize: 10 }} title="When this request was filed">Applied {formatDateTime(r.createdAt) || '—'}</span>
                          {String(r.date || '') < String(r.createdAt || '').slice(0, 10) && (
                            <span className="badge ms-1" style={{ background: '#fef3c7', color: '#b45309', fontSize: 10 }} title="Target date is before the filed date">Backdated</span>
                          )}
                        </div>
                      </div>
                      <span className="badge" style={{ background: STATUS_STYLE[r.status]?.bg, color: STATUS_STYLE[r.status]?.color, fontWeight: 600, fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <i className={`bi ${r.status === 'pending' ? 'bi-clock' : r.status === 'approved' ? 'bi-check-circle-fill' : 'bi-x-circle-fill'}`} />
                        {r.status}
                      </span>
                    </div>
                    <div className="row g-2 mb-2">
                      <div className="col-6"><div style={{ fontSize: 10, color: '#94a3b8', marginBottom: 2 }}>Req. In</div><div style={{ fontSize: 13, fontWeight: 600 }}>{formatTime(r.requestedIn) || '—'}</div></div>
                      <div className="col-6"><div style={{ fontSize: 10, color: '#94a3b8', marginBottom: 2 }}>Req. Out</div><div style={{ fontSize: 13, fontWeight: 600 }}>{r.requestedOutNotYet ? 'Not yet' : (formatTime(r.requestedOut) || '—')}</div></div>
                      {regBreakTypes.map(type => (
                        <div className="col-6" key={type}><div style={{ fontSize: 10, color: '#94a3b8', marginBottom: 2 }}>Req. {type}</div><div style={{ fontSize: 13, fontWeight: 600 }}>{(() => { const tb = (r.requestedBreaks || []).filter(b => b.type === type); if (tb.length === 0) return '—'; return tb.map(b => b.notYet ? <span key={b.idx ?? 0} style={{ color: breakStyle(type).color, fontStyle: 'italic' }}>Not yet</span> : `${formatTime(b.start) || '—'} → ${formatTime(b.end) || '—'}`).reduce((acc, el, i) => i === 0 ? [el] : [...acc, ', ', el], []); })()}</div></div>
                      ))}
                    </div>
                    {r.requestedPermission?.startTime && r.requestedPermission?.endTime && (() => {
                      const p = r.requestedPermission;
                      const late = permissionOverrunMins(p.startTime, p.endTime, p.actualEndTime);
                      return (
                        <div style={{ fontSize: 12, background: '#eff6ff', border: '1px solid #dbeafe', borderRadius: 8, padding: '6px 8px', marginBottom: 8 }}>
                          <div style={{ fontWeight: 600 }}><i className="bi bi-box-arrow-in-right" style={{ marginRight: 4, color: '#3b82f6' }} />Permission {formatTime(p.startTime)} – {formatTime(p.endTime)}</div>
                          <div style={{ color: '#64748b' }}>Actual end: {formatTime(p.actualEndTime) || '—'}</div>
                          {r.shift?.startTime && r.shift?.endTime && <div style={{ color: '#64748b' }}>Shift: {r.shift.name ? `${r.shift.name} ` : ''}{formatTime(r.shift.startTime)}–{formatTime(r.shift.endTime)}</div>}
                          {late > 0 && <span className="badge" style={{ background: '#fef3c7', color: '#b45309', fontSize: 10, fontWeight: 700, marginTop: 3 }}>+{late} min over</span>}
                          {r.kind === 'permission' && <span className="badge" style={{ background: '#f1f5f9', color: '#64748b', fontSize: 10, fontWeight: 700, marginTop: 3, marginLeft: 4 }}>Standalone</span>}
                          {Number(r.shiftExcessMins) > 0 && <span className="badge" style={{ background: '#ffedd5', color: '#c2410c', fontSize: 10, fontWeight: 700, marginTop: 3, marginLeft: 4 }}>Beyond shift +{r.shiftExcessMins}m</span>}
                        </div>
                      );
                    })()}
                    <div style={{ fontSize: 12, color: '#64748b', marginBottom: canActOnReg(r) ? 10 : 0 }}>{r.reason}</div>
                    {canActOnReg(r) && (
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button className="btn btn-sm btn-success flex-fill" onClick={() => reviewRegularization(r, 'approved')}>Approve</button>
                        <button className="btn btn-sm btn-danger  flex-fill" onClick={() => reviewRegularization(r, 'rejected')}>Reject</button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
              {regRequests.length > 0 && (
                <Pagination
                  currentPage={regPage}
                  totalPages={Math.ceil(regRequests.length / pageSize)}
                  onPageChange={setRegPage}
                  totalItems={regRequests.length}
                  pageSize={pageSize}
                />
              )}
            </>
          )}
          {showRegModal && (
            <div className="modal show d-block" style={{ background: 'rgba(0,0,0,0.5)' }}>
              <div className="modal-dialog modal-dialog-centered" style={{ maxWidth: 520 }}>
                <div className="modal-content" style={{ border: 'none', borderRadius: 16, boxShadow: '0 20px 60px rgba(0,0,0,0.15)', overflow: 'hidden' }}>
                  <div style={{ padding: '20px 24px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <div style={{ width: 36, height: 36, borderRadius: 10, background: 'linear-gradient(135deg,#3b82f6,#1e293b)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 16 }}>
                        <i className="bi bi-pencil-square" />
                      </div>
                      <div>
                        <h5 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>Regularization Request</h5>
                        <div style={{ fontSize: 11, color: '#94a3b8' }}>Update your attendance for a past date</div>
                      </div>
                    </div>
                    <button className="btn-close" onClick={() => setShowRegModal(false)} />
                  </div>
                  <div style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 16 }}>
                    <div style={{ background: '#f8fafc', borderRadius: 12, padding: 16, border: '1px solid #e2e8f0' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
                        <i className="bi bi-calendar" style={{ color: '#3b82f6', fontSize: 14 }} />
                        <span style={{ fontSize: 13, fontWeight: 700 }}>Date</span>
                      </div>
                      <DateInput className="form-control" value={regForm.date} max={todayStr} onChange={e => handleRegDateChange(e.target.value)} allowTyping showHint onErrorChange={setRegDateError} />
                    </div>
                    <div style={{ background: '#f8fafc', borderRadius: 12, padding: 16, border: '1px solid #e2e8f0' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
                        <i className="bi bi-clock" style={{ color: '#3b82f6', fontSize: 14 }} />
                        <span style={{ fontSize: 13, fontWeight: 700 }}>Timing</span>
                      </div>
                      {shiftConfig?.startTime && shiftConfig?.endTime && (
                        <div style={{ fontSize: 11, color: '#64748b', marginBottom: 8 }}>Shift window: {formatTime(shiftConfig.startTime)} – {formatTime(shiftConfig.endTime)} · past-date timings must sit inside it</div>
                      )}
                      <div className="row g-2">
                        <div className="col-6">
                          <label style={{ fontSize: 11, color: '#64748b', fontWeight: 600, marginBottom: 4, display: 'block' }}>Actual Clock In</label>
                          <input type="time" className="form-control" style={{ fontSize: 13 }} value={regForm.requestedIn} onChange={e => setRegForm(p => ({ ...p, requestedIn: e.target.value }))} />
                        </div>
                        <div className="col-6">
                          <label style={{ fontSize: 11, color: '#64748b', fontWeight: 600, marginBottom: 4, display: 'block' }}>Actual Clock Out</label>
                          <input type="time" className="form-control" style={{ fontSize: 13 }} value={regForm.requestedOut} onChange={e => setRegForm(p => ({ ...p, requestedOut: e.target.value }))} />
                        </div>
                      </div>
                    </div>
                    <div style={{ background: '#f8fafc', borderRadius: 12, padding: 16, border: '1px solid #e2e8f0' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
                        <i className="bi bi-box-arrow-in-right" style={{ color: '#3b82f6', fontSize: 14 }} />
                        <span style={{ fontSize: 13, fontWeight: 700 }}>Permission</span>
                        <label title={!regForm.date ? 'Select a date first' : regPermLoading ? 'Checking approved permission…' : hasApprovedPerm ? 'Approved permission found for this date' : 'No approved permission — type the window manually (needs Super Admin / Admin approval)'} style={{ marginLeft: 'auto', fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4, cursor: (!regForm.date) ? 'not-allowed' : 'pointer', color: '#64748b' }}>
                          <input type="checkbox" checked={!!regForm.requestedPermission}
                            disabled={!regForm.date || regPermLoading}
                            onChange={e => {
                              if (e.target.checked) {
                                if (hasApprovedPerm && regForm.date) fetchRegPermission(regForm.date);
                                else setRegForm(p => ({ ...p, requestedPermission: { startTime: '', endTime: '', actualEndTime: '', source: 'manual' } }));
                              } else {
                                setRegForm(p => ({ ...p, requestedPermission: null }));
                              }
                            }} />
                          Include permission
                        </label>
                      </div>
                      {regForm.requestedPermission && (() => {
                        const perm = regForm.requestedPermission;
                        const toM = (t) => { if (!t) return null; const [h, m] = t.split(':').map(Number); return Number.isNaN(h) || Number.isNaN(m) ? null : h * 60 + m; };
                        const s = toM(perm.startTime);
                        let dur = null;
                        if (s !== null && toM(perm.endTime) !== null) {
                          dur = toM(perm.endTime) - s;
                          if (dur < 0) dur += 1440;
                        }
                        const overrun = permissionOverrunMins(perm.startTime, perm.endTime, perm.actualEndTime);
                        const fetched = perm.source === 'fetched';
                        const upd = (field, value) => {
                          // The approved window is authoritative — start/end stay locked.
                          if (fetched && (field === 'startTime' || field === 'endTime')) return;
                          setRegForm(p => ({
                            ...p,
                            requestedPermission: { ...p.requestedPermission, [field]: value },
                          }));
                        };
                        return (
                          <>
                            <div style={{ fontSize: 11, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 5, color: fetched ? '#059669' : '#b45309' }}>
                              <i className={`bi ${fetched ? 'bi-check-circle-fill' : 'bi-pencil-square'}`} />
                              {fetched
                                ? 'Approved permission found for this date — start/end locked.'
                                : 'Manual entry — type the window. Needs Super Admin / Admin approval.'}
                            </div>
                            <div className="row g-2">
                              <div className="col-4">
                                <label style={{ fontSize: 11, color: '#64748b', fontWeight: 600, marginBottom: 4, display: 'block' }}>Permission Start</label>
                                <input type="time" className="form-control" style={{ fontSize: 13, ...(fetched ? { background: '#f1f5f9', cursor: 'not-allowed' } : {}) }} value={perm.startTime || ''} disabled={fetched} onChange={ev => upd('startTime', ev.target.value)} />
                              </div>
                              <div className="col-4">
                                <label style={{ fontSize: 11, color: '#64748b', fontWeight: 600, marginBottom: 4, display: 'block' }}>Permission End</label>
                                <input type="time" className="form-control" style={{ fontSize: 13, ...(fetched ? { background: '#f1f5f9', cursor: 'not-allowed' } : {}) }} value={perm.endTime || ''} disabled={fetched} onChange={ev => upd('endTime', ev.target.value)} />
                              </div>
                              <div className="col-4">
                                <label style={{ fontSize: 11, color: '#64748b', fontWeight: 600, marginBottom: 4, display: 'block' }}>Permission Actual End <span style={{ color: '#ef4444' }}>*</span></label>
                                <input type="time" className="form-control" style={{ fontSize: 13 }} value={perm.actualEndTime || ''} onChange={ev => upd('actualEndTime', ev.target.value)} />
                              </div>
                            </div>
                            <div style={{ marginTop: 8, fontSize: 11, color: '#64748b', display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                              <span>Duration: {dur !== null ? `${dur} min` : '—'} / 120 min allowance</span>
                            </div>
                            {overrun > 0 && (
                              <div style={{ marginTop: 6, fontSize: 11, color: '#b45309', display: 'flex', alignItems: 'center', gap: 5 }}>
                                <i className="bi bi-exclamation-triangle-fill" />
                                Ended {overrun} min after the scheduled permission end — shown to the reviewer.
                              </div>
                            )}
                          </>
                        );
                      })()}
                    </div>
                    {breakInstances.map(bi => {
                      const entryIndex = regForm.requestedBreaks.findIndex(rb => rb.ruleIdx === bi.ruleIdx && rb.idx === bi.index);
                      const entry = entryIndex !== -1 ? regForm.requestedBreaks[entryIndex] : null;

                      const updateBreak = (field, value) => {
                        setRegForm(prev => {
                          const breaks = [...(prev.requestedBreaks || [])];
                          const idx = breaks.findIndex(rb => rb.ruleIdx === bi.ruleIdx && rb.idx === bi.index);
                          const updated = { ...(breaks[idx] || { type: bi.type, name: bi.name, ruleIdx: bi.ruleIdx, idx: bi.index }), [field]: value };
                          if (idx !== -1) breaks[idx] = updated;
                          else breaks.push(updated);
                          return { ...prev, requestedBreaks: breaks };
                        });
                      };

                      const getVal = (field) => {
                        if (entry) return entry[field] || '';
                        return '';
                      };

                      const notYet = getVal('notYet') === true;

                      return (
                        <div key={bi.key} style={{ background: bi.bgColor, borderRadius: 12, padding: 16, border: `1px solid ${bi.borderColor}` }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
                            <i className={`bi ${bi.icon}`} style={{ color: bi.color, fontSize: 14 }} />
                            <span style={{ fontSize: 13, fontWeight: 700 }}>{bi.label}{breakInstances.filter(b => b.ruleIdx === bi.ruleIdx).length > 1 ? ` #${bi.index + 1}` : ''}</span>
                          </div>
                          <div className="row g-2">
                            <div className="col-6">
                              <label style={{ fontSize: 11, color: '#64748b', fontWeight: 600, marginBottom: 4, display: 'block' }}>Start</label>
                              <input type="time" className="form-control" style={{ fontSize: 13 }}
                                value={getVal('start')}
                                onChange={e => updateBreak('start', e.target.value)}
                                disabled={notYet} />
                            </div>
                            <div className="col-6">
                              <label style={{ fontSize: 11, color: '#64748b', fontWeight: 600, marginBottom: 4, display: 'block' }}>End</label>
                              <input type="time" className="form-control" style={{ fontSize: 13 }}
                                value={getVal('end')}
                                onChange={e => updateBreak('end', e.target.value)}
                                disabled={notYet} />
                              {regForm.date === today && (
                                <label style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', color: '#64748b', marginTop: 6 }}>
                                  <input type="checkbox" checked={notYet}
                                    onChange={e => {
                                      const checked = e.target.checked;
                                      setRegForm(prev => {
                                        const breaks = [...(prev.requestedBreaks || [])];
                                        const idx = breaks.findIndex(rb => rb.ruleIdx === bi.ruleIdx && rb.idx === bi.index);
                                        const updated = { type: bi.type, name: bi.name, ruleIdx: bi.ruleIdx, idx: bi.index, start: checked ? '' : (breaks[idx]?.start || ''), end: checked ? '' : (breaks[idx]?.end || ''), notYet: checked };
                                        if (idx !== -1) breaks[idx] = updated;
                                        else breaks.push(updated);
                                        return { ...prev, requestedBreaks: breaks };
                                      });
                                    }} />
                                  Not yet
                                </label>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                    <div style={{ background: '#f8fafc', borderRadius: 12, padding: 16, border: '1px solid #e2e8f0' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
                        <i className="bi bi-chat-dots" style={{ color: '#3b82f6', fontSize: 14 }} />
                        <span style={{ fontSize: 13, fontWeight: 700 }}>Reason</span>
                        <span style={{ color: '#ef4444', fontSize: 11 }}>*</span>
                        <span style={{ marginLeft: 'auto', fontSize: 10, color: '#94a3b8' }}>{regForm.reason.length}/1000</span>
                      </div>
                      <textarea className="form-control hide-scrollbar" rows={3} style={{ fontSize: 13 }} value={regForm.reason} onChange={e => setRegForm(p => ({ ...p, reason: e.target.value }))} placeholder="Explain why you need to regularize..." />
                    </div>
                  </div>
                  <div style={{ padding: '16px 24px', borderTop: '1px solid #f1f5f9', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button className="btn btn-sm" onClick={() => { setShowRegModal(false); setRegDateError(''); }}
                      style={{ padding: '8px 20px', fontSize: 13, fontWeight: 600, border: '1px solid #e2e8f0', borderRadius: 10, background: '#fff', color: '#64748b' }}>
                      Cancel
                    </button>
                    <button className="btn btn-sm" onClick={submitRegularization} disabled={regSaving || Boolean(regDateError)}
                      style={{ padding: '8px 20px', fontSize: 13, fontWeight: 600, borderRadius: 10, background: 'linear-gradient(135deg,#3b82f6,#1e293b)', color: '#fff', border: 'none', opacity: regSaving ? 0.7 : 1 }}>
                      {regSaving ? <><span className="spinner-border spinner-border-sm me-2" />Submitting...</> : 'Submit Request'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </>
      )}



      {/* VIEW DAILY PROGRESS TAB */}
      {tab === 'progress' && isAdmin && (
        <div className="row g-3">
          {/* Left Panel: Employee list */}
          <div className="col-md-4 col-lg-3">
            <div className="card p-3">
              <h6 style={{ fontWeight: 700, marginBottom: 12 }}>Employees</h6>
              <div className="input-group mb-3">
                <span className="input-group-text bg-transparent border-end-0">
                  <i className="bi bi-search text-muted" style={{ fontSize: 13 }} />
                </span>
                <input
                  type="text"
                  className="form-control border-start-0"
                  placeholder="Search name..."
                  value={progressSearch}
                  onChange={e => setProgressSearch(e.target.value)}
                  style={{ fontSize: 13 }}
                />
              </div>
              <div style={{ maxHeight: 500, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                {(() => {
                  const filteredEmps = employees.filter(e => {
                    // Search filter
                    if (progressSearch && !e.name.toLowerCase().includes(progressSearch.toLowerCase())) return false;
                    // RBAC filters
                    if (['super_admin', 'admin_full'].includes(user?.role)) return true;
                    if (user?.role === 'team_lead') return true;
                    if (user?.role === 'team_admin') return e.role !== 'team_lead';
                    return false;
                  });
                  const paginated = filteredEmps.slice((progressEmpPage - 1) * pageSize, progressEmpPage * pageSize);
                  return (
                    <>
                      {paginated.map(e => {
                        const todayRec = teamToday.find(r => r.userId?._id === e.userId);
                        const isClockedIn = !!todayRec?.clockIn;
                        const isClockedOut = !!todayRec?.clockOut;
                        const isSelected = selectedProgressUserId === e.userId;

                        return (
                          <div
                            key={e._id}
                            onClick={() => setSelectedProgressUserId(e.userId)}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 10,
                              padding: '10px 12px',
                              borderRadius: 10,
                              cursor: 'pointer',
                              background: isSelected ? '#3b82f615' : 'transparent',
                              border: isSelected ? '1px solid #3b82f650' : '1px solid transparent',
                              transition: 'all 0.15s',
                              marginBottom: 4
                            }}>
                            <div style={{ width: 32, height: 32, borderRadius: '50%', background: 'linear-gradient(135deg,#3b82f6,#1e293b)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 11, fontWeight: 700, flexShrink: 0 }}>
                              {e.avatar || e.name.slice(0, 2).toUpperCase()}
                            </div>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ fontWeight: 700, fontSize: 13, color: '#1e293b', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>{e.name}</div>
                              <div style={{ fontSize: 10, color: '#64748b' }}>{e.designation || e.role}</div>
                            </div>
                            {/* Attendance status indicator dot */}
                            <div style={{
                              width: 8,
                              height: 8,
                              borderRadius: '50%',
                              background: isClockedOut ? '#ef4444' : isClockedIn ? '#10b981' : '#cbd5e1'
                            }} title={isClockedOut ? 'Clocked Out' : isClockedIn ? 'Clocked In' : 'Not Clocked In'} />
                          </div>
                        );
                      })}
                      {filteredEmps.length > 0 && (
                        <div style={{ marginTop: 8 }}>
                          <Pagination
                            currentPage={progressEmpPage}
                            totalPages={Math.ceil(filteredEmps.length / pageSize)}
                            onPageChange={setProgressEmpPage}
                            totalItems={filteredEmps.length}
                            pageSize={pageSize}
                          />
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>
          </div>

          {/* Right Panel: Employee work progress sheet */}
          <div className="col-md-8 col-lg-9">
            {selectedProgressUserId ? (
              progressLoading ? (
                <div className="card p-5 text-center"><div className="spinner-border text-primary" /></div>
              ) : progressRecord ? (
                <div className="card">
                  <div style={{ padding: '16px 20px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <div style={{ width: 36, height: 36, borderRadius: '50%', background: 'linear-gradient(135deg,#3b82f6,#1e293b)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 12, fontWeight: 700 }}>
                        {progressRecord.userId?.avatar || progressRecord.userId?.name.slice(0, 2).toUpperCase()}
                      </div>
                      <div>
                        <span style={{ fontWeight: 750, fontSize: 14.5 }}>{progressRecord.userId?.name}&apos;s Progress Sheet</span>
                        <div style={{ fontSize: 11, color: '#64748b' }}>{formatDate(today)}</div>
                      </div>
                    </div>

                    <span className="badge ms-2" style={{
                      background: progressRecord.clockOut ? '#fee2e2' : progressRecord.clockIn ? '#dcfce7' : '#f1f5f9',
                      color: progressRecord.clockOut ? '#dc2626' : progressRecord.clockIn ? '#16a34a' : '#64748b',
                      fontSize: '11px',
                      fontWeight: 700
                    }}>
                      {progressRecord.clockOut ? 'Clocked Out' : progressRecord.clockIn ? 'Clocked In' : 'Not Clocked In'}
                    </span>

                    <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                      {progressRecord.clockOut && (
                        <button className="btn btn-sm btn-outline-success" style={{ fontSize: 12 }} onClick={() => {
                          // Download Excel/CSV for this selected employee
                          const exportRows = [...(progressRecord.workProgress || [])];
                          if (progressRecord.clockIn) {
                            exportRows.unshift({
                              type: 'clock_in',
                              taskDetails: 'Clocked In',
                              startTime: progressRecord.clockIn,
                              endTime: progressRecord.clockIn,
                              status: 'completed',
                              remarks: '',
                              feedback: ''
                            });
                          }
                          if (progressRecord.clockOut) {
                            exportRows.push({
                              type: 'clock_out',
                              taskDetails: 'Clocked Out',
                              startTime: progressRecord.clockOut,
                              endTime: progressRecord.clockOut,
                              status: 'completed',
                              remarks: '',
                              feedback: ''
                            });
                          }

                          const headers = ['S.No', 'Type', 'Task Details', 'Start Time', 'End Time', 'Duration', 'Status', 'Remarks', 'Feedback'];
                          const csvRows = [headers.join(',')];

                          exportRows.forEach((row, idx) => {
                            const values = [
                              idx + 1,
                              row.type || 'task',
                              `"${(row.taskDetails || '').replace(/"/g, '""')}"`,
                              row.startTime || '',
                              row.endTime || '',
                              computeWorkRowDuration(row) ?? '',
                              (row.carriedForward ? 'pending' : row.status) || '',
                              `"${(row.remarks || '').replace(/"/g, '""')}"`,
                              `"${([completionMetaText(row), row.feedback].filter(Boolean).join(' ')).replace(/"/g, '""')}"`
                            ];
                            csvRows.push(values.join(','));
                          });

                          const csvContent = '\uFEFF' + csvRows.join('\n');
                          const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
                          const url = URL.createObjectURL(blob);
                          const link = document.createElement('a');
                          link.setAttribute('href', url);
                          link.setAttribute('download', `work_progress_${progressRecord.userId?.name}_${today}.csv`);
                          link.style.visibility = 'hidden';
                          document.body.appendChild(link);
                          link.click();
                          document.body.removeChild(link);
                        }}>
                          <i className="bi bi-file-earmark-excel me-1" />Download Progress (Excel)
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Work Progress Table */}
                  <div className="table-responsive">
                    <table className="table mb-0">
                      <thead>
                        <tr>
                          <th style={{ width: 56 }}>S.no</th>
                          <th style={{ minWidth: 220 }}>Task Details</th>
                          <th style={{ width: 110 }}>Start Time</th>
                          <th style={{ width: 110 }}>End Time</th>
                          <th style={{ width: 90 }}>Duration</th>
                          <th style={{ minWidth: 160 }}>Status</th>
                          <th style={{ minWidth: 190 }}>Remarks</th>
                  <th style={{ minWidth: 190 }}>Feedback</th>
                  <th style={{ width: 80 }}>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(() => {
                          const dbRows = progressRecord.workProgress || [];
                          const rows = [...dbRows];
                          if (progressRecord.clockIn) {
                            rows.unshift({
                              type: 'clock_in',
                              taskDetails: 'Clocked In',
                              startTime: progressRecord.clockIn,
                              endTime: progressRecord.clockIn,
                              status: 'completed',
                              remarks: '',
                              feedback: ''
                            });
                          }
                          if (progressRecord.clockOut) {
                            rows.push({
                              type: 'clock_out',
                              taskDetails: 'Clocked Out',
                              startTime: progressRecord.clockOut,
                              endTime: progressRecord.clockOut,
                              status: 'completed',
                              remarks: '',
                              feedback: ''
                            });
                          }

                          return rows.map((row, idx) => {
                            const isVirtual = row.type === 'clock_in' || row.type === 'clock_out';
                            const isBreakRow = !isVirtual && isBreakType(row.type);
                            return (
                              <tr key={idx} style={{ background: isBreakRow ? '#f8fafc' : isVirtual ? '#f1f5f9' : 'transparent' }}>
                                <td style={{ fontSize: 13, fontWeight: 700 }}>{idx + 1}</td>
                                <td>
                                  {isVirtual ? (
                                    row.type === 'clock_in' ? (
                                      <span className="badge" style={{ background: '#dcfce7', color: '#16a34a', fontSize: '11.5px', fontWeight: 700 }}>
                                        <i className="bi bi-box-arrow-in-right me-1" />Clocked In
                                      </span>
                                    ) : (
                                      <span className="badge" style={{ background: '#fee2e2', color: '#dc2626', fontSize: '11.5px', fontWeight: 700 }}>
                                        <i className="bi bi-box-arrow-right me-1" />Clocked Out
                                      </span>
                                    )
                                  ) : isBreakRow ? (
                                    <span className="badge" style={{ background: breakStyle(row.type).bg, color: breakStyle(row.type).color }}>
                                      <i className={`bi ${breakStyle(row.type).icon} me-1`} />{row.taskDetails || breakLabel(row.type)}
                                    </span>
                                  ) : (
                                    <span style={{ fontSize: 12 }}>{row.taskDetails || '—'}</span>
                                  )}
                                </td>
                                <td style={{ fontSize: 13, fontWeight: 600 }}><Time value={row.startTime} fallback="--:--" /></td>
                                <td style={{ fontSize: 13, fontWeight: 600 }}><Time value={row.endTime} fallback="--:--" /></td>
                                <td style={{ fontSize: 13, fontWeight: 600 }}>{isVirtual ? '—' : formatTaskDuration(row)}</td>
                                <td>
                                  <span className="badge" style={{ background: '#e2e8f0', color: '#475569', fontSize: 12 }}>
                                    {(row.carriedForward ? 'pending' : row.status) || 'pending'}
                                  </span>
                                </td>
                                <td style={{ fontSize: 12, color: '#475569' }}>{row.remarks || '—'}</td>
                                <td style={{ fontSize: 12, color: '#475569' }}>
                                  {renderCompletionMeta(row)}
                                  {row.feedback || (!row.completedDate ? '—' : null)}
                                </td>
                              </tr>
                            );
                          });
                        })()}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <div className="card p-5 text-center">
                  <i className="bi bi-calendar-x text-muted" style={{ fontSize: 32 }} />
                  <h6 className="mt-3" style={{ fontWeight: 700 }}>No record today</h6>
                  <p style={{ fontSize: 13, color: '#64748b' }}>This employee has not clocked in or has no attendance record for today.</p>
                </div>
              )
            ) : (
              <div className="card p-5 text-center">
                <i className="bi bi-people text-muted" style={{ fontSize: 32 }} />
                <h6 className="mt-3" style={{ fontWeight: 700 }}>Select an Employee</h6>
                <p style={{ fontSize: 13, color: '#64748b' }}>Select an employee from the left panel to view their daily progress sheet.</p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Clock Out Confirmation Modal */}
      {confirmClockOut && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 99998, background: 'rgba(15,23,42,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }} onClick={() => setConfirmClockOut(false)}>
          <div style={{ background: '#fff', borderRadius: 16, maxWidth: 420, width: '100%', padding: 24, boxShadow: '0 20px 60px rgba(0,0,0,0.2)' }} onClick={e => e.stopPropagation()}>
            <h6 style={{ margin: 0, fontSize: 16, fontWeight: 700, marginBottom: 8 }}>Confirm Clock Out</h6>
            <p style={{ fontSize: 13, color: '#64748b', marginBottom: 16 }}>You are currently clocked in. Are you sure you want to clock out?</p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button className="btn btn-secondary" onClick={() => setConfirmClockOut(false)}>Cancel</button>
              <button className="btn btn-danger" onClick={() => { setConfirmClockOut(false); handleClock('out'); }}>Clock Out</button>
            </div>
          </div>
        </div>
      )}

      {/* Early Clock Reason Modal */}
      {showEarlyClockModal && (
        <div className="modal-overlay" onClick={() => setShowEarlyClockModal(false)}>
          <div className="modal-content" style={{ maxWidth: 420 }} onClick={e => e.stopPropagation()}>
            <h6>Early Clock-In Reason</h6>
            <p style={{ fontSize: 13, color: '#64748b' }}>You are clocking in more than 2 hours before your shift. Please provide a reason.</p>
            <textarea className="form-control hide-scrollbar" rows={3} placeholder="Reason (min 10 characters)..."
              value={earlyClockReason} onChange={e => setEarlyClockReason(e.target.value)} style={{ fontSize: 13 }} />
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
              <button className="btn btn-sm btn-secondary" onClick={() => setShowEarlyClockModal(false)}>Cancel</button>
              <button className="btn btn-sm btn-primary" onClick={submitEarlyClock} disabled={earlyClockReason.trim().length < 10}>Submit</button>
            </div>
          </div>
        </div>
      )}

        </>
      )}

    </AppShell>
  );
}

// ── Team Attendance View (used inside the Team tab) ──────────────────────
function TeamAttendanceView({ query, uid, month, formatDate, formatMins, STATUS_STYLE, DAYS, isAdmin, handleOverrideAction }) {
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [recordsPage, setRecordsPage] = useState(1);
  const pageSize = 10;

  const handleAbsenceReasonChange = async (recordId, reason) => {
    try {
      // Virtual "not-arrived" rows are display-only — there is no DB
      // record to update yet, so skip the PUT instead of 404ing.
      if (!recordId || String(recordId).startsWith('notarrived_')) return;
      await api.put('/api/attendance', { recordId, absenceReason: reason });
      setRecords(prev => prev.map(r => r._id === recordId ? { ...r, absenceReason: reason } : r));
    } catch (e) {
      console.error('Failed to update absence reason:', e);
    }
  };

  useEffect(() => {
    setRecordsPage(1);
  }, [query, uid]);

  useEffect(() => {
    if (!uid) return;
    setLoading(true);
    setError(null);
    api.get('/api/attendance' + query)
      .then(r => setRecords(Array.isArray(r) ? r : []))
      .catch(e => {
        setRecords([]);
        setError(e?.message || 'Failed to load attendance records');
      })
      .finally(() => setLoading(false));
  }, [query, uid]);

  // Single shared stat set (same function the Excel/PDF export uses) so the
  // cards and the downloaded report can never disagree.
  const stats = useMemo(() => computeAttendanceStats(records), [records]);

  if (loading) {
    return <div style={{ textAlign: 'center', padding: 40 }}><div className="spinner-border text-primary" /></div>;
  }

  if (error) {
    const isAccessDenied = /access denied/i.test(error);
    return (
      <div className="card">
        <div className="empty-state">
          <i className="bi bi-shield-exclamation" />
          <p>{isAccessDenied ? "Access denied. You don't have permission to view this employee's attendance records." : error}</p>
        </div>
      </div>
    );
  }

  if (records.length === 0) {
    return <div className="card"><div className="empty-state"><i className="bi bi-calendar2" /><p>No records found for this period</p></div></div>;
  }

  return (
    <>
      {/* Stat cards — totals first, Days Worked breakdown beneath */}
      <div className="row g-3 mb-3">
        {[
          { label: 'Working Days', value: stats.workingDays, color: '#0f172a' },
          { label: 'Days Worked', value: stats.daysWorked, color: '#059669' },
          { label: 'Days Absent', value: stats.absent, color: '#ef4444' },
          { label: 'Days of Leave', value: stats.leaveDays, color: '#3b82f6', sub: stats.halfDayLeave > 0 ? `${stats.halfDayLeave} half-day` : null },
        ].map((s, i) => (
          <div key={i} className="col-6 col-md-3">
            <div className="stat-card" style={{ textAlign: 'center' }}>
              <div style={{ fontSize: 26, fontWeight: 800, color: s.color }}>{s.value}</div>
              <div style={{ fontSize: 12, color: '#64748b', marginTop: 4 }}>{s.label}</div>
              {s.sub && <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 1 }}>{s.sub}</div>}
            </div>
          </div>
        ))}
      </div>
      <div className="card mb-3" style={{ padding: '10px 16px', background: '#f0fdf4', border: '1px solid #bbf7d0' }}>
        <div style={{ fontSize: 12, color: '#065f46' }}>
          <strong>Days Worked breakdown:</strong>
          <span style={{ marginLeft: 8 }}>Present {stats.present}</span>
          <span style={{ marginLeft: 12 }}>·</span>
          <span style={{ marginLeft: 12 }}>Late {stats.late}{stats.latePastThreshold > 0 ? ` (${stats.latePastThreshold} past half-day threshold = full-day LOP, ${stats.late - stats.latePastThreshold} slight = half-day LOP)` : ` (${stats.late} slight = half-day LOP)`}</span>
          <span style={{ marginLeft: 12 }}>·</span>
          <span style={{ marginLeft: 12 }}>Short-hours {stats.shortHours}</span>
          <span style={{ marginLeft: 12 }}>·</span>
          <span style={{ marginLeft: 12 }}>Permission {stats.permission}</span>
          {stats.workedOffDays > 0 && (<><span style={{ marginLeft: 12 }}>·</span><span style={{ marginLeft: 12 }}>Off-day work {stats.workedOffDays}</span></>)}
        </div>
      </div>
      <div className="row g-3 mb-3">
        {[
          { label: 'Not Arrived', value: stats.notArrived, color: '#b45309' },
          { label: 'Holidays / Off', value: stats.offDays, color: '#64748b' },
        ].map((s, i) => (
          <div key={i} className="col-6 col-md-3">
            <div className="stat-card" style={{ textAlign: 'center' }}>
              <div style={{ fontSize: 26, fontWeight: 800, color: s.color }}>{s.value}</div>
              <div style={{ fontSize: 12, color: '#64748b', marginTop: 4 }}>{s.label}</div>
            </div>
          </div>
        ))}
        <div className="col-12">
          <div style={{ fontSize: 12, color: stats.reconciles ? '#64748b' : '#dc2626', textAlign: 'center' }}>
            <i className={`bi ${stats.reconciles ? 'bi-check-circle' : 'bi-exclamation-triangle'} me-1`} />
            {reconciliationLine(stats)}
            {!stats.reconciles && stats.other > 0 && ` — ${stats.other} unclassified row(s), investigate`}
          </div>
        </div>
      </div>

      {/* Desktop table */}
      <div className="card d-none d-md-block">
        <div className="table-responsive">
          <table className="table mb-0">
            <thead><tr><th>Date</th><th>Day</th><th>Status</th><th>Clock In</th><th>Clock Out</th><th>Hours</th><th>Absence Reason</th><th>Flag</th></tr></thead>
            <tbody>
              {records.slice((recordsPage - 1) * pageSize, recordsPage * pageSize).map(row => {
                const d = new Date(row.date + 'T00:00:00');
                // Shared display rules (same as the export): permission forces
                // Present only on a worked day; unworked half-day leave shows
                // Leave; worked half-day shows Half Day.
                const isApprovedPerm = showsAsPresentViaPermission(row);
                const isPendingPerm = !isApprovedPerm && (!!row.pendingPermission || row._permissionStatus === 'pending');
                const isNotArrivedRow = !!(row.notArrived || row.displayStatus === 'not_arrived');
                const isOffDayRow = row.status === 'holiday';
                const displayStatus = displayStatusOf(row);
                const s = STATUS_STYLE[displayStatus] || STATUS_STYLE.present;
                const offDayLabel = isOffDayRow ? (row.nonWorkingDayType === 'weekly_off' ? 'Week-off' : (row.holidayName ? `Holiday · ${row.holidayName}` : 'Holiday')) : null;
                const muted = isOffDayRow ? { color: '#94a3b8', fontStyle: 'italic' } : {};
                return (
                  <tr key={row._id} style={isOffDayRow ? { background: '#f8fafc' } : undefined}>
                    <td style={{ fontSize: 13, ...muted }}>{formatDate(row.date)}</td>
                    <td style={{ fontSize: 13, color: '#64748b', ...muted }}>{DAYS[d.getDay()]}</td>
                    <td><span className="badge" style={{ background: s.bg, color: s.color }}>{s.label}</span>{offDayLabel && <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 2 }}>{offDayLabel}</div>}</td>
                    <td style={{ fontSize: 13, ...muted }}><Time value={row.clockIn} fallback="—" /></td>
                    <td style={{ fontSize: 13, ...muted }}><Time value={row.clockOut} fallback="—" /></td>
                    <td style={{ fontSize: 13, fontWeight: isApprovedPerm ? 700 : 400, color: isApprovedPerm ? '#1d4ed8' : undefined }}>{row.hoursWorked ? `${formatMins(row.hoursWorked)}${isApprovedPerm && shiftTargetOf(row) ? ` / ${shiftTargetOf(row)}` : ''}` : '—'}</td>
                    <td style={{ fontSize: 13, maxWidth: 160 }}>
                      {isAdmin && (row.status === 'absent' || row.status === 'late') && !row._virtual && !isNotArrivedRow ? (
                        <input className="form-control form-control-sm" style={{ fontSize: 11 }}
                          defaultValue={row.absenceReason || ''} placeholder="Add reason..."
                          onBlur={e => { handleAbsenceReasonChange(row._id, e.target.value); }} />
                      ) : (
                        <span style={{ color: row.absenceReason ? '#1e293b' : '#94a3b8' }}>{row.absenceReason || '—'}</span>
                      )}
                    </td>
                    <td>
                      {row.leaveOverride?.status === 'pending' && (
                        <span className="badge bg-warning text-dark" style={{ fontSize: 11 }}>Pending Review</span>
                      )}
                      {isPendingPerm && <span className="badge ms-1" style={{ background: '#fef3c7', color: '#92400e', fontSize: 10 }}>Permission · Pending</span>}
                      {row.shortHours && !isApprovedPerm && <span className="badge ms-1" title={shortHoursTitle(row)} style={{ background: '#f3e8ff', color: '#7c3aed', fontSize: 10 }}>Short Hours</span>}
                      {isApprovedPerm && <span className="badge ms-1" style={{ background: '#eff6ff', color: '#1d4ed8', fontSize: 10 }}>Permission · Approved</span>}
                      {(row.approvedHalfDayLeave || row.status === 'half_day') && <span className="badge ms-1" style={{ background: '#dbeafe', color: '#2563eb', fontSize: 10 }}>Half-day</span>}
                      {/* Arrival past the shift's half-day threshold on an otherwise
                          normal working day. This is money-bearing: the day
                          carries a FULL-DAY LOP, so no pay is credited. */}
                      {isLatePastThreshold(row) && (
                        <span className="badge ms-1" title="Clocked in after the shift's half-day threshold. FULL-DAY LOP - no pay is credited for this day." style={{ background: '#ffedd5', color: '#ea580c', fontSize: 10 }}>Half-day (late)</span>
                      )}
                      {row.leaveOverride?.status === 'pending' && isAdmin && (
                        <div className="mt-1">
                          <button className="btn btn-sm btn-success me-1" style={{ fontSize: 11 }}
                            onClick={() => handleOverrideAction(row._id, 'approve_override')}>
                            <i className="bi bi-check-lg" />
                          </button>
                          <button className="btn btn-sm btn-danger" style={{ fontSize: 11 }}
                            onClick={() => handleOverrideAction(row._id, 'reject_override')}>
                            <i className="bi bi-x-lg" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Mobile cards */}
      <div className="d-md-none" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {records.slice((recordsPage - 1) * pageSize, recordsPage * pageSize).map(row => {
          const d = new Date(row.date + 'T00:00:00');
          const isApprovedPermM = !!((row.permission?.requestId || row.permission?.startTime) || row._permissionStatus === 'approved');
          const isPendingPermM = !isApprovedPermM && (!!row.pendingPermission || row._permissionStatus === 'pending');
          const isHalfDayLeaveM = !!(row.approvedHalfDayLeave || row.status === 'half_day');
          const displayStatusM = isApprovedPermM ? 'present' : isHalfDayLeaveM ? 'leave' : row.status;
          const s = STATUS_STYLE[displayStatusM] || STATUS_STYLE.present;
          return (
            <div key={row._id} className="card p-3">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: 14 }}>{formatDate(row.date)}</div>
                  <div style={{ fontSize: 12, color: '#64748b' }}>{DAYS[d.getDay()]}</div>
                </div>
                <span className="badge" style={{ background: s.bg, color: s.color }}>{s.label}</span>
              </div>
              {(isApprovedPermM || isPendingPermM || row.approvedHalfDayLeave || row.status === 'half_day' || isLatePastThreshold(row)) && (
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 8 }}>
                  {isApprovedPermM && <span className="badge" style={{ background: '#eff6ff', color: '#1d4ed8', fontSize: 10 }}>Permission · Approved</span>}
                  {isPendingPermM && <span className="badge" style={{ background: '#fef3c7', color: '#92400e', fontSize: 10 }}>Permission · Pending</span>}
                  {(row.approvedHalfDayLeave || row.status === 'half_day') && <span className="badge" style={{ background: '#dbeafe', color: '#2563eb', fontSize: 10 }}>Half-day</span>}
                  {isLatePastThreshold(row) && <span className="badge" style={{ background: '#ffedd5', color: '#ea580c', fontSize: 10 }}>Half-day (late)</span>}
                </div>
              )}
              <div className="row g-2">
                {[['Clock In', formatTime(row.clockIn)], ['Clock Out', formatTime(row.clockOut)], ['Hours', row.hoursWorked ? formatMins(row.hoursWorked) : null]].map(([lbl, val]) => (
                  <div key={lbl} className="col-4">
                    <div style={{ fontSize: 10, color: '#94a3b8', marginBottom: 2 }}>{lbl}</div>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{val || '—'}</div>
                  </div>
                ))}
              </div>
              {(row.status === 'absent' || row.status === 'late') && !row._virtual && !(row.notArrived || row.displayStatus === 'not_arrived') && (
                <div style={{ marginTop: 8, fontSize: 12, color: '#64748b' }}>
                  <strong>Absence Reason:</strong>{' '}
                  {isAdmin ? (
                    <input className="form-control form-control-sm d-inline-block" style={{ fontSize: 11, width: 'auto' }}
                      defaultValue={row.absenceReason || ''} placeholder="Add reason..."
                      onBlur={e => { handleAbsenceReasonChange(row._id, e.target.value); }} />
                  ) : (
                    <span style={{ color: row.absenceReason ? '#1e293b' : '#94a3b8' }}>{row.absenceReason || 'Not provided'}</span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {records.length > 0 && (
        <Pagination
          currentPage={recordsPage}
          totalPages={Math.ceil(records.length / pageSize)}
          onPageChange={setRecordsPage}
          totalItems={records.length}
          pageSize={pageSize}
        />
      )}
    </>
  );
}
