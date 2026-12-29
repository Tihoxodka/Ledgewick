/** Settings in a file: written whole or not at all, and a damaged file does not erase the previous ones. */
import { copyFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isLanguage, type Language } from '../i18n/index.ts';
import { characterName, type ChatBounds, defaults, filterWear, normalizeTalkMode, type Settings } from '../settings.ts';

const CHOICES: { [K in keyof Settings]?: Settings[K][] } = {
  mode: ['', 'teacher'],
  searchProvider: ['gemini', 'claude'],
  voiceEngine: ['mlx', 'server'],
  hearing: ['mac', 'server'],
  confirmMode: ['smart', 'autonomous', 'strict'],
};

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseBounds(raw: unknown): ChatBounds | null {
  if (!isRecord(raw)) return null;
  const { x, y, width, height } = raw;
  return isNumber(x) && isNumber(y) && isNumber(width) && isNumber(height) ? { x, y, width, height } : null;
}

/** Whether a value from the file fits: it must be of the same kind as the default */
function fits(key: keyof Settings, value: unknown): boolean {
  const choices = CHOICES[key] as unknown[] | undefined;
  if (choices) return choices.includes(value);
  switch (key) {
    case 'wsUrl': return typeof value === 'string' && /^wss?:\/\/\S+$/.test(value);
    case 'cableUrl': return typeof value === 'string' && /^(wss?:\/\/\S+)?$/.test(value);
    case 'modelPath':
    case 'incognitoModel': return value === null || typeof value === 'string';
    case 'position': return value === null || (isRecord(value) && isNumber(value.x) && isNumber(value.y));
    case 'wear': return isRecord(value);
    case 'character': return characterName(value) !== undefined;
    case 'language': return isLanguage(value);
    case 'writableDirs': return Array.isArray(value) && value.every((d) => typeof d === 'string');
    case 'height':
    case 'proactiveMinutes': return isNumber(value) && value > 0;
    default: return typeof value === typeof defaults[key];
  }
}

/** Puts the settings together from what the file holds. wrong: names of the fields that got the default instead */
export function parseSettings(raw: Record<string, unknown>): { settings: Settings; wrong: string[] } {
  // The code below tidies these three up
  const own = new Set(['talkMode', 'listen', 'chatBounds', 'debugBounds']);
  const wrong = (Object.keys(defaults) as (keyof Settings)[])
    .filter((key) => raw[key] !== undefined && !own.has(key) && !fits(key, raw[key]));
  const good = Object.fromEntries(Object.entries(raw).filter(([key]) => !wrong.includes(key as keyof Settings)));
  const loaded: Settings = { ...defaults, ...good };
  const talkMode = normalizeTalkMode(raw.talkMode, raw.listen);
  return {
    settings: {
      ...loaded,
      talkMode,
      listen: talkMode === 'voice',
      chatBounds: parseBounds(raw.chatBounds),
      debugBounds: parseBounds(raw.debugBounds),
      wear: filterWear(loaded.wear),
      character: characterName(loaded.character) ?? defaults.character,
    },
    wrong,
  };
}

const read = (file: string): Record<string, unknown> => {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  if (!isRecord(raw)) throw new Error('there are no settings in the file');
  return raw;
};

const spare = (file: string, kind: 'good' | 'broken') => file.replace(/(\.json)?$/, `.${kind}.json`);

/** language: for a first start. problem: what went wrong, in words for the journal */
export function loadSettings(file: string, language: Language = defaults.language): { settings: Settings; problem?: string } {
  const fresh = { ...defaults, language };
  let raw: Record<string, unknown>;
  try {
    raw = read(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { settings: fresh };
    const problem = `${file} could not be read: ${e instanceof Error ? e.message : e}`;
    try {
      copyFileSync(file, spare(file, 'broken')); // the next write replaces the file: keep what was in it
      return { settings: parseSettings(read(spare(file, 'good'))).settings, problem: `${problem}. Taken from the last start` };
    } catch {
      return { settings: fresh, problem: `${problem}. The default values are taken` };
    }
  }
  const { settings, wrong } = parseSettings(raw);
  try {
    copyFileSync(file, spare(file, 'good'));
  } catch { /* we can live without a spare copy */ }
  return { settings, problem: wrong.length ? `Values in ${file} that do not fit: ${wrong.join(', ')}` : undefined };
}

export function saveSettings(file: string, settings: Settings) {
  const draft = `${file}.tmp`;
  writeFileSync(draft, JSON.stringify(settings, null, 2), { mode: 0o600, flush: true });
  renameSync(draft, file); // the program may be closed in the middle of writing: the old file stays whole until the last moment
}
