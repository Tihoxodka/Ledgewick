import { contextBridge, ipcRenderer } from 'electron';
import type { SetupApi } from '../setup';

const setupApi: SetupApi = {
  start: () => ipcRenderer.invoke('setup:start'),
  findServers: () => ipcRenderer.invoke('setup:find'),
  computers: () => ipcRenderer.invoke('setup:computers'),
  lookAt: (...where) => ipcRenderer.invoke('setup:look-at', ...where),
  install: (talk) => ipcRenderer.send('setup:install', talk),
  stopInstalling: () => ipcRenderer.send('setup:stop'),
  forgetInstallation: () => ipcRenderer.send('setup:forget'),
  onInstallation: (hear) => { ipcRenderer.on('setup:installation', (_e, now) => hear(now)); },
  connect: (address) => ipcRenderer.invoke('setup:connect', address),
  speak: (language) => ipcRenderer.send('setup:speak', language),
  serverLanguage: () => ipcRenderer.invoke('setup:server-language'),
  changeLanguage: (wish) => ipcRenderer.invoke('setup:server-language', wish),
  suggest: (question) => ipcRenderer.invoke('setup:suggest', question),
  picture: () => ipcRenderer.invoke('setup:picture'),
  shots: () => ipcRenderer.invoke('setup:shots'),
  album: (method, path, body) => ipcRenderer.invoke('setup:album', method, path, body),
  albumPicture: (id) => ipcRenderer.invoke('setup:album-picture', id),
  dress: () => ipcRenderer.send('setup:dress'),
  vroidSite: () => ipcRenderer.send('setup:vroid-site'),
  chooseModel: () => ipcRenderer.invoke('setup:choose-model'),
  readyModel: () => ipcRenderer.invoke('setup:ready-model'),
  pickText: () => ipcRenderer.invoke('setup:pick-text'),
  voices: (gender) => ipcRenderer.invoke('setup:voices', gender),
  pickVoice: (mode) => ipcRenderer.invoke('setup:pick-voice', mode),
  cutVoice: (mode, from) => ipcRenderer.invoke('setup:cut-voice', mode, from),
  recording: (mode) => ipcRenderer.invoke('setup:recording', mode),
  tryVoice: (voice) => ipcRenderer.invoke('setup:try-voice', voice),
  onVoiceBusy: (hear) => { ipcRenderer.on('setup:voice-busy', (_e, what) => hear(what)); },
  installVoice: () => ipcRenderer.invoke('setup:install-voice'),
  save: (answers) => ipcRenderer.invoke('setup:save', answers),
  close: () => ipcRenderer.send('setup:close'),
};

contextBridge.exposeInMainWorld('setupApi', setupApi);
