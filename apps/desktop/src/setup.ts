/** The window of the first start: what it asks, and the small rules behind its fields. The server keeps the answers. */
import type { Computer, FoundServer, Installation, InstalledBy, KnownComputer, OldServer, Problem, TalkModel } from './servers.ts';
import { type Gender, inGender, type Language } from './i18n/index.ts';
import type { ConfirmMode, SearchProvider, Settings, TalkMode, VoiceEngine } from './settings.ts';

export interface CharacterAnswers {
  name: string;
  /** '': not chosen yet */
  gender: Gender | '';
  /** Who it is if not a human: a dog, a robot */
  kind: string;
  /** The name in other cases: to, with and whatever else the language of the server knows */
  forms: Record<string, string>;
  /** How speech recognition writes the name */
  heard_as: string[];
  /** For a talk in another alphabet: the Swedish lesson */
  latin_name: string;
  /** The manner of talking: {address: 'informal'}. What is missing is as the text says */
  manner: Record<string, string>;
  interests: string;
  avoid: string;
  usual: string;
  /** Empty: the same character */
  incognito: string;
}

export interface Person {
  name: string;
  pronoun: string;
  language: string;
  time_zone: string;
  signature: string;
  stressed_names: string[];
  emergency_number: string;
  home_town: { name: string; local: string; country: string; heard_as: string[] };
  in_country: string;
  swedish_level: string;
}

/** A character to begin with, from the language pack of the server. Its texts have both genders: {she|he} */
export interface ReadyCharacter extends Pick<CharacterAnswers, 'manner' | 'interests' | 'avoid'> {
  id: string;
  /** For a human or for somebody else. Missing: for everybody */
  whose?: 'human' | 'other';
  title: string;
  about: string;
  text: string;
}

export interface MannerChoice { id: string; title: string; options: { id: string; title: string }[] }

/** What the server knows already */
export interface ServerSetup {
  set_up: boolean;
  /** Both are missing in 0.1.1 and older */
  version?: string;
  installed?: InstalledBy;
  character: CharacterAnswers;
  person: Person;
  private_names: string[];
  facts: number;
  ready: ReadyCharacter[];
  manner: MannerChoice[];
}

export interface ServerAnswers {
  character: CharacterAnswers;
  person: Person;
  private_names: string[];
  about: string[];
}

/** The settings of the app the window changes. search: '' is off */
export interface AppChoices extends Pick<Settings,
  'height' | 'roam' | 'talkMode' | 'headphones' | 'proactive' | 'proactiveMinutes' | 'tease' | 'seeScreen' | 'macTools'> {
  confirmMode: ConfirmMode;
  voiceEngine: VoiceEngine;
  search: SearchProvider | '';
}

export interface Model { name: string; megabytes: number }

export interface SetupStart {
  /** null: it does not answer or is not chosen yet */
  server: ServerSetup | null;
  /** Its usual address, the one that can be changed. '' at the first start */
  address: string;
  /** The server is older than the app */
  old: OldServer | null;
  /** What this window has begun to install, it goes on without the window */
  installation: Installation | null;
  app: AppChoices;
  models: Model[];
  /** Whether this Mac has a voice of its own for such a character */
  localVoice: Record<Gender, boolean>;
}

/** The languages the server could speak and what each still has to download, in megabytes. busy: it is changing now */
export interface ServerLanguage {
  language: string;
  available: Record<string, number>;
  busy: boolean;
  /** What is being downloaded and how far it is: "120 of 640 MB" */
  model?: string;
  progress?: string;
  problem?: string;
}

export interface Suggestion { forms: Record<string, string>; latin: string; in_country: string }

/** The voices of the character on this Mac. Each has a recording of its own; incognito without one speaks as usual */
export type VoiceMode = 'usual' | 'incognito' | 'lesson';
export const VOICE_MODES: VoiceMode[] = ['usual', 'incognito', 'lesson'];

/** seconds: of the recording it speaks with, 0 without one. before: there is an earlier one to go back to */
export interface VoiceNow { seconds: number; before: boolean }

export interface VoicesNow {
  /** The program that speaks is on this Mac */
  engine: boolean;
  /** Without the lesson if this server does not teach */
  modes: Partial<Record<VoiceMode, VoiceNow>>;
}

/** A piece of a recording the person has picked, and the words heard in it. total: seconds of the whole recording */
export interface VoiceDraft { seconds: number; total: number; words: string }

export type VoiceProblem = 'unreadable' | 'long' | 'short' | 'quiet';
export type VoiceSource = 'recording' | 'before' | 'now';
/** What changes with "Save". usual: incognito has no voice of its own any more */
export type VoiceWish = { from: 'recording'; words: string } | { from: 'before' } | { from: 'usual' };
export type VoiceWishes = Partial<Record<VoiceMode, VoiceWish>>;
/** What the voice is busy with while the person waits for a trial */
export type VoiceBusy = 'load' | 'download' | 'work';

export type SetupResult = { ok: true } | { ok: false; error: string };

/** What was found on a computer. start: a server is there already and is used from now on */
export type Looked = { computer: Computer; models: TalkModel[]; start: SetupStart | null } | { problem: Problem };

/** How a portrait remembers which 3D model it was made from */
export const modelId = ({ name, megabytes }: Model) => `${name}, ${megabytes} MB`;

/** The portrait and the outfits on the server */
export interface AlbumState {
  /** The addition for pictures is there */
  installed: boolean;
  busy: boolean;
  portrait: boolean;
  model: string;
  look: string;
  outfits: { id: string; name: string; clothes: string; worn: boolean }[];
}

/** A portrait that is not accepted yet. picture: PNG in base64, empty before it is drawn */
export interface PortraitDraft { look: string; clothes: string; picture: string }

export interface SetupApi {
  start(): Promise<SetupStart>;
  findServers(): Promise<FoundServer[]>;
  /** Use the server at this address. null: the code after the address does not fit */
  connect(address: string): Promise<SetupStart | null>;
  /** The app speaks this language from now on */
  speak(language: Language): void;
  /** null: it does not answer, or it is too old to know several languages */
  serverLanguage(): Promise<ServerLanguage | null>;
  /** country: where the person lives, in the new language */
  changeLanguage(wish: { language: Language; country: string }): Promise<ServerLanguage | null>;
  /** Where a server could be put besides this Mac */
  computers(): Promise<KnownComputer[]>;
  /** Without an address: this Mac */
  lookAt(address?: string, user?: string, password?: string): Promise<Looked>;
  install(talk: string): void;
  /** The computer of the old server, without an address this one. needsPassword: it cannot be updated without */
  lookToUpdate(address?: string, user?: string, password?: string): Promise<{ problem: Problem } | { needsPassword: boolean }>;
  /** The server on the computer that was looked at last */
  update(): void;
  stopInstalling(): void;
  /** What went wrong has been read */
  forgetInstallation(): void;
  onInstallation(hear: (now: Installation) => void): void;
  /** Forms of a name and "in Sweden", while the person is still writing */
  suggest(question: { name?: string; country?: string }): Promise<Suggestion>;
  /** How she looks now, a picture of her window */
  picture(): Promise<string | null>;
  /** Her face, her head from the side and the whole of her, JPEG in base64. null: she is not there or in incognito */
  shots(): Promise<string[] | null>;
  /** The portrait and the outfits: /pictures/<path> of the server. status 0: no answer */
  album(method: 'GET' | 'POST' | 'DELETE', path: string, body?: object): Promise<{ status: number; data: object }>;
  /** 'portrait' or the id of an outfit, a data: address or '' */
  albumPicture(id: string): Promise<string>;
  /** The menu with clothes and hair */
  dress(): void;
  chooseModel(): Promise<Model[]>;
  /** The page of the program in which a person makes a model of their own, in the browser */
  vroidSite(): void;
  /** Downloads the one for people without a model */
  readyModel(): Promise<Model[]>;
  /** The text of a file the person picks, or null */
  pickText(): Promise<string | null>;
  voices(gender: Gender): Promise<VoicesNow>;
  /** Asks for a file. null: none was picked */
  pickVoice(mode: VoiceMode): Promise<VoiceDraft | { problem: VoiceProblem } | null>;
  /** The same recording from another second on */
  cutVoice(mode: VoiceMode, from: number): Promise<VoiceDraft | { problem: VoiceProblem }>;
  /** The picked piece as it is, WAV in base64 */
  recording(mode: VoiceMode): Promise<string | null>;
  /** A phrase in this voice, WAV in base64. words: what is said in the recording */
  tryVoice(voice: { mode: VoiceMode; gender: Gender; from: VoiceSource; words?: string }): Promise<string | null>;
  onVoiceBusy(hear: (what: VoiceBusy) => void): void;
  /** Puts the program that speaks on this Mac. '' or what went wrong */
  installVoice(): Promise<string>;
  save(answers: { server: ServerAnswers; app: AppChoices; voices: VoiceWishes }): Promise<SetupResult>;
  close(): void;
}

/** The ready characters for this one, in its gender */
export const readyFor = (ready: ReadyCharacter[], gender: Gender, human: boolean): ReadyCharacter[] =>
  ready.filter(({ whose }) => !whose || (whose === 'human') === human).map((one) => ({
    ...one, ...Object.fromEntries((['title', 'about', 'text', 'interests', 'avoid'] as const).map((part) => [part, inGender(one[part], gender)])),
  }));

export const TALK_MODES: TalkMode[] = ['voice', 'text_voice', 'text'];

const EMERGENCY: Record<string, string> = {
  US: '911', CA: '911', MX: '911', AR: '911', CL: '131', BR: '192', GB: '999', IE: '112', AU: '000', NZ: '111', JP: '119', CN: '120',
  KR: '119', IL: '101', IN: '112', TH: '1669', AE: '998', EG: '123', ZA: '112', KZ: '112', UA: '112', BY: '103', GE: '112', AM: '112',
};

/** The number people call when a life is in danger. 112 works in the whole of Europe and on most mobile phones */
export const emergencyNumber = (country: string) => EMERGENCY[country] ?? '112';

/** ISO 3166: the countries for the list, their names come from the system */
export const COUNTRIES = `AD AE AF AG AL AM AO AR AT AU AZ BA BB BD BE BF BG BH BI BJ BN BO BR BS BT BW BY BZ CA CD CF CG CH CI CL CM
CN CO CR CU CV CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FR GA GB GD GE GH GM GN GQ GR GT GW GY HK HN HR HT HU ID IE IL IN
IQ IR IS IT JM JO JP KE KG KH KI KM KN KP KR KW KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MM MN MR MT MU MV MW MX
MY MZ NA NE NG NI NL NO NP NR NZ OM PA PE PG PH PK PL PS PT PW PY QA RO RS RU RW SA SB SC SD SE SG SI SK SL SM SN SO SR SS ST SV SY
SZ TD TG TH TJ TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VN VU WS YE ZA ZM ZW`.split(/\s+/);

/** A list typed by hand: commas or new lines, without repeats */
export const listOf = (text: string) => [...new Set(text.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean))];

/** Which letters of a name may be stressed. Nothing to choose with one vowel or with several words */
export function vowelsOf(name: string, vowels: string): number[] {
  if (/\s/.test(name)) return [];
  const found = [...name.toLowerCase()].flatMap((c, i) => (vowels.includes(c) ? [i] : []));
  return found.length > 1 ? found : [];
}

/** "Marina", 3 -> "Mar+ina", as the voice of the server wants it */
export const withPlus = (name: string, at: number) => `${name.slice(0, at)}+${name.slice(at)}`;

/** Which letter of the name is marked, or undefined */
export function stressIn(marked: string[], name: string): number | undefined {
  const known = marked.find((word) => word.replace('+', '').toLowerCase() === name.toLowerCase());
  return known?.includes('+') ? known.indexOf('+') : undefined;
}

/**
 * The same for the voice on the Mac: every form of the name in small letters with the stressed vowel in capitals. A first
 * letter needs no mark: in a name it is capital anyway
 */
export function stressedForms(name: string, at: number, forms: string[], vowels: string): string[] {
  const base = name.toLowerCase();
  const ending = at === base.length - 1; // Ilja, Ilji: the stress is on the ending, whatever it is
  const marked = [base, ...forms.map((form) => form.toLowerCase())]
    .filter((form) => at > 0 && (form[at] === base[at] || (ending && vowels.includes(form[at] ?? ' '))))
    .map((form) => form.slice(0, at) + form[at].toUpperCase() + form.slice(at + 1));
  return [...new Set(marked)];
}

/** The list of stressed words with new ones in place of the same words */
export function putStressed(words: string, added: string[]): string {
  const now = new Set(added.map((word) => word.toLowerCase()));
  return `${[...words.split(/\s+/).filter((word) => word && !now.has(word.toLowerCase())), ...added].join(' ')}\n`;
}

/** The address as people write it: "192.168.1.5", "server:12393" -> ws://server:12393/client-ws */
export function serverAddress(typed: string): string | undefined {
  const text = typed.trim();
  if (!text) return undefined;
  const full = /^wss?:\/\//.test(text) ? text : `ws://${text.replace(/^https?:\/\//, '')}`;
  if (!URL.canParse(full)) return undefined;
  const url = new URL(full);
  if (!url.port && url.protocol === 'ws:') url.port = '12393';
  if (url.pathname === '/') url.pathname = '/client-ws';
  if (url.hash) url.protocol = 'wss:'; // the code of an encrypted server
  return url.href;
}
