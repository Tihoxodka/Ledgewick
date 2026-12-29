import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { type Clip, MOTION_KINDS } from '../settings.ts';

const EXTENSION = '.json';
/** Here lie the movements that were taken away or replaced: a person's file is never deleted */
const ASIDE = 'aside';
const numbers = (list: unknown, step: number): list is number[] =>
  Array.isArray(list) && list.length >= step && list.length % step === 0 && list.every(Number.isFinite);

/** A person may put such a file here by hand, and a broken one must not stop her */
export function isClip(value: unknown): value is Clip {
  const clip = value as Clip | null;
  return Boolean(clip && typeof clip === 'object' && Number.isFinite(clip.fps) && clip.fps > 0 && typeof clip.loop === 'boolean'
    && numbers(clip.hips, 3) && clip.bones && typeof clip.bones === 'object'
    && Object.values(clip.bones).every((track) => numbers(track, 4)));
}

const DEEPEST = 3;
const MOST_FILES = 300;

/** The files with movements among what was chosen; folders are looked through */
export function motionPaths(paths: string[], depth = 0): string[] {
  return paths.flatMap((path) => {
    try {
      if (statSync(path).isDirectory()) {
        return depth < DEEPEST ? motionPaths(readdirSync(path).filter((name) => !name.startsWith('.')).sort().map((name) => join(path, name)), depth + 1) : [];
      }
      return MOTION_KINDS.some((kind) => extname(path).toLowerCase() === `.${kind}`) ? [path] : [];
    } catch {
      return []; // no access or already gone
    }
  }).slice(0, MOST_FILES);
}

/** The person's own movements by the name of the clip */
export function ownMotions(folder: string, onBroken?: (file: string) => void): Record<string, Clip> {
  let files: string[];
  try {
    files = readdirSync(folder).filter((file) => file.endsWith(EXTENSION));
  } catch {
    return {}; // none yet
  }
  const own: Record<string, Clip> = {};
  for (const file of files) {
    try {
      const clip: unknown = JSON.parse(readFileSync(join(folder, file), 'utf8'));
      if (!isClip(clip)) throw new Error('not a clip');
      own[file.slice(0, -EXTENSION.length)] = clip;
    } catch {
      onBroken?.(file);
    }
  }
  return own;
}

export function keepMotion(folder: string, name: string, clip: Clip) {
  if (!isClip(clip)) throw new Error('not a clip');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  putAside(folder, name);
  writeFileSync(join(folder, name + EXTENSION), JSON.stringify(clip), { mode: 0o600 });
}

/** The app does not play it any more, the file stays in the folder "aside" */
export function putAside(folder: string, name: string) {
  const path = join(folder, name + EXTENSION);
  if (!existsSync(path)) return;
  mkdirSync(join(folder, ASIDE), { recursive: true, mode: 0o700 });
  for (let n = 1; ; n++) {
    const place = join(folder, ASIDE, `${name}${n > 1 ? ` ${n}` : ''}${EXTENSION}`);
    if (existsSync(place)) continue;
    renameSync(path, place);
    return;
  }
}
