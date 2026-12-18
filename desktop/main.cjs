const { app, BrowserWindow, ipcMain, session, safeStorage, dialog, shell, Menu } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { LocalStore } = require('./store.cjs');
const { DesktopService } = require('./service.cjs');
const { encryptedCodec } = require('./encryption.cjs');

let store, service, window;
const smoke = process.argv.includes('--desktop-smoke');
const defaultServer = 'https://hrms-2-0-one.vercel.app';
app.setName('HRMS Desktop');
const single = app.requestSingleInstanceLock();
if (!single) app.quit();
else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });
  app.whenReady().then(async () => {
    if (smoke) app.setPath('userData', path.join(app.getPath('temp'), 'hrms-desktop-smoke-' + process.pid));
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    store = new LocalStore(path.join(app.getPath('userData'), 'hrms.sqlite'), await encryptedCodec(safeStorage, path.join(app.getPath('userData'), 'storage.key')));
    const remoteSession = session.fromPartition(smoke ? 'hrms-smoke' : 'persist:hrms-central');
    const transport = async (url, { method, body }) => {
      const response = await remoteSession.fetch(url, {
        method, headers: { 'Content-Type': 'application/json' },
        credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(20000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.status === 402) throw new Error('HRMS hosting is paused (402). Restore hosting or use an active HRMS server address. Your local work is preserved.');
      let json;
      try { json = await response.json(); }
      catch { throw new Error(`The HRMS server returned an unreadable response (${response.status}).`); }
      return { status: response.status, json };
    };
    service = new DesktopService({ store, transport, server: defaultServer, resetSession: () => remoteSession.clearStorageData({ storages: ['cookies'] }) });
    window = new BrowserWindow({ width: 1240, height: 840, minWidth: 900, minHeight: 650,
      show: false, title: 'HRMS Desktop', backgroundColor: '#f4f6fa',
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
    });
    Menu.setApplicationMenu(null);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    let serial = Promise.resolve();
    const actions = {
      state: () => service.state(), login: data => service.login(data), unlock: data => service.unlock(data),
      lock: () => service.lock(), clockIn: data => service.clockIn(data), clockOut: () => service.clockOut(),
      saveWork: data => service.updateWork(data), endTask: () => service.endTask(),
      break: data => service.breakAction(data), submit: data => service.submit(data), sync: () => service.sync(),
      retryRequests: () => service.sync({ requestsOnly: true }),
      web: async () => { await shell.openExternal(service.server); return service.state(); },
    };
    ipcMain.handle('hrms:action', (event, action, data) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !Object.hasOwn(actions, action)) throw new Error('Unsupported desktop action');
      const task = serial.then(() => actions[action](data));
      serial = task.catch(() => {});
      return task;
    });
    ipcMain.handle('hrms:save-pdf', async (event, filename, bytes) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Invalid download');
      service.account();
      const buffer = Buffer.from(bytes);
      if (buffer.length > 10000000 || buffer.subarray(0, 5).toString() !== '%PDF-') throw new Error('Invalid PDF');
      const safeName = path.basename(String(filename)).replace(/[^a-zA-Z0-9_.-]/g, '_').replace(/\.pdf$/i, '') + '.pdf';
      const selected = await dialog.showSaveDialog(window, { defaultPath: path.join(app.getPath('downloads'), safeName), filters: [{ name: 'PDF', extensions: ['pdf'] }] });
      if (!selected.canceled) fs.writeFileSync(selected.filePath, buffer);
      return !selected.canceled;
    });
    ipcMain.handle('hrms:export', async event => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Invalid export');
      const state = service.state();
      if (state.locked) throw new Error('Unlock the app first.');
      const selected = await dialog.showSaveDialog(window, { defaultPath: 'HRMS-local-backup.json', filters: [{ name: 'JSON backup (contains personal data)', extensions: ['json'] }] });
      if (!selected.canceled) fs.writeFileSync(selected.filePath, JSON.stringify({ exportedAt: new Date().toISOString(), userId: state.user._id, days: state.days, pending: state.pending }, null, 2));
      return !selected.canceled;
    });
    window.once('ready-to-show', () => { if (!smoke) window.show(); });
    await window.loadFile(path.join(__dirname, 'ui', 'index.html'));
    if (smoke) {
      for (let attempt = 0; attempt < 30; attempt++) {
        if (await window.webContents.executeJavaScript("!!document.querySelector('#login-form')")) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const result = await window.webContents.executeJavaScript(`({title: document.title, login: !!document.querySelector('#login-form'), bridge: typeof window.hrms?.invoke, sqlite: true})`);
      if (result.title !== 'HRMS Desktop' || !result.login || result.bridge !== 'function') throw new Error('Desktop renderer smoke test failed');
      fs.writeFileSync(path.join(__dirname, '..', 'desktop-smoke-result.json'), JSON.stringify({ ...result, node: process.versions.node, electron: process.versions.electron }));
      app.quit();
    }
  }).catch(error => { console.error('HRMS Desktop:', error.message); if (!smoke) dialog.showErrorBox('HRMS could not start', error.message); app.exit(1); });
}
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => { if (store) { store.close(); store = null; } });
