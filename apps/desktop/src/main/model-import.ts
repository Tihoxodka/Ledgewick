/** A model of the person: checks the file, adds the faces it lacks and keeps a copy beside the settings */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { t } from '../i18n/index.ts';
import { NEEDED } from '../skeleton.ts';
import { makeVrm } from './model-convert.ts';

const JSON_START = 20;

/**
 * Faces from the parts every model of VRoid Studio has: eyes, brows and mouth apart from each other, so that the mouth
 * can also speak. Without them the app takes the few standard faces of a VRM.
 */
const FACES: Record<string, Record<string, number>> = {
  smirk: { Fcl_EYE_Fun: 0.35, Fcl_EYE_Close: 0.22, Fcl_BRW_Fun: 0.45, Fcl_BRW_Angry: 0.18 },
  smirkMouth: { Fcl_MTH_Fun: 0.55 },
  cold: { Fcl_EYE_Close: 0.3, Fcl_EYE_Angry: 0.35, Fcl_BRW_Angry: 0.45 },
  coldMouth: { Fcl_MTH_Angry: 0.25 },
  bored: { Fcl_EYE_Close: 0.35, Fcl_BRW_Sorrow: 0.18 },
  boredMouth: { Fcl_MTH_Close: 0.4 },
  shy: { Fcl_EYE_Close: 0.28, Fcl_EYE_Fun: 0.3, Fcl_BRW_Sorrow: 0.35 },
  shyMouth: { Fcl_MTH_Fun: 0.35 },
  laugh: { Fcl_EYE_Joy: 0.95, Fcl_BRW_Joy: 0.7 },
  laughMouth: { Fcl_MTH_Joy: 0.8 },
  nervous: { Fcl_EYE_Surprised: 0.3, Fcl_BRW_Sorrow: 0.65 },
  startled: { Fcl_EYE_Surprised: 0.9, Fcl_BRW_Surprised: 0.85 },
  startledMouth: { Fcl_MTH_Surprised: 0.55 },
  confused: { Fcl_EYE_Close: 0.15, Fcl_BRW_Sorrow: 0.45, Fcl_BRW_Angry: 0.25 },
  confusedMouth: { Fcl_MTH_Small: 0.35 },
  notice: { Fcl_EYE_Surprised: 0.35, Fcl_BRW_Surprised: 0.5 },
  noticeMouth: { Fcl_MTH_Small: 0.25 },
};

/** The description at the start of a .vrm or .vrma file and all that comes after it */
export function readGlb(bytes: Buffer): { json: any; rest: Buffer } | null {
  if (bytes.length < JSON_START || bytes.toString('latin1', 0, 4) !== 'glTF' || bytes.toString('latin1', 16, 20) !== 'JSON') return null;
  const end = JSON_START + bytes.readUInt32LE(12);
  if (end > bytes.length || bytes.readUInt32LE(8) > bytes.length) return null; // not downloaded to the end
  try {
    return { json: JSON.parse(bytes.toString('utf8', JSON_START, end)), rest: bytes.subarray(end) };
  } catch {
    return null;
  }
}

function writeGlb(json: unknown, rest: Buffer): Buffer {
  const text = Buffer.from(JSON.stringify(json));
  const body = Buffer.concat([text, Buffer.alloc(-text.length & 3, ' ')]); // every part is a multiple of four bytes
  const head = Buffer.alloc(JSON_START);
  head.write('glTF', 0, 'latin1');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(JSON_START + body.length + rest.length, 8);
  head.writeUInt32LE(body.length, 12);
  head.write('JSON', 16, 'latin1');
  return Buffer.concat([head, body, rest]);
}

/** The mesh with the parts of the face of VRoid Studio */
function vroidFace(json: any): { mesh: number; node: number; names: string[] } | null {
  let best = { mesh: -1, names: [] as string[], count: 0 };
  (json.meshes ?? []).forEach((mesh: any, index: number) => {
    const names = ([mesh, ...(mesh.primitives ?? [])].map((part) => part?.extras?.targetNames).find(Array.isArray) ?? [])
      .map((name: unknown) => String(name).replace(/^.*\.(?=Fcl_)/, '')); // some programs write "Face.Fcl_EYE_Close"
    const count = names.filter((name: string) => name.startsWith('Fcl_')).length;
    if (count > best.count) best = { mesh: index, names, count };
  });
  const node = (json.nodes ?? []).findIndex((n: any) => n?.mesh === best.mesh);
  return best.count && node >= 0 ? { mesh: best.mesh, node, names: best.names } : null;
}

/** Adds the missing faces to the description; the names of those added */
function addFaces(json: any): string[] {
  const face = vroidFace(json);
  if (!face) return [];
  const { VRMC_vrm: now, VRM: old } = json.extensions;
  const known = new Set<string>(now
    ? [now.expressions?.preset, now.expressions?.custom].flatMap((faces) => Object.keys(faces ?? {}))
    : (old.blendShapeMaster?.blendShapeGroups ?? []).map((group: any) => String(group?.name)));
  const lower = new Set([...known].map((name) => name.toLowerCase()));
  const added: string[] = [];
  for (const [name, parts] of Object.entries(FACES)) {
    if (lower.has(name.toLowerCase())) continue;
    const binds = Object.entries(parts).map(([part, weight]) => ({ index: face.names.indexOf(part), weight })).filter((b) => b.index >= 0);
    if (!binds.length) continue;
    if (now) {
      now.expressions ??= {};
      (now.expressions.custom ??= {})[name] = {
        morphTargetBinds: binds.map((bind) => ({ node: face.node, ...bind })),
        isBinary: false,
        overrideBlink: name === 'laugh' ? 'block' : 'none', // the eyes are closed already
        overrideLookAt: 'none',
        overrideMouth: 'none',
      };
    } else {
      old.blendShapeMaster ??= {};
      (old.blendShapeMaster.blendShapeGroups ??= []).push({
        name,
        presetName: 'unknown',
        binds: binds.map(({ index, weight }) => ({ mesh: face.mesh, index, weight: Math.round(weight * 100) })),
        materialValues: [],
        isBinary: false,
      });
    }
    added.push(name);
  }
  return added;
}

/** The bytes to keep. An error tells the person what is wrong with the file. name: for a model that has none inside */
export function prepareModel(bytes: Buffer, name = 'model'): { bytes: Buffer; faces: string[] } {
  const glb = readGlb(bytes);
  const made = Boolean(glb && makeVrm(glb.json, name)); // an ordinary .glb with a person in it
  const { VRMC_vrm: now, VRM: old } = glb?.json.extensions ?? {};
  if (!glb || !(now || old)) throw new Error(t('error.not-a-model'));
  const bones = new Set<string>(now
    ? Object.keys(now.humanoid?.humanBones ?? {})
    : (old.humanoid?.humanBones ?? []).map((bone: any) => bone.bone));
  const missing = NEEDED.filter((bone) => !bones.has(bone));
  if (missing.length) throw new Error(t('error.model-bones', { bones: missing.join(', ') }));
  const faces = addFaces(glb.json);
  return { bytes: made || faces.length ? writeGlb(glb.json, glb.rest) : bytes, faces };
}

/** What a dropped file is for. An ordinary .glb may have a person in it, movements or both */
export function whatIs(path: string): 'model' | 'motions' | 'both' {
  if (/\.vrm$/i.test(path)) return 'model';
  if (!/\.glb$/i.test(path)) return 'motions';
  const { json } = readGlb(readFileSync(path)) ?? {};
  if (!json?.skins?.length || json.extensions?.VRMC_vrm_animation) return 'motions';
  return json.animations?.length ? 'both' : 'model';
}

/** Puts a copy of the model into the folder and gives its path. Never writes over another model. */
export function importModel(source: string, folder: string): string {
  if (dirname(resolve(source)) === resolve(folder)) return source; // it is ours already
  const title = basename(source).replace(/\.(vrm|glb)$/i, '');
  const { bytes } = prepareModel(readFileSync(source), title);
  mkdirSync(folder, { recursive: true });
  const name = title.replace(/^\.+/, '') || 'model'; // hidden files are not for this
  for (let n = 1; ; n++) {
    const path = join(folder, `${name}${n > 1 ? ` ${n}` : ''}.vrm`);
    if (!existsSync(path)) writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
    else if (!readFileSync(path).equals(bytes)) continue;
    return path;
  }
}
