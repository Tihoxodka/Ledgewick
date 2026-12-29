/** Names and files of the pictures she has drawn. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatPicture } from './settings';

/** The title came from a model: only letters, digits and spaces of it get into a name */
export const fileName = (title: string) => title.replace(/[^\p{L}\p{N}\- ]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).trim() || 'Ledgewick';

export function keepPicture(folder: string, { png, title }: ChatPicture, at: Date): string {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const two = (n: number) => String(n).padStart(2, '0');
  const day = [at.getFullYear(), two(at.getMonth() + 1), two(at.getDate())].join('-');
  const path = join(folder, `${day} ${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())} ${fileName(title)}.png`);
  writeFileSync(path, Buffer.from(png, 'base64'), { mode: 0o600 });
  return path;
}
