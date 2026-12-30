import type { Language, Speaks, System } from './i18n/index.ts';

/** teacher: a Swedish lesson */
export type Mode = '' | 'teacher';

/**
 * The way to talk:
 * - voice: both speak
 * - text_voice: the user writes, the character speaks
 * - text: the user writes, the character answers in writing
 */
export type TalkMode = 'voice' | 'text_voice' | 'text';

export interface ChatBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  at: number;
  emotion?: string;
  streaming?: boolean;
  /** The picture itself is asked for by the id: it is too big to go with every word */
  picture?: { title: string };
}

/** png: in base64 */
export interface ChatPicture { png: string; title: string }

export type ChatEvent =
  | { type: 'user'; text: string }
  | { type: 'assistant-chunk'; text: string; emotion?: string; found?: boolean }
  | { type: 'assistant-done' }
  | { type: 'system'; text: string }
  | { type: 'picture'; picture: ChatPicture; incognito: boolean }
  | { type: 'state'; state: string; working?: string };

/** The character as it is called in "write (to) ..." and in "a talk (with) ..." */
export interface CharacterName { name: string; to: string; with: string; gender: Speaks }

/** From the server or from a file: only what looks like a name, a missing form is the name itself */
export function characterName(raw: unknown): CharacterName | undefined {
  const { name, ...forms } = (raw ?? {}) as Record<string, unknown>;
  if (typeof name !== 'string' || !name.trim()) return undefined;
  const form = (value: unknown) => (typeof value === 'string' && value.trim() ? value : name);
  return { name, to: form(forms.to), with: form(forms.with), gender: forms.gender === 'male' || forms.gender === 'neutral' ? forms.gender : 'female' };
}

/** The language of the talk, nothing while the server is not set up, and whether it teaches Swedish in it */
export interface ServerSpeaks { language?: string; lesson: boolean }

/** What the texts of a window depend on. Every window gets it before its page, see preload/wording.ts */
export interface Wording { language: Language; gender: Speaks; system: System }

export interface WordingApi { now: Wording; onChange(hear: (now: Wording) => void): void }

export interface ChatSnapshot {
  character: CharacterName;
  messages: ChatMessage[];
  talkMode: TalkMode;
  quiet: boolean;
  mode: Mode;
  state: string;
  working: string;
  incognito: boolean;
}

export function normalizeTalkMode(value: unknown, legacyListen?: unknown): TalkMode {
  if (value === 'voice' || value === 'text_voice' || value === 'text') return value;
  if (legacyListen === false) return 'text_voice';
  return 'voice';
}

export function usesMic(s: Pick<Settings, 'talkMode' | 'quiet'>): boolean {
  return s.talkMode === 'voice' && !s.quiet;
}

export function usesVoiceOutput(s: Pick<Settings, 'talkMode' | 'quiet'>): boolean {
  return s.talkMode !== 'text' && !s.quiet;
}

export function allowsProactive(s: Pick<Settings, 'talkMode' | 'quiet' | 'mode'>): boolean {
  return !s.quiet && s.mode !== 'teacher' && s.talkMode !== 'text';
}

/** Call apps ignored in "Watch together" (sound, windows, titles) */
const WATCH_IGNORED_APP_NAMES = new Set([
  'discord',
  'discord ptb',
  'discord canary',
  'vesktop',
  'legcord',
  'armcord',
  'facetime',
  'zoom.us',
  'zoom workplace',
  'microsoft teams',
  'microsoft teams (work or school)',
  'skype',
  'webex',
  // Linux
  'zoom',
  'teams for linux',
]);

/** Whether the app is a call app that "Watch together" ignores */
export function isWatchIgnoredApp(app: string): boolean {
  const norm = app.trim().toLowerCase();
  if (!norm) return false;
  return WATCH_IGNORED_APP_NAMES.has(norm)
    || norm.startsWith('discord ')
    || norm.startsWith('microsoft teams ');
}

/** Browsers and video players whose window titles name the video being watched */
const WATCH_MEDIA_APP_NAMES = new Set([
  'safari',
  'safari technology preview',
  'google chrome',
  'google chrome canary',
  'chromium',
  'arc',
  'brave browser',
  'firefox',
  'firefox developer edition',
  'zen',
  'zen browser',
  'opera',
  'vivaldi',
  'microsoft edge',
  'orion',
  'dia',
  'comet',
  'vlc',
  'iina',
  'quicktime player',
  'tv',
  'apple tv',
  'mpv',
  'elmedia player',
  'infuse',
  'plex',
  'stremio',
  'kodi',
  'movist',
  'movist pro',
  // Linux
  'brave',
  'librewolf',
  'floorp',
  'cachy browser',
  'waterfox',
  'falkon',
  'konqueror',
  'web',
  'haruna',
  'dragon player',
  'smplayer',
  'celluloid',
  'totem',
  'videos',
  'youtube',
  'twitch',
  'netflix',
]);

/** Whether the app is a browser or a video player */
export function isWatchMediaApp(app: string): boolean {
  const norm = app.trim().toLowerCase();
  if (!norm) return false;
  return WATCH_MEDIA_APP_NAMES.has(norm)
    || norm.startsWith('google chrome')
    || norm.startsWith('firefox')
    || norm.startsWith('safari');
}

/** Hides an active call window (and a click into a window without media) in "Watch together", keeping the last video */
export function sanitizeWatchAppContext(
  active: { app: string; title: string },
  lastAllowed?: { app: string; title: string },
): { app: string; title: string; ignored: boolean; nextAllowed?: { app: string; title: string } } {
  if (isWatchIgnoredApp(active.app)) {
    return {
      app: lastAllowed?.app ?? '',
      title: lastAllowed?.title ?? '',
      ignored: true,
      nextAllowed: lastAllowed,
    };
  }
  const cleanApp = active.app || '';
  const cleanTitle = active.title || '';
  // The video plays in a browser or player, and the user clicked into Mail or Finder for a second: do not drop it
  if (cleanApp && !isWatchMediaApp(cleanApp) && lastAllowed?.app && isWatchMediaApp(lastAllowed.app)) {
    return {
      app: lastAllowed.app,
      title: lastAllowed.title,
      ignored: false,
      nextAllowed: lastAllowed,
    };
  }
  const sameApp = Boolean(
    cleanApp && lastAllowed?.app
    && cleanApp.trim().toLowerCase() === lastAllowed.app.trim().toLowerCase(),
  );
  // In a full-screen Safari or player the title is often empty: keep the last title of the same app
  const clean = { app: cleanApp, title: cleanTitle || (sameApp ? (lastAllowed?.title ?? '') : '') };
  return {
    ...clean,
    ignored: false,
    nextAllowed: clean.app ? clean : lastAllowed,
  };
}

/**
 * What can be put on and taken off: name -> yes or no. The part before ": " is shared by items of which only one is
 * worn
 */
export type Wear = Record<string, boolean>;

/** Puts on or takes off. "accessories/horns: big" takes off "accessories/horns: small" */
export function putOn(wardrobe: Wear, wear: Wear, name: string, on: boolean): Wear {
  const [group, option] = name.split(': ');
  const rivals = on && option ? Object.keys(wardrobe).filter((other) => other.startsWith(`${group}: `)) : [];
  return { ...wear, ...Object.fromEntries(rivals.map((other) => [other, false])), [name]: on };
}

/** Computes a condition of a mesh or shape in a model's wardrobe: "+" is OR, "&" is AND, "!" is NOT */
export function evalCondition(expr: string, worn: (ref: string) => boolean): boolean {
  return expr.split('+').some((clause) =>
    clause.split('&').every((term) => (term.startsWith('!') ? !worn(term.slice(1)) : worn(term))),
  );
}

export interface WardrobeEntry {
  /** The full name of the item (as in Wear) */
  key: string;
  /** A short label inside the submenu */
  label: string;
  worn: boolean;
}

export interface WardrobeGroup {
  /** The name of the submenu, or '' for the top level */
  category: string;
  items: WardrobeEntry[];
}

const HIDDEN_WEAR_CATEGORIES = new Set(['underwear', 'figure']);

/** Wardrobe items hidden from the menu and closed to switching */
export function isHiddenWear(key: string): boolean {
  // Names that are not ids come from an old model file: what they mean is unknown, so its clothes are left as they are
  return !/^[ -~]+$/.test(key) || HIDDEN_WEAR_CATEGORIES.has(key.split('/')[0]);
}

/** Leaves out the hidden wardrobe items */
export function filterWear(wear: Wear): Wear {
  return Object.fromEntries(Object.entries(wear).filter(([key]) => !isHiddenWear(key)));
}

/** Groups items such as "category/name" into submenus, keeping the order of the model */
export function groupWardrobe(wardrobe: Wear): WardrobeGroup[] {
  const groups = new Map<string, WardrobeEntry[]>();
  for (const [key, worn] of Object.entries(wardrobe)) {
    const slash = key.indexOf('/');
    const category = slash > 0 ? key.slice(0, slash) : '';
    const label = slash > 0 ? key.slice(slash + 1) : key;
    const list = groups.get(category) ?? [];
    list.push({ key, label, worn });
    groups.set(category, list);
  }
  return [...groups.entries()].map(([category, items]) => ({ category, items }));
}

export interface Settings {
  /** The usual address of the server */
  wsUrl: string;
  /** The address of the same server over a direct cable; empty without one. Tried first */
  cableUrl: string;
  /** From the code of an encrypted server, see server-code.ts. Empty: the connection is not encrypted */
  serverCode: string;
  /** The path to the .vrm file */
  modelPath: string | null;
  /** For incognito while there is no .alt.vrm in the folder of the models. Set by hand in the file */
  incognitoModel: string | null;
  /** Only what was changed in the wardrobe menu */
  wear: Wear;
  /** The height of the character's window in points */
  height: number;
  position: { x: number; y: number } | null;
  /** Walk around the screen and sit on windows */
  roam: boolean;
  /** The way to talk: voice to voice, text to voice, or text only */
  talkMode: TalkMode;
  /** Position and size of the chat window (null: next to the character) */
  chatBounds: ChatBounds | null;
  /** Kept for the old settings field (the same as talkMode === 'voice') */
  listen: boolean;
  /** With headphones echo cancellation is not needed, and it is easier to interrupt the character */
  headphones: boolean;
  proactive: boolean;
  proactiveMinutes: number;
  /** She tells what has come to Messages and to Mail */
  newsMessages: boolean;
  newsMail: boolean;
  /** Tease about the program in use */
  tease: boolean;
  /** Quiet: neither speaks nor listens. Other settings do not change */
  quiet: boolean;
  mode: Mode;
  /** Add a screenshot with marks of clicks to the user's lines */
  seeScreen: boolean;
  /** Send questions to Gemini (agy) or Claude on the user's subscription */
  askClaude: boolean;
  /** Where to look things up: Gemini through the Antigravity CLI (agy) or Claude Code */
  searchProvider: SearchProvider;
  /** The voice: the local MLX on the Mac (Qwen3 + Fish S2) or the server's (Silero) */
  voiceEngine: VoiceEngine;
  /** Who makes words of the sound of the microphone */
  hearing: Hearing;
  /** Work with programs and files of macOS */
  macTools: boolean;
  /** The name of the list in Apple Reminders, empty: the name of the character */
  reminderList: string;
  /** Of the texts of the app and of the talk */
  language: Language;
  /** The server tells it at every connection; remembered for the time before the next one */
  character: CharacterName;
  /** Folders allowed for writing (an empty array: Desktop, Documents, Downloads) */
  writableDirs: string[];
  /** When to ask before actions that change something */
  confirmMode: ConfirmMode;
  /** "Watch together": hears the sound of a video and comments on it */
  watchTogether: boolean;
  /** Debugging: detailed JSONL logs (client and server) and events in the Live Inspector */
  debugMode: boolean;
  /** Position and size of the Live Inspector window */
  debugBounds: ChatBounds | null;
  /** The window of the first start has been filled in */
  welcomed: boolean;
  /** The version of the app that has said that the server is older: it says so once */
  toldOldServer: string;
}

export const defaults: Settings = {
  wsUrl: 'ws://127.0.0.1:12393/client-ws',
  cableUrl: '',
  serverCode: '',
  modelPath: null,
  incognitoModel: null,
  wear: {},
  height: 640,
  position: null,
  roam: true,
  talkMode: 'voice',
  chatBounds: null,
  listen: true,
  headphones: false,
  proactive: true,
  proactiveMinutes: 10,
  newsMessages: false,
  newsMail: false,
  tease: true,
  quiet: false,
  mode: '',
  seeScreen: false,
  askClaude: false,
  searchProvider: 'gemini',
  voiceEngine: 'mlx',
  hearing: 'server',
  macTools: true,
  reminderList: '',
  language: 'ru', // files from before there was a choice do not have it
  character: { name: 'Companion', to: 'Companion', with: 'Companion', gender: 'neutral' },
  writableDirs: [],
  confirmMode: 'smart',
  watchTogether: false,
  debugMode: false,
  debugBounds: null,
  welcomed: false,
  toldOldServer: '',
};

export interface Screenshot {
  jpeg: Uint8Array;
  /** Recent clicks as shares of the screen's width and height, from old to new */
  clicks: { x: number; y: number }[];
}

/** Windows visible now, front to back, with their recognized text */
export type ScreenText = { app: string; text: string }[];

/** A visible window of another program, in screen points */
export interface ScreenWindow { id: number; app: string; x: number; y: number; w: number; h: number }

/** The active program, '' if unknown. busy: it is full screen or a call is on */
export interface Front { app: string; busy: boolean }

/** The screen without the menu bar and the Dock, the place of its window and other windows, front to back */
export interface Place {
  area: { x: number; y: number; w: number; h: number };
  x: number;
  y: number;
  windows: ScreenWindow[];
}

export type SearchProvider = 'claude' | 'gemini';
export type VoiceEngine = 'mlx' | 'server';
export type Hearing = 'mac' | 'server';
export type ConfirmMode = 'smart' | 'autonomous' | 'strict';
export type MacActionCategory = 'reminders' | 'calendar' | 'messages' | 'mail' | 'safari' | 'files' | 'ui' | 'cloud' | 'expenses';

export interface MacPermissions {
  reminders: 'granted' | 'denied' | 'not_determined';
  calendar: 'granted' | 'denied' | 'not_determined';
  accessibility: boolean;
  full_disk_access: boolean;
  /** Names instead of phone numbers in new messages */
  contacts?: 'granted' | 'denied' | 'not_determined';
}

/** One new message or letter. It goes only to the person's own server and is written nowhere */
export interface NewsItem {
  source: 'messages' | 'mail';
  id: number;
  /** Empty: a number that is not in Contacts */
  from: string;
  at: string;
  text: string;
  chat?: string;
  group?: string;
  isGroup?: boolean;
  attachment?: boolean;
  subject?: string;
  /** A mailing: its headers say so */
  bulk?: boolean;
}

/** more: letters that did not fit */
export interface NewsBatch { id: number; items: NewsItem[]; more: number }

/** What the model has to know of Flowly to write down an expense: names, no sums */
export interface FlowlyNames { currency: string; categories: string[]; accounts: string[] }

/** recipe: only the addresses of pages with recipes */
export type SearchAbout = 'recipe';

export interface MacToolsStatus {
  enabled: boolean;
  confirmMode: ConfirmMode;
  reminderList: string;
  writableDirs: string[];
  permissions?: MacPermissions;
  /** Only when Flowly is on this computer */
  flowly?: FlowlyNames;
  /** The app rings kitchen timers and looks for recipes, so the server may offer them */
  timers?: true;
  /** Fingerprint of the tools' description: the server compares it with its own copy */
  fingerprint: string;
}

export interface MacToolCall {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  label?: string;
  category?: MacActionCategory;
  traceId?: string;
}

export interface MacToolResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  permission?: string;
  cancelled?: boolean;
}

/** What the talk is doing now */
export type State = 'offline' | 'idle' | 'listening' | 'thinking' | 'speaking';

export interface MacActionVisual {
  active: boolean;
  tool?: string;
  category?: MacActionCategory;
  label?: string;
  done?: boolean;
}

export interface WatchChunk {
  pcm16?: string;
  silent?: boolean;
  image?: string;
  frames?: { dtSec: number; image: string }[];
  app?: string;
  title?: string;
  durationSec?: number;
}

export type ClaudeError = 'limit' | 'login' | 'timeout' | 'network';
export type ClaudeAnswer = { text: string } | { error: ClaudeError };
/** saving: the limit is nearly used up, only on a direct request */
export type ClaudeStatus = 'off' | 'on' | 'saving';

export type DebugLevel = 'debug' | 'info' | 'warn' | 'error';
export type DebugSide = 'client' | 'server';
export type DebugCategory =
  | 'system'
  | 'ws'
  | 'turn'
  | 'mac_tools'
  | 'llm'
  | 'search'
  | 'tts'
  | 'watch'
  | 'ui'
  | 'bug';

export interface DebugEvent {
  ts: string;
  side: DebugSide;
  cat: DebugCategory;
  event: string;
  level: DebugLevel;
  traceId?: string;
  ms?: number;
  msg?: string;
  data?: unknown;
}

export interface DebugEventInput {
  side?: DebugSide;
  ts?: string;
  cat: DebugCategory;
  event: string;
  level?: DebugLevel;
  traceId?: string;
  ms?: number;
  msg?: string;
  data?: unknown;
  /** Contents of letters, pages, files and lines: seen in the Live Inspector, never written to disk */
  live?: Record<string, unknown>;
}

export interface DebugStateSnapshot {
  debugMode: boolean;
  state: State;
  /** The same for people */
  status: string;
  wsUrl: string;
  mode: Mode;
  talkMode: TalkMode;
  quiet: boolean;
  watchTogether: boolean;
  voiceEngine: VoiceEngine;
  searchProvider: SearchProvider;
  macTools: boolean;
  confirmMode: ConfirmMode;
  logFile: string;
  permissions?: MacPermissions;
  events: DebugEvent[];
}

export interface SpeechRequest {
  id: number;
  text: string;
  mode: Mode;
  emotion?: string;
  /** Whole and not in pieces: then a voice that rambled on has time to try once more */
  whole?: boolean;
}

/** A piece of sound or, at the end, the result. One channel: over two the result sometimes overtook the last piece */
export type SpeechPart =
  | { id: number; pcm16: string; sampleRate: number }
  | { id: number; done: true; audio: string | null; runaway: boolean };

/** A movement, as they lie in motions.json */
export interface Clip {
  fps: number;
  loop: boolean;
  /** Bone rotations in a row: x, y, z, w of every frame, multiplied by 10000 */
  bones: Record<string, number[]>;
  /** The shift of the hips x, y, z in every frame as a share of their height, multiplied by 10000 */
  hips: number[];
}

/** Files with movements the app reads */
export const MOTION_KINDS = ['vrma', 'fbx', 'glb', 'bvh'] as const;
export type MotionKind = typeof MOTION_KINDS[number];

/** A file of the person with movements. clip: what they chose it for, otherwise the name of the file says it */
export interface MotionFile { id: number; name: string; kind: MotionKind; clip?: string }
/** What became of the files */
export interface MotionsMade {
  /** By the name of the role or, for a new one, by its own */
  made: { name: string; motion: Clip }[];
  /** Files without a movement the app understands */
  failed: string[];
}

export interface Api {
  settings(): Promise<Settings>;
  /** The address the server answers at fastest now. failures: how many times in a row the connection failed */
  serverUrl(failures: number): Promise<string>;
  /** The cable is back, and the conversation goes another way */
  cableIsBack(current: string): Promise<boolean>;
  onSettings(cb: (s: Settings) => void): void;
  model(): Promise<Uint8Array | null>;
  /** What the loaded model has and what of it is worn at first */
  wardrobe(items: Wear): void;
  onCursor(cb: (x: number, y: number) => void): void;
  setHit(hit: boolean): void;
  drag(active: boolean): void;
  place(): Promise<Place>;
  move(x: number, y: number): void;
  /** Remember where it stands */
  savePosition(): void;
  /** Send the list of windows on every change */
  watchWindows(on: boolean): void;
  onWindows(cb: (windows: ScreenWindow[]) => void): void;
  menu(): void;
  state(state: State): void;
  /** null if seeing the screen is not allowed */
  screenshot(): Promise<Screenshot | null>;
  screenText(): Promise<ScreenText>;
  /** With recognition on this Mac: the person has begun to speak */
  prepareToHear(): void;
  /** The words of 16 kHz sound, from this Mac or the server. null: not known in time, the server hears it with the phrase */
  hear(samples: Float32Array): Promise<string | null>;
  front(): Promise<Front>;
  /** What has come to Messages and Mail since the last batch that was told, null if nothing */
  news(): Promise<NewsBatch | null>;
  /** The batch is told, or there was nothing in it to tell */
  newsDone(id: number, told: boolean): void;
  /** For how many seconds the user has not touched the mouse and the keyboard */
  idleSeconds(): Promise<number>;
  /** While a timer runs the computer must not fall asleep by itself */
  keepAwake(on: boolean): void;
  claudeStatus(): Promise<ClaudeStatus>;
  /** about: what kind of answer is needed, a usual one if not given */
  askClaude(question: string, about?: SearchAbout): Promise<ClaudeAnswer>;
  cancelClaude(): void;
  /** A lesson was started or ended by voice */
  setMode(mode: Mode): void;
  character(name: CharacterName): void;
  serverSpeaks(now: ServerSpeaks): void;
  /** The server has no answers of the first start yet */
  notSetUp(): void;
  /** The window of the first start is filled in: greet the person when the server has the new character */
  onSetUp(cb: () => void): void;
  /** Whether the local MLX voice works on this Mac */
  mlxTtsAvailable(): Promise<boolean>;
  /**
   * Speak a sentence with the voice on the Mac (MLX: Qwen3 or Fish S2-Pro). The sound and the result come to onSpeech
   */
  speak(request: SpeechRequest): void;
  onSpeech(cb: (part: SpeechPart) => void): void;
  cancelSynthesize(): void;
  /** Play a certain gesture from the menu */
  onGesture(cb: (clip: string, face?: string) => void): void;
  /** Movements of the person, by the name of the clip they replace */
  motions(): Promise<Record<string, Clip>>;
  onMotions(cb: () => void): void;
  /** The person has chosen files with movements */
  onMotionFiles(cb: (files: MotionFile[]) => void): void;
  motionFile(id: number): Promise<Uint8Array | null>;
  /** Keeps the movements. The text says what came of it */
  keepMotions(result: MotionsMade): Promise<string>;
  /** Use a new movement of the person for a role as well */
  onUseMotion(cb: (name: string, clip: string) => void): void;
  /** Files were dropped on the character: a model or movements */
  dropFiles(files: File[]): void;
  /** The system went to sleep or the screen is locked: drawing may stop completely */
  onSuspended(cb: (suspended: boolean) => void): void;
  /** Status and availability of the macOS tools */
  macToolsStatus(): Promise<MacToolsStatus>;
  /** Run a local macOS tool at the server's request */
  runMacTool(call: MacToolCall): Promise<MacToolResult>;
  /** Cancel the running macOS tools and confirmation windows */
  cancelMacTools(): void;
  /** The main process asks for pictures of her, JPEG in base64, to describe her by */
  onTakeShots(cb: () => string[] | null): void;
  /** Her face for the chat window, a data: address. Empty while she changes. Only in memory */
  face(picture: string): void;
  /** Events of the conversation for the chat window */
  chatEvent(event: ChatEvent): void;
  /** The user sent a text message from the chat window */
  onUserChat(cb: (text: string) => void): void;
  /** The user stopped the current reply from the chat window */
  onChatInterrupt(cb: () => void): void;
  /** Receive chunks of the system sound and frames in "Watch together" */
  onWatchChunk(cb: (chunk: WatchChunk) => void): void;
  /** Switch "Watch together" on or off (e.g. by a voice command) */
  setWatchTogether(on: boolean): void;
  /** Send a debug event of the renderer (or one forwarded from the server) to the main process */
  debugEvent(event: DebugEventInput): void;
  /** The main process asks to put a bug marker on the server too */
  onDebugMark(cb: (payload: { traceId: string; note: string }) => void): void;
  /** The profile of the current session (only in memory, reset at a restart) */
  onSessionProfile(cb: (unrestricted: boolean, reloadModel?: boolean) => void): void;
  /** The wardrobe of an incognito session (only in memory, not saved to settings.json) */
  onSessionWear(cb: (wear: Wear | null) => void): void;
}

export interface DebugApi {
  snapshot(): Promise<DebugStateSnapshot>;
  onEvent(cb: (event: DebugEvent) => void): void;
  onState(cb: (state: Omit<DebugStateSnapshot, 'events'>) => void): void;
  setDebugMode(enabled: boolean): void;
  markBug(note: string): Promise<string>;
  clear(): void;
  copyRecent(minutes: number): Promise<number>;
  openLogsFolder(): void;
  runTool(tool: string, args: Record<string, unknown>): Promise<MacToolResult>;
  hide(): void;
}

export interface ChatApi {
  snapshot(): Promise<ChatSnapshot>;
  onSnapshot(cb: (snap: ChatSnapshot) => void): void;
  /** Her face, a data: address, or nothing while there is none */
  face(): Promise<string>;
  onFace(cb: (picture: string) => void): void;
  /** The picture of this message, a data: address. Empty if it is not there any more */
  picture(id: string): Promise<string>;
  openPicture(id: string): void;
  savePicture(id: string): void;
  copyPicture(id: string): void;
  onFocus(cb: () => void): void;
  send(text: string): void;
  interrupt(): void;
  setTalkMode(mode: TalkMode): void;
  setQuiet(quiet: boolean): void;
  clear(): void;
  hide(): void;
}
