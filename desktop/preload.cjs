const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hrms', Object.freeze({
  invoke: (action, data) => ipcRenderer.invoke('hrms:action', action, data),
  savePdf: (filename, bytes) => ipcRenderer.invoke('hrms:save-pdf', filename, bytes),
  exportBackup: () => ipcRenderer.invoke('hrms:export'),
}));
