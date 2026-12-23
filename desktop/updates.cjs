// The renderer cannot choose an update server or execute an arbitrary installer.
const FEED = 'https://github.com/Cloudlabel-2025/HRMS2.0/releases/latest/download/';
class DesktopUpdates {
  constructor({ updater, version, enabled, now = Date.now }) {
    this.updater=updater;this.enabled=enabled;this.now=now;this.checking=null;
    this.value={currentVersion:version,phase:enabled?'idle':'disabled',version:null,percent:0,message:enabled?'Updates download automatically and install when HRMS closes.':'Automatic updates are available in the installed Windows app.'};
    if(!enabled)return;
    updater.autoDownload=true;
    // Installation must go through our renderer flush, SQLite backup and close.
    updater.autoInstallOnAppQuit=false;
    updater.autoRunAppAfterInstall=true;
    updater.allowDowngrade=false;updater.allowPrerelease=false;
    updater.disableWebInstaller=true;updater.disableDifferentialDownload=true;
    updater.logger={info(){},warn(){},error(){},debug(){}};
    updater.setFeedURL({provider:'generic',url:FEED});
    updater.on('checking-for-update',()=>this.set('checking','Checking for an update…'));
    updater.on('update-available',info=>{this.value.version=info.version;this.set('downloading',`Downloading HRMS ${info.version} in the background…`);});
    updater.on('download-progress',progress=>{this.value.percent=Math.min(100,Math.max(0,Math.round(progress.percent || 0)));});
    updater.on('update-not-available',()=>this.set('current','HRMS is up to date.'));
    updater.on('update-downloaded',info=>{this.value.version=info.version;this.value.percent=100;this.set('ready',`HRMS ${info.version} is ready. It will install when you close HRMS. Pending local work will be kept.`);});
    updater.on('error',()=>this.set('error','Update unavailable. HRMS will retry later; local work is unaffected.'));
  }
  set(phase,message){this.value={...this.value,phase,message};}
  status(){return {...this.value};}
  ready(){return this.value.phase==='ready';}
  async check(){
    if(!this.enabled || this.ready() || this.value.phase==='downloading')return this.status();
    if(this.checking)return this.checking;
    this.value.lastCheckedAt=new Date(this.now()).toISOString();
    this.checking=(async()=>{
      try{await this.updater.checkForUpdates();}catch{this.set('error','Update unavailable. HRMS will retry later; local work is unaffected.');}
      return this.status();
    })().finally(()=>{this.checking=null;});
    return this.checking;
  }
  install(restart=false){
    if(!this.ready())throw Error('No downloaded update is ready.');
    // Only called after a durable backup and closing SQLite, never on download.
    this.updater.quitAndInstall(true,restart);
  }
}
module.exports={DesktopUpdates,FEED};
