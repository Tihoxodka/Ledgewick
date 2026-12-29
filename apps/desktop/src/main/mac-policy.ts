/**
 * Safety rules of the Mac tools: where there is access, what is dangerous to open or write, which addresses are
 * internal and when to ask the user. No Electron and no launching of programs here, so tests cover everything.
 *
 * The main idea: commands come from a model, and foreign text (a page, a letter, a file) can influence it. So whatever
 * can do harm is decided not by the model but by these rules and the user's answer in the window.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { t } from '../i18n/index.ts';
import { macTool } from '../mac-tools.ts';
import type { ConfirmMode } from '../settings.ts';
import { LINUX } from './system.ts';

// --- Paths ---

/** The only folders allowed inside ~/Library (the user's cloud drives) */
const ALLOWED_LIBRARY_PREFIXES = [
  'library/mobile documents',
  'library/cloudstorage',
];

/** Hidden files are all closed at once, these are only the ones that do not start with a dot */
const BLOCKED_FILENAMES = new Set([
  'cookies',
  'login data',
  'local state',
  'key4.db',
  'logins.json',
  'claude-token',
]);

const BLOCKED_FILE_PATTERNS = [
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/i,
  /\.(?:pem|p12|pfx|kdbx|keychain(?:-db)?)$/i,
];

const ENV_EXAMPLE_PATTERN = /^\.env\.(?:example|sample|template)$/i;

/** On Linux the folders of the person have names in their language, ~/.config/user-dirs.dirs knows them. The model calls them ~/Desktop */
export function linuxFolders(home: string): Record<string, string> {
  const file = join(home, '.config', 'user-dirs.dirs');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const own = (key: string) => new RegExp(`^XDG_${key}_DIR="\\$HOME/([^"]+)"`, 'm').exec(text)?.[1].replace(/\/+$/, '');
  return Object.fromEntries(['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos'].map((name) =>
    [name, join(home, own({ Downloads: 'DOWNLOAD' }[name] ?? name.toUpperCase()) || name)]));
}

export function defaultWritableDirs(home = homedir(), folders = LINUX ? linuxFolders(home) : undefined): string[] {
  return ['Desktop', 'Documents', 'Downloads'].map((name) => folders?.[name] ?? join(home, name));
}

export function effectiveWritableDirs(configured: string[] | undefined, home = homedir()): string[] {
  return configured && configured.length > 0 ? configured.map((p) => expandTilde(p, home)) : defaultWritableDirs(home);
}

export function expandTilde(rawPath: string, home = homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return home;
  if (LINUX) {
    const [, name, rest] = /^(?:~\/)?(\w+)(\/.*)?$/.exec(trimmed) ?? [];
    const folders = linuxFolders(home);
    const folder = name && Object.hasOwn(folders, name) && !existsSync(join(home, name)) && folders[name];
    if (folder) return join(folder, rest ?? '');
  }
  if (trimmed.startsWith('~/')) return join(home, trimmed.slice(2));
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(home, trimmed);
}

/** Resolves the real path with symlinks, even for a file that does not exist yet */
export function safeRealpath(targetPath: string): string {
  if (existsSync(targetPath)) {
    try { return realpathSync(targetPath); } catch { return resolve(targetPath); }
  }
  const parent = dirname(targetPath);
  if (parent === targetPath) return resolve(targetPath);
  return join(safeRealpath(parent), basename(targetPath));
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** ".key" is both a private key and a Keynote presentation. A presentation is a folder or an archive, a key is text */
function isPrivateKeyFile(path: string): boolean {
  if (extname(path).toLowerCase() !== '.key' || !existsSync(path)) return false;
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(2);
    readSync(fd, head, 0, 2, 0);
    return head.toString('latin1') !== 'PK';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'EISDIR';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function isBlockedSecretPath(resolvedPath: string, home = homedir()): boolean {
  const realHome = existsSync(home) ? safeRealpath(home) : resolve(home);
  const rel = relative(realHome, resolvedPath);
  if (rel.startsWith('..') || isAbsolute(rel)) return true;

  // Hidden files and folders: keys, tokens, command history, settings of programs
  const segments = rel.split(sep);
  const last = segments.length - 1;
  if (segments.some((s, i) => s.startsWith('.') && !(i === last && ENV_EXAMPLE_PATTERN.test(s)))) return true;

  // ~/Library is closed entirely (keychains, data of programs, browsers, messages) except for cloud drives
  const norm = segments.join('/').toLowerCase();
  if (norm === 'library' || norm.startsWith('library/')) {
    const allowedCloud = ALLOWED_LIBRARY_PREFIXES.some((prefix) => norm === prefix || norm.startsWith(`${prefix}/`));
    if (!allowedCloud) return true;
  }

  // Programs from Snap keep their data here, the passwords and the history of a browser too
  if (LINUX && segments[0] === 'snap') return true;

  const base = basename(resolvedPath);
  return BLOCKED_FILENAMES.has(base.toLowerCase())
    || BLOCKED_FILE_PATTERNS.some((re) => re.test(base))
    || isPrivateKeyFile(resolvedPath);
}

export interface PathCheck {
  ok: boolean;
  resolved?: string;
  error?: string;
}

/** Checks access to a path: reading all over ~/ (except what is closed), writing only in writableDirs. */
export function checkFileAccess(
  rawPath: string,
  access: 'read' | 'write',
  writableDirs?: string[],
  home = homedir(),
): PathCheck {
  if (!rawPath || !rawPath.trim()) return { ok: false, error: t('error.no-path') };
  const expanded = expandTilde(rawPath, home);
  const realHome = existsSync(home) ? safeRealpath(home) : resolve(home);
  const resolved = safeRealpath(expanded);

  if (!isInside(resolved, realHome)) {
    return { ok: false, error: t('error.outside-home') };
  }
  if (isBlockedSecretPath(resolved, realHome)) {
    return { ok: false, error: t('error.secret-path') };
  }
  if (access === 'write') {
    const allowed = effectiveWritableDirs(writableDirs, realHome).map((d) => safeRealpath(d));
    if (!allowed.some((dir) => isInside(resolved, dir))) {
      return {
        ok: false,
        error: t('error.not-writable', { folders: allowed.map((d) => basename(d)).join(', ') }),
      };
    }
  }
  return { ok: true, resolved };
}

// --- Kinds of files ---

const exts = (list: string) => new Set(list.split(/\s+/).filter(Boolean).map((e) => `.${e}`));

/** Plain text: may be written and appended to as it is */
const TEXT_EXTS = exts('txt text md markdown csv tsv log json yaml yml srt vtt tex rst org adoc');
/** Styled documents: textutil creates them, text cannot be appended */
const RICH_EXTS = exts('docx doc rtf odt');
/** Other documents: may be opened, text cannot be written to them */
const OTHER_DOCUMENT_EXTS = exts(`
  pdf pages numbers key rtfd xls xlsx ods ppt pptx odp epub
  jpg jpeg png gif webp heic heif tif tiff bmp avif
  mp3 m4a wav aac flac aif aiff ogg opus caf mp4 mov m4v mkv avi webm
`);
/** Opening this means running a program, a script or an installer, or changing the settings of the Mac */
const PROGRAM_EXTS = exts(`
  app command terminal tool sh bash zsh csh ksh fish py pyw pyc rb pl php js mjs cjs ts jxa scpt scptd applescript
  workflow action shortcut pkg mpkg dmg iso sparseimage sparsebundle jar jnlp exe bat cmd ps1 msi vbs
  prefpane saver plugin kext dext systemextension qlgenerator mdimporter osax bundle framework xpc appex dylib so
  mobileconfig configprofile provisionprofile alfredworkflow lbaction
  ${LINUX ? 'desktop appimage run bin deb rpm flatpak flatpakref flatpakrepo snap' : ''}
`);
/** Opening this means following a link: inside may be a site's address or a call of another program */
const LINK_EXTS = exts('webloc url inetloc fileloc afploc ftploc html htm xhtml shtml mhtml webarchive svg swf');

export type FileKind = 'document' | 'folder' | 'program' | 'link' | 'unknown';

const isDocument = (ext: string) => TEXT_EXTS.has(ext) || RICH_EXTS.has(ext) || OTHER_DOCUMENT_EXTS.has(ext);

/** What happens if this is opened. info: about something already on disk */
export function fileKind(path: string, info?: { directory: boolean; executable: boolean }): FileKind {
  const ext = extname(path).toLowerCase();
  if (PROGRAM_EXTS.has(ext)) return 'program';
  if (LINK_EXTS.has(ext)) return 'link';
  if (info?.directory) {
    if (isDocument(ext)) return 'document'; // Pages and Numbers save a document as a folder
    const isBundle = ['Contents/MacOS', 'Contents/Info.plist', 'Info.plist'].some((p) => existsSync(join(path, p)));
    return isBundle ? 'program' : 'folder';
  }
  if (isDocument(ext)) return 'document';
  return info?.executable ? 'program' : 'unknown';
}

/** How to write text to a file with such a name */
export function writeKind(path: string): 'text' | 'rich' | 'never' | 'other' {
  const ext = extname(path).toLowerCase();
  if (TEXT_EXTS.has(ext)) return 'text';
  if (RICH_EXTS.has(ext)) return 'rich';
  return OTHER_DOCUMENT_EXTS.has(ext) ? 'never' : 'other';
}

// --- Addresses ---

const LOCAL_NETS = new BlockList();
for (const net of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24',
  '224.0.0.0/4', '240.0.0.0/4',
]) LOCAL_NETS.addSubnet(net.split('/')[0], Number(net.split('/')[1]), 'ipv4');
for (const net of [
  '::/96', '64:ff9b::/96', '64:ff9b:1::/48', '100::/64', '2001::/32', '2001:db8::/32', '2002::/16', 'fc00::/7',
  'fe80::/10', 'fec0::/10', 'ff00::/8',
]) LOCAL_NETS.addSubnet(net.split('/')[0], Number(net.split('/')[1]), 'ipv6');

/** An address of this Mac, the home network or Tailscale, or a service one: anything that is not the real internet */
export function isLocalAddress(address: string): boolean {
  const ip = address.split('%')[0];
  const family = isIP(ip);
  if (family === 4) return LOCAL_NETS.check(ip, 'ipv4');
  if (family === 6) return /^(?:0*:)*:?(?:ffff:)/i.test(ip) || LOCAL_NETS.check(ip, 'ipv6');
  return true;
}

const LOCAL_SUFFIXES = [
  'localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'home.arpa', 'corp', 'private', 'ts.net', 'fritz.box',
  'test', 'invalid', 'example', 'onion', 'alt',
];

/** True if the URL leads to a local, private or service address (SSRF protection) */
export function isPrivateOrLocalUrl(rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return true;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host) return true;
  if (isIP(host)) return isLocalAddress(host);
  // A name without a dot (router, homeserver) exists only in one's own network
  if (!host.includes('.')) return true;
  return LOCAL_SUFFIXES.some((s) => host.endsWith(`.${s}`) || host === s);
}

// --- When to ask ---

/** Windows where typed text becomes a command */
const COMMAND_APPS = new RegExp([
  'com\\.apple\\.(?:terminal|scripteditor2|automator|shortcuts)', 'com\\.googlecode\\.iterm2', 'com\\.mitchellh\\.ghostty',
  'dev\\.warp\\.', 'net\\.kovidgoyal\\.kitty', 'org\\.alacritty', 'com\\.github\\.wez\\.wezterm', 'co\\.zeit\\.hyper',
  'org\\.tabby',
  '\\b(?:terminal|iterm2?|ghostty|warp|kitty|alacritty|wezterm|tabby|script editor|automator|shortcuts)\\b',
  'терминал', 'редактор скриптов', 'быстрые команды',
  ...(LINUX ? ['\\b(?:konsole|yakuake|console|kgx|ptyxis|tilix|guake|tilda|foot|footclient|xterm|urxvt|rio|krunner|rofi|wofi|cosmic-term)\\b', 'консоль'] : []),
].join('|'), 'i');

export function runsCommands(target: { app?: string; bundleId?: string; focused?: string }): boolean {
  return [target.bundleId, target.app, target.focused].some((s) => Boolean(s) && COMMAND_APPS.test(s!));
}

/** Buttons that cannot be undone: in Russian, English and Swedish */
const RISKY_BUTTON = new RegExp([
  'удал', 'стер', 'очист', 'сброс', 'оплат', 'купить', 'заказ', 'отправ', 'перевест', 'перевод', 'подтверд', 'подпис',
  'опублик', 'соглас', 'принять', 'разреш', 'установ',
  '\\b(?:delete|remove|erase|reset|pay|buy|order|checkout|purchase|send|submit|transfer|confirm|sign|publish|post|agree'
    + '|accept|allow|install)',
  '\\b(?:ta bort|radera|betala|köp|beställ|skicka|bekräfta|godkänn|signera|publicera)', 'överför',
].join('|'), 'i');

export const isRiskyButton = (label: string): boolean => !label.trim() || RISKY_BUTTON.test(label);

/** Harmless even after foreign text: a draft opens in front of the user and does not leave by itself */
const HARMLESS_AFTER_FOREIGN = new Set(['mail_draft']);
/** Through these, foreign text can do harm later too, in the next replies */
const POWERFUL = new Set(['fs_write', 'fs_open', 'safari_open', 'ui_set_values', 'ui_type_text', 'ui_click']);
/** Small actions of one kind: one "yes" is enough until the end of the reply */
const ONE_ANSWER = new Set(['reminders_create_list', 'reminders_add', 'reminders_complete', 'calendar_add']);

export interface Situation {
  mode: ConfirmMode;
  /** The file to be written already exists */
  targetExists?: boolean;
  /** The new text of the file is empty, so everything in it goes away (fs_write) */
  erases?: boolean;
  /** What is opened or written (fs_open, fs_write) */
  kind?: FileKind;
  /** The button's label as seen on the screen (ui_click) */
  button?: string;
  /** The window runs commands (ui_type_text, ui_set_values) */
  commandWindow?: boolean;
  /** Foreign text was read in this reply or in the last minutes; says what it was */
  foreignNow?: string;
  foreignRecently?: string;
  /** Text from the screen leaves together with the user's words */
  seesScreen?: boolean;
}

export interface Decision {
  ask: boolean;
  /** A red window: Enter does not mean "yes" in it */
  warning: boolean;
  /** Why to look carefully, in words for the window */
  why: string[];
  /** The answer holds for the same actions until the end of this reply */
  once: boolean;
}

/** Whether to ask before an action. Rules from top to bottom, the strictest first. */
export function decide(tool: string, args: Record<string, unknown>, now: Situation): Decision {
  const spec = macTool(tool);
  const why: string[] = [];
  const answer = (ask: boolean, warning = why.length > 0): Decision =>
    ({ ask, warning: ask && warning, why, once: ONE_ANSWER.has(tool) || !spec?.changes });

  if (!spec || tool === 'cloud_analyze') return answer(true, true);
  // Reading: only the strict mode asks about everything
  if (!spec.changes) return answer(now.mode === 'strict', false);

  const url = tool === 'safari_open' ? String(args.url ?? '').trim() : '';
  const switchesTab = tool === 'safari_open' && !url;

  // 1. Dangerous in itself, in any mode
  if (tool === 'fs_open' || tool === 'fs_write') {
    const open = tool === 'fs_open';
    if (now.kind === 'program') {
      why.push(open
        ? t('why.opens-program')
        : t('why.writes-program'));
    } else if (now.kind === 'link') {
      why.push(open ? t('why.opens-link') : t('why.writes-link'));
    } else if (now.kind === 'unknown') {
      why.push(t('why.unknown-file'));
    }
  }
  if (now.commandWindow && (tool === 'ui_type_text' || tool === 'ui_set_values')) {
    why.push(t('why.command-window'));
  }
  if (url && isPrivateOrLocalUrl(url)) why.push(t('why.local-address'));
  if (url && now.mode === 'autonomous' && now.seesScreen) {
    why.push(t('why.sees-screen'));
  }
  const overwrites = tool === 'fs_write' && Boolean(now.targetExists) && String(args.mode ?? 'create') !== 'append';
  if (overwrites && now.erases) why.push(t('why.erases-file'));
  if (tool === 'ui_click') {
    const button = now.button ?? String(args.label ?? '');
    if (!button.trim()) why.push(t('why.no-label'));
    else if (isRiskyButton(button)) why.push(t('why.risky-button'));
  }

  // 2. Foreign text was read before this: the request could come from there and not from the user
  if (!switchesTab && !HARMLESS_AFTER_FOREIGN.has(tool)) {
    const source = now.foreignNow ?? (POWERFUL.has(tool) ? now.foreignRecently : undefined);
    if (source) why.push(t('why.foreign', { source }));
  }
  if (why.length > 0) return answer(true);
  if (overwrites) return answer(true, false); // the previous version goes to the Trash
  if (tool === 'calendar_move') return answer(true, false); // changes what the user has written down

  // 3. The mode from the menu
  if (now.mode === 'strict') return answer(true, false);
  if (now.mode === 'autonomous') return answer(false);
  if (url) return answer(true, true);
  const changesFile = tool === 'fs_write' && Boolean(now.targetExists);
  return answer(changesFile || tool.startsWith('ui_'), false);
}

// --- What to show in the window ---

/** One line without invisible characters: they can fake the name of a file or button ("gpj.exe" backwards) */
export function plainLine(raw: unknown, max = 120): string {
  const s = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** The start of the text; if it is longer, says honestly how much did not fit */
export function preview(raw: unknown, max = 350): string {
  const s = String(raw ?? '').replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
  return s.length > max ? t('ask.text-goes-on', { start: s.slice(0, max), left: s.length - max }) : s;
}
