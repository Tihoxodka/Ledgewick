/**
 * An id of its own (LC_UUID) for Ledgewick and its helpers. A build step: afterPack in electron-builder.yml, before
 * signing.
 *
 * macOS grants access to the local network by the id of a program's main file, and every ready-made Electron has the
 * same one. Without this step macOS asks about "Electron", remembers the answer for it, and does not let Ledgewick into
 * the local network even if access is allowed.
 */
const { createHash } = require('node:crypto');
const { readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { basename, join } = require('node:path');

const MACHO_64 = 0xfeedfacf;
const HEADER_SIZE = 32;
const LC_UUID = 0x1b;

/** The same id in every build: the permission is not asked again */
function uuidFor(name) {
  const id = createHash('sha256').update(name).digest().subarray(0, 16);
  id[6] = (id[6] & 0x0f) | 0x80; // version 8: the id is made by a program
  id[8] = (id[8] & 0x3f) | 0x80;
  return id;
}

/** The place of the id in the file: 16 bytes */
function uuidOffset(binary) {
  if (binary.readUInt32LE(0) !== MACHO_64) throw new Error('not a program for one processor type (Mach-O 64)');
  let at = HEADER_SIZE;
  for (let left = binary.readUInt32LE(16); left > 0; left--) {
    if (binary.readUInt32LE(at) === LC_UUID) return at + 8;
    at += binary.readUInt32LE(at + 4);
  }
  throw new Error('the program has no id');
}

function setUuid(file, appId) {
  const binary = readFileSync(file);
  uuidFor(`${appId}/${basename(file)}`).copy(binary, uuidOffset(binary));
  writeFileSync(file, binary);
}

exports.default = async function afterPack({ appOutDir, packager, electronPlatformName }) {
  if (electronPlatformName !== 'darwin') return;
  const { productFilename, id } = packager.appInfo;
  const contents = join(appOutDir, `${productFilename}.app`, 'Contents');
  const helpers = readdirSync(join(contents, 'Frameworks')).filter((name) => name.endsWith('.app'))
    .map((name) => join(contents, 'Frameworks', name, 'Contents', 'MacOS', basename(name, '.app')));
  for (const file of [join(contents, 'MacOS', productFilename), ...helpers]) setUuid(file, id);
};
