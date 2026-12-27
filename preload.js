'use strict';
/* DisplayForge preload by A.R.J. Narrow, explicit bridge only. */
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('displayForge', {
  snapshot: () => ipcRenderer.invoke('df:snapshot'),
  settingsGet: () => ipcRenderer.invoke('df:settings-get'),
  settingsSet: s => ipcRenderer.invoke('df:settings-set', s),
  planCreate: req => ipcRenderer.invoke('df:plan-create', req),
  nightPlanCreate: req => ipcRenderer.invoke('df:night-plan-create', req),
  planApply: (token, confirm) => ipcRenderer.invoke('df:plan-apply', { token, confirm }),
  planCancel: token => ipcRenderer.invoke('df:plan-cancel', { token }),
  planKeep: keepToken => ipcRenderer.invoke('df:plan-keep', { keepToken }),
  planRevert: keepToken => ipcRenderer.invoke('df:plan-revert', { keepToken }),
  planRetry: () => ipcRenderer.invoke('df:plan-retry', {}),
  planResolve: () => ipcRenderer.invoke('df:plan-resolve', {}),
  exportReport: kind => ipcRenderer.invoke('df:export', { kind }),
  openGithub: () => ipcRenderer.invoke('df:open-github'),
});
