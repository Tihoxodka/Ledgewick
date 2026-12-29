# Motions

## How a model and a motion meet

They are never glued together. A model is a `.vrm` file, a motion is a list of turns of the bones, and both use the same names
of bones, those of VRM. The app puts them together while it draws. So any motion fits any model, and a new model keeps all the motions.

| | Where it lies | In git |
|---|---|---|
| The model | `~/Library/Application Support/Ledgewick/models` | never |
| The ready motions, 30 | `apps/desktop/src/renderer/public/motions.json` | yes, all of them may be shared |
| The person's own motions | `~/Library/Application Support/Ledgewick/motions/<name>.json`, one a file | never |

## Adding a motion

Drop the files or a whole folder on the character, or use the menu → Motions → Add motions. It takes:

- `.fbx` from [Mixamo](https://www.mixamo.com): "FBX Binary", with or without skin, "In Place" for a walk;
- `.vrma`, the VRM Animation of VRoid and others;
- `.glb` and `.bvh` with a skeleton of a person whose bones have the names of Mixamo, Unreal, Blender's Rigify, 3ds Max or usual `.bvh` files.

The name of the file says what the motion is for: `Waving.fbx` becomes the wave, `Sad Idle.fbx` how she is sad. The list of names is
`src/motion-roles.ts`. A file with another name becomes a **new motion**: it has its own line in the menu, she makes it from time to time
by herself, and "Use for" gives it a role. Of a file with more than ten motions only those with a known name are taken.

Whatever is replaced or taken away goes to `motions/aside`. The app never deletes a motion of the person.

## Where the ready ones come from

| Origin | Clips |
|---|---|
| [Universal Animation Library](https://quaternius.com) 1 and 2 by Quaternius, CC0 | idle, talk, walk, sit, sitTalk, sitDown, standUp, doze, fall, land, jump, perch, no, nodYes |
| [KayKit Character Animations](https://kaylousberg.itch.io/kaykit-character-animations) by Kay Lousberg, CC0 | lookAround |
| Poses made for this project over the CC0 `idle` | yes, wave, think, pointUp, shrug, shy, held, hipsPose, yawn, giggle, darkStand, hairFlip, lipTouch, slowStretch, teaseSway |

## Names without a motion of their own

The app also plays 24 names for which nothing that may be shared was found. `STAND_INS` in `src/motion-roles.ts` says which ready
motion comes instead (`stand` takes `idle`, a dance takes `teaseSway`); by chance she prefers the real ones. A good shareable clip for any
of them is a clip in `motions.json` and a line moved from `STAND_INS` to `READY`.

Clips from Mixamo, from the samples of VRoid and from `.bvh` files without a known licence may be used but not given to others, so they do
not belong in `motions.json`: keep them among your own motions.

## The format

```
{"wave": {"fps": 20, "loop": false,
          "bones": {"hips": [x, y, z, w, x, y, z, w, ...], ...},
          "hips": [x, y, z, ...]}}
```

The bones have the names of VRM and turn from the T-pose. All numbers are multiplied by 10000; `hips` is the way of the hips as a share of
their height, so a clip fits a model of any size. `src/renderer/vrma.ts` makes such a clip of a file.
