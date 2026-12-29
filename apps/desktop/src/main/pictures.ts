/** Pictures she has drawn: a copy in the person's folder, the large view, saving and copying. Those of incognito stay in memory. */
import { BrowserWindow, clipboard, ClipboardItem, dialog, nativeImage, screen } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChatPicture } from '../settings';
import { fileName, keepPicture } from '../picture-files.ts';
import { debugLog } from './debug-log';

const FRAME = 28; // the title bar
const SHARE = 0.85; // of the height of the screen

export class Pictures {
  private folder: string;
  private large?: BrowserWindow;

  constructor(folder: string) {
    this.folder = folder;
  }

  keep(picture: ChatPicture, at = new Date()) {
    try {
      keepPicture(this.folder, picture, at);
    } catch (e) {
      debugLog.log('system', 'picture_not_kept', { level: 'error', msg: (e as NodeJS.ErrnoException).code ?? 'unknown' });
    }
  }

  open(id: string, picture: ChatPicture, beside?: BrowserWindow) {
    this.close();
    const { width, height } = nativeImage.createFromBuffer(Buffer.from(picture.png, 'base64')).getSize();
    if (!width) return;
    const area = (beside ? screen.getDisplayMatching(beside.getBounds()) : screen.getPrimaryDisplay()).workArea;
    const scale = Math.min(1, (area.width * SHARE) / width, (area.height * SHARE - FRAME) / height);
    const win = new BrowserWindow({
      width: Math.round(width * scale),
      height: Math.round(height * scale),
      useContentSize: true,
      minWidth: 200,
      minHeight: 200,
      title: picture.title || 'Ledgewick',
      backgroundColor: '#0c1017',
      fullscreenable: false,
      webPreferences: { preload: join(__dirname, '../preload/chat.js'), contextIsolation: true, nodeIntegration: false },
    });
    win.setAspectRatio(width / height);
    win.setAlwaysOnTop(true, 'floating'); // the talk it is opened from stands there too
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.on('page-title-updated', (e) => e.preventDefault());
    win.webContents.on('before-input-event', (_e, { type, key }) => { if (type === 'keyDown' && key === 'Escape') win.close(); });
    win.on('closed', () => { if (this.large === win) this.large = undefined; });
    this.large = win;
    void win.loadFile(join(__dirname, '../renderer/picture.html'), { hash: id });
  }

  close() {
    this.large?.close();
    this.large = undefined;
  }

  copy(picture: ChatPicture) {
    void clipboard.write([new ClipboardItem({ 'image/png': new Blob([Buffer.from(picture.png, 'base64')], { type: 'image/png' }) })]);
  }

  /** Where the person says, also from incognito: it is their own click */
  async save(picture: ChatPicture, parent?: BrowserWindow) {
    const options = { defaultPath: `${fileName(picture.title)}.png`, filters: [{ name: 'PNG', extensions: ['png'] }] };
    const { filePath } = await (parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options));
    if (!filePath) return;
    try {
      await writeFile(filePath, Buffer.from(picture.png, 'base64'));
    } catch (e) {
      dialog.showErrorBox('Ledgewick', e instanceof Error ? e.message : String(e));
    }
  }
}
