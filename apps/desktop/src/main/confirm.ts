/**
 * A small window that asks before an action.
 *
 * It appears by itself in the middle of the user's work, so an accidental answer must be impossible: it does not take
 * the keyboard from another program, ignores clicks for the first half second, and in a red window Enter does not mean
 * "yes".
 */
import { BrowserWindow, ipcMain, screen } from 'electron';
import { join } from 'node:path';
import { t } from '../i18n/index.ts';
import { LINUX } from './system';

export interface ConfirmRequest {
  /** The name of the character who asks */
  from: string;
  title: string;
  detail: string;
  confirmLabel?: string;
  warning?: boolean;
  anchor?: { x: number; y: number; width: number; height: number };
}

const CONFIRM_TIMEOUT_MS = 60_000;
/** An earlier click was not meant for the window: it has only just appeared under the mouse */
const GUARD_MS = 600;
const WIDTH = 410;
const MIN_HEIGHT = 160;
const MAX_HEIGHT = 460;

let activeWin: BrowserWindow | undefined;
let activeResolve: ((ok: boolean) => void) | undefined;
let activeTimer: NodeJS.Timeout | undefined;
let seq = 0;

function cleanup(result: boolean) {
  clearTimeout(activeTimer);
  activeTimer = undefined;
  const resolve = activeResolve;
  activeResolve = undefined;
  const win = activeWin;
  activeWin = undefined;
  if (win && !win.isDestroyed()) win.destroy();
  resolve?.(result);
}

export function cancelConfirm() {
  if (activeResolve) cleanup(false);
}

function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Next to the character and entirely on the screen */
function placeFor(height: number, anchor: ConfirmRequest['anchor']) {
  if (!anchor) {
    const area = screen.getPrimaryDisplay().workArea;
    return { x: area.x + area.width - WIDTH - 24, y: area.y + 36, width: WIDTH, height };
  }
  const area = screen.getDisplayNearestPoint({ x: anchor.x + anchor.width / 2, y: anchor.y + anchor.height / 2 }).workArea;
  const right = area.x + area.width - WIDTH - 12;
  const left = anchor.x - WIDTH - 14;
  return {
    x: Math.round(Math.min(right, left < area.x + 12 ? anchor.x + anchor.width + 14 : left)),
    y: Math.round(Math.max(area.y + 16, Math.min(anchor.y + 40, area.y + area.height - height - 16))),
    width: WIDTH,
    height,
  };
}

export function askUserConfirmation(req: ConfirmRequest): Promise<boolean> {
  // If a previous question is still open, cancel it
  cancelConfirm();

  return new Promise<boolean>((resolve) => {
    const id = ++seq;
    activeResolve = resolve;

    const win = new BrowserWindow({
      ...placeFor(MIN_HEIGHT, req.anchor),
      ...(LINUX ? {} : { type: 'panel' }), // a click on it does not switch away from the user's program
      acceptFirstMouse: true,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        preload: join(__dirname, '../preload/modal.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    activeWin = win;
    win.setAlwaysOnTop(true, 'floating');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());

    let shownAt = Infinity;
    const channel = `confirm-reply-${id}`;
    ipcMain.on(channel, (_e, ok: boolean) => {
      if (activeWin === win && Date.now() - shownAt >= GUARD_MS) cleanup(ok === true);
    });

    win.on('closed', () => {
      ipcMain.removeAllListeners(channel);
      if (activeWin === win) cleanup(false);
    });

    activeTimer = setTimeout(() => {
      if (activeWin === win) cleanup(false);
    }, CONFIRM_TIMEOUT_MS);

    const accent = req.warning ? '#ef6e6e' : '#e09a46';
    const accentHover = req.warning ? '#f58484' : '#eba856';
    const accentInk = req.warning ? '#1d0707' : '#1a1106';
    const ambient = req.warning ? 'rgba(239, 110, 110, 0.2)' : 'rgba(224, 154, 70, 0.18)';
    const badgeBg = req.warning ? 'rgba(239, 110, 110, 0.18)' : 'rgba(224, 154, 70, 0.18)';
    const badgeBorder = req.warning ? 'rgba(239, 110, 110, 0.48)' : 'rgba(242, 189, 118, 0.48)';
    const badgeText = req.warning ? '#ffaaaa' : '#f7cd8e';
    const confirmLabel = escapeHtml(req.confirmLabel ?? t('button.allow'));
    const html = `<!doctype html>
<html lang="${t('language')}"><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
  <style>
  * { box-sizing: border-box; }
  :root { color-scheme: dark; }
  html, body {
    margin: 0; height: 100%; overflow: hidden; background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }
  .card {
    height: calc(100% - 12px); margin: 6px; padding: 15px 17px 14px;
    border-radius: 18px;
    background:
      radial-gradient(110% 70% at 12% 0%, ${ambient} 0%, transparent 65%),
      linear-gradient(180deg, rgba(22, 27, 39, 0.96) 0%, rgba(12, 16, 23, 0.97) 100%);
    border: 1px solid ${req.warning ? 'rgba(239, 110, 110, 0.36)' : 'rgba(214, 226, 248, 0.16)'};
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 16px 38px rgba(0, 0, 0, 0.52);
    color: #f2f4f8;
    display: flex; flex-direction: column; gap: 11px;
  }
  .head {
    display: flex; align-items: center; gap: 9px;
    font-family: ui-rounded, "SF Pro Rounded", "SF Pro Display", -apple-system, system-ui, sans-serif;
    font-size: 14.5px; font-weight: 660; letter-spacing: -0.01em; line-height: 1.3;
    -webkit-app-region: drag;
  }
  .badge {
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 10.5px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
    background: ${badgeBg};
    border: 1px solid ${badgeBorder};
    color: ${badgeText};
    white-space: nowrap;
  }
  .detail {
    flex: 1; overflow-y: auto; font-size: 12.5px; line-height: 1.48;
    color: #cfd6e4; white-space: pre-wrap; word-break: break-word;
    background: rgba(6, 9, 14, 0.56);
    border: 1px solid rgba(214, 226, 248, 0.09);
    box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.35);
    border-radius: 11px; padding: 10px 12px;
    user-select: text;
  }
  .actions {
    display: flex; justify-content: flex-end; gap: 8px; padding-top: 2px;
    transition: opacity 0.2s;
  }
  button {
    border: 1px solid transparent; border-radius: 10px; padding: 7px 15px;
    font-size: 13px; font-weight: 600; cursor: pointer;
    transition: background 0.14s, transform 0.14s, border-color 0.14s;
  }
  button:active { transform: scale(0.97); }
  body:not(.ready) .actions { opacity: 0.45; }
  /* Keys are hinted only when the window really receives them */
  kbd {
    display: none;
    margin-left: 5px;
    padding: 1px 5px;
    border-radius: 5px;
    font: 600 10.5px/1.2 ui-monospace, "SF Mono", Menlo, monospace;
    background: rgba(0, 0, 0, 0.2);
    opacity: 0.85;
  }
  body.focused kbd { display: inline-block; }
  .cancel {
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.09), rgba(255, 255, 255, 0.045));
    border-color: rgba(214, 226, 248, 0.15);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
    color: #e6ebf4;
  }
  .cancel:hover { background: rgba(255, 255, 255, 0.13); }
  .ok {
    background: linear-gradient(180deg, ${accentHover} 0%, ${accent} 100%);
    border-color: rgba(255, 255, 255, 0.24);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.32), 0 6px 18px -4px ${ambient};
    color: ${accentInk};
  }
  .ok:hover { filter: brightness(1.06); }
</style></head><body>
  <div class="card">
    <div class="head">
      <span class="badge">${req.warning ? t('ask.warning') : escapeHtml(req.from)}</span>
      <span>${escapeHtml(req.title)}</span>
    </div>
    <div class="detail">${escapeHtml(req.detail)}</div>
    <div class="actions">
      <button class="cancel" id="no">${t('button.cancel')}<kbd>Esc</kbd></button>
      <button class="ok" id="yes">${confirmLabel}${req.warning ? '' : '<kbd>↵</kbd>'}</button>
    </div>
  </div>
  <script>
    const send = (ok) => window.modalApi.reply(${JSON.stringify(channel)}, ok);
    document.getElementById('yes').onclick = () => send(true);
    document.getElementById('no').onclick = () => send(false);
    const enterMeansYes = ${JSON.stringify(!req.warning)};
    window.addEventListener('keydown', (e) => {
      if (e.repeat) return;
      if (e.key === 'Escape') send(false);
      else if (e.key === 'Enter') {
        e.preventDefault(); // otherwise Enter would press the focused button
        if (enterMeansYes) send(true);
      }
    });
    const focused = () => document.body.classList.toggle('focused', document.hasFocus());
    window.addEventListener('focus', focused);
    window.addEventListener('blur', focused);
    window.modalApi.onShown(() => setTimeout(() => document.body.classList.add('ready'), ${GUARD_MS}));
  </script>
</body></html>`;

    win.once('ready-to-show', async () => {
      // How much of the text did not fit: the window grows, so that the question is read without scrolling
      const hidden = Number(await win.webContents.executeJavaScript(
        "(() => { const d = document.querySelector('.detail'); return d.scrollHeight - d.clientHeight; })()",
      ).catch(() => 0));
      if (activeWin !== win) return; // the question was cancelled meanwhile
      win.setBounds(placeFor(Math.min(MAX_HEIGHT, MIN_HEIGHT + Math.max(0, hidden)), req.anchor));
      win.showInactive();
      shownAt = Date.now();
      win.webContents.send('modal-shown');
    });
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  });
}
