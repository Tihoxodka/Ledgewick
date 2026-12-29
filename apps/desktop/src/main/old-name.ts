/** The app was called Millina before it was Ledgewick. Its folder of data goes over to the new name at the first start. */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const OLD_NAME = 'Millina';
const NEW_NAME = 'Ledgewick';

/** Chromium keeps `<computer>-<process>` in the folder while the app runs */
function isInUse(folder: string): boolean {
  try {
    process.kill(Number(readlinkSync(join(folder, 'SingletonLock')).split('-').at(-1)), 0);
    return true;
  } catch {
    return false;
  }
}

const oldFolder = (folder: string) => join(dirname(folder), basename(folder).replace(NEW_NAME, OLD_NAME));

/** Whether the data came from the old name: the key to the token of Claude is in the keychain under it */
export const cameFromOldName = (folder: string): boolean =>
  oldFolder(folder) !== folder && Boolean(lstatSync(oldFolder(folder), { throwIfNoEntry: false })?.isSymbolicLink());

/**
 * Moves everything at once, nothing is copied or deleted. The old name stays as a link: the Python of the voice remembers its own path, and an
 * older version of the app still finds its data. false: the app still runs under the old name, two of them must not write there.
 */
export function moveOldData(folder: string): boolean {
  const old = oldFolder(folder);
  if (old === folder || !lstatSync(old, { throwIfNoEntry: false })?.isDirectory() || existsSync(join(folder, 'settings.json'))) return true;
  if (isInUse(old)) return false;
  if (existsSync(folder)) renameSync(folder, `${folder} ${Date.now()}`); // Chromium may have made one already
  renameSync(old, folder);
  symlinkSync(folder, old);

  const inside = (path: string) => JSON.stringify(`${path}/`).slice(0, -1); // a value that begins with the folder
  for (const file of ['settings.json', 'settings.good.json'].map((name) => join(folder, name)).filter((path) => existsSync(path))) {
    const was = readFileSync(file, 'utf8');
    const now = was.replaceAll(inside(old), inside(folder));
    if (now !== was) writeFileSync(file, now, { mode: 0o600 });
  }
  const copies = join(folder, 'copies');
  for (const name of existsSync(copies) ? readdirSync(copies) : []) {
    if (/^millina-[\d-]+\.tar\.gz$/.test(name)) renameSync(join(copies, name), join(copies, name.replace('millina', 'ledgewick')));
  }
  return true;
}
