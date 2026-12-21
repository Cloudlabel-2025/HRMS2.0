// Real existing HRMS React screens + SQLite WASM, with synthetic native/network
// fixtures. The test entry and preload are excluded from the APK build.
const { app,BrowserWindow,ipcMain }=require('electron');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
let win,server,saved='',offline=false;const receipts=new Map();
app.whenReady().then(async()=>{
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata'}).format(new Date());
  const user={_id:'507f1f77bcf86cd799439011',name:'Mobile Interface Test',email:'mobile-interface@example.invalid',role:'admin_full',status:'active',department:'Production',joinDate:'2020-01-01',isFirstLogin:false,portalAccess:'hrms'};
  const shift={_id:'507f1f77bcf86cd799439012',name:'Morning Shift',startTime:'10:00',endTime:'18:00',lateThreshold:15,earlyLoginWindow:120,breaks:[{type:'lunch',name:'Lunch',maxDuration:60,maxCount:1}]};user.shiftId=shift._id;user.shift=shift.name;
  const snapshot={user,settings:{timezone:'Asia/Kolkata'},schedules:{[today]:shift},attendance:[],requests:[],leaves:[],tasks:[],payrolls:[]};
  const dataFor=pathname=>{
    if(pathname==='/api/dashboard')return {totalEmployees:1,presentToday:0,pendingLeaves:0,myAttendanceThisMonth:0,myPendingTasks:0,myLeaveBalance:0,lastPayslip:null,monitoring:{alerts:[]},overview:null,pendingTasks:[],pendingRegularizations:[],announcements:[]};
    if(pathname==='/api/announcements')return {announcements:[]};
    if(pathname==='/api/core/self-service-requests')return {requests:[],count:0};
    if(pathname==='/api/employees/me')return {employeeId:null};
    if(pathname==='/api/self-service/me')return {identity:null,profile:null};
    if(pathname==='/api/self-service/permission-balance')return {remaining:120,allowance:120,used:0};
    if(pathname==='/api/leave/balance')return {policy:{leaveTypeConfigs:[]},balances:[]};
    if(pathname==='/api/settings')return [shift];
    if(pathname.startsWith('/api/performance'))return {goals:[],reviews:[]};return [];
  };
  ipcMain.handle('mobile-test',async(event,action,options)=>{
    if(event.sender!==win.webContents)throw new Error('Unexpected test sender');
    if(action==='loadDatabase')return {data:saved};if(action==='saveDatabase'){saved=options.data;return {};}
    if(action==='clearSession'||action==='shareFile')return {};
    if(action!=='request')throw new Error('Unknown fixture action');if(offline)throw new Error('Synthetic offline');
    const pathname=new URL(options.url).pathname;let data;
    if(pathname==='/api/auth/login')data={user,isFirstLogin:false};
    else if(pathname==='/api/auth/me')data=user;
    else if(pathname==='/api/desktop/snapshot')data=snapshot;
    else if(pathname==='/api/desktop/sync'){
      const operation=JSON.parse(Buffer.from(options.body,'base64').toString());
      if(!receipts.has(operation.id))receipts.set(operation.id,{operationId:operation.id,result:operation.kind==='attendance'?{version:new Date().toISOString(),record:{date:operation.payload.date,status:'present'}}:{_id:'request',status:'pending'}});data=receipts.get(operation.id);
    }else data=dataFor(pathname);
    return {status:200,headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify({success:true,data})).toString('base64')};
  });
  const directory=path.resolve('mobile/.test-dist');
  server=http.createServer((request,response)=>{
    const relative=decodeURIComponent(new URL(request.url,'http://localhost').pathname);
    let file=path.resolve(directory,'.'+relative);
    if(!file.startsWith(directory+path.sep)){response.writeHead(403).end();return;}
    if(!fs.existsSync(file)||fs.statSync(file).isDirectory())file=path.join(directory,'index.html');
    const type={'.js':'text/javascript','.css':'text/css','.wasm':'application/wasm','.html':'text/html','.woff2':'font/woff2','.woff':'font/woff','.png':'image/png','.svg':'image/svg+xml'}[path.extname(file)]||'application/octet-stream';
    response.setHeader('content-type',type);fs.createReadStream(file).pipe(response);
  });await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  win=new BrowserWindow({width:430,height:932,show:false,webPreferences:{preload:path.join(__dirname,'test-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,offscreen:true}});
  win.webContents.on('console-message',(_event,details)=>{if(details.level==='error')console.error(details.message);});
  const js=code=>win.webContents.executeJavaScript(code);
  const wait=async(check,message)=>{for(let i=0;i<200;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,100));}throw new Error(message);};
  await win.loadURL('http://127.0.0.1:'+server.address().port+'/login');
  await wait(()=>js("!!document.querySelector('[data-desktop-login]')"),'Original mobile login did not load');
  await js(`const set=(e,v)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,v);e.dispatchEvent(new Event('input',{bubbles:true}));};set(document.querySelector('input[type="email"]'),'mobile-interface@example.invalid');set(document.querySelector('input[autocomplete="current-password"]')||document.querySelector('input[type="password"]'),'test-password');document.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));`);
  await wait(()=>js("location.pathname==='/dashboard'&&!!document.querySelector('[data-desktop-sync]')"),'Original mobile dashboard did not load');
  for(const route of ['/attendance','/payroll','/employees','/leave','/calendar'])if(!await js(`!!document.querySelector('a[href="${route}"]')`))throw new Error('Missing original route '+route);
  await js("window.hrms.navigate('/attendance')");
  await wait(()=>js(`Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Clock In'&&!b.disabled)`),'Mobile Clock In unavailable');
  await js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Clock In'&&!b.disabled).click()`);
  await wait(()=>js("!!window.hrmsTestRuntime.service.activeDay()"),'Mobile SQLite clock-in missing');offline=true;
  await wait(()=>js(`!!document.querySelector('textarea[placeholder="Enter current task details"]')`),'Original mobile worksheet missing');
  await js(`const field=document.querySelector('textarea[placeholder="Enter current task details"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'Original mobile HRMS worksheet saved offline');field.dispatchEvent(new Event('input',{bubbles:true}));`);
  await wait(()=>js(`window.hrmsTestRuntime.service.activeDay().workProgress.some(row=>row.taskDetails==='Original mobile HRMS worksheet saved offline')`),'Mobile worksheet did not save offline');
  await require('../scripts/click-modal-sync.cjs')({win,js,wait});
  await wait(()=>js(`!!document.querySelector('[data-sync-overlay] [role="alert"]')&&document.querySelector('[data-sync-overlay] [role="alert"]').textContent.toLowerCase().includes('offline')&&!document.querySelector('.hrms-sync-footer .btn-primary').disabled`),'Mobile modal sync did not report the offline error or reset its button');
  await js(`document.querySelector('[data-sync-overlay] [aria-label="Close"]').click()`);
  fs.mkdirSync(path.resolve('mobile-release'),{recursive:true});
  win.webContents.invalidate(); await new Promise(resolve=>setTimeout(resolve,300));
  fs.writeFileSync(path.resolve('mobile-release/current-hrms-mobile-preview.png'),(await win.webContents.capturePage()).toPNG());
  await js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Clock Out'&&!b.disabled).click()`);
  await wait(()=>js(`document.body.innerText.includes('Confirm Clock Out')`),'Mobile clock-out confirmation missing');
  await js(`Array.from(document.querySelectorAll('button.btn-danger')).filter(b=>b.textContent.trim()==='Clock Out').at(-1).click()`);
  await wait(()=>js(`!window.hrmsTestRuntime.service.activeDay()&&window.hrmsTestRuntime.store.pending(window.hrmsTestRuntime.service.owner).length===1`),'Mobile clock-out did not persist');
  await win.reload();await wait(()=>js("location.pathname==='/login'&&!!document.querySelector('[data-saved-password]')"),'Mobile restart did not show saved accounts');
  await js(`const field=document.querySelector('[data-saved-password]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'test-password');field.dispatchEvent(new Event('input',{bubbles:true}));`);
  await js(`document.querySelector('[data-saved-accounts] form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`);
  await wait(()=>js("location.pathname==='/dashboard'&&!!document.querySelector('[data-desktop-sync]')"),'Offline mobile saved-password sign-in failed');
  offline=false;await require('../scripts/click-modal-sync.cjs')({win,js,wait});
  await wait(()=>js(`window.hrmsTestRuntime.store.pending(window.hrmsTestRuntime.service.owner).length===0&&!!window.hrmsTestRuntime.store.get(window.hrmsTestRuntime.service.owner,'lastSync')`),'Mobile Sync Now failed');
  await js("window.hrms.navigate('/payroll')");await wait(()=>js("document.body.innerText.includes('Payroll')&&!!document.querySelector('[data-desktop-sync]')"),'Original mobile payroll missing');
  const result={passed:true,originalInterface:true,localSQLite:true,offlineWorksheet:true,offlineClockOut:true,savedAccountPasswordUnlock:true,noSeparatePin:true,syncNow:true,receipts:receipts.size};
  await require('../scripts/mobile-safe-area-ui-check.cjs')({win,js,wait,screenshot:path.resolve('mobile-release/mobile-safe-area-preview.png')});
  result.mobileSafeAreas=true;
  await require('../scripts/sync-dialog-ui-check.cjs')({win,js,wait,screenshot:path.resolve('mobile-release/sync-dialog-preview.png')});
  result.syncDialogLayout=true;
  fs.writeFileSync(path.resolve('mobile-release/current-interface-test.json'),JSON.stringify(result));console.log(JSON.stringify(result));win.destroy();server.close();app.quit();
}).catch(async error=>{console.error(error);if(win&&!win.isDestroyed())console.error(await win.webContents.executeJavaScript('JSON.stringify({path:location.pathname,text:document.body.innerText.slice(0,1200)})'));if(server)server.close();app.exit(1);});
app.on('window-all-closed',()=>app.quit());
