'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('k9DevicePanel', {
  onDevices: (fn) => ipcRenderer.on('k9-devices-results', (_event, rows) => fn(rows)),
  choose: (key) => ipcRenderer.send('k9-devices-choose', key),
  history: () => ipcRenderer.invoke('k9-devices-history'),
  record: (firmware) => ipcRenderer.invoke('k9-devices-record', firmware),
  close: () => ipcRenderer.send('k9-devices-back'),
});
