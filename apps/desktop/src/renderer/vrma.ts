/**
 * A movement from a file as a clip of motions.json, for any model: .vrma (VRM Animation 1.0), and .fbx, .glb and .bvh with a
 * skeleton whose bones have known names, those of Mixamo for example.
 */
import { VRMAnimationLoaderPlugin, type VRMAnimation } from '@pixiv/three-vrm-animation';
import { type AnimationClip, AnimationMixer, type KeyframeTrack, type Object3D, Quaternion, Vector3 } from 'three';
import { BVHLoader } from 'three/examples/jsm/loaders/BVHLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Clip, MotionKind } from '../settings.ts';
import { findBones, NEEDED, PARENTS, type Place, toTPose, upright } from '../skeleton.ts';

const FPS = 20;
const SCALE = 1e4;
/** Longer ones are cut: every frame lies in the memory */
const LONGEST_S = 60;
/** A looped clip that does not end where it began goes over into its beginning during this time */
const SEAM_S = 0.4;
/** How far a bone may be from its place in the first frame, in radians */
const SEAM_ANGLE = 0.14;
/** The gaze and the mouth belong to the talk */
const NOT_TAKEN = new Set(['leftEye', 'rightEye', 'jaw']);
/** Few models have this bone, so its turn goes to the chest */
const UPPER_CHEST = 'upperChest';

/** A motion that walks away further than this share of the height of the hips is drawn together: she must stay in her window */
const FURTHEST = 0.3;
/** Bones that stay straight if the file has none: otherwise they would take the pose of standing */
const STRAIGHT = ['chest', 'neck', 'leftShoulder', 'rightShoulder', 'leftToes', 'rightToes'];

type Frames = { bones: Map<string, Quaternion[]>; hips: Vector3[] };

const at = (track: KeyframeTrack) => {
  const values = (track as any).createInterpolant() as { evaluate(time: number): ArrayLike<number> };
  return (time: number) => Array.from(values.evaluate(time));
};

function read(animation: VRMAnimation, count: number): Frames {
  const { rotation, translation } = animation.humanoidTracks;
  const bones = new Map<string, Quaternion[]>();
  for (const [bone, track] of rotation) {
    if (NOT_TAKEN.has(bone) || bone === UPPER_CHEST) continue;
    const turn = at(track);
    bones.set(bone, Array.from({ length: count }, (_, i) => new Quaternion().fromArray(turn(i / FPS)).normalize()));
  }
  const upper = rotation.get(UPPER_CHEST);
  if (upper) {
    const turn = at(upper);
    const chest = bones.get('chest') ?? Array.from({ length: count }, () => new Quaternion());
    chest.forEach((q, i) => q.multiply(new Quaternion().fromArray(turn(i / FPS)).normalize()));
    bones.set('chest', chest);
  }
  const track = translation.get('hips');
  const rest = animation.restHipsPosition;
  const shift = track && at(track);
  const hips = Array.from({ length: count }, (_, i) => (shift && rest.y > 0
    ? new Vector3().fromArray(shift(i / FPS)).sub(rest).divideScalar(rest.y)
    : new Vector3()));
  return { bones, hips };
}

/** The app moves her itself, so a looped movement stays in place and must end where it begins */
function close({ bones, hips }: Frames) {
  const last = hips.length - 1;
  const drift = hips[last].clone().sub(hips[0]).setY(0);
  hips.forEach((shift, i) => shift.addScaledVector(drift, -i / last));
  const seam = Math.round(SEAM_S * FPS);
  const open = [...bones.values()].some((turns) => turns[0].angleTo(turns[last]) > SEAM_ANGLE);
  if (!open || hips.length < seam * 3) return;
  for (let i = 0; i < seam; i++) {
    const share = 1 - (i + 1) / (seam + 1);
    const tail = hips.length - seam + i;
    hips[i].lerp(hips[tail], share);
    for (const turns of bones.values()) turns[i].slerp(turns[tail], share);
  }
  hips.length -= seam;
  for (const turns of bones.values()) turns.length -= seam;
}

const countFor = (seconds: number) => Math.max(2, Math.floor(Math.min(seconds, LONGEST_S) * FPS) + 1);

function toClip(frames: Frames, loop: boolean): Clip {
  if (!frames.bones.size) throw new Error('no movement in the file');
  if (loop) close(frames);
  const whole = (list: number[]) => list.map((x) => Math.round(x * SCALE));
  return {
    fps: FPS,
    loop,
    bones: Object.fromEntries([...frames.bones].map(([bone, turns]) => [bone, whole(turns.flatMap((q) => q.toArray()))])),
    hips: whole(frames.hips.flatMap((p) => p.toArray())),
  };
}

/** A movement that ended, made to go round and round */
export function looped(clip: Clip): Clip {
  if (clip.loop || clip.fps !== FPS) return { ...clip, loop: true };
  const each = <T>(list: number[], step: number, make: (part: number[]) => T) =>
    Array.from({ length: list.length / step }, (_, i) => make(list.slice(i * step, (i + 1) * step).map((x) => x / SCALE)));
  return toClip({
    bones: new Map(Object.entries(clip.bones).map(([bone, track]) => [bone, each(track, 4, (q) => new Quaternion().fromArray(q).normalize())])),
    hips: each(clip.hips, 3, (p) => new Vector3().fromArray(p)),
  }, true);
}

/** Where the bones are now */
function places(nodes: Map<string, Object3D>): Map<string, Place> {
  return new Map([...nodes].map(([bone, node]) => [bone, {
    position: node.getWorldPosition(new Vector3()),
    turn: node.getWorldQuaternion(new Quaternion()),
  }]));
}

/** How far the arms and the legs are from the T-pose, in radians */
const crookedness = (rest: Map<string, Place>) =>
  [...toTPose(rest, upright(rest)).values()].reduce((sum, turn) => sum + turn.angleTo(new Quaternion()), 0);

interface Body { nodes: Map<string, Object3D>; rest: Map<string, Place>; basis: Quaternion }

/** The bones of the file and how they stand before any movement */
function readBody(root: Object3D): Body {
  const joints: { name: string; parent: number }[] = [];
  const objects: Object3D[] = [];
  root.traverse((o) => {
    joints.push({ name: o.userData.name ?? o.name, parent: o.parent ? objects.indexOf(o.parent) : -1 });
    objects.push(o);
  });
  const nodes = new Map([...findBones(joints)].map(([bone, i]) => [bone, objects[i]]));
  const missing = NEEDED.filter((bone) => !nodes.has(bone));
  if (missing.length) throw new Error(`unknown skeleton, no ${missing.join(', ')}`);

  root.updateMatrixWorld(true);
  const rest = places(nodes);
  const basis = upright(rest);
  // The nodes of a file may stand in the middle of a movement; the pose the skin was made in is then the better rest
  root.traverse((o) => (o as any).skeleton?.pose());
  root.updateMatrixWorld(true);
  const bind = places(nodes);
  // Turned as a whole: the skin was made in other axes, and nothing says in which
  const better = upright(bind).angleTo(basis) < 0.1 && crookedness(bind) < crookedness(rest);
  return { nodes, rest: better ? bind : rest, basis };
}

/**
 * The movement of any skeleton. Every bone is asked how it has turned in the world since the T-pose, so neither the axes
 * of the bones nor extra bones between them matter.
 */
function readSkeleton(root: Object3D, { nodes, rest, basis }: Body, animation: AnimationClip): Frames {
  const fix = toTPose(rest, basis);
  const back = new Map([...rest].map(([bone, { turn }]) =>
    [bone, (fix.get(bone) ?? new Quaternion()).clone().multiply(basis).multiply(turn).invert()]));
  const parentOf = (bone: string) => {
    let parent = PARENTS[bone];
    while (parent && !nodes.has(parent)) parent = PARENTS[parent];
    return parent;
  };
  const feet = ['leftToes', 'rightToes', 'leftFoot', 'rightFoot'].filter((bone) => nodes.has(bone));
  const lowest = (now: Map<string, Place>) => Math.min(...feet.map((bone) => now.get(bone)!.position.clone().applyQuaternion(basis).y));

  const mixer = new AnimationMixer(root);
  mixer.clipAction(animation).play();
  const count = countFor(animation.duration);
  const bones = new Map([...nodes.keys()].map((bone) => [bone, [] as Quaternion[]]));
  const hips: Vector3[] = [];
  let floor = Infinity;
  for (let i = 0; i < count; i++) {
    mixer.setTime(Math.min(i / FPS, animation.duration - 1e-4)); // at the very end it would begin anew
    root.updateMatrixWorld(true);
    const now = places(nodes);
    const turned = new Map([...now].map(([bone, { turn }]) => [bone, basis.clone().multiply(turn).multiply(back.get(bone)!)]));
    for (const [bone, turn] of turned) {
      const parent = parentOf(bone);
      bones.get(bone)!.push(parent ? turned.get(parent)!.clone().invert().multiply(turn).normalize() : turn.clone().normalize());
    }
    hips.push(now.get('hips')!.position.applyQuaternion(basis));
    floor = Math.min(floor, lowest(now));
  }
  mixer.stopAllAction();
  for (const bone of STRAIGHT) if (!bones.has(bone)) bones.set(bone, hips.map(() => new Quaternion()));

  const start = rest.get('hips')!.position.clone().applyQuaternion(basis);
  const height = start.y - lowest(rest);
  if (!(height > 0)) throw new Error('unknown skeleton, no legs');
  // In a .bvh the skeleton often rests with the hips at zero: then the floor is where the feet come lowest
  if (Math.abs(floor - lowest(rest)) > height * 0.3) start.y = floor + height;
  start.setX(hips[0].x).setZ(hips[0].z); // begins where she stands
  for (const shift of hips) shift.sub(start).divideScalar(height);
  const furthest = Math.max(...hips.map((shift) => Math.hypot(shift.x, shift.z)));
  if (furthest > FURTHEST) for (const shift of hips) shift.set(shift.x * FURTHEST / furthest, shift.y, shift.z * FURTHEST / furthest);
  return { bones, hips };
}

export interface Found {
  /** The name of the movement in the file. Empty if the file has only one: then the name of the file says what it is */
  name: string;
  make(loop: boolean): Clip;
}

/** Everything that moves in the file */
export async function movements(bytes: Uint8Array, kind: MotionKind): Promise<Found[]> {
  const buffer = new Uint8Array(bytes).buffer;
  let root: Object3D;
  let animations: AnimationClip[];
  if (kind === 'bvh') {
    const { skeleton, clip } = new BVHLoader().parse(new TextDecoder().decode(buffer));
    [root, animations] = [skeleton.bones[0], [clip]];
  } else if (kind === 'fbx') {
    root = new FBXLoader().parse(buffer, '');
    ({ animations } = root);
  } else {
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMAnimationLoaderPlugin(parser));
    const gltf = await loader.parseAsync(buffer, '');
    const [ready] = (gltf.userData.vrmAnimations ?? []) as VRMAnimation[];
    if (ready) return [{ name: '', make: (loop) => toClip(read(ready, countFor(ready.duration)), loop) }];
    [root, animations] = [gltf.scene, gltf.animations];
  }
  const moving = animations.filter((animation) => animation.duration > 0 && animation.tracks.length);
  let body: Body | undefined;
  return moving.map((animation) => ({
    name: moving.length > 1 ? animation.name : '',
    make: (loop) => toClip(readSkeleton(root, body ??= readBody(root), animation), loop),
  }));
}
