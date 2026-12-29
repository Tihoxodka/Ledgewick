/** The 3D character: loading a VRM, gaze, face, hits of the cursor. Movements of the body are in motion.ts. */
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { type VRM, VRMHumanBoneName as Bone, VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { t } from '../i18n/index.ts';
import { withStandIns } from '../motion-roles.ts';
import { type Clip, evalCondition, type State, type Wear } from '../settings.ts';
import type { Act } from './gestures.ts';
import { Motion } from './motion.ts';
import { type WorkMode, workPose } from './work-pose.ts';

type Face = Record<string, number>;

/** The server's marks: a face for any VRM and a better one if the model has such an expression of its own */
const EMOTIONS: Record<string, { face: Face; own?: [name: string, weight: number] }> = {
  neutral: { face: {} },
  joy: { face: { happy: 0.9 } },
  smirk: { face: { happy: 0.3, relaxed: 0.6 }, own: ['smirk', 1] },
  sadness: { face: { sad: 0.9 } },
  anger: { face: { angry: 0.9 } },
  disgust: { face: { angry: 0.5, sad: 0.4 }, own: ['cold', 1] },
  fear: { face: { surprised: 0.5, sad: 0.5 }, own: ['nervous', 0.9] },
  surprise: { face: { surprised: 0.5 }, own: ['startled', 1] },
  // Faces of gestures, the server does not send them
  think: { face: {}, own: ['confused', 1] },
  notice: { face: { surprised: 0.3 }, own: ['notice', 1] },
  laugh: { face: { happy: 1 }, own: ['laugh', 1] },
  shy: { face: { happy: 0.5 }, own: ['shy', 1] },
  sorry: { face: { sad: 0.5 } },
  bored: { face: { relaxed: 0.5 }, own: ['bored', 0.6] },
  relaxed: { face: { relaxed: 0.85 } },
  warm: { face: { happy: 0.65, relaxed: 0.35 } },
  sleepy: { face: { relaxed: 0.7, blink: 0.35 }, own: ['bored', 0.8] },
  proud: { face: { happy: 0.55 }, own: ['smirk', 0.75] },
};
/** Fast expressions. The rest, that is emotions, change smoothly */
const SPEED: Record<string, number> = { blink: 35, aa: 25, ih: 25, ou: 25 };

/** A jump, a landing and sudden reactions are fast, other transitions are smooth */
const FADE: Record<string, number> = {
  jump: 0.15, fall: 0.2, land: 0.15, held: 0.2,
  surprise: 0.2,
};
/** Walks almost in profile, happy */
const PROFILE = 1.4;

/** The share of the window above the head, left for subtitles */
const HEADROOM = 0.2;
/** From one wrist to the other in the T-pose, metres: the notepad, the folder and the pen were made for such a model */
const ARMS = 1.19;
/** How often to check transparency under the cursor (gl.readPixels makes the GPU finish its work at once) */
const HIT_CHECK_MS = 80;
/** With a still cursor and a calm pose do not disturb the GPU more than about 1.6 times a second */
const HIT_CHECK_IDLE_MS = 600;

const clamp = THREE.MathUtils.clamp;

/**
 * The node's name from the file: in o.name three.js removes spaces and colons. Parts of a mesh with two materials have
 * none, they hide together with the node
 */
const nameInFile = (o: THREE.Object3D) => String(o.userData.name ?? '');

interface WardrobeMeta {
  items: Wear;
  /** A short numeric id from the file -> the full name of the item */
  ids: Record<string, string>;
}

/** Parses a node wear|... in the new (wear|id|name|worn[|vis]) and the old (wear|name|worn) format */
function parseWearNode(raw: string): { id: string; name: string; worn: boolean; vis?: string } | null {
  const parts = raw.split('|');
  if (parts[0] !== 'wear') return null;
  if (parts.length >= 4 && /^\d+$/.test(parts[1])) {
    return { id: parts[1], name: parts[2], worn: parts[3] === '1', vis: parts[4] || undefined };
  }
  if (parts.length >= 3) {
    return { id: parts[1], name: parts[1], worn: parts[2] === '1' };
  }
  return null;
}

/**
 * Meshes "wear|..." / "part|..." and shapes "on|..." / "off|..." / "when|...": a wardrobe built into the model file.
 * Ordinary VRM files have none
 */
function readWardrobe(scene: THREE.Object3D): WardrobeMeta {
  const entries = new Map<string, { order: number; worn: boolean }>();
  const ids: Record<string, string> = {};
  const set = (id: string, name: string, worn: boolean, overwrite: boolean) => {
    ids[id] = name;
    const order = /^\d+$/.test(id) ? Number(id) : Number.MAX_SAFE_INTEGER;
    if (overwrite || !entries.has(name)) entries.set(name, { order, worn });
  };
  scene.traverse((o) => {
    const parsed = parseWearNode(nameInFile(o));
    if (parsed) set(parsed.id, parsed.name, parsed.worn, true);
  });
  scene.traverse((o) => {
    for (const key of Object.keys((o as THREE.Mesh).morphTargetDictionary ?? {})) {
      const parts = key.split('|');
      if (parts[0] !== 'on' && parts[0] !== 'off') continue;
      if (parts.length >= 3 && /^\d+$/.test(parts[1])) {
        set(parts[1], parts[2], parts[0] === 'off', false);
      } else if (parts.length === 2 && !/^\d+$/.test(parts[1]) && parts[0] === 'on') {
        set(parts[1], parts[1], false, false);
      }
    }
  });
  const sorted = [...entries.entries()].sort(([a, ea], [b, eb]) =>
    ea.order - eb.order || a.localeCompare(b, t('locale')),
  );
  return {
    items: Object.fromEntries(sorted.map(([name, { worn }]) => [name, worn])),
    ids,
  };
}

interface ModelStyleItem {
  name: string;
  worn: boolean;
  material: string | string[];
  image?: string;
  imageOn?: string;
  imageOff?: string;
  color?: string;
}

/** `extras.millinaStyles` of a prepared model: the name in the files that exist, it stays whatever the app is called */
interface ModelStyles {
  images: Record<string, { byteOffset: number; byteLength: number; mimeType: string }>;
  items: ModelStyleItem[];
}

/** Returns the BIN chunk of a GLB to read the built-in textures of styles */
function glbBinChunk(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength < 28) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) return null;
  const jsonLen = view.getUint32(12, true);
  const binOff = 20 + jsonLen;
  if (binOff + 8 > bytes.byteLength) return null;
  const binLen = view.getUint32(binOff, true);
  if (binOff + 8 + binLen > bytes.byteLength) return null;
  return new Uint8Array(bytes.subarray(binOff + 8, binOff + 8 + binLen));
}

export class Character {
  state: State = 'offline';
  mouth = { aa: 0, ih: 0, ou: 0 };
  /** What can be put on and taken off in this model, and whether it is worn at first */
  wardrobe: Wear = {};
  /** Called when the cursor hits the character or leaves it */
  onHit: (hit: boolean) => void = () => {};

  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(20, 1, 0.1, 50);
  private keyLight: THREE.DirectionalLight;
  private rimLight: THREE.DirectionalLight;
  private ambientLight: THREE.AmbientLight;
  private pbrEnv?: THREE.Texture;
  private isPbr = false;
  private gaze = new THREE.Object3D();
  private vrm?: VRM;
  private unrestricted = false;
  private notepad?: THREE.Group;
  private pen?: THREE.Group;
  private docSheet?: THREE.Group;
  private workMode: WorkMode = 'none';
  private activeWorkMode: Exclude<WorkMode, 'none'> = 'write';
  private workWeight = 0;
  private wardrobeIds: Record<string, string> = {};
  private styleMeta?: ModelStyles;
  private styleBin?: Uint8Array;
  private styleMats = new Map<string, THREE.MeshStandardMaterial[]>();
  private styleTextures = new Map<string, Promise<THREE.Texture>>();
  private styleTextureRefs: THREE.Texture[] = [];
  private styleGen = 0;
  private motion?: Motion;
  private clips: Promise<Record<string, Clip>> = fetch('./motions.json').then((r) => r.json());
  /** Movements of the person, instead of those of the app. The next loaded model takes them. */
  ownClips: Record<string, Clip> = {};
  /** Movements of the app that have none of their own and borrow another one */
  missing: string[] = [];
  private cursor = { x: 0, y: 0, movedAt: 0 };
  private hit = false;
  private insideWindow = false;
  private lastHitCheck = -Infinity;
  private lastHitCursor = { x: NaN, y: NaN };
  private lastHitClip = '';
  private readonly hitPixel = new Uint8Array(4);
  private readonly zAxis = new THREE.Vector3(0, 0, 1);
  private readonly headPos = new THREE.Vector3();
  private readonly screenPos = new THREE.Vector3();
  private readonly gazeTarget = new THREE.Vector3();
  private emotion = 'neutral';
  private act: Act = { clip: 'stand' };
  /** Sizes when standing: the height differs when sitting, and the frame must stay the same */
  private standing?: { bottom: number; height: number; toes: number; skull: number };
  private weights: Record<string, number> = {};
  private time = 0;
  private lastFrame = performance.now();
  private nextBlink = 2;
  private glance = { x: 0, y: 0, until: 0 };
  private head = { pitch: 0, yaw: 0, roll: 0 };
  private facing = 0;
  private yaw = 0;
  /** Which way the model faced right after loading: VRM 0.x is turned around */
  private front = 0;
  /** The walking speed, m/s, at which the standing foot stays in place */
  private pace = 0;
  private swing = { angle: 0, speed: 0 };
  /** How many screen points the feet moved in the last frame */
  step = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    this.keyLight = new THREE.DirectionalLight(0xffffff, Math.PI * 0.8);
    this.keyLight.position.set(0.6, 1.2, 1.5);
    this.rimLight = new THREE.DirectionalLight(0xdce8ff, Math.PI * 0.12);
    this.rimLight.position.set(-0.9, 1.4, -1.2);
    this.ambientLight = new THREE.AmbientLight(0xffffff, 0.6);
    this.scene.add(this.keyLight, this.rimLight, this.ambientLight, this.gaze);
    this.resize();
    addEventListener('resize', () => this.resize());
  }

  private applyLighting() {
    const dark = this.unrestricted;
    if (this.isPbr) {
      if (!this.pbrEnv) {
        const pmrem = new THREE.PMREMGenerator(this.renderer);
        this.pbrEnv = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
        pmrem.dispose();
      }
      this.scene.environment = this.pbrEnv;
      this.scene.environmentIntensity = dark ? 0.65 : 0.82;
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = dark ? 1.05 : 1.12;
      this.keyLight.color.setHex(dark ? 0xf2f4ff : 0xfffaf4);
      this.keyLight.intensity = dark ? 1.9 : 2.1;
      this.rimLight.color.setHex(dark ? 0xc8dcff : 0xe4eeff);
      this.rimLight.intensity = dark ? 1.35 : 0.65;
      this.ambientLight.intensity = dark ? 0.25 : 0.35;
      return;
    }
    this.scene.environment = null;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.toneMappingExposure = 1;
    this.keyLight.color.setHex(dark ? 0xf2f5ff : 0xffffff);
    this.keyLight.intensity = Math.PI * 0.8;
    this.rimLight.color.setHex(0xdce8ff);
    this.rimLight.intensity = Math.PI * (dark ? 0.45 : 0.12);
    this.ambientLight.intensity = 0.6;
  }

  /** Switches the more contrasting light and the calm base face of the dark look */
  setUnrestricted(on: boolean) {
    this.unrestricted = on;
    this.applyLighting();
  }

  async load(bytes: Uint8Array) {
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    const gltf = await loader.parseAsync(new Uint8Array(bytes).buffer, '');
    const vrm = gltf.userData.vrm as VRM | undefined;
    if (!vrm) throw new Error(t('error.no-character-in-file'));

    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    // @pixiv/three-vrm combineSkeletons writes merged bone indices back into existing skinIndex buffers
    // without widening Uint8Array, which overflows modulo 256 when a model has >255 bones (e.g. earrings/bangs).
    gltf.scene.traverse((o) => {
      const mesh = o as THREE.SkinnedMesh;
      if (!mesh.isSkinnedMesh) return;
      // Models of other programs may keep all the numbers of a vertex together, and combineSkeletons does not know that
      for (const name of ['skinIndex', 'skinWeight']) {
        const mixed = mesh.geometry.getAttribute(name) as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
        if (mixed && 'isInterleavedBufferAttribute' in mixed) mesh.geometry.setAttribute(name, mixed.clone());
      }
      const attr = mesh.geometry.getAttribute('skinIndex');
      if (attr && attr.array instanceof Uint8Array) {
        mesh.geometry.setAttribute('skinIndex', new THREE.BufferAttribute(new Uint16Array(attr.array), attr.itemSize, false));
      }
    });
    VRMUtils.combineSkeletons(gltf.scene);
    VRMUtils.rotateVRM0(vrm);
    let hasPbr = false;
    const styleMats = new Map<string, THREE.MeshStandardMaterial[]>();
    vrm.scene.traverse((o) => {
      o.frustumCulled = false;
      const mats = (o as THREE.Mesh).material;
      if (!mats) return;
      for (const m of Array.isArray(mats) ? mats : [mats]) {
        if ((m as THREE.MeshStandardMaterial).isMeshStandardMaterial && !('isMToonMaterial' in m)) {
          hasPbr = true;
          const std = m as THREE.MeshStandardMaterial;
          // Half-transparent layers (lenses, cornea, lashes) must not cover the depth
          if (std.transparent) std.depthWrite = false;
          // Smooth edges of hair strands with alphaTest (MSAA alpha-to-coverage)
          if (std.alphaTest > 0) std.alphaToCoverage = true;
          if (std.name) {
            const list = styleMats.get(std.name) ?? [];
            if (!list.includes(std)) list.push(std);
            styleMats.set(std.name, list);
          }
        }
      }
    });
    this.isPbr = hasPbr;
    this.applyLighting();
    if (vrm.lookAt) vrm.lookAt.target = this.gaze;

    const { clips, missing } = withStandIns({ ...await this.clips, ...this.ownClips });
    this.missing = missing;
    const motion = new Motion(vrm, clips);
    if (this.vrm) {
      this.scene.remove(this.vrm.scene);
      VRMUtils.deepDispose(this.vrm.scene);
    }
    for (const tex of this.styleTextureRefs) tex.dispose();
    this.styleTextureRefs = [];
    this.styleTextures.clear();
    this.styleMats = styleMats;
    const rawStyles = (gltf.parser?.json?.extras as { millinaStyles?: ModelStyles } | undefined)?.millinaStyles;
    this.styleMeta = rawStyles;
    this.styleBin = rawStyles ? (glbBinChunk(bytes) ?? undefined) : undefined;
    this.styleGen++;

    this.vrm = vrm;
    this.motion = motion;
    this.weights = {};
    const meta = readWardrobe(vrm.scene);
    const items: Wear = { ...meta.items };
    if (rawStyles) {
      for (const item of rawStyles.items) items[item.name] = item.worn;
    }
    this.wardrobe = items;
    this.wardrobeIds = meta.ids;
    this.dress({}); // the height is measured in the usual look, so that the size does not depend on accessories
    this.front = vrm.scene.rotation.y;
    this.scene.add(vrm.scene);
    this.pace = this.measurePace();
    motion.play('stand', 0);
    this.pose(0);
    vrm.update(0);
    vrm.springBoneManager?.reset();
    const box = new THREE.Box3();
    // Without this a skin inside a scaled node, usual outside VRM, would be measured in the units of that node
    vrm.scene.traverse((o) => {
      const skin = o as THREE.SkinnedMesh;
      if (!skin.isSkinnedMesh) return;
      skin.updateWorldMatrix(true, false);
      skin.bindMatrixInverse.copy(skin.matrixWorld).invert();
    });
    vrm.scene.traverseVisible((o) => { if ((o as THREE.Mesh).isMesh) box.expandByObject(o, true); });
    const { min, max } = box;
    this.standing = { bottom: min.y, height: max.y - min.y, toes: this.toes(), skull: max.y - vrm.humanoid.getRawBoneNode(Bone.Head)!.getWorldPosition(new THREE.Vector3()).y };
    this.buildWorkProps(vrm);
    this.frame();
    motion.play(this.act.clip);
  }

  /** Decodes a built-in texture of a style from the BIN chunk of the GLB (cached until the model changes) */
  private loadStyleTexture(key: string): Promise<THREE.Texture> | null {
    const cached = this.styleTextures.get(key);
    if (cached) return cached;
    const info = this.styleMeta?.images[key];
    if (!info || !this.styleBin) return null;
    const slice = this.styleBin.slice(info.byteOffset, info.byteOffset + info.byteLength);
    const blob = new Blob([slice], { type: info.mimeType || 'image/jpeg' });
    const promise = createImageBitmap(blob).then((bitmap) => {
      const tex = new THREE.Texture(bitmap);
      tex.flipY = false;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      this.styleTextureRefs.push(tex);
      return tex;
    });
    this.styleTextures.set(key, promise);
    return promise;
  }

  /** Props drawn by code for work with programs: a notepad with a pen and a folder with a document */
  private buildWorkProps(vrm: VRM) {
    // The poses are the same turns for everybody, so the pen meets the page only if the things are as big as her arms allow
    vrm.humanoid.resetNormalizedPose();
    vrm.humanoid.update();
    vrm.scene.updateMatrixWorld(true);
    const at = (bone: Bone) => vrm.humanoid.getRawBoneNode(bone)?.getWorldPosition(new THREE.Vector3());
    const [left, right] = [at(Bone.LeftHand), at(Bone.RightHand)];
    const size = left && right ? left.distanceTo(right) / ARMS : 1;
    const hand = (bone: Bone) => {
      const raw = vrm.humanoid.getRawBoneNode(bone);
      const straight = vrm.humanoid.getNormalizedBoneNode(bone);
      if (!raw || !straight) return raw;
      // The hands of every model have axes and a size of their own; in VRM 0.x even the straight ones look backwards
      const grip = new THREE.Group();
      grip.quaternion.copy(raw.getWorldQuaternion(new THREE.Quaternion()).invert()).multiply(straight.getWorldQuaternion(new THREE.Quaternion()));
      if (vrm.meta.metaVersion === '0') grip.rotateY(Math.PI);
      grip.scale.setScalar(size / raw.getWorldScale(new THREE.Vector3()).x);
      raw.add(grip);
      return grip;
    };
    const leftHand = hand(Bone.LeftHand);
    const rightHand = hand(Bone.RightHand);

    if (leftHand) {
      // The notepad in the left hand (dark red cover, lined sheet, golden spiral)
      const pad = new THREE.Group();
      pad.visible = false;
      const coverMat = new THREE.MeshStandardMaterial({ color: 0x5c2230, roughness: 0.7, metalness: 0.08 });
      const paperMat = new THREE.MeshStandardMaterial({ color: 0xfbf6ec, roughness: 0.85, metalness: 0.02 });
      const lineMat = new THREE.MeshStandardMaterial({ color: 0x9aa4b2, roughness: 0.9 });
      const ringMat = new THREE.MeshStandardMaterial({ color: 0xd9b36c, roughness: 0.3, metalness: 0.75 });

      const cover = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.01, 0.19), coverMat);
      pad.add(cover);
      const sheet = new THREE.Mesh(new THREE.BoxGeometry(0.128, 0.005, 0.176), paperMat);
      sheet.position.set(0, 0.007, 0);
      pad.add(sheet);
      for (let i = -3; i <= 3; i++) {
        const rule = new THREE.Mesh(new THREE.BoxGeometry(0.102, 0.001, 0.0025), lineMat);
        rule.position.set(0, 0.0102, i * 0.021);
        pad.add(rule);
      }
      for (let i = -3; i <= 3; i++) {
        const ring = new THREE.Mesh(new THREE.TorusGeometry(0.007, 0.0018, 6, 12), ringMat);
        ring.position.set(i * 0.018, 0.006, -0.094);
        ring.rotation.y = Math.PI / 2;
        pad.add(ring);
      }
      // Its lower edge in the hand, the lines towards her
      pad.position.set(0.086, -0.027, 0.073);
      pad.rotation.set(-2.96, -0.6, 0.59);
      leftHand.add(pad);
      this.notepad = pad;

      // The folder with a document in the left hand (for reading files, letters, the calendar)
      const doc = new THREE.Group();
      doc.visible = false;
      const folderMat = new THREE.MeshStandardMaterial({ color: 0x2e3b4e, roughness: 0.72, metalness: 0.05 });
      const folder = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.008, 0.23), folderMat);
      doc.add(folder);
      const page = new THREE.Mesh(new THREE.BoxGeometry(0.152, 0.004, 0.212), paperMat);
      page.position.set(0, 0.006, 0);
      doc.add(page);
      for (let i = -4; i <= 3; i++) {
        const w = i === -4 ? 0.08 : (i % 2 === 0 ? 0.12 : 0.105);
        const rule = new THREE.Mesh(new THREE.BoxGeometry(w, 0.001, 0.003), lineMat);
        rule.position.set((w - 0.12) * 0.5, 0.0086, i * 0.021);
        doc.add(rule);
      }
      doc.position.set(0.091, -0.062, -0.02);
      doc.rotation.set(-2.75, -0.77, 0.85);
      leftHand.add(doc);
      this.docSheet = doc;
    }

    if (rightHand) {
      // The pen in the right hand
      const pen = new THREE.Group();
      pen.visible = false;
      const barrelMat = new THREE.MeshStandardMaterial({ color: 0x1e222b, roughness: 0.35, metalness: 0.35 });
      const goldMat = new THREE.MeshStandardMaterial({ color: 0xe2be74, roughness: 0.25, metalness: 0.85 });
      const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.0055, 0.0055, 0.125, 10), barrelMat);
      pen.add(barrel);
      const band = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.012, 10), goldMat);
      band.position.y = 0.015;
      pen.add(band);
      const tip = new THREE.Mesh(new THREE.ConeGeometry(0.0055, 0.024, 10), goldMat);
      tip.position.y = -0.074;
      tip.rotation.x = Math.PI;
      pen.add(tip);
      pen.position.set(-0.084, -0.022, 0.036);
      pen.rotation.set(0.125, -0.03, -0.469);
      rightHand.add(pen);
      this.pen = pen;
    }
  }

  /** Switches the animation of work with programs (notepad, pen, document) */
  setWorkMode(mode: WorkMode) {
    this.workMode = mode;
    if (mode !== 'none') this.activeWorkMode = mode;
  }

  /** Puts on what was chosen, leaves the rest as in the model */
  dress(wear: Wear) {
    const worn = (ref: string) => {
      const name = this.wardrobeIds[ref] ?? ref;
      return wear[name] ?? this.wardrobe[name] ?? false;
    };
    this.vrm?.scene.traverse((o) => {
      const raw = nameInFile(o);
      const parsed = parseWearNode(raw);
      if (parsed) {
        o.visible = parsed.vis ? evalCondition(parsed.vis, worn) : worn(parsed.name);
      } else if (raw.startsWith('part|')) {
        o.visible = evalCondition(raw.slice(5), worn);
      }
      const { morphTargetDictionary: keys = {}, morphTargetInfluences: weights = [] } = o as THREE.Mesh;
      for (const [key, i] of Object.entries(keys)) {
        const [kind, ref] = key.split('|');
        if (!ref) continue;
        if (kind === 'on') weights[i] = Number(worn(ref));
        else if (kind === 'off') weights[i] = Number(!worn(ref));
        else if (kind === 'when') weights[i] = Number(evalCondition(ref, worn));
      }
    });
    if (this.styleMeta) {
      const gen = ++this.styleGen;
      const wantedTex = new Map<string, string>();
      const wantedColor = new Map<string, string>();
      for (const item of this.styleMeta.items) {
        const active = worn(item.name);
        const matNames = Array.isArray(item.material) ? item.material : [item.material];
        for (const matName of matNames) {
          if (item.image && active) wantedTex.set(matName, item.image);
          else if (item.imageOn && item.imageOff) wantedTex.set(matName, active ? item.imageOn : item.imageOff);
          if (item.color && active) wantedColor.set(matName, item.color);
        }
      }
      for (const [matName, hex] of wantedColor) {
        for (const m of this.styleMats.get(matName) ?? []) {
          m.color.set(hex);
          m.needsUpdate = true;
        }
      }
      for (const [matName, imgKey] of wantedTex) {
        const mats = this.styleMats.get(matName);
        if (!mats?.length) continue;
        const p = this.loadStyleTexture(imgKey);
        if (!p) continue;
        void p.then((tex) => {
          if (this.styleGen !== gen) return;
          for (const m of mats) {
            if (m.map !== tex) {
              m.map = tex;
              m.needsUpdate = true;
            }
          }
        });
      }
    }
  }

  setEmotion(name = 'neutral') {
    if (name in EMOTIONS) this.emotion = name;
  }

  perform(act: Act) {
    this.act = act;
    this.motion?.play(act.clip, FADE[act.clip]);
  }

  /** -1 left, 1 right, 0 towards the user */
  turn(facing: number) {
    this.facing = facing;
  }

  /** Sits on an edge: the legs hang, whatever the upper body does */
  sit(on: boolean) {
    if (this.motion) this.motion.seated = on;
  }

  /** Is being carried: the legs lag behind the hand. dx: the shift in screen points. */
  carry(dx: number) {
    this.swing.speed -= clamp(dx, -40, 40) * 0.012;
  }

  /** The distance from the top of the window to the place it sits on, in points */
  get seatLine() {
    if (!this.vrm || !this.standing) return innerHeight * 0.55;
    const thigh = this.vrm.humanoid.normalizedRestPose.leftUpperLeg?.position?.[1] ?? 0;
    const hips = this.vrm.humanoid.normalizedRestPose.hips!.position![1];
    const p = new THREE.Vector3(0, hips + thigh - this.standing.height * 0.04, 0).project(this.camera);
    return ((1 - p.y) / 2) * innerHeight;
  }

  /** Whether the movement has ended */
  get done() {
    return this.motion?.done ?? true;
  }

  /** Whether a clip in motions.json is looped (such clips need a time limit when started from the menu) */
  isLoopClip(clip: string): boolean {
    return this.motion?.isLoop(clip) ?? false;
  }

  get asleep() {
    return this.act.clip === 'doze';
  }

  /** The body turns by 360 degrees in these clips: do not twist the head towards the camera */
  private get spinning() {
    const c = this.act.clip;
    return c === 'spin' || c === 'showOff';
  }

  moveCursor(x: number, y: number) {
    this.cursor = { x, y, movedAt: this.time };
  }

  render(now = performance.now(), frameDt?: number) {
    const dt = frameDt ?? Math.min(0.1, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    this.time += dt;
    if (!this.vrm) return;
    this.look(dt);
    this.pose(dt);
    this.place(dt);
    this.face(dt);
    this.vrm.update(dt);
    this.renderer.render(this.scene, this.camera);
    this.checkHit(now);
  }

  /** Her face from the front on a transparent ground, a data: address. Nothing while she sleeps, blinks or is turned away */
  portrait(size = 288): string | undefined {
    if (!this.vrm || !this.standing || this.asleep || this.spinning || Math.abs(this.yaw) > 0.1 || (this.weights.blink ?? 0) > 0.1) return undefined;
    const { skull } = this.standing;
    const camera = new THREE.PerspectiveCamera(20, 1, 0.05, 50);
    // In front of the face, wherever the head is turned after the cursor
    const head = this.vrm.humanoid.getNormalizedBoneNode(Bone.Head)!.getWorldQuaternion(new THREE.Quaternion());
    const ahead = new THREE.Vector3(Math.sin(-this.front), 0, Math.cos(-this.front)).applyQuaternion(head);
    const middle = this.vrm.humanoid.getRawBoneNode(Bone.Head)!.getWorldPosition(new THREE.Vector3());
    middle.addScaledVector(new THREE.Vector3(0, 1, 0).applyQuaternion(head), skull * 0.28); // skull goes up to the top of the hair
    camera.position.copy(middle).addScaledVector(ahead, (skull * 0.85) / Math.tan(THREE.MathUtils.degToRad(10)));
    camera.lookAt(middle);
    this.eyesOn(camera.position);
    // On the usual canvas, read before the browser shows it: a picture beside the canvas would lose the tones of the light
    const side = Math.min(innerWidth, innerHeight);
    this.renderer.setViewport(0, 0, side, side);
    this.renderer.render(this.scene, camera);
    const from = this.renderer.domElement;
    const pixels = side * this.renderer.getPixelRatio();
    const picture = document.createElement('canvas');
    picture.width = picture.height = size;
    const paint = picture.getContext('2d')!;
    paint.imageSmoothingQuality = 'high';
    paint.drawImage(from, 0, from.height - pixels, pixels, pixels, 0, 0, size, size);
    this.eyesOn(this.gaze.position);
    this.renderer.setViewport(0, 0, innerWidth, innerHeight);
    this.renderer.render(this.scene, this.camera);
    return picture.toDataURL('image/png');
  }

  /** Turns only the eyes, at once; the next frame turns them back to the gaze */
  private eyesOn(point: THREE.Vector3) {
    const { lookAt, expressionManager } = this.vrm!;
    if (!lookAt) return;
    lookAt.target = null;
    lookAt.lookAt(point);
    lookAt.update(0);
    lookAt.target = this.gaze;
    expressionManager?.update(); // the eyes of some models are moved by expressions
  }

  /** Standing upright and looking into the camera: her face, her head from the side, the whole of her. JPEG in base64 */
  shots(): string[] | null {
    if (!this.vrm || !this.motion || !this.standing) return null;
    const { act, workMode, head, mouth, facing, cursor, weights } = this;
    // Still from standing, whatever she is doing now. All in one go, the screen does not show it
    this.motion.play('stand', 0);
    Object.assign(this, { act: { clip: 'stand' }, workMode: 'none', workWeight: 0, facing: 0, yaw: 0, head: { pitch: 0, yaw: 0, roll: 0 }, mouth: { aa: 0, ih: 0, ou: 0 }, weights: {} });
    for (const name in weights) this.vrm.expressionManager?.setValue(name, 0);
    for (let i = 0; i < 90; i++) { // the hair comes to rest
      this.pose(1 / 30);
      this.place(1 / 30);
      this.vrm.update(1 / 30);
    }
    const { bottom, height } = this.standing;
    const from = this.renderer.domElement;
    const ratio = this.renderer.getPixelRatio();
    this.scene.background = new THREE.Color(0xb9b4ae);
    const eyes = this.vrm.humanoid.getRawBoneNode(Bone.Head)!.getWorldPosition(new THREE.Vector3()).y + height * 0.035;
    const shots = [
      { angle: 0, y: eyes, distance: height * 0.62, aspect: 896 / 1152 },
      { angle: -0.42, y: eyes, distance: height * 0.62, aspect: 896 / 1152 },
      { angle: -0.2, y: bottom + height * 0.5, distance: height * 2.65, aspect: 768 / 1024 },
    ].map(({ angle, y, distance, aspect }) => {
      const camera = new THREE.PerspectiveCamera(24, aspect, 0.05, 50);
      camera.position.set(Math.sin(angle) * distance, y, Math.cos(angle) * distance);
      camera.lookAt(0, y, 0);
      this.gaze.position.copy(camera.position);
      this.gaze.updateWorldMatrix(true, false);
      this.vrm!.update(0);
      const tall = Math.min(innerHeight, innerWidth / aspect);
      this.renderer.setViewport(0, 0, tall * aspect, tall);
      this.renderer.render(this.scene, camera);
      const picture = document.createElement('canvas');
      Object.assign(picture, { width: 1152 * aspect, height: 1152 });
      const paint = picture.getContext('2d')!;
      paint.imageSmoothingQuality = 'high';
      paint.drawImage(from, 0, from.height - tall * ratio, tall * aspect * ratio, tall * ratio, 0, 0, picture.width, picture.height);
      return picture.toDataURL('image/jpeg', 0.92).split(',')[1];
    });
    this.scene.background = null;
    this.renderer.setViewport(0, 0, innerWidth, innerHeight);
    Object.assign(this, { act, workMode, head, mouth, facing, cursor, weights });
    this.motion.play(act.clip, 0);
    this.render(performance.now(), 0);
    return shots;
  }

  private resize() {
    // Twice as dense as the screen even on an ordinary monitor: otherwise outlines shimmer
    this.renderer.setPixelRatio(Math.max(2, devicePixelRatio));
    this.renderer.setSize(innerWidth, innerHeight, false);
    this.camera.aspect = innerWidth / innerHeight;
    this.frame();
  }

  /** Places the camera so that the character stands on the bottom edge of the window. */
  private frame() {
    if (this.standing) {
      const { bottom, height, toes } = this.standing;
      const visible = height / (1 - HEADROOM);
      const distance = visible / 2 / Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
      // The toes are nearer to the camera than the hips and end up lower in perspective: count from them
      this.camera.position.set(0, bottom + visible / 2 - visible * 0.015, distance + toes);
    }
    this.camera.updateProjectionMatrix();
  }

  private toes() {
    const z = [Bone.LeftToes, Bone.RightToes, Bone.LeftFoot, Bone.RightFoot].map((b) => this.vrm!.humanoid.getRawBoneNode(b)?.getWorldPosition(new THREE.Vector3()).z ?? 0);
    return Math.max(0, ...z) + 0.08;
  }

  /** The speed of the standing foot in the walking clip: a median over frames, the feet change abruptly */
  private measurePace() {
    const motion = this.motion!;
    const toes = [[Bone.LeftToes, Bone.LeftFoot], [Bone.RightToes, Bone.RightFoot]]
      .map((names) => names.map((b) => this.vrm!.humanoid.getNormalizedBoneNode(b)).find(Boolean)!);
    const where = () => {
      this.vrm!.humanoid.normalizedHumanBonesRoot.updateWorldMatrix(true, true);
      return toes.map((t) => t.getWorldPosition(new THREE.Vector3()));
    };
    motion.play('walk', 0);
    motion.update(0);
    const dt = 1 / 60;
    const speeds: number[] = [];
    for (let before = where(), i = 0; i < 90; i++) {
      motion.update(dt);
      const now = where();
      const foot = now[0].y < now[1].y ? 0 : 1;
      speeds.push((before[foot].z - now[foot].z) / dt);
      before = now;
    }
    return Math.abs(speeds.sort((a, b) => a - b)[45]);
  }

  /** The turn of the whole body, the swing in the hand and the way walked */
  private place(dt: number) {
    const { scene } = this.vrm!;
    this.yaw += (this.facing * PROFILE - this.yaw) * (1 - Math.exp(-dt * 5));
    const { swing } = this;
    swing.speed += (-swing.angle * 60 - swing.speed * 5) * dt;
    swing.angle = clamp(swing.angle + swing.speed * dt, -0.3, 0.3);
    scene.rotation.set(0, this.front + this.yaw, 0);
    scene.rotateOnWorldAxis(this.zAxis, swing.angle);
    // Held by the top: the head stays in place, the legs swing
    scene.position.x = Math.sin(swing.angle) * (this.standing?.height ?? 0);
    const points = innerHeight / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * this.camera.position.z);
    const speed = this.pace * this.motion!.weight('walk');
    this.step = speed * Math.abs(Math.sin(this.yaw)) * points * dt;
  }

  private look(dt: number) {
    const head = this.vrm!.humanoid.getRawBoneNode(Bone.Head)!.getWorldPosition(this.headPos);
    const onScreen = this.screenPos.copy(head).project(this.camera);
    const dx = this.cursor.x - ((onScreen.x + 1) / 2) * innerWidth;
    const dy = this.cursor.y - ((1 - onScreen.y) / 2) * innerHeight;

    // The cursor has been still for long: looks at the user and sometimes around
    const bored = this.time - this.cursor.movedAt > 6;
    if (this.time > this.glance.until) {
      const away = bored && Math.random() < 0.35;
      this.glance = {
        x: away ? (Math.random() - 0.5) * 1.6 : 0,
        y: away ? (Math.random() - 0.6) * 0.5 : 0,
        until: this.time + 1 + Math.random() * 3,
      };
    }
    const target = bored
      ? { x: this.glance.x, y: this.glance.y }
      : { x: clamp(dx / 600, -1.2, 1.2), y: clamp(-dy / 600, -0.7, 0.7) };
    if (this.state === 'thinking') Object.assign(target, { x: 0.35, y: 0.35 });
    if (this.workWeight > 0.25) {
      const scan = this.activeWorkMode === 'read' ? Math.sin(this.time * 2.1) * 0.28 : Math.sin(this.time * 3.4) * 0.12;
      Object.assign(target, { x: scan, y: this.activeWorkMode === 'ui' ? 0.05 : -0.42 });
    }
    if (this.facing) Object.assign(target, { x: 0, y: 0 }); // walks: looks ahead

    const k = 1 - Math.exp(-dt * 7);
    const ahead = this.facing ? this.facing * PROFILE : 0;
    this.gazeTarget.set(head.x + target.x + Math.sin(ahead), head.y + target.y, head.z + Math.cos(ahead));
    this.gaze.position.lerp(this.gazeTarget, k);

    const lockHead = this.asleep || this.spinning;
    const goal = {
      pitch: lockHead ? 0 : -target.y * 0.3,
      yaw: lockHead ? 0 : target.x * 0.4,
      roll: this.state === 'listening' && !lockHead ? 0.12 : 0,
    };
    const slow = 1 - Math.exp(-dt * 4);
    this.head.pitch += (goal.pitch - this.head.pitch) * slow;
    this.head.yaw += (goal.yaw - this.head.yaw) * slow;
    this.head.roll += (goal.roll - this.head.roll) * slow;
  }

  /** The clip moves the whole body, gaze and speech are added to it */
  private pose(dt: number) {
    this.motion!.update(dt);
    const wantWork = this.workMode !== 'none' && !this.facing;
    const workGoal = wantWork ? 1 : 0;
    this.workWeight += (workGoal - this.workWeight) * (1 - Math.exp(-dt * 7));
    if (this.workWeight < 0.003 && workGoal === 0) this.workWeight = 0;

    if (this.workWeight > 0.005) {
      for (const [bone, x, y, z, twist] of workPose(this.activeWorkMode, this.time)) {
        this.motion!.blend(bone, x, y, z, this.workWeight, twist);
      }
    }

    const showWrite = this.workWeight > 0.04 && this.activeWorkMode === 'write';
    const showRead = this.workWeight > 0.04 && this.activeWorkMode === 'read';
    const propScale = Math.min(1, this.workWeight * 1.35);
    if (this.notepad) {
      this.notepad.visible = showWrite;
      if (showWrite) this.notepad.scale.setScalar(propScale);
    }
    if (this.pen) {
      this.pen.visible = showWrite;
      if (showWrite) this.pen.scale.setScalar(propScale);
    }
    if (this.docSheet) {
      this.docSheet.visible = showRead;
      if (showRead) this.docSheet.scale.setScalar(propScale);
    }

    const talk = this.mouth.aa + this.mouth.ih + this.mouth.ou;
    const { pitch, yaw, roll } = this.head;
    this.motion!.add(Bone.Spine, 0, yaw * 0.12, 0);
    this.motion!.add(Bone.Chest, 0, yaw * 0.15, 0);
    this.motion!.add(Bone.Neck, pitch * 0.4, yaw * 0.35, roll * 0.5);
    this.motion!.add(Bone.Head, pitch * 0.6 + talk * 0.05, yaw * 0.4, roll * 0.5);
  }

  private face(dt: number) {
    const faces = this.vrm!.expressionManager;
    const exprName = this.act.face ?? this.emotion;
    const { face, own } = EMOTIONS[exprName];
    const target: Face = own && faces?.getExpression(own[0]) ? { [own[0]]: own[1] } : { ...face };
    if (this.unrestricted && exprName === 'neutral' && !this.asleep) {
      target.relaxed = Math.max(target.relaxed ?? 0, 0.28);
      if (faces?.getExpression('smirk')) target.smirk = Math.max(target.smirk ?? 0, 0.18);
    }
    // The mouth of an emotion, if the model has it separately, gives way to the lips during speech
    const quiet = 1 - clamp((this.mouth.aa + this.mouth.ih + this.mouth.ou) * 3, 0, 1);
    for (const [name, weight] of Object.entries(target)) target[`${name}Mouth`] = weight * quiet;
    Object.assign(target, this.mouth);
    if (this.asleep) {
      target.blink = 1;
    } else if (this.time > this.nextBlink) {
      target.blink = 1;
      if (this.time > this.nextBlink + 0.12) this.nextBlink = this.time + 2 + Math.random() * 4;
    }
    for (const name in target) {
      const speed = SPEED[name] ?? (name.endsWith('Mouth') ? 20 : 8);
      const value = this.weights[name] ?? 0;
      const next = value + (target[name] - value) * (1 - Math.exp(-dt * speed));
      this.weights[name] = next;
      faces?.setValue(name, next);
    }
    for (const name in this.weights) {
      if (name in target) continue;
      const value = this.weights[name];
      if (value < 1e-4) {
        this.weights[name] = 0;
        faces?.setValue(name, 0);
        continue;
      }
      const speed = SPEED[name] ?? (name.endsWith('Mouth') ? 20 : 8);
      const next = value * Math.exp(-dt * speed);
      this.weights[name] = next;
      faces?.setValue(name, next);
    }
  }

  /**
   * Whether the point under the cursor is transparent. Must be read right after the frame, while it is in the buffer.
   */
  private checkHit(now: number) {
    const { x, y } = this.cursor;
    const inside = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
    if (!inside) {
      this.insideWindow = false;
      this.lastHitCursor.x = NaN;
      this.lastHitCursor.y = NaN;
      if (this.hit) this.onHit(this.hit = false);
      return;
    }
    const cursorSame = x === this.lastHitCursor.x && y === this.lastHitCursor.y;
    const calmPose = cursorSame
      && this.act.clip === this.lastHitClip
      && this.facing === 0
      && Math.abs(this.swing.angle) < 1e-3
      && this.workWeight < 0.01;
    const interval = calmPose ? HIT_CHECK_IDLE_MS : HIT_CHECK_MS;
    // Check at once when the cursor enters the window; inside it depends on the activity
    if (this.insideWindow && now - this.lastHitCheck < interval) return;
    this.insideWindow = true;
    this.lastHitCheck = now;
    this.lastHitCursor.x = x;
    this.lastHitCursor.y = y;
    this.lastHitClip = this.act.clip;
    const gl = this.renderer.getContext();
    const ratio = this.renderer.getPixelRatio();
    gl.readPixels(x * ratio, (innerHeight - y) * ratio, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.hitPixel);
    const hit = this.hitPixel[3] > 40;
    if (hit !== this.hit) this.onHit(this.hit = hit);
  }
}
