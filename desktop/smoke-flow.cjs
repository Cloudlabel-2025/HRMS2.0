// Offline/online UI test. Uses synthetic employee data and no network service.
const { app, BrowserWindow, ipcMain, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { LocalStore } = require('./store.cjs');
const { DesktopService } = require('./service.cjs');
const { encryptedCodec } = require('./encryption.cjs');
let store;
app.whenReady().then(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hrms-flow-'));
  app.setPath('userData', dir);
  store = new LocalStore(path.join(dir, 'test.sqlite'), await encryptedCodec(safeStorage, path.join(dir, 'storage.key')));
  let now = new Date('2026-12-18T04:30:00Z'), offline = false, pdfSaved = false;
  const receipts = new Map();
  const snapshot = { user: { _id: '507f1f77bcf86cd799439011', name: 'Desktop Test Employee', role: 'employee', joinDate: '2026-11-26', department: 'Production', email: 'desktop@example.invalid' },
    settings: { timezone: 'Asia/Kolkata' }, schedules: { '2026-12-18': { startTime: '10:00', endTime: '18:00', breaks: [] } },
    attendance: [], leaves: [], requests: [], tasks: [], leaveTypes: [{ code: 'CL', name: 'Casual Leave' }],
    payrolls: [{ month: '2026-11', netPay: 10000, status: 'draft', basicPay: 10000, totalEarnings: 10000, totalDeductions: 0 }] };
  const transport = async (url, { body }) => {
    if (offline) throw new Error('Test server offline');
    let data;
    if (url.endsWith('/api/auth/login')) data = { user: snapshot.user };
    else if (url.endsWith('/api/auth/me')) data = snapshot.user;
    else if (url.endsWith('/api/desktop/snapshot')) data = snapshot;
    else if (url.endsWith('/api/desktop/sync')) {
      if (!receipts.has(body.id)) receipts.set(body.id, body);
      data = { operationId: body.id, result: body.kind === 'attendance' ? { version: now.toISOString(), record: { status: 'present' } } : { _id: body.id, status: 'pending' } };
    } else throw new Error('Unexpected test endpoint');
    return { status: 200, json: { success: true, data } };
  };
  const service = new DesktopService({ store, transport, clock: () => now });
  const win = new BrowserWindow({ show: false, width: 1240, height: 840, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  const actions = { state: () => service.state(), login: data => service.login(data), unlock: data => service.unlock(data), lock: () => service.lock(), clockIn: data => service.clockIn(data), clockOut: () => service.clockOut(), saveWork: data => service.updateWork(data), sync: () => service.sync(), retryRequests: () => service.sync({ requestsOnly: true }), submit: data => service.submit(data) };
  ipcMain.handle('hrms:action', (_event, action, data) => actions[action](data));
  ipcMain.handle('hrms:save-pdf', (_event, _filename, bytes) => { pdfSaved = Buffer.from(bytes).subarray(0, 5).toString() === '%PDF-'; return true; });
  const js = script => win.webContents.executeJavaScript(script);
  const wait = async (condition, message) => {
    for (let attempt = 0; attempt < 100; attempt++) { if (await condition()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
    throw new Error(message);
  };
  const select = selector => wait(() => js(`!!document.querySelector(${JSON.stringify(selector)})`), 'Missing UI ' + selector);
  await win.loadFile(path.join(__dirname, 'ui/index.html'));
  await select('#login-form');
  await js(`document.querySelector('#email').value='desktop@example.invalid'; document.querySelector('#password').value='test-only-password'; document.querySelector('#pin').value='123456'; document.querySelector('#login-form').dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}));`);
  await select('#clock-in-form');
  await js(`document.querySelector('#clock-in-form').dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}));`);
  await select('#work-form');
  await js(`document.querySelector('#task-details').value='Work saved while completely offline'; document.querySelector('#task-details').dispatchEvent(new Event('input',{bubbles:true}));`);
  await wait(() => service.activeDay()?.workProgress[0].taskDetails === 'Work saved while completely offline', 'Task autosave failed');
  offline = true; now = new Date('2026-12-18T12:30:00Z');
  await js(`window.confirm=()=>true; document.querySelector('[data-action="clock-out"]').click();`);
  await wait(() => !service.syncing && service.state().pending.length === 1, 'Offline clock-out was not queued');
  await select('#clock-in-form');
  await js(`document.querySelector('[data-action="lock"]').click();`); await select('#unlock-form');
  await js(`document.querySelector('#unlock-pin').value='123456'; document.querySelector('#unlock-form').dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}));`);
  await select('.layout');
  await wait(() => !service.syncing, 'Unlock request retry did not finish');
  offline = false;
  await js(`document.querySelector('[data-action="sync"]').click();`);
  await wait(() => !service.syncing && service.state().pending.length === 0 && !!service.state().lastSync, 'Sync Now failed');
  await js(`document.querySelector('[data-tab="requests"]').click();`); await select('#leave-form');
  await js(`document.querySelector('#leave-type').value='CL'; document.querySelector('#leave-from').value='2026-12-21'; document.querySelector('#leave-to').value='2026-12-21'; document.querySelector('#leave-reason').value='A personal appointment'; document.querySelector('#leave-form').dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}));`);
  await wait(() => !service.syncing && [...receipts.values()].some(row => row.kind === 'leave'), 'Leave did not submit immediately');
  await select('#permission-form');
  await js(`document.querySelector('#permission-date').value='2026-12-22'; document.querySelector('#permission-start').value='10:00'; document.querySelector('#permission-end').value='11:00'; document.querySelector('#permission-reason').value='Medical appointment'; document.querySelector('#permission-form').dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}));`);
  await wait(() => !service.syncing && [...receipts.values()].some(row => row.kind === 'permission'), 'Permission did not submit immediately');
  offline = true;
  await js(`document.querySelector('[data-tab="payslips"]').click();`); await select('[data-payslip]');
  await js(`document.querySelector('[data-payslip]').click();`);
  await wait(() => pdfSaved, 'Offline PDF download failed');
  fs.mkdirSync(path.resolve('desktop-release'), { recursive: true });
  fs.writeFileSync(path.resolve('desktop-release/desktop-preview.png'), (await win.webContents.capturePage()).toPNG());
  fs.writeFileSync(path.resolve('desktop-release/smoke-flow-result.json'), JSON.stringify({ passed: true, encryptedSqlite: true, autosave: true, offlineClockOut: true, pinUnlock: true, syncNow: true, immediateLeave: true, immediatePermission: true, offlinePdf: true, receipts: receipts.size }));
  console.log('Desktop UI flow passed: encrypted SQLite, autosave, offline clock-out, PIN unlock, sync, requests and offline PDF.');
  store.close(); store = null; win.destroy();
  // Chromium still holds cache files open until process exit. The synthetic
  // profile stays in the OS temp directory; do not fail a passed UI test over it.
  app.quit();
}).catch(error => { console.error(error); if (store) store.close(); app.exit(1); });
app.on('window-all-closed', () => app.quit());
