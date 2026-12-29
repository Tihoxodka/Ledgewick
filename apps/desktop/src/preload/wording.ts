/** In every window: which words its texts are made of. Main registers it for the whole session. */
import { contextBridge, ipcRenderer } from 'electron';
import type { WordingApi } from '../settings';

const wording: WordingApi = {
  now: ipcRenderer.sendSync('wording'),
  onChange: (hear) => { ipcRenderer.on('wording', (_e, now) => hear(now)); },
};

contextBridge.exposeInMainWorld('wording', wording);
