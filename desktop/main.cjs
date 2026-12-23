const { app, BrowserWindow, ipcMain, session, safeStorage, dialog, shell, Menu, utilityProcess, powerMonitor } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { LocalStore } = require('./store.cjs');
const { DesktopService } = require('./service.cjs');
const { encryptedCodec } = require('./encryption.cjs');
const { InterfaceBridge } = require('./interface-bridge.cjs');
const { startGateway } = require('./gateway.cjs');
const { startLocalInterface } = require('./interface-server.cjs');
const { DesktopUpdates } = require('./updates.cjs');
const { backupBeforeUpdate } = require('./update-backup.cjs');

let store, service, window, nextProcess, gateway, attendanceTimer, updateTimer, updateStartup, updates, bridge;
let quitting=false,quitAllowed=false,restartAfterUpdate=false;
const smoke = process.argv.includes('--desktop-smoke');
app.setName('HRMS Desktop');
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });
  app.whenReady().then(async () => {
    if (smoke) app.setPath('userData', path.join(app.getPath('temp'), 'hrms-current-interface-' + process.pid));
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    store = new LocalStore(path.join(app.getPath('userData'), 'hrms.sqlite'), await encryptedCodec(safeStorage, path.join(app.getPath('userData'), 'storage.key')));
    const remoteSession = session.fromPartition(smoke ? 'hrms-interface-smoke' : 'persist:hrms-central');
    const rawTransport = async (url, { method, headers = {}, body }) => {
      const outgoing = {};
      for (const name of ['content-type','accept','x-impersonate']) if (headers[name]) outgoing[name] = headers[name];
      const reply = await remoteSession.fetch(url, { method, headers: outgoing, credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(30000),
        ...(['GET','HEAD'].includes(method) || body == null ? {} : { body }) });
      const responseHeaders = {};
      for (const name of ['content-type','content-disposition']) if (reply.headers.get(name)) responseHeaders[name] = reply.headers.get(name);
      return { status: reply.status, headers: responseHeaders, body: Buffer.from(await reply.arrayBuffer()) };
    };
    const transport = async (url, { method, body }) => {
      const reply = await rawTransport(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : Buffer.from(JSON.stringify(body)) });
      if (reply.status === 402) throw new Error('HRMS hosting is paused (402). Restore hosting or configure an active server. Local work is preserved.');
      let json; try { json = JSON.parse(reply.body.toString()); } catch { throw new Error(`The HRMS server returned an unreadable response (${reply.status}).`); }
      return { status: reply.status, json };
    };
    service = new DesktopService({ store, transport, resetSession: () => remoteSession.clearStorageData({ storages: ['cookies'] }) });
    bridge = new InterfaceBridge(service, rawTransport);
    updates=new DesktopUpdates({updater:app.isPackaged && !smoke?require('./updater-runtime.cjs').autoUpdater:null,version:app.getVersion(),enabled:app.isPackaged && !smoke});
    const status=()=>({...bridge.status(),update:updates.status()});
    // Main-process checks survive idle sign-out and renderer throttling. Work
    // for locked profiles is saved without unlocking or borrowing a session.
    let ticking=false,lastAutomaticRetry=0,lastConflictCheck='';
    const attendanceTick=async()=>{
      if(ticking || !store)return;ticking=true;
      try {
        await bridge.mutate(async()=>{
          if(service.applyAutomaticClockOuts())bridge.invalidate();
          const blocked=service.owner?store.pending(service.owner).filter(row=>row.kind==='attendance' && row.status==='blocked'):[];
          const conflictKey=service.owner+'|'+blocked.map(row=>row.id+':'+store.get(service.owner,'day:'+row.meta.date)?.revision).join(',');
          const checkConflicts=blocked.length>0 && conflictKey!==lastConflictCheck;
          if(service.owner && Date.now()-lastAutomaticRetry>=60000 && (checkConflicts || store.list(service.owner,'day:').some(row=>row.value.autoLoggedOut && row.value.dirty && !blocked.some(upload=>upload.meta.date===row.value.date)))) {
            lastAutomaticRetry=Date.now();const result=await service.sync();if(checkConflicts && result.lastSyncAttempt?.conflictCheckCompleted)lastConflictCheck=conflictKey;bridge.invalidate();
          }
        });
      } catch(error) { service.lastError=error.message; }
      finally { ticking=false; }
    };
    await attendanceTick();
    attendanceTimer=setInterval(attendanceTick,15000);
    powerMonitor.on('resume',attendanceTick);
    const directory = app.isPackaged ? path.join(process.resourcesPath, 'interface') : path.join(__dirname, 'interface');
    const local = await startLocalInterface(utilityProcess, directory); nextProcess = local.process;
    gateway = await startGateway({ nextPort: local.port, bridge });
    window = new BrowserWindow({ width: 1440, height: 960, minWidth: 1000, minHeight: 700, show: false, title: 'HRMS', backgroundColor: '#f1f5f9',
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
    Menu.setApplicationMenu(null);
    // Keep the renderer alive until edited worksheet fields have saved locally.
    window.on('close',event=>{if(!quitAllowed){event.preventDefault();app.quit();}});
    const trusted = url => { try { return new URL(url).origin === gateway.origin; } catch { return false; } };
    window.webContents.on('will-navigate', (event, url) => { if (!trusted(url)) { event.preventDefault(); if (url.startsWith('https://')) void shell.openExternal(url); } });
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (trusted(url) || url.startsWith('blob:' + gateway.origin)) return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, preload: undefined } } };
      if (url.startsWith('https://')) void shell.openExternal(url);
      return { action: 'deny' };
    });
    window.webContents.session.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'geolocation'));
    window.webContents.session.on('will-download', (_event, item) => item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), path.basename(item.getFilename())) }));
    ipcMain.handle('hrms:action', async (event, action, data) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !trusted(event.senderFrame.url)) throw new Error('Invalid desktop request');
      if (action === 'status' || action === 'state') return status();
      if (action === 'checkUpdate') { await updates.check(); return status(); }
      if (action === 'installUpdate') { if(!updates.ready())throw Error('No downloaded update is ready.');restartAfterUpdate=true;setImmediate(()=>app.quit());return status(); }
      if(quitting)throw Error('HRMS is saving before closing. Please wait.');
      if (action === 'sync') return bridge.mutate(async () => { await service.sync({retryBlocked:true}); bridge.invalidate(); return bridge.status(); });
      if (action === 'resolveConflict') return bridge.mutate(async () => { await service.resolveConflict(data); bridge.invalidate(); return bridge.status(); });
      if (action === 'retryRequests') { void updates.check();return bridge.mutate(async () => { lastConflictCheck='';await service.sync({ requestsOnly: true }); return status(); }); }
      throw new Error('Unsupported desktop action');
    });
    ipcMain.handle('hrms:export', async event => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !trusted(event.senderFrame.url)) throw new Error('Invalid export');
      const state = service.state(); if (state.locked) throw new Error('Unlock the app first.');
      const selected = await dialog.showSaveDialog(window, { defaultPath: 'HRMS-local-backup.json', filters: [{ name: 'Personal JSON backup', extensions: ['json'] }] });
      if (!selected.canceled) fs.writeFileSync(selected.filePath, JSON.stringify({ exportedAt: new Date().toISOString(), userId: state.user._id, days: state.days, pending: state.pending, recoveryCopies: state.recoveryCopies }, null, 2));
      return !selected.canceled;
    });
    window.once('ready-to-show', () => { if (!smoke) window.show(); });
    await window.loadURL(gateway.startUrl);
    if(!smoke && app.isPackaged){
      updateStartup=setTimeout(()=>void updates.check(),20000);
      updateTimer=setInterval(()=>void updates.check(),6*60*60*1000);
    }
    if (smoke) {
      let result;
      for (let attempt = 0; attempt < 100; attempt++) {
        result = await window.webContents.executeJavaScript(`({title:document.title, originalLogin:document.body.innerText.includes('Enterprise Human Resource Management')&&!!document.querySelector('input[type="email"]'), localLogin:!!document.querySelector('[data-desktop-login]'), noPin:!document.querySelector('[data-desktop-pin]'), bridge:typeof window.hrms?.invoke, local:location.hostname==='127.0.0.1'})`);
        if (result.originalLogin && result.localLogin) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!result.originalLogin || !result.localLogin || !result.noPin || !result.local) throw new Error('The existing HRMS login did not load correctly.');
      fs.writeFileSync(path.join(app.getPath('temp'), 'hrms-current-interface-smoke.json'), JSON.stringify(result));
      console.log('Existing HRMS interface startup passed:', JSON.stringify(result)); app.quit();
    }
  }).catch(error => { console.error('HRMS Desktop:', error.message); if (!smoke) dialog.showErrorBox('HRMS could not start', error.message); app.exit(1); });
}
app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if(quitAllowed)return;
  event.preventDefault();if(quitting)return;quitting=true;
  if(window && !window.isDestroyed())window.setEnabled(false);
  void (async()=>{
    let installVersion=null;
    if(window && !window.isDestroyed() && !window.webContents.isDestroyed()){
      let timeout;
      try {
        await Promise.race([window.webContents.executeJavaScript(`(async()=>{const waits=[];document.activeElement?.blur();window.dispatchEvent(new CustomEvent('hrms-before-sync',{detail:{waitUntil:promise=>waits.push(promise)}}));await Promise.all(waits);})()`),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('Saving local edits took too long. Please save your worksheet and try closing again.')),20000);})]);
      }finally{clearTimeout(timeout);}
    }
    // Drain sync and local writes before backing up and closing SQLite. No
    // online request is needed and no outbox item is removed by an update.
    if(bridge && store)await bridge.mutate(async()=>{
      service.applyAutomaticClockOuts();
      installVersion=updates?.ready()?updates.status().version:null;
      if(installVersion)await backupBeforeUpdate({store,userData:app.getPath('userData'),fromVersion:app.getVersion(),toVersion:installVersion});
      clearInterval(attendanceTimer);clearInterval(updateTimer);clearTimeout(updateStartup);
      if(gateway){gateway.server.close();gateway.server.closeAllConnections();}
      if(nextProcess)nextProcess.kill();
      store.close();store=null;
    });
    quitAllowed=true;
    if(installVersion && updates?.ready())updates.install(restartAfterUpdate);
    // Also finish quitting if Windows could not start the installer. The cached
    // update can be retried later, with the database and backup still intact.
    setImmediate(()=>app.quit());
  })().catch(error=>{quitting=false;if(window && !window.isDestroyed())window.setEnabled(true);console.error('HRMS could not close safely:',error.message);if(!smoke)dialog.showErrorBox('HRMS kept your local data open',`HRMS could not finish saving and closing. Any update was postponed. ${error.message}`);else app.exit(1);});
});
