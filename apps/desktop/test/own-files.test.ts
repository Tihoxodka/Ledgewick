/** Models and movements of the person: files made here, nothing real */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Quaternion, Vector3 } from 'three';
import { importModel, prepareModel, readGlb, whatIs } from '../src/main/model-import.ts';
import { READY_MODELS, takeReadyModel } from '../src/main/ready-model.ts';
import { isClip, keepMotion, motionPaths, ownMotions, putAside } from '../src/main/motion-files.ts';
import { newOnes, READY, roleOf, ROLES, STAND_INS, titleOf, withStandIns } from '../src/motion-roles.ts';
import { findBones } from '../src/skeleton.ts';
import { looped, movements } from '../src/renderer/vrma.ts';

const BONES = ['hips', 'spine', 'head', 'leftUpperArm', 'rightUpperArm', 'leftUpperLeg', 'rightUpperLeg'];

function glb(json: object, data = Buffer.alloc(0)): Buffer {
  const text = Buffer.from(JSON.stringify(json));
  const body = Buffer.concat([text, Buffer.alloc(-text.length & 3, ' ')]);
  const chunk = (kind: string, bytes: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(bytes.length);
    head.write(kind, 4, 'latin1');
    return Buffer.concat([head, bytes]);
  };
  const parts = [chunk('JSON', body), ...(data.length ? [chunk('BIN\0', data)] : [])];
  const head = Buffer.alloc(12);
  head.write('glTF', 0, 'latin1');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + parts.reduce((sum, part) => sum + part.length, 0), 8);
  return Buffer.concat([head, ...parts]);
}

const face = { extras: { targetNames: ['Fcl_ALL_Neutral', 'Fcl_EYE_Close', 'Fcl_EYE_Fun', 'Fcl_BRW_Fun', 'Face.Fcl_MTH_Fun'] }, primitives: [] };
const newModel = (bones = BONES, expressions?: object) => ({
  meshes: [{ primitives: [] }, face],
  nodes: [{ mesh: 0 }, {}, { mesh: 1 }],
  extensions: { VRMC_vrm: { humanoid: { humanBones: Object.fromEntries(bones.map((b) => [b, { node: 1 }])) }, expressions } },
});
const oldModel = () => ({
  meshes: [face],
  nodes: [{ mesh: 0 }],
  extensions: { VRM: { humanoid: { humanBones: BONES.map((bone) => ({ bone, node: 0 })) }, blendShapeMaster: { blendShapeGroups: [{ name: 'Smirk' }] } } },
});

test('a model of VRoid Studio gets the faces it lacks, the rest of the file stays as it was', () => {
  const data = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const own = { custom: { shy: { mine: true } } };
  const made = prepareModel(glb(newModel(BONES, own), data));
  assert.ok(made.faces.includes('smirk') && made.faces.includes('smirkMouth'));
  const { json, rest } = readGlb(made.bytes)!;
  const { custom } = json.extensions.VRMC_vrm.expressions;
  assert.deepEqual(custom.shy, { mine: true }, 'a face of the model itself stays');
  assert.deepEqual(custom.smirkMouth.morphTargetBinds, [{ node: 2, index: 4, weight: 0.55 }]);
  assert.deepEqual(rest.subarray(8), data);
  assert.equal(made.bytes.readUInt32LE(8), made.bytes.length);
  assert.deepEqual(prepareModel(made.bytes).faces, [], 'nothing to add the second time');

  const old = prepareModel(glb(oldModel()));
  assert.ok(old.faces.includes('smirkMouth') && !old.faces.includes('smirk'), 'names of VRM 0.x differ in capitals');
  const groups = readGlb(old.bytes)!.json.extensions.VRM.blendShapeMaster.blendShapeGroups;
  assert.deepEqual(groups.find((g: any) => g.name === 'smirkMouth').binds, [{ mesh: 0, index: 4, weight: 55 }]);

  const plain = glb({ ...newModel(), meshes: [], nodes: [] });
  assert.equal(prepareModel(plain).bytes, plain, 'another model is not touched');
});

test('a wrong file is explained', () => {
  assert.throws(() => prepareModel(Buffer.from('not a model at all, just a text')), /\.vrm/);
  assert.throws(() => prepareModel(glb({ meshes: [] })), /\.vrm/, 'a 3D file without a character');
  const whole = glb(newModel(), Buffer.alloc(400));
  assert.throws(() => prepareModel(whole.subarray(0, whole.length - 100)), /\.vrm/, 'not downloaded to the end');
  assert.throws(() => prepareModel(glb(newModel(['hips', 'spine', 'head']))), /leftUpperArm, rightUpperArm/);
});

test('a ready model: only the very file that was promised, and nothing is left of another one', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'ready-'));
  try {
    const bytes = glb(newModel());
    const model = { name: 'Sample', url: 'https://example.com/a.vrm', megabytes: 1, sha256: createHash('sha256').update(bytes).digest('hex') };
    const path = await takeReadyModel(model, folder, async () => new Response(new Uint8Array(bytes)));
    assert.equal(path, join(folder, 'Sample.vrm'));
    await assert.rejects(takeReadyModel(model, folder, async () => new Response('another file')), /VRoid/);
    await assert.rejects(takeReadyModel(model, folder, async () => new Response('', { status: 404 })), /интернет/);
    await assert.rejects(takeReadyModel(model, folder, async () => { throw new Error('offline'); }), /интернет/);
    assert.deepEqual(readdirSync(folder), ['Sample.vrm']);
  } finally {
    rmSync(folder, { recursive: true });
  }
  for (const { url, sha256 } of READY_MODELS) assert.ok(/^https:.*[0-9a-f]{40}.*\.vrm$/.test(url) && /^[0-9a-f]{64}$/.test(sha256), url);
});

test('the copy of a model never takes the place of another one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledgewick-models-'));
  try {
    const [from, models] = [join(dir, 'from'), join(dir, 'models')];
    const put = (name: string, json: object) => {
      const folder = mkdtempSync(from);
      writeFileSync(join(folder, name), glb(json));
      return join(folder, name);
    };
    const first = importModel(put('Anna.vrm', newModel()), models);
    assert.equal(first, join(models, 'Anna.vrm'));
    assert.equal(importModel(put('Anna.vrm', newModel()), models), first, 'the same model again');
    assert.equal(importModel(put('Anna.vrm', oldModel()), models), join(models, 'Anna 2.vrm'));
    assert.equal(importModel(put('.alt.vrm', newModel()), models), join(models, 'alt.vrm'), 'the model of incognito is not chosen here');
    assert.equal(importModel(first, models), first);
    assert.throws(() => importModel(put('Broken.vrm', {}), models));
    assert.deepEqual(readdirSync(models).sort(), ['Anna 2.vrm', 'Anna.vrm', 'alt.vrm']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A .vrma: every bone with its own keys; the hips go from one point to another */
function vrma(turns: Record<string, Quaternion[]>, way: Vector3[], seconds: number): Buffer {
  const names = Object.keys(turns);
  const numbers: number[] = [];
  const views: object[] = [];
  const accessors: object[] = [];
  const add = (list: number[], type: string, size: number) => {
    views.push({ buffer: 0, byteOffset: numbers.length * 4, byteLength: list.length * 4 });
    accessors.push({
      bufferView: views.length - 1, componentType: 5126, type, count: list.length / size,
      ...(size === 1 ? { min: [Math.min(...list)], max: [Math.max(...list)] } : {}),
    });
    numbers.push(...list);
    return accessors.length - 1;
  };
  const times = (count: number) => add(Array.from({ length: count }, (_, i) => (i * seconds) / (count - 1)), 'SCALAR', 1);
  const samplers = names.map((bone) => ({ input: times(turns[bone].length), output: add(turns[bone].flatMap((q) => q.toArray()), 'VEC4', 4) }));
  samplers.push({ input: times(way.length), output: add(way.flatMap((p) => p.toArray()), 'VEC3', 3) });
  const channels = names.map((_, i) => ({ sampler: i, target: { node: i, path: 'rotation' } }));
  channels.push({ sampler: names.length, target: { node: 0, path: 'translation' } });
  const data = Buffer.from(new Float32Array(numbers).buffer);
  return glb({
    asset: { version: '2.0' },
    extensionsUsed: ['VRMC_vrm_animation'],
    extensions: { VRMC_vrm_animation: { specVersion: '1.0', humanoid: { humanBones: Object.fromEntries(names.map((b, node) => [b, { node }])) } } },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: names.map((name, i) => ({ name, translation: [0, i ? 0.1 : 1, 0], ...(i + 1 < names.length ? { children: [i + 1] } : {}) })),
    animations: [{ samplers, channels }],
    buffers: [{ byteLength: data.length }],
    bufferViews: views,
    accessors,
  }, data);
}

const turn = (angle: number) => new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), angle);
const angleAt = (track: number[], frame: number) => 2 * Math.atan2(track[frame * 4 + 2], track[frame * 4 + 3]);

const clipFromVrma = async (file: Buffer, loop: boolean) => (await movements(file, 'vrma'))[0].make(loop);

test('a .vrma becomes a clip for any model', async () => {
  const file = vrma({
    hips: [turn(0), turn(0)], chest: [turn(0), turn(0.4)], upperChest: [turn(0.2), turn(0.2)], leftEye: [turn(0), turn(1)],
  }, [new Vector3(0, 1, 0), new Vector3(0.5, 0.8, 0)], 2);
  const clip = await clipFromVrma(file, false);
  assert.ok(isClip(clip));
  assert.equal(clip.loop, false);
  assert.equal(clip.hips.length / 3 / clip.fps, 2.05);
  assert.deepEqual(Object.keys(clip.bones).sort(), ['chest', 'hips'], 'no eyes; the upper chest goes to the chest');
  assert.ok(Math.abs(angleAt(clip.bones.chest, 0) - 0.2) < 1e-3);
  assert.ok(Math.abs(angleAt(clip.bones.chest, 20) - 0.4) < 1e-3, 'half of the way');
  assert.ok(Math.abs(angleAt(clip.bones.chest, 40) - 0.6) < 1e-3);
  assert.deepEqual(clip.hips.slice(-3), [5000, -2000, 0], 'as a share of the height of the hips');
});

test('a looped movement stays in place and has no jump at the end', async () => {
  const way = [new Vector3(0, 1, 0), new Vector3(0, 1, 3)];
  const jump = await clipFromVrma(vrma({ hips: [turn(0), turn(0)], spine: [turn(0), turn(1)] }, way, 3), true);
  const frames = jump.hips.length / 3;
  assert.ok(jump.hips.every((x) => Math.abs(x) <= 1), 'the app moves her itself');
  const steps = Array.from({ length: frames }, (_, i) => Math.abs(angleAt(jump.bones.spine, (i + 1) % frames) - angleAt(jump.bones.spine, i)));
  assert.ok(Math.max(...steps) < 0.2, `a jump of ${Math.max(...steps)}`);

  const even = await clipFromVrma(vrma({ hips: [turn(0), turn(0)], spine: [turn(0), turn(1), turn(0)] }, way, 3), true);
  assert.equal(even.hips.length / 3, 61, 'one that closes by itself is not touched');
  assert.ok(Math.abs(angleAt(even.bones.spine, 30) - 1) < 1e-3);
});

test('own movements lie in files, a broken one is left out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledgewick-motions-'));
  const folder = join(dir, 'motions');
  try {
    assert.deepEqual(ownMotions(folder), {});
    const clip = { fps: 20, loop: false, bones: { hips: [0, 0, 0, 10000] }, hips: [0, 0, 0] };
    keepMotion(folder, 'wave', clip);
    writeFileSync(join(folder, 'no.json'), '{"fps": 20');
    writeFileSync(join(folder, 'yes.json'), JSON.stringify({ ...clip, hips: [0, null, 0] }));
    const broken: string[] = [];
    assert.deepEqual(ownMotions(folder, (file) => broken.push(file)), { wave: clip });
    assert.deepEqual(broken.sort(), ['no.json', 'yes.json']);
    assert.throws(() => keepMotion(folder, 'sad', { ...clip, hips: [] }));
    keepMotion(folder, 'wave', { ...clip, loop: true });
    putAside(folder, 'wave');
    putAside(folder, 'wave');
    assert.ok(!existsSync(join(folder, 'wave.json')));
    const aside = (name: string) => JSON.parse(readFileSync(join(folder, 'aside', name), 'utf8')).loop;
    assert.deepEqual([aside('wave.json'), aside('wave 2.json')], [false, true], 'nothing of the person is ever deleted');
    assert.ok(!('wave' in ownMotions(folder)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A person in a .glb as other programs write it. arms: how far they hang down, back: looks along -z, size: units in a metre */
function person({ arms = 0, back = false, size = 1, prefix = 'mixamorig:', shapes = [] as string[], turns = [] as number[] } = {}) {
  const nodes: any[] = [];
  const add = (name: string, parent: number, at: number[], angle = 0) => {
    nodes.push({ name: name && prefix + name, translation: at.map((x) => x * size), rotation: [0, 0, Math.sin(angle / 2), Math.cos(angle / 2)], children: [] });
    if (parent >= 0) nodes[parent].children.push(nodes.length - 1);
    return nodes.length - 1;
  };
  const root = add('', -1, [0, 0, 0]);
  if (back) nodes[root].rotation = [0, 1, 0, 0];
  const hips = add('Hips', root, [0, 1, 0]);
  const spine = add('Spine2', add('Spine1', add('Spine', hips, [0, 0.1, 0]), [0, 0.1, 0]), [0, 0.1, 0]);
  add('Head', add('Neck', spine, [0, 0.2, 0]), [0, 0.1, 0]);
  for (const [side, x] of [['Left', 1], ['Right', -1]] as const) {
    const arm = add(`${side}Arm`, add(`${side}Shoulder`, spine, [0.05 * x, 0.15, 0]), [0.1 * x, 0, 0], -arms * x);
    add(`${side}Hand`, add(`${side}ForeArm`, arm, [0.25 * x, 0, 0]), [0.25 * x, 0, 0]);
    add(`${side}Foot`, add(`${side}Leg`, add(`${side}UpLeg`, hips, [0.1 * x, 0, 0]), [0, -0.5, 0]), [0, -0.45, 0]);
  }
  const json: any = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [root] }], nodes };
  const elbow = nodes.findIndex((node) => node.name.endsWith('LeftForeArm'));
  if (!turns.length) return { json: { ...json, skins: [{ joints: [hips] }], ...(shapes.length ? { meshes: [{ extras: { targetNames: shapes }, primitives: [] }], nodes: [...nodes, { mesh: 0 }] } : {}) }, data: Buffer.alloc(0) };
  const numbers = [...turns.map((_, i) => i), ...turns.flatMap((angle) => [0, 0, Math.sin(angle / 2), Math.cos(angle / 2)])];
  const data = Buffer.from(new Float32Array(numbers).buffer);
  return {
    json: {
      ...json,
      animations: [{ samplers: [{ input: 0, output: 1 }], channels: [{ sampler: 0, target: { node: elbow, path: 'rotation' } }] }],
      buffers: [{ byteLength: data.length }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: turns.length * 4 }, { buffer: 0, byteOffset: turns.length * 4, byteLength: turns.length * 16 }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: turns.length, type: 'SCALAR', min: [0], max: [turns.length - 1] },
        { bufferView: 1, componentType: 5126, count: turns.length, type: 'VEC4' },
      ],
    },
    data,
  };
}

test('the bones are recognized by the names of several programs', () => {
  const names = (list: string[]) => new Set(findBones(list.map((name, i) => ({ name, parent: i - 1 }))).keys());
  const sides = (make: (side: string) => string[]) => ['l', 'r'].flatMap(make);
  const wanted = ['hips', 'spine', 'chest', 'neck', 'head', ...['left', 'right'].flatMap((side) =>
    ['Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'IndexProximal', 'UpperLeg', 'LowerLeg', 'Foot'].map((bone) => side + bone))].sort();
  const long = (side: string) => (side === 'l' ? 'Left' : 'Right');
  const programs = {
    mixamo: ['Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head', ...sides((s) => ['Shoulder', 'Arm', 'ForeArm', 'Hand', 'HandIndex1', 'UpLeg', 'Leg', 'Foot'].map((b) => long(s) + b))].map((b) => `mixamorig1:${b}`),
    unreal: ['root', 'pelvis', 'spine_01', 'spine_02', 'spine_03', 'neck_01', 'head', ...sides((s) => ['clavicle', 'upperarm', 'upperarm_twist_01', 'lowerarm', 'hand', 'index_metacarpal', 'index_01', 'thigh', 'calf', 'foot'].map((b) => `${b}_${s}`))],
    rigify: ['spine', 'spine.001', 'spine.002', 'neck', 'head', ...sides((s) => ['shoulder', 'upper_arm', 'forearm', 'hand', 'f_index.01', 'thigh', 'shin', 'foot'].map((b) => `${b}.${s.toUpperCase()}`))].map((b) => `DEF-${b}`),
    max: ['Pelvis', 'Spine', 'Spine1', 'Neck', 'Head', ...sides((s) => ['Clavicle', 'UpperArm', 'Forearm', 'Hand', 'Index1', 'Thigh', 'Calf', 'Foot'].map((b) => `${s.toUpperCase()} ${b}`))].map((b) => `Bip01 ${b}`),
    bvh: ['Hips', 'Chest', 'Chest2', 'Neck', 'Head', ...sides((s) => ['Collar', 'Shoulder', 'Elbow', 'Wrist', 'Index1', 'Hip', 'Knee', 'Ankle'].map((b) => long(s) + b))],
    vrm: ['hips', 'spine', 'chest', 'neck', 'head', ...sides((s) => ['Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'IndexProximal', 'UpperLeg', 'LowerLeg', 'Foot'].map((b) => long(s).toLowerCase() + b))],
  };
  for (const [program, list] of Object.entries(programs)) assert.deepEqual([...names(list)].sort(), wanted, program);
  assert.equal(names(['Cube', 'Lamp']).size, 0);
});

test('the same movement comes out of any skeleton: lowered arms, another side, centimetres', async () => {
  const make = async (options: object) => {
    const { json, data } = person({ ...options, turns: [0, 0.8, 0] });
    const [found] = await movements(glb(json, data), 'glb');
    return found.make(false);
  };
  const plain = await make({});
  assert.ok(isClip(plain));
  assert.ok(Math.abs(angleAt(plain.bones.leftLowerArm, 20) - 0.8) < 1e-3);
  assert.ok(Math.abs(angleAt(plain.bones.leftUpperArm, 20)) < 1e-3);
  for (const options of [{ back: true }, { size: 100 }, { prefix: 'DEF-' }]) assert.deepEqual(await make(options), plain, JSON.stringify(options));
  const lowered = await make({ arms: 0.9 });
  assert.ok(Math.abs(angleAt(lowered.bones.leftUpperArm, 0) + 0.9) < 1e-3, 'the arms hang down in the movement too');
  assert.ok(Math.abs(angleAt(lowered.bones.leftLowerArm, 20) - 0.8) < 1e-3);
  await assert.rejects(async () => {
    const { json, data } = person({ prefix: 'Thing', turns: [0, 1] });
    json.nodes.forEach((node: any, i: number) => { node.name = `bone ${i}`; });
    (await movements(glb(json, data), 'glb'))[0].make(false);
  }, /skeleton/);
});

test('a .bvh whose skeleton rests at zero stands on the floor', async () => {
  const chain = (names: [string, string][], end: string): string => (names.length
    ? `JOINT ${names[0][0]}\n{\nOFFSET ${names[0][1]}\nCHANNELS 3 Zrotation Xrotation Yrotation\n${chain(names.slice(1), end)}\n}`
    : `End Site\n{\nOFFSET ${end}\n}`);
  const side = (name: string, x: number) => [
    chain([[`${name}Hip`, `${x * 10} 0 0`], [`${name}Knee`, '0 -45 0'], [`${name}Ankle`, '0 -45 0']], '0 0 10'),
    chain([[`${name}Collar`, `${x * 5} 40 0`], [`${name}Shoulder`, `${x * 10} 0 0`], [`${name}Elbow`, `${x * 25} 0 0`], [`${name}Wrist`, `${x * 25} 0 0`]], `${x * 10} 0 0`),
  ];
  const text = `HIERARCHY\nROOT Hips\n{\nOFFSET 0 0 0\nCHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation\n${[
    chain([['Chest', '0 10 0'], ['Neck', '0 40 0'], ['Head', '0 10 0']], '0 20 0'), ...side('Left', 1), ...side('Right', -1),
  ].join('\n')}\n}\nMOTION\nFrames: 3\nFrame Time: 0.5\n${[[300, 90], [300, 72], [300, 90]].map((at) => [...at, 0, ...Array(54).fill(0)].join(' ')).join('\n')}\n`;
  const clip = (await movements(Buffer.from(text), 'bvh'))[0].make(false);
  assert.deepEqual(clip.hips.slice(0, 3).map(Math.abs), [0, 2000, 0], 'the lowest place of the feet is the floor, and she begins in the middle');
});

test('a movement that ended can go round and round', async () => {
  const { json, data } = person({ turns: [0, 0.5, 1] });
  const once = (await movements(glb(json, data), 'glb'))[0].make(false);
  const round = looped(once);
  assert.ok(round.loop && round.hips.length < once.hips.length);
  const track = round.bones.leftLowerArm;
  assert.ok(Math.abs(angleAt(track, 0) - angleAt(track, track.length / 4 - 1)) < 0.2);
});

test('an ordinary .glb with a person becomes a VRM', () => {
  const { json } = person({ arms: 0.9, back: true, size: 100, shapes: ['eyeBlinkLeft', 'eyeBlinkRight', 'jawOpen'] });
  const made = prepareModel(glb(json), 'Robot');
  const { json: vrm } = readGlb(made.bytes)!;
  const { VRMC_vrm: about } = vrm.extensions;
  assert.equal(about.meta.name, 'Robot');
  const at = (bone: string) => vrm.nodes[about.humanoid.humanBones[bone].node];
  assert.equal(at('chest').name, 'mixamorig:Spine2');
  assert.ok(Math.abs(at('leftUpperArm').rotation[2]) < 1e-6 && Math.abs(at('rightUpperArm').rotation[2]) < 1e-6, 'the T-pose');
  const root = vrm.nodes[vrm.scenes[0].nodes[0]];
  assert.ok(Math.abs(Math.abs(root.rotation[1]) - 1) < 1e-6, 'looks at the person');
  assert.ok(root.scale[0] > 0.005 && root.scale[0] < 0.02, 'metres');
  assert.equal(about.expressions.preset.blink.morphTargetBinds.length, 2);
  assert.equal(about.expressions.preset.aa.morphTargetBinds[0].index, 2);
  assert.ok(!about.expressions.preset.sad, 'only what the face can do');
  assert.equal(prepareModel(made.bytes).bytes, made.bytes, 'a ready one is not touched');
  assert.throws(() => prepareModel(glb({ ...person().json, skins: [] })), /\.vrm/, 'a thing without a skeleton');
});

test('what a file is for is said by its name and by itself', () => {
  assert.equal(roleOf('Waving (1).fbx'), 'wave');
  assert.equal(roleOf('Rumba Dancing.fbx'), 'rumba');
  assert.equal(roleOf('Idle_Loop'), 'stand');
  assert.equal(roleOf('sitTalk.vrma'), 'sitTalk');
  assert.equal(roleOf('Walk With Rifle.fbx'), undefined);
  assert.equal(titleOf('../Big: dance.fbx'), 'Big dance');
  assert.equal(titleOf('.fbx'), 'motion');
  const files = ROLES.flatMap((role) => role?.files ?? []);
  assert.equal(new Set(files).size, files.length, 'no name for two roles');

  const dir = mkdtempSync(join(tmpdir(), 'ledgewick-drop-'));
  try {
    const put = (name: string, bytes: Buffer) => { writeFileSync(join(dir, name), bytes); return join(dir, name); };
    const { json, data } = person({ turns: [0, 1] });
    assert.equal(whatIs(put('a.glb', glb(json, data))), 'motions');
    assert.equal(whatIs(put('b.glb', glb({ ...json, skins: [{ joints: [1] }] }, data))), 'both');
    assert.equal(whatIs(put('c.glb', glb(person().json))), 'model');
    assert.equal(whatIs(put('d.vrm', glb(newModel()))), 'model');
    mkdirSync(join(dir, 'more'));
    put(join('more', 'Wave.FBX'), Buffer.alloc(1));
    put('.hidden.fbx', Buffer.alloc(1));
    assert.deepEqual(motionPaths([dir, join(dir, 'gone.fbx')]).map((path) => path.slice(dir.length + 1)), ['a.glb', 'b.glb', 'c.glb', 'more/Wave.FBX']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every movement of the app has a clip or takes another one', () => {
  const ready = JSON.parse(readFileSync(new URL('../src/renderer/public/motions.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(ready).sort(), [...READY].sort(), 'only those that may be shared');
  const { clips, missing } = withStandIns(ready);
  assert.deepEqual(missing.sort(), Object.keys(STAND_INS).sort());
  assert.deepEqual(ROLES.filter((role) => role && !clips[role.clip]), []);
  for (const [name, { by, loop }] of Object.entries(STAND_INS)) {
    assert.ok(ready[by] && !ready[name], name);
    assert.ok(!loop || ready[by].loop, `${name} would jump at its end`);
  }
  const own = { stand: ready.wave, 'My dance': ready.wave };
  const mine = withStandIns({ ...ready, ...own });
  assert.equal(mine.clips.stand, ready.wave);
  assert.ok(!mine.missing.includes('stand'));
  assert.deepEqual(newOnes(own), ['My dance']);
});
