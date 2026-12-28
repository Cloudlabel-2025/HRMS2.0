const { scryptSync, randomBytes, randomUUID, timingSafeEqual, createHash } = require('node:crypto');
const { DEFAULT_SERVER, PREVIOUS_SERVERS } = require('./backend.cjs');

const clone = value => JSON.parse(JSON.stringify(value));
function normalizeServer(value) {
  const url = new URL(value);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) throw new Error('Enter an HTTPS HRMS address without a path.');
  return url.origin;
}
function parts(instant, timezone) {
  const fields = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(instant));
  const get = key => fields.find(field => field.type === key).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}
function previousDate(date) { return new Date(Date.parse(date + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10); }
function pinHash(pin, salt) { return scryptSync(pin, salt, 32); }

class DesktopService {
  constructor({ store, transport, server = DEFAULT_SERVER, clock = () => new Date(), resetSession = async () => {} }) {
    this.store = store; this.transport = transport; this.clock = clock; this.resetSession = resetSession;
    const savedServer = store.get('device', 'server', server);
    this.server = normalizeServer(PREVIOUS_SERVERS.includes(savedServer) ? server : savedServer);
    this.owner = null; this.syncing = false; this.lastError = ''; this.unlockAttempts = 0; this.unlockAfter = 0;
  }
  async request(path, method = 'GET', body) {
    if (path === '/api/auth/refresh') return this.refreshSession();
    const result = await this.transport(this.server + path, { method, body });
    if (result.status === 401 && (!path.startsWith('/api/auth/') || path === '/api/auth/me')) {
      await this.refreshSession();
      return this.check(await this.transport(this.server + path, { method, body }));
    }
    return this.check(result);
  }
  async refreshSession() {
    const owner=this.owner,server=this.server,key=String(owner)+'|'+server;
    if (this.refreshing?.key === key) return this.refreshing.promise;
    const refresh={key};
    refresh.promise=(async()=>{
      const result=await this.transport(server+'/api/auth/refresh',{method:'POST',body:{}});
      if (this.owner !== owner || this.server !== server) throw Object.assign(new Error('The account changed during session renewal.'),{status:401});
      return this.check(result);
    })().finally(()=>{if(this.refreshing===refresh)this.refreshing=null;});
    this.refreshing=refresh;return refresh.promise;
  }
  check(result) {
    if (result.status < 200 || result.status >= 300 || result.json?.success !== true) {
      const error = new Error(typeof result.json?.error === 'string' ? result.json.error : `Server returned ${result.status}. Please try again.`);
      error.status = result.status; throw error;
    }
    return result.json.data;
  }
  account() {
    if (!this.owner) throw new Error('Unlock the app first.');
    const account = this.store.get(this.owner, 'account');
    if (account?.migratedTo) { this.owner = null; throw new Error(`This account moved to ${account.migratedTo}. Sign in at that server address.`); }
    if (!account || new Date(account.validUntil) < this.clock()) { this.owner = null; throw new Error('Connect and sign in again to renew offline access.'); }
    return account;
  }
  getSnapshot() { return this.store.get(this.owner, 'snapshot', {}); }
  wall(instant = this.clock().toISOString()) { return parts(instant, this.getSnapshot().settings?.timezone || 'Asia/Kolkata'); }
  async login({ email, password, pin, server, expectedOwner, migrationOwner }) {
    if (this.owner) throw new Error('Lock the current account before signing in again.');
    const legacyPin = pin !== undefined;
    if (legacyPin && !/^\d{6,12}$/.test(pin || '')) throw new Error('Choose an app PIN of 6–12 digits for offline access.');
    if (!legacyPin && (typeof password !== 'string' || !password.length || password.length > 1024)) throw new Error('Enter your HRMS password.');
    this.server = normalizeServer(server || this.server);
    if (!expectedOwner || this.store.get('device','remoteAccount') !== expectedOwner) {
      await this.resetSession();
      this.store.put('device','remoteAccount',null);
    }
    const data = await this.request('/api/auth/login', 'POST', { email, password, clientTime: this.clock().toISOString() });
    if (!data.user?._id && !data.user?.id) throw new Error('Login did not return an employee account.');
    this.lastLogin = data;
    const userId = String(data.user._id || data.user.id);
    const owner = createHash('sha256').update(this.server + '|' + userId).digest('hex');
    if (expectedOwner && owner !== expectedOwner) throw Object.assign(new Error('The server returned a different account. Sign in again.'),{status:403});
    const previousOwner = migrationOwner || this.store.get('device', 'lastAccount');
    const previousAccount = previousOwner && this.store.get(previousOwner, 'account');
    const targetAccount = this.store.get(owner, 'account');
    if (targetAccount?.migratedTo) throw new Error(`This account moved to ${targetAccount.migratedTo}. Use that server address.`);
    const salt = randomBytes(16).toString('hex');
    this.owner = owner;
    try {
      const snapshot = data.user.portalAccess === 'alumni' ? { user: data.user, settings: {} } : await this.request('/api/desktop/snapshot');
      if (String(snapshot.user?._id) !== userId) throw new Error('The server returned another account.');
      this.store.transaction(() => {
        const approved = snapshot.previousServerOrigins || [];
        const sameUser = String(previousAccount?.user?._id || previousAccount?.user?.id) === userId
          && String(previousAccount?.user?.email || previousAccount?.email || '').trim().toLowerCase() === String(snapshot.user?.email || email).trim().toLowerCase();
        if (previousOwner && previousOwner !== owner && sameUser && approved.includes(previousAccount.server)) {
          this.store.migrateProfile(previousOwner, owner);
          this.store.put(previousOwner, 'account', { ...previousAccount, migratedTo: this.server });
        }
        this.store.put(owner, 'account', { user: { ...snapshot.user, portalAccess: data.user.portalAccess || 'hrms', visibleDepartments: data.user.visibleDepartments || [] }, server: this.server, email: data.user.email || email,
          ...(legacyPin ? {salt,pin:pinHash(pin,salt).toString('hex')} : {credential:{type:'password',salt,hash:pinHash(password,salt).toString('hex')}}),
          needsPasswordSetup:!!data.isFirstLogin, lastUsed:this.clock().toISOString(), validUntil: new Date(this.clock().getTime() + 7 * 86400000).toISOString() });
        this.store.put(owner, 'snapshot', snapshot);
        this.store.put('device', 'lastAccount', owner);
        this.store.put('device', 'server', this.server);
        this.store.put('device', 'remoteAccount', owner);
        this.store.put(owner,'unlock-guard',{attempts:0,nextAt:0});
      });
      if (this.store.pending(owner).some(row => row.kind !== 'attendance')) await this.sync({ requestsOnly: true });
      return this.state();
    } catch (e) { this.owner = null; throw e; }
  }
  savedAccounts() {
    const last = this.store.get('device','lastAccount');
    return this.store.accounts().filter(({account}) => !account.migratedTo).map(({owner,account}) => ({
      id:owner, name:account.user?.name || account.email, email:account.email || account.user?.email || '', server:account.server,
      requiresOnline:account.credential?.type !== 'password' || !!account.needsPasswordSetup || !!account.offlineBlocked || Date.parse(account.validUntil) < this.clock().getTime(),
      lastUsed:account.lastUsed || '', selected:owner === last,
    })).sort((a,b) => Number(b.selected)-Number(a.selected) || b.lastUsed.localeCompare(a.lastUsed));
  }
  passwordMatches(account,password) {
    if (typeof password !== 'string' || !password.length || password.length > 1024 || account?.credential?.type !== 'password') return false;
    return timingSafeEqual(pinHash(password,account.credential.salt),Buffer.from(account.credential.hash,'hex'));
  }
  unlockFailure(owner) {
    const guard=this.store.get(owner,'unlock-guard',{attempts:0,nextAt:0}); guard.attempts++;
    if (guard.attempts >= 5) {guard.nextAt=this.clock().getTime()+60000;guard.attempts=0;}
    this.store.put(owner,'unlock-guard',guard);
  }
  async loginSaved({ accountId, password, offline = false }) {
    if (this.owner) throw new Error('Sign out before choosing another saved account.');
    const account=typeof accountId === 'string' && this.store.get(accountId,'account');
    if (!account || account.migratedTo) throw new Error('Choose an available saved account.');
    const guard=this.store.get(accountId,'unlock-guard',{attempts:0,nextAt:0});
    if (guard.nextAt > this.clock().getTime()) throw new Error('Too many password attempts. Wait one minute.');
    if (typeof password !== 'string' || !password.length || password.length > 1024) throw new Error('Enter your HRMS password.');
    if (!offline) {
      const server=PREVIOUS_SERVERS.includes(account.server) ? DEFAULT_SERVER : account.server;
      const expectedOwner=createHash('sha256').update(server+'|'+String(account.user._id || account.user.id)).digest('hex');
      try { return await this.login({email:account.email || account.user.email,password,server,expectedOwner,migrationOwner:accountId}); }
      catch (error) {
        if (error.status && error.status !== 402 && error.status < 500) {
          if (error.status === 401) this.unlockFailure(accountId);
          if ([403,423].includes(error.status) || error.status === 401 && this.passwordMatches(account,password)) {
            account.offlineBlocked=true;this.store.put(accountId,'account',account);
          }
          throw error;
        }
      }
    }
    if (account.credential?.type !== 'password') throw new Error('Connect once and sign in with your HRMS password to upgrade this saved account. No PIN is needed.');
    if (account.needsPasswordSetup || account.offlineBlocked) throw new Error('Connect and sign in online before using this saved account.');
    if (!Number.isFinite(Date.parse(account.validUntil)) || Date.parse(account.validUntil) < this.clock().getTime()) throw new Error('Connect and sign in again to renew offline access.');
    if (!this.passwordMatches(account,password)) { this.unlockFailure(accountId); throw new Error('Incorrect HRMS password for this saved account.'); }
    // Native cookies belong to one online account. Never allow another saved
    // profile's cookies to be reused when switching users offline.
    if (this.store.get('device','remoteAccount') !== accountId) { await this.resetSession(); this.store.put('device','remoteAccount',null); }
    this.owner=accountId; this.server=normalizeServer(account.server); this.lastError='';
    account.lastUsed=this.clock().toISOString();
    this.store.transaction(()=>{
      this.store.put(accountId,'account',account);this.store.put(accountId,'unlock-guard',{attempts:0,nextAt:0});
      this.store.put('device','lastAccount',accountId);this.store.put('device','server',this.server);
    });
    this.lastLogin={user:account.user,desktopOffline:true};
    return this.state();
  }
  updatePassword(password) {
    const account=this.account(),salt=randomBytes(16).toString('hex');
    account.credential={type:'password',salt,hash:pinHash(password,salt).toString('hex')};
    delete account.pin;delete account.salt;account.needsPasswordSetup=false;account.offlineBlocked=false;
    this.store.put(this.owner,'account',account);
  }
  unlock({ pin }) {
    if (this.clock().getTime() < this.unlockAfter) throw new Error('Too many PIN attempts. Wait one minute.');
    const owner = this.store.get('device', 'lastAccount');
    const account = owner && this.store.get(owner, 'account');
    if (!account?.pin || !account?.salt || !/^\d{6,12}$/.test(pin || '') || !timingSafeEqual(pinHash(pin, account.salt), Buffer.from(account.pin, 'hex'))) {
      this.unlockAttempts++;
      if (this.unlockAttempts >= 5) { this.unlockAfter = this.clock().getTime() + 60000; this.unlockAttempts = 0; }
      throw new Error('Incorrect app PIN.');
    }
    this.owner = owner; this.account(); this.server = normalizeServer(account.server || this.store.get('device', 'server')); this.unlockAttempts = 0;
    return this.state();
  }
  lock() { this.owner = null; return this.state(); }
  state() {
    if (!this.owner) {
      const last = this.store.get('device', 'lastAccount');
      return { locked: true, server: this.server, hasAccount: !!last, accounts:this.savedAccounts(), lastError:this.lastError };
    }
    const account = this.account(); const snapshot = this.getSnapshot();
    const days = this.store.list(this.owner, 'day:').map(row => row.value);
    return { locked: false, user: account.user, snapshot, days,
      lastSyncAttempt: this.store.get(this.owner,'lastSyncAttempt'),
      recoveryCopies: this.store.list(this.owner, 'recovery:').map(row => row.value),
      pending: this.store.pending(this.owner).map(row => ({ id: row.id, kind: row.kind, status: row.status, error: row.error, created: row.created, payload: row.operation.payload })),
      syncing: this.syncing, lastError: this.lastError, lastSync: this.store.get(this.owner, 'lastSync'), server: this.server, offlineUntil: account.validUntil };
  }
  saveDay(day) {
    const snapshot=this.getSnapshot();
    if(!day.scheduleSnapshot && snapshot.schedules?.[day.date])day.scheduleSnapshot=clone(snapshot.schedules[day.date]);
    day.timezone ??= snapshot.settings?.timezone || 'Asia/Kolkata';
    day.revision = (day.revision || 0) + 1; day.dirty = true; this.store.put(this.owner, 'day:' + day.date, day);
  }
  activeDay() { return this.store.list(this.owner, 'day:').map(row => row.value).find(day => day.clockInAt && !day.clockOutAt); }
  async refreshBeforeClockIn() {
    const account = this.account();
    try {
      const snapshot = await this.request('/api/desktop/snapshot');
      if (String(snapshot.user?._id) !== String(account.user._id || account.user.id)) throw Object.assign(new Error('Sign in to the same employee before clocking in.'), {status:403});
      this.store.put(this.owner,'snapshot',snapshot);
    } catch (error) {
      // Offline attendance remains available, but authoritative access denials
      // must never be treated as a network outage.
      if (error.status && error.status !== 402 && error.status < 500) throw error;
    }
  }
  async resolveConflict({ operationId, serverVersion, localRevision } = {}) {
    const account = this.account(), owner = this.owner;
    const pending = this.store.pending(owner).find(row => row.id === operationId && row.kind === 'attendance' && row.status === 'blocked');
    if (!pending) throw new Error('Choose a blocked attendance upload.');
    const date = pending.meta.date, day = this.store.get(owner,'day:'+date);
    if (!day || day.revision !== localRevision) throw new Error('Local work changed. Refresh the sync window and review it again.');
    const snapshot = await this.request('/api/desktop/snapshot');
    if (this.owner !== owner || String(snapshot.user?._id) !== String(account.user._id || account.user.id)) throw new Error('Sign in to the same employee before resolving this conflict.');
    const server = snapshot.attendance?.find(row => row.date === date);
    if (!server?.clockIn || !server.updatedAt) throw new Error('No clocked-in server record is available. Ask an administrator to review this day.');
    if (new Date(server.updatedAt).toISOString() !== serverVersion) {
      this.store.put(owner,'snapshot',snapshot);
      throw new Error('The server record changed. Refresh the sync window and compare the times again.');
    }
    // Another edit may finish while the network request is in progress.
    if (this.store.get(owner,'day:'+date)?.revision !== localRevision) throw new Error('Local work changed. Review it again before resolving.');
    const id = randomUUID();
    this.store.transaction(() => {
      const uploads = this.store.pending(owner).filter(row => row.kind === 'attendance' && row.meta.date === date);
      this.store.put(owner,'recovery:'+id,{id,date,savedAt:this.clock().toISOString(),reason:'Employee chose the server attendance record',localDay:clone(day),uploads:clone(uploads),serverRecord:clone(server)});
      for (const row of uploads) this.store.finish(owner,row.id,{resolution:'server_record_adopted',recoveryId:id});
      this.store.removePrefix(owner,'day:'+date);
      this.store.put(owner,'snapshot',snapshot);
    });
    this.lastError='';return this.state();
  }
  async recoverCoveredAttendance() {
    const owner=this.owner,account=this.account();
    const candidates=this.store.pending(owner).filter(row=>row.kind==='attendance' && row.status==='blocked' && /Invalid device clock times|attendance changed|clock.in differs|clock.out differs|already closed|Another attendance day is open/i.test(row.error));
    if(!candidates.length)return [];
    const revisions=new Map(candidates.map(row=>[row.meta.date,this.store.get(owner,'day:'+row.meta.date)?.revision]));
    const snapshot=await this.request('/api/desktop/snapshot');
    if(this.owner!==owner || String(snapshot.user?._id)!==String(account.user._id || account.user.id))throw new Error('Sign in to the same employee before recovering attendance.');
    const recovered=[];
    for(const date of new Set(candidates.map(row=>row.meta.date))) {
      const day=this.store.get(owner,'day:'+date),server=snapshot.attendance?.find(row=>row.date===date);
      if(!day || day.revision!==revisions.get(date) || !server?.clockIn || !server.clockOut || !Number.isFinite(Date.parse(server.updatedAt)))continue;
      const validTime=value=>/^([01]\d|2[0-3]):[0-5]\d$/.test(value);
      if(!validTime(server.clockIn) || !validTime(server.clockOut))continue;
      if(!Number.isFinite(Date.parse(day.clockInAt)) || this.wall(day.clockInAt).time!==server.clockIn)continue;
      if(day.clockOutAt) {
        const duration=Date.parse(day.clockOutAt)-Date.parse(day.clockInAt);
        if(!Number.isFinite(duration))continue;
        // Different valid manual clock-outs need review. An automatic deadline
        // or impossible legacy session may yield to an existing closed record.
        if(this.wall(day.clockOutAt).time!==server.clockOut && !day.autoLoggedOut && duration>=0 && duration<=36*3600000)continue;
      }
      if((day.note || '')!==(server.note || '') || day.permissionEnd)continue;
      // Every local task must already exist online. Automatic closure may have
      // changed statuses, but an explicit post-clock-out correction must match
      // too: recovery cannot silently turn a newly completed task back pending.
      const key=row=>JSON.stringify([row.type || 'task',row.taskDetails || '',row.startTime,row.remarks || '',
        ...(day.closedWorksheetEdit?[row.status,!!row.carriedForward,row.endTime || null,row.completedAt || null,row.completedDate || null,row.tries ?? null]:[])]);
      const available=(server.workProgress || []).filter(row=>row.type==='task').map(key);
      let covered=true;
      for(const row of day.workProgress || []) {
        if(row.type!=='task') {
          const breakEntry=(day.breaks || []).find(item=>item.type===row.type && item.start===row.startTime && (item.end || null)===(row.endTime || null));
          if(!breakEntry || row.type==='permission' || row.remarks){covered=false;break;}
          continue;
        }
        const index=available.indexOf(key(row));if(index<0){covered=false;break;}available.splice(index,1);
      }
      const breakKey=row=>JSON.stringify([row.type,row.start,row.end || null]);
      const serverBreaks=(server.breaks || []).map(breakKey);
      for(const row of day.breaks || []){const index=serverBreaks.indexOf(breakKey(row));if(index<0){covered=false;break;}serverBreaks.splice(index,1);}
      if(!covered)continue;
      const id=randomUUID();
      this.store.transaction(()=>{
        const uploads=this.store.pending(owner).filter(row=>row.kind==='attendance' && row.meta.date===date);
        this.store.put(owner,'recovery:'+id,{id,date,savedAt:this.clock().toISOString(),automatic:true,reason:'Server attendance is closed and already contains all local task text, remarks, notes and break times',localDay:clone(day),uploads:clone(uploads),serverRecord:clone(server)});
        this.store.put(owner,'snapshot',snapshot);
        for(const row of uploads)this.store.finish(owner,row.id,{resolution:'automatically_reconciled',recoveryId:id});
        this.store.removePrefix(owner,'day:'+date);
        recovered.push(...uploads.map(row=>({id:row.id,kind:row.kind,date,status:'recovered',recoveryId:id})));
      });
    }
    if(!recovered.length)this.store.put(owner,'snapshot',snapshot);return recovered;
  }
  clockIn({ reason = '', clientTime } = {}) {
    const { user } = this.account();
    if (user.role === 'super_admin') throw new Error('Employer accounts do not track attendance.');
    if (this.activeDay()) throw new Error('You already have an open attendance day.');
    const instant = clientTime ? new Date(clientTime).toISOString() : this.clock().toISOString(); const wall = this.wall(instant); const snapshot = this.getSnapshot();
    const yesterday = previousDate(wall.date); const previous = snapshot.schedules?.[yesterday];
    const date = previous?.endTime < previous?.startTime && wall.time < previous.endTime ? yesterday : wall.date;
    const shift = snapshot.schedules?.[date];
    if (!shift?.startTime) throw new Error('No downloaded schedule for this date. Connect and click Sync Now first.');
    const joined = user.joinDate ? new Date(user.joinDate).toISOString().slice(0, 10) : null;
    if (joined && date < joined) throw new Error('You cannot clock in before your joining date.');
    const existing = this.store.get(this.owner, 'day:' + date);
    const central = snapshot.attendance?.find(row => row.date === date);
    if (existing?.clockInAt || central?.clockIn) throw new Error('Attendance already exists for this day. Sync and review it before continuing.');
    let early = Number(shift.startTime.slice(0, 2)) * 60 + Number(shift.startTime.slice(3)) - (Number(wall.time.slice(0, 2)) * 60 + Number(wall.time.slice(3)));
    if (early > 720) early -= 1440;
    if (early > Number(shift.earlyLoginWindow ?? 120) && reason.trim().length < 10) throw new Error('Enter an early clock-in reason of at least 10 characters.');
    this.saveDay({ date, clockInAt: instant, clockOutAt: null, reason, baseUpdatedAt: central?.updatedAt ? new Date(central.updatedAt).toISOString() : null, workProgress: [{ type: 'task', taskDetails: '', startTime: wall.time, endTime: null, status: 'work_in_progress', remarks: '' }], breaks: [], note: '', revision: 0 });
    return this.state();
  }
  updateWork({ taskDetails, remarks = '', note = '' }) {
    this.account(); const day = this.activeDay();
    if (!day) throw new Error('Clock in before saving work.');
    if (typeof taskDetails !== 'string' || taskDetails.length > 2000 || remarks.length > 2000 || note.length > 4000) throw new Error('Work text is too long.');
    let row = day.workProgress.findLast(item => !item.endTime);
    if (!row) { row = { type: 'task', startTime: this.wall().time, endTime: null, status: 'work_in_progress' }; day.workProgress.push(row); }
    Object.assign(row, { taskDetails, remarks }); day.note = note;
    this.saveDay(day); return this.state();
  }
  endTask() {
    this.account(); const day = this.activeDay(); const row = day?.workProgress.findLast(item => !item.endTime);
    if (!row || !row.taskDetails.trim()) throw new Error('Save the task details before ending the task.');
    row.endTime = this.wall().time; row.status = 'completed';
    this.saveDay(day); return this.state();
  }
  breakAction({ ruleIdx, end = false }) {
    this.account(); const day = this.activeDay();
    if (!day) throw new Error('Clock in before recording a break.');
    const open = day.breaks.find(row => !row.end);
    if (end) {
      if (!open) throw new Error('No break is running.');
      open.end = this.wall().time;
    } else {
      if (open) throw new Error('End the current break first.');
      const rule = this.getSnapshot().schedules?.[day.date]?.breaks?.[ruleIdx];
      if (!rule) throw new Error('Choose a downloaded break rule.');
      if (day.breaks.filter(row => row.ruleIdx === ruleIdx).length >= Number(rule.maxCount ?? 1)) throw new Error('The daily limit for this break has been reached.');
      day.breaks.push({ type: rule.type, name: rule.name || rule.type, ruleIdx, start: this.wall().time, end: null });
    }
    this.saveDay(day); return this.state();
  }
  queueDays(owner = this.owner) {
    for (const { value: day } of this.store.list(owner, 'day:')) {
      if (!day.dirty || this.store.pending(owner).some(row => row.kind === 'attendance' && row.meta.date === day.date)) continue;
      const { date, clockInAt, clockOutAt, reason, baseUpdatedAt, note } = day;
      const workProgress = (day.workProgress || []).filter(row => row.type === 'task').map(row => ({
        type: 'task', taskDetails: row.taskDetails || '', startTime: row.startTime, endTime: row.endTime || null,
        status: row.status || 'work_in_progress', remarks: row.remarks || '',
        ...Object.fromEntries(['carriedForward','completedAt','completedDate','tries'].filter(key => row[key] != null && row[key] !== '').map(key => [key, row[key]])),
      }));
      const breaks = (day.breaks || []).map(row => ({ type: row.type, name: row.name || '', ruleIdx: row.ruleIdx ?? null, start: row.start, end: row.end || null }));
      this.store.enqueue(owner, 'attendance', { date, clockInAt, clockOutAt, reason, baseUpdatedAt, workProgress, breaks, note,
        ...(day.autoLoggedOut ? { autoLoggedOut:true } : {}),
        ...(day.permissionEnd ? { permissionEnd: day.permissionEnd } : {}) }, { date, revision: day.revision });
    }
  }
  applyAutomaticClockOuts() {
    const {autoClockOutDeadline}=require('./shared.cjs');
    let closed=0;
    for(const {owner,account} of this.store.accounts()) {
      if(account.migratedTo || account.user?.role==='super_admin')continue;
      const snapshot=this.store.get(owner,'snapshot',{});
      for(const {value:day} of this.store.list(owner,'day:')) {
        if(!day.clockInAt || day.clockOutAt)continue;
        const shift=day.scheduleSnapshot || day.uiRecord?.scheduleSnapshot || snapshot.schedules?.[day.date];
        const timezone=day.timezone || snapshot.settings?.timezone || 'Asia/Kolkata';
        const deadline=autoClockOutDeadline(day.date,shift,timezone);
        if(!deadline || Date.parse(deadline)>this.clock().getTime() || Date.parse(deadline)<Date.parse(day.clockInAt))continue;
        const end=parts(deadline,timezone).time;
        day.clockOutAt=deadline;day.autoLoggedOut=true;day.scheduleSnapshot=clone(shift);day.timezone=timezone;
        for(const row of day.workProgress || [])if(!row.endTime){row.endTime=end;row.status='pending';row.carriedForward=true;}
        for(const row of day.breaks || [])if(!row.end)row.end=end;
        day.revision=(day.revision || 0)+1;day.dirty=true;
        this.store.transaction(()=>{this.store.put(owner,'day:'+day.date,day);this.queueDays(owner);});
        closed++;
      }
    }
    return closed;
  }
  async clockOut({ clientTime } = {}) {
    this.account(); const day = this.activeDay();
    if (!day) throw new Error('You are not clocked in.');
    day.clockOutAt = clientTime ? new Date(clientTime).toISOString() : this.clock().toISOString(); const end = this.wall(day.clockOutAt).time;
    for (const row of day.workProgress) if (!row.endTime) { row.endTime = end; row.status = 'pending'; }
    for (const row of day.breaks) if (!row.end) row.end = end;
    this.store.transaction(() => { this.saveDay(day); this.queueDays(); });
    await this.sync(); return this.state();
  }
  async submit({ kind, payload }) {
    this.account();
    if (!['leave', 'permission'].includes(kind)) throw new Error('Invalid request type.');
    if (kind === 'permission') {
      if (payload.requestType !== 'permission' || !/^\d{4}-\d{2}-\d{2}$/.test(payload.payload?.date || '') || !/^\d{2}:\d{2}$/.test(payload.payload?.startTime || '') || !/^\d{2}:\d{2}$/.test(payload.payload?.endTime || '') || String(payload.reason || '').trim().length < 10 || String(payload.reason).length > 300) throw new Error('Enter a date, permission times and a reason of 10–300 characters.');
    } else if (!payload.typeCode || !/^\d{4}-\d{2}-\d{2}$/.test(payload.from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(payload.to || '') || payload.to < payload.from || String(payload.reason || '').trim().length < 5 || String(payload.reason).length > 500) throw new Error('Enter a leave type, valid dates and a reason of 5–500 characters.');
    this.lastSubmissionId = this.store.enqueue(this.owner, kind, clone(payload));
    await this.sync({ requestsOnly: true }); return this.state();
  }
  async sync({ requestsOnly = false, retryBlocked = false } = {}) {
    const account = this.account();
    if (this.syncing) return this.state();
    const owner=this.owner,attemptKey=requestsOnly?'lastRequestSyncAttempt':'lastSyncAttempt';
    const attempt={startedAt:this.clock().toISOString(),finishedAt:null,status:'running',uploaded:0,recovered:0,remaining:0,items:[],message:'Syncing with the server…'};
    this.store.put(owner,attemptKey,attempt);
    this.syncing = true; this.lastError = '';
    try {
      // An explicit identity check prevents a saved session for another
      // employee from ever uploading this account's SQLite outbox.
      const session = await this.request('/api/auth/me');
      const remote = session.user || session;
      if (String(remote._id || remote.id) !== String(account.user._id || account.user.id)) throw new Error('Sign in to the same employee account before syncing.');
      if(!requestsOnly){const recovered=await this.recoverCoveredAttendance();attempt.items.push(...recovered);attempt.recovered+=recovered.length;attempt.conflictCheckCompleted=true;}
      if (!requestsOnly) this.store.transaction(() => this.queueDays());
      let failed = false;
      const attempted = new Set();
      for (let batch = 0; batch < 100; batch++) {
        const candidates=this.store.pending(this.owner).filter(item=>!attempted.has(item.id) && (!requestsOnly || item.kind !== 'attendance'));
        // Close earlier pending attendance before uploading a later day that
        // depends on it. Preserve request order and immutable operation IDs.
        const attendance=candidates.filter(item=>item.kind==='attendance').sort((a,b)=>(a.meta.date||'').localeCompare(b.meta.date||'') || a.seq-b.seq);
        const row=candidates[0]?.kind==='attendance'?attendance[0]:candidates[0];
        if (!row) break;
        attempted.add(row.id);
        if (requestsOnly && row.kind === 'attendance') continue;
        if (row.status === 'blocked' && !(retryBlocked && row.kind==='attendance')) {
          failed=true;attempt.items.push({id:row.id,kind:row.kind,date:row.meta?.date||null,status:'blocked',error:row.error});continue;
        }
        try {
          const data = await this.request('/api/desktop/sync', 'POST', row.operation);
          if (data.operationId !== row.id) throw new Error('The server did not acknowledge this operation.');
          this.store.transaction(() => {
            if (row.kind === 'attendance') {
              const day = this.store.get(this.owner, 'day:' + row.meta.date);
              day.baseUpdatedAt = data.result.version; day.dirty = day.revision !== row.meta.revision;
              day.serverRecord = data.result.record;
              this.store.put(this.owner, 'day:' + day.date, day);
            }
            this.store.finish(this.owner, row.id, data.result);
            attempt.uploaded++;attempt.items.push({id:row.id,kind:row.kind,date:row.meta?.date||null,status:'uploaded'});
            this.store.put(owner,attemptKey,attempt);
            if (!requestsOnly) this.queueDays();
          });
        } catch (e) {
          const blocked = [400, 403, 404, 409, 422].includes(e.status);
          this.store.failed(this.owner, row.id, e.message, blocked);
          if(blocked && row.kind==='attendance' && !requestsOnly) {
            const recovered=await this.recoverCoveredAttendance();attempt.items.push(...recovered);attempt.recovered+=recovered.length;
            if(recovered.some(item=>item.id===row.id)){this.store.put(owner,attemptKey,attempt);continue;}
          }
          failed = true; this.lastError = e.message;
          attempt.items.push({id:row.id,kind:row.kind,date:row.meta?.date||null,status:blocked?'blocked':'failed',error:e.message});
          this.store.put(owner,attemptKey,attempt);
          if (!blocked) break;
        }
      }
      const snapshot = await this.request('/api/desktop/snapshot');
      if (String(snapshot.user?._id) !== String(account.user._id || account.user.id)) throw new Error('Account changed during sync.');
      this.store.put(this.owner, 'snapshot', snapshot);
      const latestUser = { ...snapshot.user, portalAccess: remote.portalAccess || account.user.portalAccess || 'hrms', visibleDepartments: snapshot.user.visibleDepartments || remote.visibleDepartments || [] };
      const scope = user => JSON.stringify([user.role, user.department, user.visibleDepartments || []]);
      if (scope(account.user) !== scope(latestUser)) this.store.removePrefix(this.owner, 'api-cache:');
      account.user = latestUser;
      account.validUntil = new Date(this.clock().getTime() + 7 * 86400000).toISOString();
      this.store.put(this.owner, 'account', account);
      if (failed && !this.lastError) this.lastError = 'Some records need administrator review. Your local copy is preserved.';
    } catch (e) { this.lastError = e.message; }
    finally {
      this.syncing = false;
      attempt.finishedAt=this.clock().toISOString();
      attempt.remaining=this.store.pending(owner).filter(row=>!requestsOnly || row.kind!=='attendance').length;
      const dirty=!requestsOnly && this.store.list(owner,'day:').some(row=>row.value.dirty);
      const incomplete=!!this.lastError || attempt.remaining>0 || dirty;
      attempt.status=incomplete?(attempt.uploaded || attempt.recovered?'partial':'failed'):'success';
      const summary=`${attempt.uploaded} upload(s) completed; ${attempt.recovered} automatically reconciled with recovery copies.`;
      attempt.message=incomplete?`${summary} ${attempt.remaining} still pending. ${this.lastError || 'Local changes remain on this device.'}`
        :`${summary} No pending changes.`;
      this.store.put(owner,attemptKey,attempt);
      if(!requestsOnly && attempt.status==='success')this.store.put(owner,'lastSync',attempt.finishedAt);
    }
    return this.state();
  }
}
module.exports = { DesktopService, normalizeServer, parts };
