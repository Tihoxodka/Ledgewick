/**
 * Skeletons of other programs: which bone is which bone of a VRM, and how the skeleton stands when nothing moves it.
 * A motion from Mixamo or Blender and a model without the VRM description are both read with this.
 */
import { Matrix4, Quaternion, Vector3 } from 'three';

export type Side = 'left' | 'right';
/** A node of the file; the parents come before the children. parent: its place in the list, -1 without one */
export interface Joint { name: string; parent: number }
export interface Place { position: Vector3; turn: Quaternion }

/** The bones of a VRM and the bone each of them hangs on; the upper chest is left out: few models have it */
export const PARENTS: Record<string, string> = { spine: 'hips', chest: 'spine', neck: 'chest', head: 'neck' };
const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'];
const phalanges = (finger: string) => (finger === 'Thumb' ? ['Metacarpal', 'Proximal', 'Distal'] : ['Proximal', 'Intermediate', 'Distal']);
for (const side of ['left', 'right'] as Side[]) {
  Object.assign(PARENTS, {
    [`${side}Shoulder`]: 'chest', [`${side}UpperArm`]: `${side}Shoulder`, [`${side}LowerArm`]: `${side}UpperArm`, [`${side}Hand`]: `${side}LowerArm`,
    [`${side}UpperLeg`]: 'hips', [`${side}LowerLeg`]: `${side}UpperLeg`, [`${side}Foot`]: `${side}LowerLeg`, [`${side}Toes`]: `${side}Foot`,
  });
  for (const finger of FINGERS) {
    phalanges(finger).forEach((bone, i, all) => {
      PARENTS[`${side}${finger}${bone}`] = i ? `${side}${finger}${all[i - 1]}` : `${side}Hand`;
    });
  }
}

/** What Mixamo, Unreal, Blender, 3ds Max, Character Creator and the makers of .bvh call the parts of an arm and a leg, the surest name first */
const LIMBS: Record<string, string[]> = {
  UpperArm: ['upperarm', 'uparm', 'shldr', 'arm'],
  LowerArm: ['lowerarm', 'lowarm', 'forearm', 'elbow'],
  Hand: ['hand', 'wrist'],
  Shoulder: ['clavicle', 'collar', 'collarbone', 'shoulder'],
  UpperLeg: ['upperleg', 'upleg', 'thigh', 'hip'],
  LowerLeg: ['lowerleg', 'lowleg', 'calf', 'shin', 'knee', 'leg'],
  Foot: ['foot', 'ankle'],
  Toes: ['toes', 'toebase', 'ball', 'toe'],
};
/** Words in the names of bones that say nothing about the bone. Bones "ORG" and "MCH" of Blender are helpers, not these */
const EMPTY_WORDS = /^(mixamorig\d*|bip\d*|def|cc|base|j|c|valvebiped|character\d*)$/;
const FINGER = /^(?:hand|f)?(thumb|index|middle|mid|ring|pinky|pinkie|little)(?:finger)?(?:0*([1-3])|(metacarpal|proximal|intermediate|distal))$/;
const FINGER_NAMES: Record<string, string> = { thumb: 'Thumb', index: 'Index', middle: 'Middle', mid: 'Middle', ring: 'Ring' };
const TRUNK = /^(?:lower|upper)?(?:spine|chest|abdomen|torso|waist)\d*$/;

/** "mixamorig:LeftForeArm", "forearm.L", "Bip01 L Forearm" -> left, forearm */
function parse(name: string): { side?: Side; part: string } {
  const words = name.replace(/^.*mixamorig\d*:?/i, '')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z\d]+/)
    .filter((word) => word && !EMPTY_WORDS.test(word));
  let side: Side | undefined;
  const rest = words.filter((word) => {
    const found = word === 'l' || word === 'left' ? 'left' : word === 'r' || word === 'right' ? 'right' : undefined;
    if (found) side ??= found;
    return !found;
  });
  let part = rest.join('');
  const glued = /^(left|right)(.+)$/.exec(part);
  if (!side && glued) [side, part] = [glued[1] as Side, glued[2]];
  return { side, part };
}

/** The bones of a VRM by the names in the file: bone -> place in the list. Those that were not recognized are missing. */
export function findBones(joints: Joint[]): Map<string, number> {
  const middle = new Map<string, number>();
  const sides = { left: new Map<string, number>(), right: new Map<string, number>() };
  const trunk: number[] = [];
  const found = new Map<string, number>();
  joints.forEach(({ name }, i) => {
    const { side, part } = parse(name);
    const known = side ? sides[side] : middle;
    if (!part || known.has(part)) return; // .fbx files repeat a bone inside itself, the outer one moves
    known.set(part, i);
    if (!side && TRUNK.test(part)) trunk.push(i);
    const finger = side && FINGER.exec(part);
    if (!finger) return;
    const title = FINGER_NAMES[finger[1]] ?? 'Little';
    const end = finger[2] ? phalanges(title)[Number(finger[2]) - 1] : finger[3][0].toUpperCase() + finger[3].slice(1);
    const bone = `${side}${title}${end}`;
    if (bone in PARENTS && !found.has(bone)) found.set(bone, i);
  });
  const set = (bone: string, index: number | undefined) => { if (index !== undefined) found.set(bone, index); };

  // In Blender's Rigify the hips are the first bone of the spine
  set('hips', middle.get('hips') ?? middle.get('pelvis') ?? middle.get('hip') ?? trunk.shift());
  set('spine', trunk[0]);
  if (trunk.length > 1) set('chest', trunk.at(-1)); // the turn of the bones between them is in the turn of the last one
  set('neck', middle.get('neck') ?? middle.get('neck1') ?? middle.get('neck01') ?? middle.get('necktwist01'));
  set('head', middle.get('head'));
  for (const side of ['left', 'right'] as Side[]) {
    const names = new Map(sides[side]);
    // Some programs call the upper arm a shoulder, and the shoulder a collar
    const arm = LIMBS.UpperArm.map((name) => names.get(name)).find((i) => i !== undefined);
    if (arm === undefined && names.has('shoulder')) {
      names.set('upperarm', names.get('shoulder')!);
      names.delete('shoulder');
    }
    for (const [limb, options] of Object.entries(LIMBS)) {
      set(side + limb, options.map((name) => names.get(name)).find((i) => i !== undefined));
    }
  }
  return found;
}

const AXES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map((axis) => new Vector3().fromArray(axis));
const nearestAxis = (way: Vector3) => AXES.reduce((best, axis) => (axis.dot(way) > best.dot(way) ? axis : best));

/** The turn after which the skeleton stands upright and looks along +z, as a VRM does. By right angles: a slight lean stays */
export function upright(rest: Map<string, Place>): Quaternion {
  const up = nearestAxis(rest.get('head')!.position.clone().sub(rest.get('hips')!.position));
  const left = nearestAxis(rest.get('leftUpperLeg')!.position.clone().sub(rest.get('rightUpperLeg')!.position));
  if (Math.abs(up.dot(left)) > 0.5) return new Quaternion();
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(left, up, left.clone().cross(up))).invert();
}

/** A limb this far from the T-pose, in radians, is brought into it */
const CROOKED = 0.17;

/**
 * Motions of a VRM count from the T-pose. If the skeleton rests with lowered arms or bent legs, these turns (in the
 * space of the upright skeleton) bring its bones into the T-pose.
 */
export function toTPose(rest: Map<string, Place>, basis: Quaternion): Map<string, Quaternion> {
  const turns = new Map<string, Quaternion>();
  const straighten = (bones: string[], ideal: Vector3, followers: string[]) => {
    const ways: [string, Quaternion][] = [];
    for (let i = 0; i + 1 < bones.length; i++) {
      const [from, to] = [rest.get(bones[i]), rest.get(bones[i + 1])];
      const way = from && to && to.position.clone().sub(from.position).applyQuaternion(basis);
      if (way && way.length() > 1e-6) ways.push([bones[i], new Quaternion().setFromUnitVectors(way.normalize(), ideal)]);
    }
    if (!ways.some(([, turn]) => turn.angleTo(new Quaternion()) > CROOKED)) return;
    for (const [bone, turn] of ways) turns.set(bone, turn);
    const last = ways.at(-1)![1];
    for (const bone of followers) if (rest.has(bone) && !turns.has(bone)) turns.set(bone, last);
  };
  for (const side of ['left', 'right'] as Side[]) {
    const fingers = Object.keys(PARENTS).filter((bone) => FINGERS.some((finger) => bone.startsWith(side + finger)));
    const middle = ['Middle', 'Index', 'Ring'].map((finger) => `${side}${finger}Proximal`).find((bone) => rest.has(bone)) ?? '';
    straighten([`${side}UpperArm`, `${side}LowerArm`, `${side}Hand`, middle], new Vector3(side === 'left' ? 1 : -1, 0, 0), [`${side}Hand`, ...fingers]);
    straighten([`${side}UpperLeg`, `${side}LowerLeg`, `${side}Foot`], new Vector3(0, -1, 0), []);
  }
  return turns;
}

/** Without these bones neither a model nor a motion is of use */
export const NEEDED = ['hips', 'spine', 'head', 'leftUpperArm', 'rightUpperArm', 'leftUpperLeg', 'rightUpperLeg'];
