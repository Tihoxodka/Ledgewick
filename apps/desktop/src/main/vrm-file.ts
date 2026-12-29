import { closeSync, openSync, readSync } from 'node:fs';

/** The model's name from a VRM file (0.x and 1.0), or null if it cannot be read */
export function vrmName(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(20);
    if (readSync(fd, head, 0, 20, 0) < 20 || head.toString('latin1', 0, 4) !== 'glTF') return null;
    const json = Buffer.alloc(head.readUInt32LE(12));
    if (readSync(fd, json, 0, json.length, 20) < json.length) return null;
    const { extensions = {} } = JSON.parse(json.toString('utf8'));
    const name = extensions.VRMC_vrm?.meta?.name ?? extensions.VRM?.meta?.title;
    return typeof name === 'string' && name.trim() ? name : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The model for incognito: the first on the list that may be shown in this mode, which is for adult characters only.
 * Milltina, a model often sold for VRChat, has childlike proportions and never gets into incognito, whatever its file is called.
 * A file whose model name could not be read does not fit either.
 */
export function incognitoModel(paths: string[]): string | null {
  return paths.find((path) => {
    const name = vrmName(path);
    return name !== null && !/mill?tina/i.test(name);
  }) ?? null;
}
