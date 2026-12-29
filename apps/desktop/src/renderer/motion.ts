/** Movements: clips in the bones of a VRM and smooth transitions between them. The clips are in motions.json. */
import { Euler, Quaternion, type Object3D, Vector3 } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import type { Clip } from '../settings.ts';

interface Layer { name: string; clip: Clip; time: number; weight: number; fade: number }

const SCALE = 1e-4;
/** Sitting on the edge of a window, only the upper body plays gestures, and the SEAT clip holds these bones */
const SEAT = 'perch';
const LEGS = /^(hips|(left|right)(UpperLeg|LowerLeg|Foot|Toes))$/;
const SEAT_FADE = 0.55;
const a = new Quaternion();
const b = new Quaternion();
const p = new Vector3();
const next = new Vector3();
const euler = new Euler();
const ease = (t: number) => t * t * (3 - 2 * t);

/** A frame of a clip: two neighbouring numbers and the share between them */
function frameAt(clip: Clip, time: number, count: number) {
  const at = time * clip.fps;
  const i = Math.floor(at);
  if (!clip.loop) return [Math.min(i, count - 1), Math.min(i + 1, count - 1), at - i] as const;
  return [i % count, (i + 1) % count, at - i] as const;
}

export class Motion {
  private clips: Record<string, Clip>;
  private layers: Layer[] = [];
  private combined: Layer[] = [];
  private nodes: [string, Object3D, boolean][];
  private nodeMap: Map<string, Object3D>;
  /**
   * Quaternions at rest (frame 0 of stand), so that partial clips such as lookAround do not straighten fingers and
   * shoulders into the T-pose
   */
  private restPose = new Map<string, Quaternion>();
  private hips: Object3D;
  private rest: Vector3;
  private flip: number;
  seated = false;
  private seatWeight = 0;
  private seatTime = 0;

  constructor(vrm: VRM, clips: Record<string, Clip>) {
    this.clips = clips;
    const names = Object.keys(vrm.humanoid.normalizedHumanBones) as VRMHumanBoneName[];
    this.nodes = [];
    this.nodeMap = new Map();
    const standBones = clips.stand?.bones;
    for (const name of names) {
      const node = vrm.humanoid.getNormalizedBoneNode(name);
      if (!node) continue;
      this.nodes.push([name, node, LEGS.test(name)]);
      this.nodeMap.set(name, node);
      const track = standBones?.[name];
      if (track && track.length >= 4) {
        this.restPose.set(name, new Quaternion().fromArray(track, 0).normalize());
      }
    }
    this.hips = vrm.humanoid.getNormalizedBoneNode('hips' as VRMHumanBoneName)!;
    this.rest = new Vector3().fromArray(vrm.humanoid.normalizedRestPose.hips!.position!);
    // In VRM 0.x the bones are turned by 180 degrees
    this.flip = vrm.meta.metaVersion === '0' ? -1 : 1;
  }

  get current() {
    return this.layers.at(-1)?.name;
  }

  isLoop(name: string): boolean {
    return Boolean(this.clips[name]?.loop);
  }

  /** Whether the last clip has ended. A looped clip never ends. */
  get done() {
    const top = this.layers.at(-1);
    return !top || (!top.clip.loop && top.time >= top.clip.hips.length / 3 / top.clip.fps);
  }

  /** How visible the clip is: from 0 to 1 */
  weight(name: string) {
    let left = 1;
    for (let i = this.layers.length - 1; i >= 0; i--) {
      const layer = this.layers[i];
      if (layer.name === name) return left * ease(layer.weight);
      left *= 1 - ease(layer.weight);
    }
    return 0;
  }

  play(name: string, fade = 0.35) {
    if (!this.clips[name] || (name === this.current && !this.done)) return;
    this.layers.push({ name, clip: this.clips[name], time: 0, weight: this.layers.length && fade ? 0 : 1, fade });
  }

  /** Sets the bones by the clips. Gaze and breathing are added after this. */
  update(dt: number) {
    for (const layer of this.layers) {
      layer.time += dt;
      layer.weight = layer.fade ? Math.min(1, layer.weight + dt / layer.fade) : 1;
    }
    const full = this.layers.findLastIndex((l) => l.weight === 1);
    if (full > 0) this.layers.splice(0, full);

    const seat = this.clips[SEAT];
    this.seatTime += dt;
    this.seatWeight = Math.max(0, Math.min(1, this.seatWeight + (this.seated ? dt : -dt) / SEAT_FADE));
    const hasSeat = Boolean(seat && this.seatWeight);
    const legLayers = this.combined;
    legLayers.length = 0;
    for (let i = 0; i < this.layers.length; i++) legLayers.push(this.layers[i]);
    if (hasSeat) {
      legLayers.push({ name: SEAT, clip: seat, time: this.seatTime, weight: this.seatWeight, fade: 1 });
    }

    for (let n = 0; n < this.nodes.length; n++) {
      const [name, node, isLeg] = this.nodes[n];
      node.quaternion.identity();
      const active = isLeg ? legLayers : this.layers;
      for (let k = 0; k < active.length; k++) {
        const { clip, time, weight } = active[k];
        const track = clip.bones[name];
        if (track) {
          const [i, j, t] = frameAt(clip, time, track.length / 4);
          a.fromArray(track, i * 4).normalize().slerp(b.fromArray(track, j * 4).normalize(), t);
        } else {
          const fallback = this.restPose.get(name);
          if (fallback) a.copy(fallback);
          else a.identity();
        }
        a.x *= this.flip;
        a.z *= this.flip;
        node.quaternion.slerp(a, ease(weight));
      }
    }
    this.hips.position.copy(this.rest);
    for (let k = 0; k < legLayers.length; k++) {
      const { clip, time, weight } = legLayers[k];
      const [i, j, t] = frameAt(clip, time, clip.hips.length / 3);
      p.fromArray(clip.hips, i * 3).lerp(next.fromArray(clip.hips, j * 3), t).multiplyScalar(SCALE * this.rest.y);
      p.x *= this.flip;
      p.z *= this.flip;
      this.hips.position.lerp(p.add(this.rest), ease(weight));
    }
  }
  /** Turns a bone on top of the clip. Call after update. */
  add(bone: VRMHumanBoneName, x: number, y: number, z: number) {
    this.nodeMap.get(bone)?.quaternion.multiply(a.setFromEuler(euler.set(x * this.flip, y, z * this.flip)));
  }

  /** Smoothly mixes a target rotation of a bone (a share of 0..1) over the current clip. twist: around the arm itself */
  blend(bone: `${VRMHumanBoneName}`, x: number, y: number, z: number, weight: number, twist = 0) {
    if (weight <= 0) return;
    const node = this.nodeMap.get(bone);
    if (!node) return;
    a.setFromEuler(euler.set(x * this.flip, y, z * this.flip));
    if (twist) a.multiply(b.setFromEuler(euler.set(twist * this.flip, 0, 0)));
    node.quaternion.slerp(a, Math.min(1, weight));
  }
}
