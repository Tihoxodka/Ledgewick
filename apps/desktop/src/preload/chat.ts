import { contextBridge, ipcRenderer } from 'electron';
import type { ChatApi, ChatSnapshot, TalkMode } from '../settings';

const chatApi: ChatApi = {
  snapshot: () => ipcRenderer.invoke('chat:snapshot'),
  onSnapshot: (cb) => void ipcRenderer.on('chat:snapshot', (_e, snap: ChatSnapshot) => cb(snap)),
  face: () => ipcRenderer.invoke('chat:face'),
  onFace: (cb) => void ipcRenderer.on('chat:face', (_e, picture: string) => cb(picture)),
  picture: (id) => ipcRenderer.invoke('chat:picture', id),
  openPicture: (id) => ipcRenderer.send('chat:picture-open', id),
  savePicture: (id) => ipcRenderer.send('chat:picture-save', id),
  copyPicture: (id) => ipcRenderer.send('chat:picture-copy', id),
  onFocus: (cb) => void ipcRenderer.on('chat:focus', () => cb()),
  send: (text: string) => ipcRenderer.send('chat:send', text),
  interrupt: () => ipcRenderer.send('chat:interrupt'),
  setTalkMode: (mode: TalkMode) => ipcRenderer.send('chat:talk-mode', mode),
  setQuiet: (quiet: boolean) => ipcRenderer.send('chat:quiet', quiet),
  clear: () => ipcRenderer.send('chat:clear'),
  hide: () => ipcRenderer.send('chat:hide'),
};

contextBridge.exposeInMainWorld('chatApi', chatApi);
