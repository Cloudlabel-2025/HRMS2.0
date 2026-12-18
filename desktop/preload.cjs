const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hrms', Object.freeze({
  invoke: (action, data) => ipcRenderer.invoke('hrms:action', action, data),
  exportBackup: () => ipcRenderer.invoke('hrms:export'),
}));
