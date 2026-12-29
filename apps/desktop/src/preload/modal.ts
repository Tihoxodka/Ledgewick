import { contextBridge, ipcRenderer } from 'electron';

const ALLOWED_PREFIXES = ['confirm-reply-'];

contextBridge.exposeInMainWorld('modalApi', {
  onShown(cb: () => void) {
    ipcRenderer.once('modal-shown', () => cb());
  },
  reply(channel: string, value: unknown) {
    if (typeof channel === 'string' && ALLOWED_PREFIXES.some((p) => channel.startsWith(p))) {
      ipcRenderer.send(channel, value);
    }
  },
});
