import { contextBridge, ipcRenderer } from 'electron';
import type { DebugApi, DebugEvent, DebugStateSnapshot } from '../settings';

const debugApi: DebugApi = {
  snapshot: () => ipcRenderer.invoke('debug:snapshot'),
  onEvent: (cb) => void ipcRenderer.on('debug:event', (_e, ev: DebugEvent) => cb(ev)),
  onState: (cb) => void ipcRenderer.on('debug:state', (_e, st: Omit<DebugStateSnapshot, 'events'>) => cb(st)),
  setDebugMode: (enabled) => ipcRenderer.send('debug:set-mode', enabled),
  markBug: (note) => ipcRenderer.invoke('debug:mark-bug', note),
  clear: () => ipcRenderer.send('debug:clear'),
  copyRecent: (minutes) => ipcRenderer.invoke('debug:copy-recent', minutes),
  openLogsFolder: () => ipcRenderer.send('debug:open-logs'),
  runTool: (tool, args) => ipcRenderer.invoke('debug:run-tool', tool, args),
  hide: () => ipcRenderer.send('debug:hide'),
};

contextBridge.exposeInMainWorld('debugApi', debugApi);
