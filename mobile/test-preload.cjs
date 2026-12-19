const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('hrmsTestNative', Object.fromEntries(['loadDatabase','saveDatabase','request','clearSession','shareFile'].map(action=>[action,options=>ipcRenderer.invoke('mobile-test',action,options)])));
