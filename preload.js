// ----------------------
// preload.js
// ver1.0.0
// ----------------------

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petpon', {
  getSettings:      () => ipcRenderer.invoke('getSettings'),
  saveSettings:     (data) => ipcRenderer.invoke('saveSettings', data),
  startMonitoring:  () => ipcRenderer.invoke('startMonitoring'),
  stopMonitoring:   () => ipcRenderer.invoke('stopMonitoring'),
  getDerivedUrls:   () => ipcRenderer.invoke('getDerivedUrls'),
  manualOpenJitsi:  () => ipcRenderer.invoke('manualOpenJitsi'),
  openExternal:     (url) => ipcRenderer.invoke('openExternal', url),

  onStatus:    (cb) => ipcRenderer.on('status', (_e, p) => cb(p)),
  onIndicator: (cb) => ipcRenderer.on('indicator', (_e, p) => cb(p))
});
