/**
 * What the movements are for. The app plays a movement by its name; the person may put their own under any of these
 * names or add new ones, and the names that have no movement of their own take another one.
 */
import { type Key, t } from './i18n/index.ts';
import type { Clip } from './settings.ts';

interface Role {
  clip: string;
  /** Its name in the menu */
  key: Key;
  /** The face for it */
  face?: string;
  /** How files with such a movement are called, in Mixamo first of all. The name of the clip and the one in the menu count too */
  files?: string[];
}

/** What can be replaced in the menu; empty lines divide it */
export const ROLES: (Role | null)[] = [
  { clip: 'stand', key: 'motion.stand', files: ['standing', 'idle', 'standing idle', 'breathing idle', 'idle standing'] },
  { clip: 'talk', key: 'motion.talk', files: ['talking', 'idle talking', 'standing talking'] },
  { clip: 'think', key: 'motion.think', face: 'think', files: ['thinking'] },
  { clip: 'lookAround', key: 'motion.look-around', files: ['looking around', 'looking', 'idle look around'] },
  { clip: 'walk', key: 'motion.walk', files: ['walking', 'walk forward', 'walk in place'] },
  { clip: 'sit', key: 'motion.sit', files: ['sitting', 'sitting idle', 'seated idle'] },
  { clip: 'doze', key: 'motion.doze', files: ['dozing', 'sleeping', 'sleeping idle'] },
  null,
  { clip: 'wave', key: 'motion.wave', face: 'warm', files: ['waving', 'waving gesture', 'hello', 'greeting'] },
  { clip: 'nodYes', key: 'motion.yes', face: 'warm', files: ['nod', 'nodding', 'head nod yes', 'agree', 'agreeing'] },
  { clip: 'no', key: 'motion.no', files: ['shaking head no', 'head shake', 'shake head', 'disagree'] },
  { clip: 'shrug', key: 'motion.shrug', face: 'sorry', files: ['shrugging'] },
  { clip: 'pointUp', key: 'motion.point-up', face: 'notice', files: ['pointing up', 'have an idea'] },
  { clip: 'explain', key: 'motion.explain', files: ['explaining'] },
  { clip: 'gratitude', key: 'motion.thanks', face: 'warm', files: ['thankful', 'thanks', 'thank you'] },
  { clip: 'approve', key: 'motion.approve', face: 'warm', files: ['thumbs up', 'standing thumbs up', 'acknowledging'] },
  { clip: 'curious', key: 'motion.curious', files: ['curiosity'] },
  null,
  { clip: 'excited', key: 'motion.excited', face: 'laugh', files: ['cheering', 'happy', 'joy'] },
  { clip: 'giggle', key: 'motion.giggle', face: 'laugh', files: ['laughing', 'laugh', 'giggling'] },
  { clip: 'surprise', key: 'motion.surprise', face: 'startled', files: ['surprised', 'reacting'] },
  { clip: 'sad', key: 'motion.sad', face: 'sad', files: ['sad idle', 'sadness'] },
  { clip: 'sigh', key: 'motion.sigh', files: ['sighing', 'relieved sigh'] },
  { clip: 'nervous', key: 'motion.nervous', face: 'nervous', files: ['nervously look around'] },
  { clip: 'shy', key: 'motion.shy', face: 'shy', files: ['bashful'] },
  { clip: 'dismiss', key: 'motion.dismiss', files: ['dismissing gesture', 'dismissing'] },
  null,
  { clip: 'hairFlip', key: 'gesture.hair', face: 'warm' },
  { clip: 'coolPride', key: 'gesture.sure', face: 'proud', files: ['confident', 'proud'] },
  { clip: 'catwalkTwist', key: 'gesture.turn', face: 'warm', files: ['catwalk turn'] },
  { clip: 'modelPose', key: 'gesture.model', face: 'warm', files: ['pose', 'posing'] },
  { clip: 'slowStretch', key: 'gesture.stretch', face: 'relaxed', files: ['stretch', 'stretching', 'arm stretching'] },
  { clip: 'blowKiss', key: 'gesture.kiss', face: 'warm', files: ['blow a kiss'] },
  { clip: 'rumba', key: 'gesture.rumba', face: 'warm', files: ['rumba dancing'] },
  { clip: 'salsa', key: 'gesture.salsa', face: 'warm', files: ['salsa dancing'] },
];

/** The movements that come with the app: motions.json has exactly these */
export const READY = [
  'idle', 'talk', 'walk', 'sit', 'sitTalk', 'sitDown', 'standUp', 'doze', 'fall', 'land', 'jump', 'perch', 'no', 'nodYes', 'lookAround',
  'yes', 'wave', 'think', 'pointUp', 'shrug', 'shy', 'held', 'hipsPose', 'yawn', 'giggle', 'darkStand', 'hairFlip', 'lipTouch',
  'slowStretch', 'teaseSway',
];

/**
 * Names the app plays but has no movement for, because none that may be shared was found: which of the ready ones comes
 * instead, and whether it goes round and round. Whoever has a movement for such a name puts it into the folder motions.
 */
export const STAND_INS: Record<string, { by: string; loop: boolean }> = {
  stand: { by: 'idle', loop: true },
  teacherStand: { by: 'idle', loop: true },
  catwalkIdle: { by: 'hipsPose', loop: true },
  rumba: { by: 'teaseSway', loop: true },
  salsa: { by: 'teaseSway', loop: true },
  catwalkTwist: { by: 'hipsPose', loop: false },
  modelPose: { by: 'hipsPose', loop: false },
  coolPride: { by: 'hipsPose', loop: false },
  blowKiss: { by: 'lipTouch', loop: false },
  hairPlay: { by: 'hairFlip', loop: false },
  gratitude: { by: 'nodYes', loop: false },
  approve: { by: 'nodYes', loop: false },
  explain: { by: 'talk', loop: false },
  curious: { by: 'lookAround', loop: false },
  excited: { by: 'giggle', loop: false },
  sad: { by: 'shy', loop: false },
  nervous: { by: 'shy', loop: false },
  sigh: { by: 'idle', loop: false },
  surprise: { by: 'shrug', loop: false },
  dismiss: { by: 'no', loop: false },
  coolDismiss: { by: 'no', loop: false },
  sway: { by: 'idle', loop: true },
  showOff: { by: 'hipsPose', loop: false },
  spin: { by: 'hipsPose', loop: false },
};

/** Whether the app itself plays a movement by this name. Others are new ones of the person */
export const isKnown = (name: string) => READY.includes(name) || Object.hasOwn(STAND_INS, name);
/** The names of the person's movements that are for no role */
export const newOnes = (own: Record<string, unknown>) => Object.keys(own).filter((name) => !isKnown(name)).sort((a, b) => a.localeCompare(b));

/** Every name the app plays gets a movement. missing: those that took another one */
export function withStandIns(clips: Record<string, Clip>): { clips: Record<string, Clip>; missing: string[] } {
  const all = { ...clips };
  const missing: string[] = [];
  for (const [name, { by, loop }] of Object.entries(STAND_INS)) {
    if (clips[name] || !clips[by]) continue;
    all[name] = { ...clips[by], loop };
    missing.push(name);
  }
  return { clips: all, missing };
}

/** "Waving (1).fbx", "lookAround", "Idle_Loop" -> waving, look around, idle */
const plain = (name: string) => name
  .replace(/\.(vrma|fbx|bvh|glb)$/i, '')
  .replace(/([a-z])([A-Z])/g, '$1 $2')
  .toLowerCase()
  .replace(/\(\d+\)|[_\-.|]/g, ' ')
  .replace(/\b(loop|mixamo|com|anim|animation)\b/g, ' ')
  .replace(/\s+\d+\s*$/, '')
  .replace(/\s+/g, ' ')
  .trim();

/** For which role the movement is, by the name of its file. Only the whole name counts: "Walk With Rifle" is not "Walk" */
export function roleOf(file: string): string | undefined {
  const name = plain(file);
  if (!name) return undefined;
  const role = ROLES.find((one) => one && [one.clip, t(one.key), ...one.files ?? []].some((title) => plain(title) === name));
  return role?.clip ?? [...READY, ...Object.keys(STAND_INS)].find((clip) => plain(clip) === name);
}

/** The name for a new movement: that of the file, without what a name of a file may not have */
export function titleOf(file: string): string {
  const title = file.replace(/\.(vrma|fbx|bvh|glb)$/i, '').replace(/[/\\:|\p{Cc}\s]+/gu, ' ').replace(/^[.\s]+/, '').trim().slice(0, 60).trim();
  return !title ? 'motion' : isKnown(title) ? `${title} 2` : title;
}
