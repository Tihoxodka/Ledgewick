import {
  app, BrowserWindow, desktopCapturer, dialog, type Display, globalShortcut, ipcMain, Menu,
  type MenuItemConstructorOptions, net, powerMonitor, powerSaveBlocker, screen, session, shell, systemPreferences, Tray, utilityProcess,
} from 'electron';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { outline } from '../debug-sanitize';
import { isLanguage, languageFor, localizeWardrobeCategory, localizeWardrobeItem, type Speaks, t, useGender, useLanguage, useSystem } from '../i18n';
import {
  characterName, type ChatEvent, type DebugEventInput, type DebugStateSnapshot, filterWear, type Front, type MotionsMade,
  groupWardrobe, isWatchIgnoredApp, type MacToolCall, type MacToolResult, type Mode, type Place, putOn,
  type Hearing, type Screenshot, type ScreenText, type ServerSpeaks, type Settings, type SpeechPart, type SpeechRequest, type State, type TalkMode, type VoiceEngine,
  type Wear, type Wording,
} from '../settings';
import { isRightCertificate, keyHeader, takeCode } from '../server-code';
import type { AppChoices, ServerAnswers, VoiceMode } from '../setup';
import { putStressed, stressedForms, stressIn } from '../setup';
import { ChatWindow } from './chat';
import { askUserConfirmation, cancelConfirm } from './confirm';
import { certificateOf, ServerRoute } from './connection';
import { debugLog } from './debug-log';
import { DebugWindow } from './debug-window';
import { Ears, type EarsProcess } from './ears';
import { watchFlowly } from './flowly';
import { findServers, knownComputers } from './find-servers';
import { GnomeWindows } from './gnome-windows';
import { hearReminders } from './linux-reminders';
import { dialogsOnTop, Pointer, pictureOfScreen, SCREEN_BY_HELPER } from './linux-screen';
import { MacAccess } from './mac-access';
import { cancelRunningMacHelpers, MacAssistant } from './mac-assistant';
import { MlxTts } from './mlx-tts';
import { importModel, whatIs } from './model-import';
import { Motions } from './motions';
import { runMail } from './mac-mail';
import { runNativeHelper } from './mac-run';
import { News } from './news';
import { ScreenHelper } from './screen-helper';
import { Search } from './search';
import { when } from './mac-questions';
import { isThisMac, MemoryCopies } from './memory-copies';
import { READY_MODELS, takeReadyModel } from './ready-model';
import { Pictures } from './pictures';
import type { OldServer } from '../servers';
import { SetupWindow } from './setup-window';
import { loadSettings, saveSettings } from './settings-store';
import { cameFromOldName, moveOldData, OLD_NAME } from './old-name';
import { quoted, Shell } from './shell';
import { LINUX } from './system';
import { VoiceSamples } from './voice-samples';
import { incognitoModel } from './vrm-file';
import { wardrobeLabels } from './wardrobe-labels';
import { WatchCapture } from './watch-capture';

const CLICK_MEMORY_MS = 60_000;
const SCREENSHOT_WIDTH = 1280;

let win: BrowserWindow;
let chatWin: ChatWindow | undefined;
let debugWin: DebugWindow | undefined;
let setupWin: SetupWindow | undefined;
/** The server asked for the window of the first start, and it was shown already */
let setupOffered = false;
let tray: Tray;
let settings: Settings;
let state: State = 'offline';
const route = new ServerRoute(() => settings, (cableAnswers) => debugLog.log('ws', 'cable', cableAnswers
  ? { msg: 'The server answers over the cable again' }
  : { level: 'warn', msg: 'The cable is plugged in, but the server does not answer over it. If the server is on, check Ledgewick\'s access to the local network in the macOS settings' }));
let wardrobe: Wear = {};
let macAssistant: MacAssistant;
let macAccess: MacAccess;
let news: News;
let search: Search;
let speech: MlxTts;
let ears: Ears;
let copies: MemoryCopies;
let screenHelper: ScreenHelper;
let watchCapture: WatchCapture;
let motions: Motions;
/** Shortcuts already taken by another program */
let busyShortcuts: string[] = [];
/** What the server said when it connected */
let serverSpeaks: ServerSpeaks = { lesson: true };
let sessionIncognito = false;
/** The server in use, if it is older than this app */
let oldServer: OldServer | null = null;
let sessionWear: Wear | null = null;
/** The model incognito was started with */
let sessionModel: string | null = null;
const ALT_MODEL_FILENAME = '.alt.vrm';
const userFile = (...path: string[]) => join(app.getPath('userData'), ...path);
const settingsFile = () => userFile('settings.json');
const altModelFile = () => userFile('models', ALT_MODEL_FILENAME);
const usualModelFile = () => (settings.modelPath && existsSync(settings.modelPath) ? settings.modelPath : null);
const helper = (name: string) => {
  const ours = LINUX && ['screen', 'mac_tools', 'audio_capture'].includes(name) ? join('linux', name) : name;
  return app.isPackaged ? join(process.resourcesPath, ours) : join(__dirname, '../native', ours);
};
/** Linux has no such permission: where the desktop guards the screen, it asks by itself */
const mayRecordScreen = () => LINUX || systemPreferences.getMediaAccessStatus('screen') === 'granted';

function save(patch: Partial<Settings>) {
  Object.assign(settings, patch);
  try {
    saveSettings(settingsFile(), settings);
  } catch (e) {
    console.error('The settings were not saved:', e);
    debugLog.log('system', 'settings_not_saved', { level: 'error', msg: String(e) });
  }
}

/** The words of every window follow the character and the language of the talk */
const wording = (): Wording => ({ language: settings.language, gender: settings.character.gender, system: LINUX ? 'linux' : 'mac' });
const voiceSample = (gender: Speaks = settings.character.gender) => `ref_${settings.language}${gender === 'male' ? '_male' : ''}`;

function changeWording() {
  useLanguage(settings.language);
  useGender(settings.character.gender);
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send('wording', wording());
  speech.changeSample();
}

function update(patch: Partial<Settings>) {
  if (patch.wear !== undefined) patch = { ...patch, wear: filterWear(patch.wear) };
  if (patch.talkMode !== undefined) patch = { ...patch, listen: patch.talkMode === 'voice' };
  if (patch.mode === 'teacher') {
    patch = { ...patch, watchTogether: false };
    if (sessionIncognito) setSessionIncognito(false);
  }
  if (patch.newsMessages === false || patch.macTools === false) news.forget('messages');
  if (patch.newsMail === false || patch.macTools === false) news.forget('mail');
  if (patch.watchTogether === true) patch = { ...patch, mode: '' };
  const before = wording();
  save(patch);
  if (!isDeepStrictEqual(before, wording())) changeWording();
  debugLog.setEnabled(settings.debugMode);
  if (Object.keys(patch).length > 0) {
    debugLog.log('system', 'settings_update', { level: 'debug', data: patch });
  }
  sendSettings();
  chatWin?.notifySettings();
  debugWin?.notifyState();
  watchClicks(settings.seeScreen);
  syncVoiceEngine();
  syncWatchCapture();
  refreshMenus();
}

/** The server has one language, and the app follows it. In the window of the first start the person decides */
function followServer() {
  const { language, lesson } = serverSpeaks;
  const patch: Partial<Settings> = {};
  if (isLanguage(language) && language !== settings.language && !setupWin?.visible) patch.language = language;
  if (!lesson && settings.mode === 'teacher') patch.mode = '';
  if (Object.keys(patch).length) update(patch);
  else refreshMenus();
}

/** While the person fills in the window of the first start, the character is silent */
const forCharacter = (): Settings => (setupWin?.visible ? { ...settings, quiet: true } : settings);
const sendSettings = () => { if (win && !win.isDestroyed()) win.webContents.send('settings', forCharacter()); };

function setTalkMode(talkMode: TalkMode) {
  update({ talkMode });
  if (talkMode === 'voice') chatWin?.hide();
  else chatWin?.show(true);
}

const LOCK_UNLOAD_MS = 2 * 60_000;

function syncVoiceEngine(immediateUnload = false) {
  if (speech.trying) return; // the window of the first start asks again when it closes
  if (settings.voiceEngine !== 'mlx' || !speech.available) return speech.stop();
  if (settings.quiet || settings.talkMode === 'text' || (suspended && immediateUnload)) {
    speech.cancel();
    speech.unload();
  } else if (suspended) {
    speech.scheduleUnload(LOCK_UNLOAD_MS);
  } else {
    speech.prepare(settings.mode);
  }
}

function setVoiceEngine(engine: VoiceEngine) {
  if (engine === 'mlx') {
    speech.retry();
    if (!speech.available) {
      void dialog.showMessageBox({
        type: 'warning',
        message: t('voice.not-installed'),
        detail: t('voice.not-installed.detail'),
      });
      return update({ voiceEngine: 'server' });
    }
  }
  update({ voiceEngine: engine });
}

async function setHearing(hearing: Hearing) {
  update({ hearing });
  if (hearing === 'server') return ears.stop();
  if (await ears.use() || settings.hearing === 'server') return; // or the person has changed their mind
  update({ hearing: 'server' });
  void dialog.showMessageBox({ type: 'warning', message: t('hearing.failed'), detail: t('hearing.failed.detail') });
}

// --- Window ---

const sizeFor = (height: number) => ({ width: Math.round(height * 0.7), height });

function clampToScreen(x: number, y: number) {
  const { width, height } = sizeFor(settings.height);
  const area = screen.getDisplayNearestPoint({ x: x + width / 2, y: y + height / 2 }).workArea;
  return {
    x: Math.round(Math.max(area.x, Math.min(x, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(y, area.y + area.height - height))),
  };
}

/** The bottom right corner: the coordinates are beyond the edge on purpose, clampToScreen brings them back */
const corner = () => clampToScreen(1e6, 1e6);

function place(position: { x: number; y: number }) {
  win.setBounds({ ...position, ...sizeFor(settings.height) });
}

const CRASHES_IN_A_ROW = 3;
const CRASH_REST_MS = 60_000;
let crashes: number[] = [];

/** An accidental crash: open again at once. Crash after crash: a minute of rest, else it takes the whole processor */
function reloadAfterCrash() {
  const now = Date.now();
  crashes = [...crashes.filter((at) => now - at < CRASH_REST_MS), now];
  setTimeout(() => {
    if (!win.isDestroyed()) win.reload();
  }, crashes.length > CRASHES_IN_A_ROW ? CRASH_REST_MS : 0);
}

function createWindow() {
  win = new BrowserWindow({
    ...(settings.position ? clampToScreen(settings.position.x, settings.position.y) : corner()),
    ...sizeFor(settings.height),
    // Does not take the focus from the program the user works in. On Linux such a window also stands where it is put, above the others
    ...(LINUX ? { focusable: false, skipTaskbar: true } : { type: 'panel' }),
    transparent: true,
    frame: false,
    hasShadow: false,
    resizable: false,
    enableLargerThanScreen: true, // the empty space above the head may go beyond the top of the screen
    acceptFirstMouse: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.setIgnoreMouseEvents(true);
  win.once('ready-to-show', () => win.showInactive());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level < 2) return; // warn=2, error=3
    debugLog.log('ui', 'renderer_console', {
      level: level >= 3 ? 'error' : 'warn',
      msg: message,
      data: { line, sourceId },
    });
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    console.error('The character window crashed:', details.reason);
    debugLog.log('ui', 'render_process_gone', { level: 'error', msg: details.reason, data: details });
    reloadAfterCrash();
  });
  win.loadFile(join(__dirname, '../renderer/index.html'));
}

let suspended = false;
let scheduleCursorPoll: (() => void) | undefined;
/** Linux: the pointer over windows of Wayland */
let pointer: Pointer | undefined;
let gnomeWindows: GnomeWindows | undefined;

/** On Linux the menu belongs to a window of one invisible point which takes the keyboard. Her own window never takes it, so
 *  the menu would not hear Escape, and XWayland does not tell it about a click on a window of Wayland: it would stay there. */
function openMenu(): void {
  const menu = Menu.buildFromTemplate(menuItems());
  if (!LINUX) return menu.popup({ window: win });
  const { x, y } = screen.getCursorScreenPoint();
  const owner = new BrowserWindow({ x, y, width: 1, height: 1, frame: false, transparent: true, hasShadow: false, resizable: false, skipTaskbar: true, alwaysOnTop: true });
  owner.on('blur', () => menu.closePopup(owner));
  let open = false;
  const show = (): void => {
    if (open) return;
    open = true;
    menu.popup({ window: owner, x: 0, y: 0, callback: () => setImmediate(() => owner.destroy()) });
  };
  owner.once('focus', show);
  setTimeout(show, 300); // a desktop may refuse the keyboard to a new window
  owner.focus();
}

function setSuspended(next: boolean, immediateUnload = false) {
  if (suspended === next && !immediateUnload) return;
  suspended = next;
  if (win && !win.isDestroyed()) win.webContents.send('suspended', suspended);
  if (!suspended) scheduleCursorPoll?.();
  syncVoiceEngine(immediateUnload);
  syncWatchCapture();
}

/** Follows the cursor: the character looks at it and decides whether to catch the click. */
function trackCursor() {
  if (SCREEN_BY_HELPER) pointer = new Pointer(helper('screen'), () => { if (!win.isDestroyed()) win.setIgnoreMouseEvents(false); });
  let last = { x: NaN, y: NaN };
  let movedAt = Date.now();
  let cursorTimer: NodeJS.Timeout | undefined;

  const poll = () => {
    cursorTimer = undefined;
    if (suspended || win.isDestroyed()) return;
    const cursor = pointer?.at ?? screen.getCursorScreenPoint();
    const [left, top] = win.getPosition();
    // Relative to the window: it also moves by itself under a still mouse
    const [x, y] = [cursor.x - left, cursor.y - top];
    const now = Date.now();
    if (x !== last.x || y !== last.y) {
      last = { x, y };
      movedAt = now;
      win.webContents.send('cursor', x, y);
    }
    // When the mouse has not moved for more than 5 s, ask 4 times a second instead of 30
    cursorTimer = setTimeout(poll, now - movedAt < 5000 ? 33 : 250);
  };
  scheduleCursorPoll = () => {
    if (!cursorTimer && !suspended && !win.isDestroyed()) {
      movedAt = Date.now();
      cursorTimer = setTimeout(poll, 33);
    }
  };
  scheduleCursorPoll();

  let dragTimer: NodeJS.Timeout | undefined;
  // At quitting the window disappears before the timers stop
  win.once('closed', () => {
    clearTimeout(cursorTimer);
    cursorTimer = undefined;
    scheduleCursorPoll = undefined;
    clearInterval(dragTimer);
    pointer?.stop();
  });
  ipcMain.on('drag', (_e, active: boolean) => {
    clearInterval(dragTimer);
    dragTimer = undefined;
    const [x, y] = win.getPosition();
    if (!active) {
      const position = clampToScreen(x, y);
      // If the character may walk, it finds the height itself: falls or sits down
      place(settings.roam ? { x: position.x, y } : position);
      save({ position });
      return;
    }
    const start = screen.getCursorScreenPoint();
    dragTimer = setInterval(() => {
      const now = screen.getCursorScreenPoint();
      place({ x: x + now.x - start.x, y: y + now.y - start.y });
    }, 8);
  });
  ipcMain.on('move', (_e, x: number, y: number) => {
    if (!dragTimer && !win.isDestroyed()) win.setPosition(Math.round(x) + 0, Math.round(y) + 0); // + 0: Electron does not accept "-0"
  });
  ipcMain.on('save-position', () => {
    if (win.isDestroyed()) return;
    const [x, y] = win.getPosition();
    save({ position: { x, y } });
  });
  // Where the pointer is not known over other windows, she would not notice that it has come to her
  ipcMain.on('hit', (_e, hit: boolean) => win.setIgnoreMouseEvents(!hit && !pointer?.unknown));
}

// --- Other programs' windows ---

/** Where it can walk and sit. No screenshots and no window titles, so no permission is needed. */
async function surroundings(): Promise<Place> {
  const windows = JSON.parse(await screenHelper.query('list').catch(() => '[]'));
  const [x, y] = win.getPosition();
  const area = screen.getDisplayMatching(win.getBounds()).workArea;
  return { area: { x: area.x, y: area.y, w: area.width, h: area.height }, x, y, windows };
}

/** Only the name of the program: neither the title nor the contents of the window */
const front = async (): Promise<Front> => JSON.parse(await screenHelper.query('front').catch(() => '{"app":"","busy":false}'));

/** The program's name and the window title (only for "Watch together", to know which video is on) */
const frontTitle = async (): Promise<{ app: string; title: string }> =>
  JSON.parse(await screenHelper.query('front-title').catch(() => '{"app":"","title":""}'));

let windowWatcher: ChildProcess | undefined;

/** The permanent helper is needed only while the character sits on a window */
function watchWindows(on: boolean) {
  if (!on) {
    windowWatcher?.stdin?.end();
    windowWatcher = undefined;
    return;
  }
  if (windowWatcher) return;
  const child = spawn(helper('screen'), ['watch'], { stdio: ['pipe', 'pipe', 'ignore'] });
  windowWatcher = child;
  child.on('error', (e) => {
    console.error('Watching the windows did not start:', e);
    debugLog.log('ui', 'screen_watch_error', { level: 'error', msg: String(e) });
  });
  child.on('exit', () => { if (windowWatcher === child) windowWatcher = undefined; });
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (windowWatcher === child && !win.isDestroyed()) win.webContents.send('windows', JSON.parse(line));
  });
}

// --- Screen and clicks ---

let clickWatcher: ChildProcess | undefined;
let clicks: { x: number; y: number; at: number }[] = [];

function watchClicks(on: boolean) {
  if (LINUX) return; // a program there does not see clicks into other windows
  if (!on) {
    clickWatcher?.stdin?.end();
    clickWatcher = undefined;
    clicks = [];
    return;
  }
  if (clickWatcher) return;
  // After every build macOS prepares text recognition for half a minute: let it do that in advance
  void readScreen();
  const child = spawn(helper('clicks'), { stdio: ['pipe', 'pipe', 'ignore'] });
  clickWatcher = child;
  child.on('error', (e) => {
    console.error('Watching the clicks did not start:', e);
    debugLog.log('ui', 'clicks_watch_error', { level: 'error', msg: String(e) });
  });
  child.on('exit', () => { if (clickWatcher === child) clickWatcher = undefined; });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const [x, y] = line.split(' ').map(Number);
    clicks = [...clicks.slice(-9), { x, y, at: Date.now() }];
  });
}

async function capture(display: Display, width: number) {
  if (SCREEN_BY_HELPER) return pictureOfScreen(screenHelper, display, width);
  const { size } = display;
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width, height: Math.round((width * size.height) / size.width) },
  });
  const image = sources.find((s) => s.display_id === String(display.id))?.thumbnail;
  return image && !image.isEmpty() ? image : null;
}

let reading: Promise<ScreenText> | undefined;

/** The text of visible windows. While one reading runs, a second one does not start. */
function readScreen(): Promise<ScreenText> {
  if (!settings.seeScreen || !mayRecordScreen()) return Promise.resolve([]);
  reading ??= (async () => {
    const display = screen.getDisplayMatching(win.getBounds());
    const { x, y, width, height } = display.bounds;
    const [windowsRaw, image] = await Promise.all([screenHelper.query('list'), capture(display, width * display.scaleFactor)]);
    if (!image) return [];
    let windows = windowsRaw;
    try {
      const parsed = JSON.parse(windowsRaw) as { app?: string }[];
      const selfName = app.getName().toLowerCase();
      windows = JSON.stringify(parsed.filter((w) => {
        const name = (w.app ?? '').trim().toLowerCase();
        return name !== selfName && name !== 'electron';
      }));
    } catch {
      // keep raw list if parsing fails
    }
    const items = JSON.parse(await screenHelper.run(['read', windows, JSON.stringify([x, y, width, height])], image.toJPEG(95))) as ScreenText;
    return settings.watchTogether ? items.filter((item) => !isWatchIgnoredApp(item.app)) : items;
  })().catch((e) => {
    console.error('The text of the screen was not read:', e.code ?? e.name); // e.message would contain the list of windows
    debugLog.log('ui', 'screen_read_error', { level: 'warn', msg: String(e.code ?? e.name) });
    return [];
  }).finally(() => { reading = undefined; });
  return reading;
}

async function takeScreenshot(): Promise<Screenshot | null> {
  if (!settings.seeScreen && !settings.watchTogether) return null;
  const display = screen.getDisplayMatching(win.getBounds());
  const { width, height } = display.size;
  let jpeg: Buffer | null = null;
  if (settings.watchTogether) jpeg = await watchCapture.shot(SCREENSHOT_WIDTH, 0.75);
  if (!jpeg) {
    if (settings.watchTogether && isWatchIgnoredApp((await frontTitle()).app)) return null;
    const image = await capture(display, SCREENSHOT_WIDTH);
    if (!image) return null;
    jpeg = image.toJPEG(75);
  }
  // In a video a circle looks like something shown there, and a click only stops it or moves it on
  if (settings.watchTogether) return { jpeg, clicks: [] };
  const since = Date.now() - CLICK_MEMORY_MS;
  return {
    jpeg,
    clicks: clicks
      .filter((c) => c.at > since)
      .map((c) => ({ x: (c.x - display.bounds.x) / width, y: (c.y - display.bounds.y) / height }))
      .filter((c) => c.x >= 0 && c.x <= 1 && c.y >= 0 && c.y <= 1),
  };
}

async function toggleSeeScreen(on: boolean) {
  if (on && (LINUX ? !settings.seeScreen : !mayRecordScreen())) {
    const { response } = await dialog.showMessageBox({
      message: t('screen.allow'),
      detail: t('screen.allow.detail'),
      buttons: [t('button.continue'), t('button.cancel')],
      cancelId: 1,
    });
    if (response === 1) return update({});
    if (LINUX) return update({ seeScreen: true });
    // The first call shows the system's question, later ones show nothing
    await desktopCapturer.getSources({ types: ['screen'] }).catch(() => {});
    if (systemPreferences.getMediaAccessStatus('screen') === 'denied') {
      shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
    }
  }
  update({ seeScreen: on });
}

// --- "Watch together" ---

function syncWatchCapture() {
  if (settings.watchTogether && !settings.quiet && !suspended && settings.mode !== 'teacher') watchCapture.start();
  else watchCapture.stop();
}

function noScreenAudio() {
  update({ watchTogether: false });
  void dialog.showMessageBox({
    type: 'warning',
    message: t('watch.permission'),
    detail: t('watch.permission.detail', { name: settings.character.name }),
    buttons: LINUX ? [t('button.close')] : [t('button.settings'), t('button.close')],
    cancelId: LINUX ? 0 : 1,
  }).then(({ response }) => {
    if (response === 0 && !LINUX) void shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  });
}

async function toggleWatchTogether(on: boolean) {
  if (on && !mayRecordScreen()) {
    const { response } = await dialog.showMessageBox({
      message: t('watch.turn-on'),
      detail: t('watch.turn-on.detail', { name: settings.character.name }),
      buttons: [t('button.continue'), t('button.cancel')],
      cancelId: 1,
    });
    if (response === 1) return update({});
    await desktopCapturer.getSources({ types: ['screen'] }).catch(() => {});
    if (systemPreferences.getMediaAccessStatus('screen') === 'denied') {
      void shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
      return update({});
    }
  }
  update({ watchTogether: on });
}

/** Whether anything has changed in Messages: a look at two files costs nothing */
function messagesStamp(): string | undefined {
  try {
    return ['chat.db', 'chat.db-wal'].map((name) => {
      const file = statSync(join(homedir(), 'Library/Messages', name), { throwIfNoEntry: false });
      return file ? `${file.mtimeMs}/${file.size}` : '-';
    }).join(' ');
  } catch {
    return undefined; // no access: the helper will say so
  }
}

function cancelMacTools() {
  cancelConfirm();
  cancelRunningMacHelpers();
}

// --- The window of the first start ---

function setupChoices(): AppChoices {
  const { height, roam, talkMode, headphones, proactive, proactiveMinutes, tease, seeScreen, macTools, confirmMode, voiceEngine } = settings;
  return {
    height, roam, talkMode, headphones, proactive, proactiveMinutes, tease, seeScreen, macTools, confirmMode, voiceEngine,
    search: settings.askClaude ? settings.searchProvider : '',
  };
}

/** The voice on the Mac reads the stressed names when it starts */
async function saveStress(person: ServerAnswers['person']) {
  const at = stressIn(person.stressed_names, person.name);
  if (at === undefined) return;
  const file = userFile('tts', 'stress.txt');
  const words = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const forms = await setupWin!.forms(person.name);
  const next = putStressed(words, stressedForms(person.name, at, forms, t('setup.vowels')));
  if (next === words || !speech.installed) return;
  writeFileSync(file, next, { mode: 0o600 });
  speech.stop();
}

/** The words in the recording of a voice: from the ears of this Mac or of the server. They are written nowhere on the way */
async function wordsIn(samples: Int16Array): Promise<string> {
  const here = ears.ready ? await ears.hear(Float32Array.from(samples, (x) => x / 32_768)) : null;
  return here ?? await heardByServer(await route.pick(), samples, 15_000) ?? ''; // an older server cannot do it
}

/** Later than this the words do not help to find the end of a phrase, see renderer/phrase-end.ts */
const HEAR_LIMIT_MS = 700;

/** null: it cannot, or there was no answer in time */
async function heardByServer(address: string, samples: Int16Array, limitMs: number): Promise<string | null> {
  const url = new URL('/hearing', address.replace(/^ws/, 'http'));
  const res = await net.fetch(url.href, { method: 'POST', headers: { 'X-Ledgewick-App': '1' }, body: new Uint8Array(samples.slice().buffer), signal: AbortSignal.timeout(limitMs) });
  return res.ok ? (await res.json() as { text: string }).text : null;
}

/** Puts the Python with the voice on this Mac, see tools/voice.sh. '' or what went wrong */
let voiceInstallation: Promise<string> | undefined;
function installVoice(): Promise<string> {
  return voiceInstallation ??= new Shell().run(`exec sh ${quoted(helper('voice.sh'))}`)
    .then(({ code, out, errors }) => (code === 0 ? '' : `${errors}\n${out}`.trim().split('\n').at(-1) || String(code)), String)
    .then((problem) => {
      if (problem) debugLog.log('tts', 'voice_not_installed', { level: 'error', msg: problem });
      voiceInstallation = undefined;
      speech.retry();
      return problem;
    });
}

async function takeSetup(answers: ServerAnswers, { search: provider, seeScreen, ...choices }: AppChoices) {
  await saveStress(answers.person).catch((e) => debugLog.log('tts', 'stress_not_saved', { level: 'warn', msg: String(e) }));
  if (settings.reminderList === settings.character.name) save({ reminderList: '' }); // it follows the name from now on
  update({ ...choices, welcomed: true });
  place(clampToScreen(...(win.getPosition() as [number, number])));
  if (choices.talkMode === 'voice') chatWin?.hide();
  else chatWin?.show(false);
  win.webContents.send('set-up');
  // These two ask questions of their own
  if (seeScreen !== settings.seeScreen) await toggleSeeScreen(seeScreen);
  await search.use(provider);
}

// --- The server ---

/** The certificate from the code is right for our server, everything else is checked as usual */
function trustServer() {
  session.defaultSession.setCertificateVerifyProc(({ hostname, certificate }, answer) => {
    const ours = [settings.wsUrl, settings.cableUrl].some((url) => URL.canParse(url) && new URL(url).hostname === hostname);
    answer(ours && isRightCertificate(certificate.data, settings.serverCode) ? 0 : -3); // -3: as Chromium itself decides
  });
}

/** The person has typed an address, perhaps with a code after it. false: the code is of another server */
async function setServerUrl(address: string): Promise<boolean> {
  const { wsUrl, serverCode: typed } = takeCode(address);
  const serverCode = typed || (wsUrl === settings.wsUrl ? settings.serverCode : ''); // checked again: the code is known already
  if (serverCode) {
    // Chromium remembers a refused certificate for half an hour, so a wrong code must not get as far as that
    const certificate = await certificateOf(wsUrl);
    if (certificate && !isRightCertificate(certificate, serverCode)) return false;
  }
  // The cable goes to the server that was here before
  update({ wsUrl, serverCode, ...(wsUrl === settings.wsUrl ? {} : { cableUrl: '' }) });
  return true;
}

/** The server makes a copy at night, and the app may stay open for weeks */
const COPY_EVERY_MS = 6 * 3_600_000;

function takeCopy() {
  if (!isThisMac(route.url || settings.wsUrl)) void copies.take();
}

function openMemory() {
  const page = new URL('/memory', (route.url || settings.wsUrl).replace(/^ws/, 'http')).href;
  if (!settings.serverCode) return void shell.openExternal(page);
  // The browser does not know this certificate and has no key
  const window = new BrowserWindow({ width: 1000, height: 800, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (e) => e.preventDefault());
  void window.loadURL(page);
}

// --- Menu ---

async function takeModel(path: string) {
  try {
    update({ modelPath: importModel(path, userFile('models')) });
    void offerPortrait();
  } catch (e) {
    await dialog.showMessageBox({ type: 'warning', message: t('model.wrong'), detail: e instanceof Error ? e.message : String(e) });
  }
}

/** She looks different now: the pictures of her are drawn by a portrait, and the old one is kept until the person makes another */
async function offerPortrait() {
  if (!await setupWin?.needsPortrait()) return;
  const { response } = await dialog.showMessageBox({
    message: t('portrait.offer'),
    detail: t('portrait.offer.detail'),
    buttons: [t('portrait.offer.yes'), t('portrait.offer.no')],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) setupWin?.show('model');
}

/** After every connection: the person may have a new app and still the old server. It is said once for a version, the menu keeps it */
async function checkServerVersion() {
  const old = await setupWin?.oldServer();
  if (old === undefined) return;
  oldServer = old;
  refreshMenus();
  if (!old || !settings.welcomed || setupWin?.visible || settings.toldOldServer === old.to) return;
  save({ toldOldServer: old.to });
  const { response } = await dialog.showMessageBox({
    message: t('update.title'),
    detail: t('update.offer', { from: old.from || t('update.before'), to: old.to }),
    buttons: [t('update.open'), t('portrait.offer.no')],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) setupWin?.show('update');
}

const SHOTS_MS = 10_000;

/** She as the talking model sees her to describe her. Never the look of incognito */
async function takeShots(): Promise<string[] | null> {
  if (win.isDestroyed() || sessionIncognito || !usualModelFile()) return null;
  return new Promise((done) => {
    const timer = setTimeout(() => finish(null), SHOTS_MS);
    const finish = (shots: string[] | null) => {
      clearTimeout(timer);
      ipcMain.removeAllListeners('shots');
      done(shots);
    };
    ipcMain.removeAllListeners('shots');
    ipcMain.once('shots', (_e, shots: string[] | null) => finish(shots));
    win.webContents.send('take-shots');
  });
}

async function chooseReadyModel() {
  try {
    update({ modelPath: await takeReadyModel(READY_MODELS[0], userFile('models'), (url, signal) => net.fetch(url, { signal })) });
    void offerPortrait();
  } catch (e) {
    await dialog.showMessageBox({ type: 'warning', message: t('model.not-taken'), detail: e instanceof Error ? e.message : String(e) });
  }
}

async function chooseModel() {
  const { filePaths } = await dialog.showOpenDialog({
    title: t('model.choose'),
    filters: [{ name: 'VRM, GLB', extensions: ['vrm', 'glb'] }],
    properties: ['openFile'],
  });
  if (filePaths[0]) await takeModel(filePaths[0]);
}

/** Files dropped on the character: what each of them is says the file itself */
async function takeFiles(paths: string[]) {
  const about = paths.map((path) => ({ path, what: whatIs(path) }));
  const model = about.find(({ what }) => what === 'model' || what === 'both');
  const both = model?.what === 'both' && (await dialog.showMessageBox({
    message: t('drop.model-or-motions', { file: basename(model.path) }),
    buttons: [t('drop.model'), t('drop.motions')],
    defaultId: 0,
  })).response === 1;
  if (model && !both) await takeModel(model.path);
  await motions.add(about.filter((one) => one.what !== 'model' && (one !== model || both)).map(({ path }) => path));
}

/** Mandatory mutually exclusive wardrobe groups (rendered as radio items so they cannot be toggled off completely). */
const MANDATORY_RADIO_GROUPS = new Set([
  'clothes/top',
  'clothes/bottom',
  'clothes/shoes',
  'clothes/style',
  'hair/style',
  'hair/color',
  'face/makeup',
  'face/eyes',
]);

function wardrobeMenu(): MenuItemConstructorOptions[] {
  // Underwear is hidden from the appearance menu in all profiles
  const visible = Object.fromEntries(
    Object.entries(sessionIncognito ? wardrobe : filterWear(wardrobe))
      .filter(([key]) => !key.startsWith('underwear/')),
  );
  const currentWear = sessionIncognito
    ? (sessionWear ?? {})
    : settings.wear;
  const labels = wardrobeLabels(userFile('models', 'wardrobe.json'));
  const itemControl = (key: string, fallbackLabel: string, worn: boolean): MenuItemConstructorOptions => {
    const group = key.split(': ')[0];
    const isRadio = key.includes(': ') && MANDATORY_RADIO_GROUPS.has(group);
    return {
      label: labels[key] ?? localizeWardrobeItem(key, fallbackLabel),
      type: isRadio ? 'radio' : 'checkbox',
      checked: currentWear[key] ?? worn,
      click: (i) => {
        const nextOn = isRadio ? true : i.checked;
        if (sessionIncognito) {
          sessionWear = putOn(visible, currentWear, key, nextOn);
          if (win && !win.isDestroyed()) win.webContents.send('session-wear', sessionWear);
          refreshMenus();
        } else {
          update({ wear: putOn(visible, settings.wear, key, nextOn) });
        }
      },
    };
  };
  const items: MenuItemConstructorOptions[] = [];
  for (const { category, items: entries } of groupWardrobe(visible)) {
    const controls = entries.map(({ key, label, worn }) => itemControl(key, label, worn));
    if (category) items.push({ label: localizeWardrobeCategory(category), submenu: controls });
    else items.push(...controls);
  }
  if (items.length > 0) {
    items.push(
      { type: 'separator' },
      {
        label: t('menu.reset'),
        enabled: sessionIncognito ? true : Object.keys(filterWear(settings.wear)).length > 0,
        click: () => {
          if (sessionIncognito) {
            sessionWear = null;
            if (win && !win.isDestroyed()) win.webContents.send('session-wear', sessionWear);
            refreshMenus();
          } else {
            update({ wear: {} });
          }
        },
      },
    );
  }
  return items;
}

const statusText = () => (state === 'speaking' && settings.talkMode === 'text' ? t('state.answering') : t(`state.${state}`));
const onCable = () => Boolean(settings.cableUrl) && route.url === settings.cableUrl && state !== 'offline';

function menuItems() {
  const lastCopy = copies.days().at(-1);
  const radio = <K extends 'height' | 'proactiveMinutes'>(key: K, options: [string, number][]) =>
    options.map(([label, value]) => ({
      label,
      type: 'radio' as const,
      checked: settings[key] === value,
      click: () => {
        update({ [key]: value });
        if (key === 'height') place(clampToScreen(...(win.getPosition() as [number, number])));
      },
    }));
  const talkModeItem = (label: string, mode: TalkMode): MenuItemConstructorOptions => ({
    label,
    type: 'radio',
    checked: settings.talkMode === mode,
    click: () => setTalkMode(mode),
  });
  const statusPrefix = settings.quiet
    ? t('menu.quiet')
    : settings.talkMode === 'text'
      ? t('menu.text-only')
      : settings.talkMode === 'text_voice'
        ? t('menu.writing-to-voice')
        : '';
  const items: MenuItemConstructorOptions[] = [
    { label: [statusPrefix, statusText(), onCable() && t('state.cable')].filter(Boolean).join(' · '), enabled: false },
    {
      label: chatWin?.visible ? t('menu.chat.hide') : t('menu.chat.show'),
      accelerator: 'CmdOrCtrl+Shift+M',
      click: () => chatWin?.toggle(),
    },
    {
      label: t('menu.talk-mode'),
      submenu: [
        talkModeItem(t('menu.talk-mode.voice'), 'voice'),
        talkModeItem(t('menu.talk-mode.text_voice'), 'text_voice'),
        talkModeItem(t('menu.talk-mode.text'), 'text'),
      ],
    },
    { label: t('menu.quiet'), type: 'checkbox', checked: settings.quiet, click: (i) => update({ quiet: i.checked }) },
    { label: t('menu.watch'), type: 'checkbox', checked: settings.watchTogether, click: (i) => void toggleWatchTogether(i.checked) },
    { label: t('menu.lesson'), type: 'checkbox', visible: serverSpeaks.lesson, checked: settings.mode === 'teacher', click: (i) => update({ mode: i.checked ? 'teacher' : '' }) },
    { type: 'separator' },
    {
      label: t('menu.headphones'),
      type: 'checkbox',
      checked: settings.headphones,
      enabled: settings.talkMode === 'voice',
      click: (i) => update({ headphones: i.checked }),
    },
    { label: t('menu.proactive'), type: 'checkbox', checked: settings.proactive, click: (i) => update({ proactive: i.checked }) },
    {
      label: t('menu.pause'),
      submenu: radio('proactiveMinutes', [[t('menu.minutes.5'), 5], [t('menu.minutes.10'), 10], [t('menu.minutes.20'), 20], [t('menu.minutes.40'), 40]]),
    },
    { label: t('menu.no-teasing'), type: 'checkbox', checked: !settings.tease, click: (i) => update({ tease: !i.checked }) },
    { label: t('menu.news'), submenu: macAccess.newsMenu() },
    { label: t('menu.see-screen'), type: 'checkbox', checked: settings.seeScreen, click: (i) => void toggleSeeScreen(i.checked) },
    { label: t('menu.mac-access'), submenu: [...gnomeWindows?.menu() ?? [], ...macAccess.menu()] },
    ...search.menu(),
    {
      label: t('menu.voice'),
      visible: !LINUX, // only a Mac can speak by itself
      submenu: [
        {
          label: t('menu.voice.local'),
          type: 'radio',
          checked: settings.voiceEngine === 'mlx' && speech.available,
          enabled: speech.installed,
          click: () => setVoiceEngine('mlx'),
        },
        {
          label: t('menu.voice.server'),
          type: 'radio',
          checked: settings.voiceEngine === 'server' || !speech.available,
          click: () => setVoiceEngine('server'),
        },
      ],
    },
    {
      label: t('menu.hearing'),
      submenu: [
        {
          label: ears.progress === undefined ? t('menu.hearing.mac') : t('menu.hearing.getting', { percent: ears.progress }),
          type: 'radio',
          checked: settings.hearing === 'mac',
          click: () => void setHearing('mac'),
        },
        { label: t('menu.hearing.server'), type: 'radio', checked: settings.hearing === 'server', click: () => void setHearing('server') },
      ],
    },
    { label: t('menu.setup'), click: () => setupWin?.show() },
    ...(oldServer ? [{ label: t('update.open'), click: () => setupWin?.show('update') }] : []),
    { label: t('menu.memory'), click: openMemory },
    ...(lastCopy ? [{ label: t('menu.copy', { day: when(lastCopy) }), click: () => shell.showItemInFolder(userFile('copies', `ledgewick-${lastCopy}.tar.gz`)) }] : []),
    { label: t('menu.pictures'), visible: existsSync(userFile('pictures')), click: () => void shell.openPath(userFile('pictures')) },
    {
      label: t('menu.debug'),
      submenu: [
        {
          label: debugWin?.visible ? t('menu.inspector.hide') : 'Live Inspector…',
          accelerator: 'CmdOrCtrl+Shift+D',
          click: () => debugWin?.toggle(),
        },
        {
          label: t('menu.bug'),
          accelerator: 'CmdOrCtrl+Shift+B',
          click: () => triggerBugMark(''),
        },
        { type: 'separator' },
        {
          label: t('menu.logs'),
          type: 'checkbox',
          checked: settings.debugMode,
          click: (i) => update({ debugMode: i.checked }),
        },
        {
          label: t('menu.logs.open'),
          click: () => void shell.openPath(debugLog.logsDir),
        },
        { label: t('menu.shortcuts-taken', { shortcuts: busyShortcuts.join(', ') }), enabled: false, visible: busyShortcuts.length > 0 },
        { type: 'separator' },
        {
          label: t('menu.incognito'),
          type: 'checkbox',
          checked: sessionIncognito,
          click: (i) => setSessionIncognito(i.checked),
        },
      ],
    },
    { type: 'separator' },
    { label: t('menu.size'), submenu: radio('height', [[t('menu.size.small'), 440], [t('menu.size.medium'), 640], [t('menu.size.big'), 900]]) },
    {
      label: t('menu.look'),
      visible: Object.keys(sessionIncognito ? wardrobe : filterWear(wardrobe)).length > 0,
      submenu: wardrobeMenu(),
    },
    {
      label: t('menu.actions'),
      submenu: [
        { label: t('gesture.hair'), click: () => win.webContents.send('gesture', 'hairFlip', 'warm') },
        { label: t('gesture.sure'), click: () => win.webContents.send('gesture', 'coolPride', 'proud') },
        { label: t('gesture.turn'), click: () => win.webContents.send('gesture', 'catwalkTwist', 'warm') },
        { label: t('gesture.model'), click: () => win.webContents.send('gesture', 'modelPose', 'warm') },
        { label: t('gesture.stretch'), click: () => win.webContents.send('gesture', 'slowStretch', 'relaxed') },
        { label: t('gesture.kiss'), click: () => win.webContents.send('gesture', 'blowKiss', 'warm') },
      ],
    },
    { label: t('menu.motions'), submenu: motions.menu() },
    { label: t('menu.stay'), type: 'checkbox', checked: !settings.roam, click: (i) => update({ roam: !i.checked }) },
    { label: t('menu.corner'), click: () => { const position = corner(); place(position); update({ position }); } },
    { label: t('menu.model'), click: () => void chooseModel() },
    { type: 'separator' },
    { label: t('menu.quit'), role: 'quit' },
  ];
  return items;
}

/** One menu in the menu bar, in the Dock and on a right click */
function refreshMenus() {
  const items = menuItems();
  const mode = settings.quiet
    ? t('menu.quiet')
    : settings.mode === 'teacher'
      ? 'Svenska'
      : settings.watchTogether
        ? t('tray.watch')
        : settings.talkMode === 'text'
          ? t('tray.chat')
          : settings.talkMode === 'text_voice'
            ? t('tray.text')
            : '';
  if (LINUX) tray.setToolTip(['Ledgewick', mode].filter(Boolean).join(' · ')); // no text beside the icon there
  else tray.setTitle(mode);
  tray.setContextMenu(Menu.buildFromTemplate(items));
  // macOS adds "Quit" to the Dock menu itself
  app.dock?.setMenu(Menu.buildFromTemplate(items.slice(0, -2)));
}

// --- Debugging ---

function debugStateSnapshot(): Omit<DebugStateSnapshot, 'events'> {
  return {
    debugMode: settings.debugMode,
    state,
    status: statusText(),
    wsUrl: route.url || settings.wsUrl,
    mode: settings.mode,
    talkMode: settings.talkMode,
    quiet: settings.quiet,
    watchTogether: settings.watchTogether,
    voiceEngine: settings.voiceEngine,
    searchProvider: settings.searchProvider,
    macTools: settings.macTools,
    confirmMode: settings.confirmMode,
    logFile: debugLog.currentLogFile,
    permissions: macAccess.permissions,
  };
}

function setSessionIncognito(next: boolean) {
  if (sessionIncognito === next) return;
  const model = next ? incognitoModel([altModelFile(), ...(settings.incognitoModel ? [settings.incognitoModel] : [])]) : sessionModel;
  if (next && !model) {
    refreshMenus(); // the tick in the menu has already switched itself
    void dialog.showMessageBox({
      type: 'info',
      message: t('incognito.no-model'),
      detail: t('incognito.no-model.detail'),
    });
    return;
  }
  if (next && settings?.mode === 'teacher') update({ mode: '' });
  const reload = model !== usualModelFile();
  sessionIncognito = next;
  sessionModel = next ? model : null;
  sessionWear = null;
  speech.cancel();
  if (!next) search.cancel();
  debugLog.setMuted(next);
  chatWin?.setIncognito(next);
  if (win && !win.isDestroyed()) {
    win.webContents.send('session-wear', sessionWear);
    win.webContents.send('session-profile', sessionIncognito, reload);
  }
  refreshMenus();
}

function triggerBugMark(note: string): string {
  const { traceId } = debugLog.markBug(note, {
    state,
    mode: settings.mode,
    talkMode: settings.talkMode,
    quiet: settings.quiet,
    watchTogether: settings.watchTogether,
    voiceEngine: settings.voiceEngine,
    macTools: settings.macTools,
    confirmMode: settings.confirmMode,
    suspended,
    permissions: macAccess.permissions,
  });
  if (win && !win.isDestroyed()) {
    win.webContents.send('debug-mark', { traceId, note });
  }
  return traceId;
}

async function runTrackedMacTool(call: MacToolCall): Promise<MacToolResult> {
  const t0 = Date.now();
  debugLog.log('mac_tools', 'exec_start', {
    traceId: call.traceId,
    msg: `${call.tool}`,
    data: { id: call.id, tool: call.tool, args: outline(call.args), category: call.category },
    live: { args: call.args },
  });
  try {
    const res = await macAssistant.execute(call);
    const ms = Date.now() - t0;
    debugLog.log('mac_tools', 'exec_done', {
      level: res.ok ? 'info' : (res.cancelled ? 'warn' : 'error'),
      traceId: call.traceId,
      ms,
      msg: `${call.tool}: ${res.ok ? 'ok' : (res.error ?? 'error')}`,
      data: {
        id: call.id,
        tool: call.tool,
        ok: res.ok,
        error: res.error,
        permission: res.permission,
        cancelled: res.cancelled,
        data: outline(res.data),
      },
      live: { data: res.data },
    });
    return res;
  } catch (e) {
    const ms = Date.now() - t0;
    const msg = e instanceof Error ? e.message : String(e);
    debugLog.log('mac_tools', 'exec_throw', { level: 'error', traceId: call.traceId, ms, msg: `${call.tool}: ${msg}`, data: e });
    return { ok: false, error: msg };
  }
}

function registerShortcuts() {
  const shortcuts: Record<string, () => void> = {
    M: () => chatWin?.toggle(),
    D: () => debugWin?.toggle(),
    B: () => { triggerBugMark(''); },
  };
  busyShortcuts = Object.entries(shortcuts)
    .filter(([key, run]) => !globalShortcut.register(`CommandOrControl+Shift+${key}`, run))
    .map(([key]) => `${LINUX ? 'Ctrl+Shift+' : '⌘⇧'}${key}`);
  if (busyShortcuts.length === 0) return;
  debugLog.log('ui', 'shortcuts_busy', { level: 'error', msg: `Taken by another program: ${busyShortcuts.join(', ')}` });
  refreshMenus();
}

// --- Start ---

process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err);
  debugLog.log('system', 'uncaught_exception', { level: 'error', msg: err.message, data: err });
});
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason);
  debugLog.log('system', 'unhandled_rejection', {
    level: 'error',
    msg: reason instanceof Error ? reason.message : String(reason),
    data: reason,
  });
});

// Through the browser's debugging port any program could control our windows. There is no build switch for it
if (app.isPackaged && ['remote-debugging-port', 'remote-debugging-pipe'].some((name) => app.commandLine.hasSwitch(name))) app.exit(1);

// A copy started from the sources is for trying things: it never takes the settings and the server of the installed app. The lock holds within
// one folder of data, so such a copy could stand on the screen beside it
if (!app.isPackaged && !app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', `${app.getPath('userData')} from sources`);

// A window on Wayland cannot choose its place, and the character walks. So all windows go through XWayland, which every such desktop has. Electron
// chooses before this code runs, so without the flag the app starts once more. The entry in the menu of programs has it, see electron-builder.yml
if (SCREEN_BY_HELPER && !process.argv.some((one) => one.startsWith('--ozone-platform'))) { // hasSwitch also sees what Electron has added
  // The files of an AppImage are gone when it ends. Not app.relaunch: it forbids the new process more rights, and the sandbox does not start
  spawn(process.env.APPIMAGE || process.execPath, ['--ozone-platform=x11', ...process.argv.slice(1)], { detached: true, stdio: 'inherit' }).unref();
  app.exit();
}

// Before the lock: it lies in the folder of data
if (!moveOldData(app.getPath('userData'))) app.exit();
// Electron names the key in the keychain after the app while it starts. The token was encrypted with the key of the old name
if (cameFromOldName(app.getPath('userData'))) {
  const [name, folder] = [app.getName(), app.getPath('userData')];
  app.setName(OLD_NAME);
  app.setPath('userData', folder);
  void app.whenReady().then(() => app.setName(name));
}

// No second start: the character is already on the screen
const onlyOne = app.requestSingleInstanceLock();
if (!onlyOne) app.quit();
app.on('second-instance', () => {
  if (win && !win.isDestroyed()) win.showInactive();
  chatWin?.show(true);
});

if (onlyOne) app.whenReady().then(() => {
  useSystem(LINUX ? 'linux' : 'mac');
  if (LINUX) dialogsOnTop();
  const loaded = loadSettings(settingsFile(), languageFor(app.getPreferredSystemLanguages()));
  settings = loaded.settings;
  useLanguage(settings.language);
  useGender(settings.character.gender);
  debugLog.open(userFile('logs'));
  debugLog.setEnabled(settings.debugMode);
  if (loaded.problem) {
    console.error(loaded.problem);
    debugLog.log('system', 'settings_problem', { level: 'error', msg: loaded.problem });
  }
  debugLog.log('system', 'app_ready', {
    msg: `Ledgewick started (debugMode=${settings.debugMode}, ws=${settings.wsUrl})`,
    data: { version: app.getVersion(), packaged: app.isPackaged, wsUrl: settings.wsUrl, voiceEngine: settings.voiceEngine },
  });

  session.defaultSession.setPermissionRequestHandler(async (_wc, permission, callback) =>
    callback(permission === 'media' && (LINUX || await systemPreferences.askForMediaAccess('microphone'))));

  macAssistant = new MacAssistant({
    helperPath: helper('mac_tools'),
    getSettings: () => ({
      macTools: settings.macTools,
      reminderList: settings.reminderList || settings.character.name,
      writableDirs: settings.writableDirs,
      confirmMode: settings.confirmMode,
      searchProvider: settings.searchProvider,
      askClaude: settings.askClaude,
      seeScreen: settings.seeScreen,
    }),
    confirm: (title, detail, opts) => askUserConfirmation({
      from: settings.character.name,
      title,
      detail,
      confirmLabel: opts?.confirmLabel,
      warning: opts?.warning,
      anchor: win && !win.isDestroyed() ? win.getBounds() : undefined,
    }),
    openPath: (targetPath) => shell.openPath(targetPath),
    openLink: (url) => shell.openExternal(url),
    trash: (targetPath) => shell.trashItem(targetPath),
    askCloud: (prompt) => search.askDocument(prompt),
  });
  motions = new Motions({ folder: userFile('motions'), window: () => win, onChange: refreshMenus });
  news = new News({
    file: userFile('news.json'),
    wanted: () => {
      const on = settings.macTools && !sessionIncognito;
      return { messages: on && settings.newsMessages && !LINUX, mail: on && settings.newsMail };
    },
    native: (cmd, args) => runNativeHelper(helper('mac_tools'), cmd, args, 10_000),
    mail: (cmd, args) => {
      const native = (c: string, a: Record<string, unknown>) => runNativeHelper(helper('mac_tools'), c, a, 10_000);
      return LINUX ? native(cmd, args) : runMail(cmd, args, native);
    },
    stamp: messagesStamp,
    onChange: () => refreshMenus(),
  });
  macAccess = new MacAccess({ assistant: macAssistant, news, settings: () => settings, update, onPermissions: refreshMenus });
  watchFlowly(sendSettings); // the window tells the server about the tools after every change
  search = new Search({ tokenFile: userFile('claude-token'), settings: () => settings, update });
  screenHelper = new ScreenHelper(helper('screen'));
  speech = new MlxTts({
    python: userFile('tts', 'venv', 'bin', 'python'),
    script: helper('tts_worker.py'),
    dataDir: userFile('tts'),
    sample: voiceSample,
    onBroken: () => update({}), // the server speaks from now on, until the voice is chosen in the menu again
  });
  const fromServer = async (path: string, signal: AbortSignal) =>
    // Not the fetch of Node: only this one knows the certificate of the server
    net.fetch(new URL(path, (await route.pick()).replace(/^ws/, 'http')).href, { headers: { 'X-Ledgewick-App': '1' }, signal });
  copies = new MemoryCopies({ folder: userFile('copies'), get: fromServer, onChange: refreshMenus });
  setInterval(takeCopy, COPY_EVERY_MS);
  ears = new Ears({
    folder: userFile('hearing'),
    start: () => utilityProcess.fork(join(__dirname, 'ears-worker.js'), [], { serviceName: 'Ledgewick hearing' }) as EarsProcess,
    get: fromServer,
    onChange: refreshMenus,
  });
  watchCapture = new WatchCapture({
    program: helper('audio_capture'),
    display: () => screen.getDisplayMatching(win.getBounds()),
    frontTitle,
    capture,
    onChunk: (chunk) => { if (!win.isDestroyed()) win.webContents.send('watch-chunk', chunk); },
    onNoPermission: noScreenAudio,
  });

  // The server lets in only the app: a page from the internet or the disk cannot set this header
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['ws://*/*', 'wss://*/*', 'https://*/*'] }, ({ url, requestHeaders }, done) => {
    const app: Record<string, string> = url.startsWith('ws') ? { 'X-Ledgewick-App': '1', ...(LINUX ? { 'X-Ledgewick-System': 'linux' } : {}) } : {};
    done({ requestHeaders: { ...requestHeaders, ...app, ...keyHeader(url, [settings.wsUrl, settings.cableUrl], settings.serverCode) } });
  });
  trustServer();

  ipcMain.handle('settings', forCharacter);
  ipcMain.on('wording', (e) => { e.returnValue = wording(); });
  session.defaultSession.registerPreloadScript({ type: 'frame', filePath: join(__dirname, '../preload/wording.js') });
  ipcMain.handle('server-url', (_e, failures: number) => route.pick(failures));
  ipcMain.handle('cable-is-back', (_e, current: string) => route.cableIsBack(current));
  ipcMain.handle('model', () => {
    const path = sessionIncognito ? sessionModel : usualModelFile();
    return path ? readFile(path) : null;
  });
  ipcMain.handle('motions', () => motions.own());
  ipcMain.handle('motion-file', (_e, id: number) => motions.file(id));
  ipcMain.handle('keep-motions', (_e, result: MotionsMade) => motions.keep(result));
  ipcMain.on('drop-files', (_e, paths: string[]) => void takeFiles(paths));
  ipcMain.on('wardrobe', (_e, items: Wear) => {
    wardrobe = items;
    refreshMenus();
  });
  ipcMain.handle('place', surroundings);
  ipcMain.on('watch-windows', (_e, on: boolean) => watchWindows(on));
  ipcMain.handle('screenshot', takeScreenshot);
  ipcMain.handle('screen-text', readScreen);
  ipcMain.on('prepare-to-hear', () => ears.prepare());
  ipcMain.handle('hear', async (_e, samples: Float32Array) => (settings.hearing === 'mac' ? await ears.hear(samples) : null)
    ?? heardByServer(route.url || settings.wsUrl, Int16Array.from(samples, (x) => Math.max(-1, Math.min(1, x)) * 32_767), HEAR_LIMIT_MS).catch(() => null));
  ipcMain.handle('claude-status', () => search.status());
  ipcMain.handle('ask-claude', (_e, question, about) => search.ask(question, about));
  let awake: number | undefined;
  ipcMain.on('keep-awake', (_e, on: boolean) => {
    if (on) awake ??= powerSaveBlocker.start('prevent-app-suspension');
    else if (awake !== undefined) {
      powerSaveBlocker.stop(awake);
      awake = undefined;
    }
  });
  ipcMain.on('cancel-claude', () => search.cancel());
  ipcMain.handle('mac-tools-status', () => macAccess.status());
  ipcMain.handle('mac-tool-run', (_e, call: MacToolCall) => runTrackedMacTool(call));
  ipcMain.on('mac-tools-cancel', () => {
    debugLog.log('mac_tools', 'cancel', { level: 'warn', msg: 'Active Mac tools are cancelled' });
    cancelMacTools();
  });
  ipcMain.handle('mlx-tts-available', () => speech.available);
  ipcMain.on('speak', async (_e, { id, text, mode, emotion, whole }: SpeechRequest) => {
    const t0 = Date.now();
    const send = (part: SpeechPart) => { if (!win.isDestroyed()) win.webContents.send('speech', part); };
    const pieces: string[] = [];
    const res = await speech.synthesize({ text, mode, emotion, darkProfile: sessionIncognito }, whole ? undefined : (chunk) => {
      pieces.push(chunk.pcm16);
      send({ id, ...chunk });
    });
    send({ id, done: true, audio: res.audio, runaway: Boolean(res.runaway) });
    const base64Length = (res.audio ?? pieces.join('')).length;
    const event = res.cancelled ? 'synth_cancelled' : base64Length ? 'synth_done' : 'synth_null';
    debugLog.log('tts', event, {
      level: event === 'synth_cancelled' ? 'debug' : event === 'synth_null' || res.runaway ? 'warn' : 'info',
      ms: Date.now() - t0,
      msg: `${mode || settings.language} [${emotion || '-'}]: ${text.length} characters${res.runaway ? ', rambled on' : ''}`,
      data: {
        mode,
        emotion,
        chars: text.length,
        chunks: pieces.length,
        firstChunkMs: res.firstChunkMs,
        audioBytes: Math.round((base64Length * 3) / 4),
      },
      live: { text },
    });
  });
  ipcMain.on('mlx-tts-cancel', () => { if (!speech.trying) speech.cancel(); }); // a lost connection does not end a trial in the setup window
  ipcMain.on('debug-event', (_e, event: DebugEventInput) => {
    if (event && typeof event === 'object') debugLog.record(event);
  });
  ipcMain.on('mode', (_e, mode: Mode) => update({ mode }));
  ipcMain.on('character', (_e, raw: unknown) => {
    const character = characterName(raw);
    if (character && !isDeepStrictEqual(character, settings.character)) update({ character });
  });
  ipcMain.on('server-speaks', (_e, now: ServerSpeaks) => {
    serverSpeaks = now;
    followServer();
    if (settings.hearing === 'mac') void ears.use();
    takeCopy();
    void checkServerVersion();
  });
  ipcMain.on('not-set-up', () => {
    if (setupOffered) return;
    setupOffered = true;
    setupWin?.show();
  });
  ipcMain.on('watch-together', (_e, on: boolean) => void toggleWatchTogether(on));
  ipcMain.handle('front', front);
  ipcMain.handle('news', () => news.check());
  ipcMain.on('news-done', (_e, id: number, told: boolean) => {
    if (told) macAssistant.heardNews();
    news.done(id);
  });
  ipcMain.handle('idle-seconds', () => Math.min(powerMonitor.getSystemIdleTime(), pointer?.idleSeconds ?? Infinity));
  ipcMain.on('menu', openMenu);
  ipcMain.on('face', (_e, picture: unknown) => chatWin?.setFace(picture));
  ipcMain.on('chat-event', (_e, event: ChatEvent) => chatWin?.handleEvent(event));
  ipcMain.on('state', (_e, next: State) => {
    if (next === state) return;
    state = next;
    debugWin?.notifyState();
    refreshMenus();
  });

  debugWin = new DebugWindow({
    getState: debugStateSnapshot,
    getBounds: () => settings.debugBounds,
    onBoundsChange: (debugBounds) => save({ debugBounds }),
    onSetDebugMode: (enabled) => update({ debugMode: enabled }),
    onMarkBug: (note) => triggerBugMark(note),
    onRunTool: (tool, args) => runTrackedMacTool({
      id: `manual-${Date.now()}`,
      tool,
      args,
      traceId: `manual-${Date.now().toString(36)}`,
    }),
    onVisibilityChange: () => {
      if (tray) refreshMenus();
    },
  });

  chatWin = new ChatWindow({
    pictures: new Pictures(userFile('pictures')),
    getSettings: () => ({
      talkMode: settings.talkMode,
      quiet: settings.quiet,
      mode: settings.mode,
      character: settings.character,
      chatBounds: settings.chatBounds,
    }),
    getAnchor: () => (win && !win.isDestroyed() ? win.getBounds() : undefined),
    onSend: (text) => {
      if (win && !win.isDestroyed()) win.webContents.send('chat-user-send', text);
    },
    onInterrupt: () => {
      if (win && !win.isDestroyed()) win.webContents.send('chat-user-interrupt');
    },
    onTalkMode: (mode) => setTalkMode(mode),
    onQuiet: (quiet) => update({ quiet }),
    onBoundsChange: (chatBounds) => save({ chatBounds }),
    onVisibilityChange: () => {
      if (tray) refreshMenus();
    },
  });

  setupWin = new SetupWindow({
    welcomed: () => settings.welcomed,
    findServers: () => findServers(settings),
    computers: knownComputers,
    helper,
    serverUrl: () => route.pick(),
    setServerUrl,
    language: () => settings.language,
    setLanguage: (language) => update({ language }),
    usualUrl: () => settings.wsUrl,
    serverCode: () => settings.serverCode,
    version: app.getVersion(),
    onUpdated: () => {
      oldServer = null;
      refreshMenus();
    },
    choices: setupChoices,
    models: () => [usualModelFile()].filter((path) => path !== null)
      .map((path) => ({ name: basename(path, '.vrm'), megabytes: Math.round(statSync(path).size / 1e6) })),
    samples: new VoiceSamples({ folder: userFile('tts'), hear: wordsIn }),
    voices(gender) {
      const now = (mode: VoiceMode) => this.samples.now(mode, settings.language, gender);
      return { engine: speech.engine, modes: { usual: now('usual'), incognito: now('incognito'), ...(serverSpeaks.lesson ? { lesson: now('lesson') } : {}) } };
    },
    tryVoice: async (sample, mode, onBusy) => {
      const lesson = mode === 'lesson';
      const { audio } = await speech.synthesize({ text: t(lesson ? 'setup.voice.phrase.lesson' : 'setup.voice.phrase'), mode: lesson ? 'teacher' : '', sample, onBusy });
      return audio;
    },
    installVoice,
    onVoices: () => speech.changeSample(),
    localVoice: () => ({ female: speech.has(voiceSample('female')), male: speech.has(voiceSample('male')) }),
    chooseModel,
    chooseReadyModel,
    picture: async () => {
      if (win.isDestroyed() || !usualModelFile()) return null;
      const image = await win.webContents.capturePage();
      return image.isEmpty() ? null : image.resize({ height: 640 }).toDataURL();
    },
    shots: takeShots,
    dressMenu: (window) => Menu.buildFromTemplate(wardrobeMenu()).popup({ window }),
    character: () => (win && !win.isDestroyed() ? win.getBounds() : undefined),
    onSaved: takeSetup,
    onVisibilityChange: () => {
      followServer();
      sendSettings();
      if (!setupWin?.visible) syncVoiceEngine();
    },
  });

  powerMonitor.on('suspend', () => setSuspended(true, true));
  powerMonitor.on('lock-screen', () => setSuspended(true, false));
  powerMonitor.on('resume', () => setSuspended(false));
  powerMonitor.on('unlock-screen', () => setSuspended(false));

  tray = new Tray(join(__dirname, `../../resources/${LINUX ? 'tray' : 'trayTemplate'}.png`));
  tray.setToolTip('Ledgewick');
  if (LINUX) tray.on('click', () => chatWin?.toggle());
  refreshMenus();
  // Without the usual "Close Window" and "Reload": they would remove the character from the screen.
  // editMenu is needed for Cmd+C/V/X/A/Z in the chat window's input on macOS.
  // On Linux it would stand in every window, and copying works without it.
  Menu.setApplicationMenu(LINUX ? null : Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]));

  createWindow();
  if (!settings.welcomed) {
    setupOffered = true;
    setupWin.show();
  }
  trackCursor();
  watchClicks(settings.seeScreen);
  syncVoiceEngine();
  syncWatchCapture();
  registerShortcuts();
  if (settings.talkMode !== 'voice') {
    chatWin.show(false);
  }
  if (settings.searchProvider === 'gemini') {
    void search.refreshAgy().then(() => update({}));
  }
  // Programs show what is in them only if this was on when they started, and it is off again after every login
  if (LINUX && settings.macTools) void macAssistant.requestPermission('accessibility').then(() => macAccess.refresh());
  else void macAccess.refresh();
  if (SCREEN_BY_HELPER) {
    gnomeWindows = new GnomeWindows(screenHelper, userFile('gnome-asked'), refreshMenus);
    void gnomeWindows.look(settings.welcomed);
  }
  if (LINUX) hearReminders(userFile('reminders.json'), (cmd, args) => runNativeHelper(helper('mac_tools'), cmd, args, 10_000));

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    setupWin?.quit();
    chatWin?.destroy();
    debugWin?.destroy();
    search.cancel();
    cancelMacTools();
    watchCapture.stop();
    speech.stop();
    ears.stop();
    screenHelper.stop();
  });
});

app.on('before-quit', () => {
  chatWin?.prepareQuit();
  debugWin?.prepareQuit();
});
app.on('window-all-closed', () => app.quit());
