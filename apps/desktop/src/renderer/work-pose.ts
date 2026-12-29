/** How she holds her arms while she works: writes or draws in the notepad, reads a document, presses the buttons of the Mac. */
import type { VRMHumanBoneName } from '@pixiv/three-vrm';

export type WorkMode = 'none' | 'write' | 'read' | 'ui';

/** A bone, its turn in radians (x, y, z) and the turn around the arm itself */
export type Turn = [bone: `${VRMHumanBoneName}`, x: number, y: number, z: number, twist?: number];

type Hand = 'left' | 'right';
const FINGERS = ['Index', 'Middle', 'Ring', 'Little'] as const;
const JOINTS = ['Proximal', 'Intermediate', 'Distal'] as const;

/** Bends the fingers towards the palm: each number is a joint, more is how much more every next finger bends */
const fingers = (hand: Hand, bend: [number, number, number], more = 0): Turn[] => FINGERS.flatMap((finger, i) =>
  JOINTS.map((joint, j): Turn => [`${hand}${finger}${joint}`, 0, 0, (hand === 'left' ? -1 : 1) * (bend[j] + (j < 2 ? more * i : 0))]));

/** The clip under the work may lift the shoulders and close the fists: then the pen would miss the page */
const SHOULDERS: Turn[] = [['leftShoulder', -0.03, -0.11, -0.03], ['rightShoulder', -0.03, -0.1, 0.03]];
/** The fingers behind the notepad, the thumb on its page; the pen between the thumb and the index finger */
const WRITING: Turn[] = [
  ...SHOULDERS,
  ...fingers('left', [0.35, 0.35, 0.15]),
  ['leftThumbMetacarpal', 0.32, -0.36, 0.03],
  ['leftThumbProximal', 0, 0.46, 0],
  ['leftThumbDistal', 0, 0, 0],
  ...fingers('right', [0.6, 0.7, 0.25], 0.17),
  ['rightThumbMetacarpal', 0.59, -0.4, 0.5],
  ['rightThumbProximal', 0, -0.02, 0],
  ['rightThumbDistal', 0, 0, 0],
];
const READING: Turn[] = [...SHOULDERS, ...fingers('left', [0.1, 0.15, 0.1]), ...fingers('right', [0.2, 0.3, 0.15])];
const TAPPING: Turn[] = [...SHOULDERS, ...fingers('left', [0.2, 0.35, 0.15]), ...fingers('right', [0.2, 0.35, 0.15])];

/**
 * The turns of the arms at this second. The left arm points to +x, the right one to -x, she looks to +z: an elbow bends
 * forwards with a minus in y on the left and a plus on the right. The other way round the hands go behind the back.
 */
export function workPose(mode: Exclude<WorkMode, 'none'>, time: number): Turn[] {
  if (mode === 'write') {
    // The left hand holds the notepad in front of the chest, the right one writes in a rhythm
    // The pen goes along the page, x across it and y up and down: the forearm and the hand turn together, or it leaves the paper
    const x = Math.sin(time * 9.5);
    const y = Math.cos(time * 4.2);
    return [
      ...WRITING,
      ['leftUpperArm', -0.3, 0, -1.2],
      ['leftLowerArm', 0, -1.6, -0.45, -0.6],
      ['leftHand', -0.6, 0, 0],
      ['rightUpperArm', -0.66, 0.03, 1.26],
      ['rightLowerArm', -0.029 * x - 0.016 * y, 1.89 + 0.022 * x + 0.056 * y, 0.68 - 0.035 * x - 0.033 * y, 0.44],
      ['rightHand', 0.23, -0.14 + 0.01 * x + 0.032 * y, -0.15 + 0.13 * x + 0.21 * y],
    ];
  }
  if (mode === 'read') {
    // Holds the folder with a document and sways it a little when reading
    const sway = Math.sin(time * 1.8) * 0.04;
    return [
      ...READING,
      ['leftUpperArm', -0.35, 0, -1.2],
      ['leftLowerArm', 0, -1.7 - sway, -0.15, -0.6],
      ['leftHand', -0.6, 0, 0],
      ['rightUpperArm', -0.35, 0, 1.2],
      ['rightLowerArm', 0, 1.75 + sway, 0.6, -0.5],
      ['rightHand', -0.5, 0, 0],
    ];
  }
  // A composed working gesture, the palms down as over a keyboard
  const tap = Math.sin(time * 6.5) * 0.05;
  return [
    ...TAPPING,
    ['leftUpperArm', -0.25, 0, -1.2],
    ['leftLowerArm', 0, -1.5, -0.3, 0.6],
    ['leftHand', 0.3, 0, 0],
    ['rightUpperArm', -0.3, 0, 1.2],
    ['rightLowerArm', 0, 1.55 + tap, 0.45, 0.6],
    ['rightHand', 0.3, 0, 0],
  ];
}
