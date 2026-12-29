/**
 * An ordinary .glb with a person in it (Mixamo, Blender, Character Creator and so on) becomes a VRM: its bones get the names
 * of VRM, its arms the T-pose, its face the usual expressions. The shape, the clothes and the textures stay as they were.
 */
import { Matrix4, Quaternion, Vector3 } from 'three';
import { findBones, type Joint, NEEDED, type Place, toTPose, upright } from '../skeleton.ts';

/** The usual expressions of a VRM out of the shapes of a face as Apple (ARKit), Oculus and Character Creator name them */
const EXPRESSIONS: Record<string, Record<string, number>[]> = {
  blink: [{ eyeblinkleft: 1, eyeblinkright: 1 }, { eyeblinkl: 1, eyeblinkr: 1 }, { eyesclosed: 1 }, { blink: 1 }],
  blinkLeft: [{ eyeblinkleft: 1 }, { eyeblinkl: 1 }],
  blinkRight: [{ eyeblinkright: 1 }, { eyeblinkr: 1 }],
  aa: [{ visemeaa: 1 }, { jawopen: 0.7 }, { mouthopen: 0.8 }, { aa: 1 }],
  ih: [{ visemei: 1 }, { visemeih: 1 }, { mouthstretchleft: 0.5, mouthstretchright: 0.5, jawopen: 0.2 }, { ih: 1 }],
  ou: [{ visemeu: 1 }, { visemeou: 1 }, { mouthpucker: 0.8, jawopen: 0.15 }, { ou: 1 }],
  happy: [{ mouthsmileleft: 0.8, mouthsmileright: 0.8, cheeksquintleft: 0.4, cheeksquintright: 0.4 }, { mouthsmilel: 0.8, mouthsmiler: 0.8 }, { mouthsmile: 0.8 }, { smile: 0.8 }, { happy: 1 }],
  sad: [{ mouthfrownleft: 0.7, mouthfrownright: 0.7, browinnerup: 0.7 }, { mouthfrownl: 0.7, mouthfrownr: 0.7 }, { sad: 1 }],
  angry: [{ browdownleft: 0.9, browdownright: 0.9, mouthfrownleft: 0.3, mouthfrownright: 0.3 }, { browdownl: 0.9, browdownr: 0.9 }, { angry: 1 }],
  surprised: [{ browinnerup: 0.8, eyewideleft: 0.7, eyewideright: 0.7, jawopen: 0.2 }, { eyewidel: 0.7, eyewider: 0.7 }, { surprised: 1 }],
  relaxed: [{ mouthsmileleft: 0.35, mouthsmileright: 0.35, eyeblinkleft: 0.15, eyeblinkright: 0.15 }, { mouthsmile: 0.35 }, { relaxed: 1 }],
};
/** The height a model gets if its own is no height of a person, in metres: some are measured in centimetres */
const HEIGHT = 1.6;
const plain = (name: unknown) => String(name).replace(/^.*\./, '').toLowerCase().replace(/[^a-z\d]/g, '');

const localOf = (node: any) => {
  const [position, turn, scale] = [new Vector3(), new Quaternion(), new Vector3(1, 1, 1)];
  if (node.matrix) new Matrix4().fromArray(node.matrix).decompose(position, turn, scale);
  else {
    if (node.translation) position.fromArray(node.translation);
    if (node.rotation) turn.fromArray(node.rotation);
    if (node.scale) scale.fromArray(node.scale);
  }
  return { position, turn, scale };
};

function expressions(json: any) {
  const preset: Record<string, object> = {};
  const faces = (json.nodes as any[]).flatMap((node, index) => {
    const mesh = json.meshes?.[node.mesh];
    const names = [mesh, ...mesh?.primitives ?? []].map((part) => part?.extras?.targetNames).find(Array.isArray);
    return names ? [{ node: index, names: names.map(plain) }] : [];
  });
  for (const [name, choices] of Object.entries(EXPRESSIONS)) {
    const all = new Set(faces.flatMap((face) => face.names));
    const parts = choices.find((choice) => Object.keys(choice).some((part) => all.has(part)));
    if (!parts) continue;
    preset[name] = {
      morphTargetBinds: faces.flatMap(({ node, names }) => Object.entries(parts)
        .filter(([part]) => names.includes(part))
        .map(([part, weight]) => ({ node, index: names.indexOf(part), weight }))),
      isBinary: false,
      overrideBlink: 'none',
      overrideLookAt: 'none',
      overrideMouth: 'none',
    };
  }
  return preset;
}

/** Adds the description of a VRM. false: it is a VRM already or there is no skeleton of a person in it, nothing is changed */
export function makeVrm(json: any, name: string): boolean {
  if (json.extensions?.VRMC_vrm || json.extensions?.VRM || json.extensions?.VRMC_vrm_animation || !json.skins?.length) return false;
  const nodes: any[] = json.nodes ?? [];
  const scene = json.scenes?.[json.scene ?? 0];
  if (!scene?.nodes?.length) return false;

  // The parents before the children, with the number of the node in the file
  const order: number[] = [];
  const joints: Joint[] = [];
  const visit = (index: number, parent: number) => {
    if (!nodes[index] || order.includes(index)) return;
    const place = order.push(index) - 1;
    joints.push({ name: nodes[index].name ?? '', parent });
    for (const child of nodes[index].children ?? []) visit(child, place);
  };
  for (const root of scene.nodes) visit(root, -1);
  const bones = findBones(joints);
  if (NEEDED.some((bone) => !bones.has(bone))) return false;

  const world: Matrix4[] = [];
  const turns: Quaternion[] = [];
  joints.forEach(({ parent }, i) => {
    const { position, turn, scale } = localOf(nodes[order[i]]);
    const own = new Matrix4().compose(position, turn, scale);
    world.push(parent < 0 ? own : world[parent].clone().multiply(own));
    turns.push(parent < 0 ? turn : turns[parent].clone().multiply(turn));
  });
  const rest = new Map<string, Place>([...bones].map(([bone, i]) =>
    [bone, { position: new Vector3().setFromMatrixPosition(world[i]), turn: turns[i] }]));
  const basis = upright(rest);

  // The arms go into the T-pose: every bone gets the turn that gives it its new place in the world
  const boneAt = new Map([...bones].map(([bone, i]) => [i, bone]));
  const fix = toTPose(rest, basis);
  const fixed: Quaternion[] = [];
  joints.forEach(({ parent }, i) => {
    const node = nodes[order[i]];
    const { position, turn, scale } = localOf(node);
    const extra = fix.get(boneAt.get(i) ?? '');
    const above = parent < 0 ? new Quaternion() : fixed[parent];
    if (!extra) {
      fixed.push(above.clone().multiply(turn));
      return;
    }
    const wanted = basis.clone().invert().multiply(extra).multiply(basis).multiply(turns[i]);
    fixed.push(wanted);
    delete node.matrix;
    Object.assign(node, {
      translation: position.toArray(),
      rotation: above.clone().invert().multiply(wanted).normalize().toArray(),
      scale: scale.toArray(),
    });
  });

  // A model that looks another way or is measured in centimetres is turned and scaled as a whole
  const at = (bone: string) => rest.get(bone)?.position.clone().applyQuaternion(basis).y;
  const feet = ['leftToes', 'rightToes', 'leftFoot', 'rightFoot'].map(at).filter((y) => y !== undefined);
  const height = (at('head')! - Math.min(...feet, at('leftUpperLeg')!)) * 1.13; // to the top of the head
  const size = height > 0.4 && height < 3 ? 1 : HEIGHT / height;
  if (size !== 1 || basis.angleTo(new Quaternion()) > 1e-3) {
    nodes.push({ name: 'upright', rotation: basis.toArray(), scale: [size, size, size], children: scene.nodes });
    scene.nodes = [nodes.length - 1];
  }

  delete json.animations; // the app has its own
  json.extensions = {
    ...json.extensions,
    VRMC_vrm: {
      specVersion: '1.0',
      meta: { name, authors: ['unknown'], licenseUrl: 'https://vrm.dev/licenses/1.0/' },
      humanoid: { humanBones: Object.fromEntries([...bones].map(([bone, i]) => [bone, { node: order[i] }])) },
      expressions: { preset: expressions(json) },
    },
  };
  json.extensionsUsed = [...new Set([...json.extensionsUsed ?? [], 'VRMC_vrm'])];
  return true;
}
