'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSetKey: (provider, key) => ipcRenderer.invoke('settings:set-key', { provider, key }),
  generationSubmit: (request) => ipcRenderer.invoke('generation:submit', request),
  generationPoll: (jobId) => ipcRenderer.invoke('generation:poll', jobId),
  jobsList: () => ipcRenderer.invoke('jobs:list'),
  modelsList: (provider) => ipcRenderer.invoke('models:list', { provider })
});
