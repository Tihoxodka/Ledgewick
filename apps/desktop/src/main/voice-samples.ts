/** Recordings of voices the character speaks with on this Mac: takes one from any file, cuts the best piece out of it and puts it
 *  beside the others when the person saves. A voice that was here before is never deleted, it goes to the folder "before". */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Gender, Language } from '../i18n/index.ts';
import { LINUX } from './system.ts';
import { VOICE_MODES, type VoiceDraft, type VoiceMode, type VoiceNow, type VoiceProblem, type VoiceSource, type VoiceWishes } from '../setup.ts';

const RATE = 24_000;
/** What speech recognition wants */
const HEARING_RATE = 16_000;
const FRAME_S = 0.02;
const LONGEST_S = 15;
/** A longer recording is cut at the quietest place between these */
const CUT_AFTER_S = 10;
const SHORTEST_S = 3;
/** Nobody looks for fifteen seconds in a whole film */
const LONGEST_FILE_S = 20 * 60;
const QUIET = 0.004;
const DRAFTS = 'draft';
const BEFORE = 'before';

/** What a sample is called: the worker looks for these names */
export const sampleName = (mode: VoiceMode, language: Language, gender: Gender) =>
  `ref_${mode === 'lesson' ? 'sv' : language}${gender === 'male' ? '_male' : ''}${mode === 'incognito' ? '_dark' : ''}`;

export function readWav(bytes: Buffer): { rate: number; samples: Int16Array } {
  if (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let rate = 0;
  for (let at = 12; at + 8 <= bytes.length;) {
    const name = bytes.toString('latin1', at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    if (name === 'fmt ') {
      if (bytes.readUInt16LE(at + 10) !== 1 || bytes.readUInt16LE(at + 22) !== 16) throw new Error('not 16 bit mono');
      rate = bytes.readUInt32LE(at + 12);
    }
    if (name === 'data') {
      const end = Math.min(at + 8 + size, bytes.length);
      const samples = new Int16Array((end - at - 8) >> 1);
      Buffer.from(samples.buffer).set(bytes.subarray(at + 8, at + 8 + samples.length * 2));
      return { rate, samples };
    }
    at += 8 + size + (size & 1);
  }
  throw new Error('no sound in it');
}

export function writeWav(samples: Int16Array, rate = RATE): Buffer {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + samples.byteLength, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(samples.byteLength, 40);
  return Buffer.concat([head, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)]);
}

/** Speech of 15 seconds at most from this second on, without silence around it and not cut in the middle of a word */
export function bestPiece(samples: Int16Array, rate: number, from = 0): Int16Array | VoiceProblem {
  const size = Math.round(rate * FRAME_S);
  const first = Math.floor(from / FRAME_S);
  const loudness: number[] = [];
  for (let at = first * size; at + size <= samples.length && loudness.length * FRAME_S < LONGEST_S * 2; at += size) {
    let sum = 0;
    for (let i = at; i < at + size; i++) sum += samples[i] ** 2;
    loudness.push(Math.sqrt(sum / size) / 32_768);
  }
  const loudest = [...loudness].sort((a, b) => a - b)[Math.floor(loudness.length * 0.95)] ?? 0;
  if (loudest < QUIET) return 'quiet';
  const sounds = (x: number) => x > loudest * 0.06;
  const begin = Math.max(0, loudness.findIndex(sounds) - 5);
  const most = begin + LONGEST_S / FRAME_S;
  let end = Math.min(loudness.findLastIndex(sounds) + 9, loudness.length);
  if (end > most) {
    const pause = (at: number) => loudness.slice(at - 5, at + 5).reduce((sum, x) => sum + x, 0);
    end = most;
    for (let at = most - 5; at >= begin + CUT_AFTER_S / FRAME_S; at--) if (pause(at) < pause(end) * 0.9) end = at;
    end = Math.min(end, loudness.slice(0, end).findLastIndex(sounds) + 9);
  }
  if (loudness.slice(begin, end).filter(sounds).length * FRAME_S < SHORTEST_S) return 'short';
  const piece = samples.slice((first + begin) * size, (first + end) * size);
  // A quiet recording makes a quiet voice
  const peak = piece.reduce((most, x) => Math.max(most, Math.abs(x)), 1);
  const gain = Math.min(8, 0.9 * 32_767 / peak);
  return gain > 1 ? piece.map((x) => Math.round(x * gain)) : piece;
}

/** afconvert of macOS reads everything QuickTime does, the sound of a video too */
const byMac = async (from: string, to: string, rate: number) => {
  await (LINUX
    ? promisify(execFile)('ffmpeg', ['-v', 'error', '-y', '-i', from, '-vn', '-ac', '1', '-ar', String(rate), '-c:a', 'pcm_s16le', '-f', 'wav', to])
    : promisify(execFile)('/usr/bin/afconvert', ['-f', 'WAVE', '-d', `LEI16@${rate}`, '-c', '1', from, to]));
};

/** At least 1: a sample put here by hand may be a WAV of another kind, the worker reads those too */
function secondsOf(file: string): number {
  try {
    const { samples, rate } = readWav(readFileSync(file));
    return Math.max(1, Math.round(samples.length / rate));
  } catch {
    return 1;
  }
}

interface Options {
  folder: string;
  /** The words in 16 kHz sound, '' if nobody could hear them */
  hear(samples: Int16Array): Promise<string>;
  convert?: typeof byMac;
}

export class VoiceSamples {
  private folder: string;
  private hear: Options['hear'];
  private convert: typeof byMac;

  constructor({ folder, hear, convert = byMac }: Options) {
    [this.folder, this.hear, this.convert] = [folder, hear, convert];
    this.drop();
  }

  private file = (name: string, end = 'wav') => join(this.folder, `${name}.${end}`);
  private draft = (name: string) => `${DRAFTS}/${name}`;

  now(mode: VoiceMode, language: Language, gender: Gender): VoiceNow {
    const name = sampleName(mode, language, gender);
    const file = this.file(name);
    return { seconds: existsSync(file) ? secondsOf(file) : 0, before: Boolean(this.last(name)) };
  }

  /** Where the worker finds this voice, a name without .wav */
  find(mode: VoiceMode, source: VoiceSource, language: Language, gender: Gender): string | undefined {
    const name = sampleName(mode, language, gender);
    const found = source === 'recording' ? this.draft(mode) : source === 'before' ? this.last(name) : name;
    return found && existsSync(this.file(found)) ? found : undefined;
  }

  /** A file the person has picked */
  async take(mode: VoiceMode, path: string): Promise<VoiceDraft | { problem: VoiceProblem }> {
    mkdirSync(join(this.folder, DRAFTS), { recursive: true, mode: 0o700 });
    const next = this.file(this.draft(`${mode}-next`));
    try {
      await this.convert(path, next, RATE);
      if (statSync(next).size > LONGEST_FILE_S * RATE * 2) return { problem: 'long' };
      const { samples } = readWav(readFileSync(next));
      const piece = bestPiece(samples, RATE);
      if (typeof piece === 'string') return { problem: piece }; // the recording chosen before stays
      renameSync(next, this.file(this.draft(`${mode}-whole`)));
    } catch {
      return { problem: 'unreadable' };
    } finally {
      rmSync(next, { force: true });
    }
    return this.cut(mode, 0);
  }

  /** Another piece of the same recording */
  async cut(mode: VoiceMode, from: number): Promise<VoiceDraft | { problem: VoiceProblem }> {
    const { samples } = readWav(readFileSync(this.file(this.draft(`${mode}-whole`))));
    const piece = bestPiece(samples, RATE, from);
    if (typeof piece === 'string') return { problem: piece };
    const name = this.draft(mode);
    writeFileSync(this.file(name), writeWav(piece), { mode: 0o600 });
    // The lesson is in Swedish, and the usual ears would write nonsense
    const words = mode === 'lesson' ? '' : await this.words(name);
    this.write(mode, words);
    return { seconds: Math.round(piece.length / RATE), total: Math.round(samples.length / RATE), words };
  }

  /** The words the person has corrected */
  write(mode: VoiceMode, words: string) {
    writeFileSync(this.file(this.draft(mode), 'txt'), `${words.trim()}\n`, { mode: 0o600 });
  }

  /** The recording itself, to listen to */
  sound(mode: VoiceMode): string | null {
    const file = this.file(this.draft(mode));
    return existsSync(file) ? readFileSync(file, 'base64') : null;
  }

  /** The person has saved: true if a voice has changed */
  keep(wishes: VoiceWishes, language: Language, gender: Gender): boolean {
    let changed = false;
    for (const mode of VOICE_MODES) {
      const wish = wishes[mode];
      if (!wish) continue;
      const name = sampleName(mode, language, gender);
      const source = wish.from === 'usual' ? undefined : this.find(mode, wish.from, language, gender);
      if (wish.from !== 'usual' && !source) continue;
      if (wish.from === 'recording') this.write(mode, wish.words);
      this.putAway(name);
      if (source) this.move(source, name);
      changed = true;
    }
    return changed;
  }

  /** Recordings that were tried and not saved */
  drop() {
    rmSync(join(this.folder, DRAFTS), { recursive: true, force: true });
  }

  private async words(name: string): Promise<string> {
    const file = this.file(`${name}-16`);
    try {
      await this.convert(this.file(name), file, HEARING_RATE);
      return (await this.hear(readWav(readFileSync(file)).samples)).trim();
    } catch {
      return ''; // the person writes them
    } finally {
      rmSync(file, { force: true });
    }
  }

  private move(from: string, to: string) {
    for (const end of ['txt', 'wav']) if (existsSync(this.file(from, end))) renameSync(this.file(from, end), this.file(to, end));
  }

  private putAway(name: string) {
    if (!existsSync(this.file(name))) return;
    mkdirSync(join(this.folder, BEFORE), { recursive: true, mode: 0o700 });
    let at = Date.now();
    const place = () => `${BEFORE}/${name} ${new Date(at).toISOString().replace(/[-:.]/g, '')}`;
    while (existsSync(this.file(place()))) at++;
    this.move(name, place());
  }

  private last(name: string): string | undefined {
    const folder = join(this.folder, BEFORE);
    if (!existsSync(folder)) return undefined;
    const found = readdirSync(folder).filter((file) => file.startsWith(`${name} `) && file.endsWith('.wav')).sort().at(-1);
    return found && `${BEFORE}/${found.slice(0, -4)}`;
  }
}
