'use strict';

/**
 * The only bridge between the page and the rest of the app. The page has no
 * Node.js access; it can only call these functions.
 */
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('hyperdeck', {
  getState: () => invoke('deck:get-state'),
  play: () => invoke('deck:play'),
  stop: () => invoke('deck:stop'),
  goToStart: () => invoke('deck:go-to-start'),
  loadClip: (id) => invoke('deck:load-clip', id),
  refreshClips: () => invoke('deck:refresh-clips'),
  reconnect: () => invoke('deck:reconnect'),

  getSettings: () => invoke('settings:get'),
  saveSettings: (settings) => invoke('settings:save', settings),
  discover: () => invoke('discovery:scan'),

  appInfo: () => invoke('app:info'),
  openExternal: (url) => invoke('app:open-external', url),

  onState: (cb) => subscribe('deck:state', cb),
  onTiming: (cb) => subscribe('deck:timing', cb),
  onSettingsChanged: (cb) => subscribe('settings:changed', cb),
  onAction: (cb) => subscribe('ui:action', cb),
  onError: (cb) => subscribe('ui:error', cb),
});
