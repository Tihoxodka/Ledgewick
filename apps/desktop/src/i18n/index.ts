/** Everything the app shows, says or gives to a model in the person's language: packs/languages/<id>/app.json. */
import en from '../../../../packs/languages/en/app.json' with { type: 'json' };
import enOnLinux from '../../../../packs/languages/en/linux.json' with { type: 'json' };
import ru from '../../../../packs/languages/ru/app.json' with { type: 'json' };
import ruOnLinux from '../../../../packs/languages/ru/linux.json' with { type: 'json' };

export type Key = keyof typeof ru;

type Texts = Readonly<Record<Key, string>>;
const PACKS = { ru, en } satisfies Record<string, Texts>;
export type Language = keyof typeof PACKS;
/** What the texts say on Linux: they are written for a Mac */
const ON_LINUX: Record<Language, { replace: string[][]; app: Record<string, string> }> = { ru: ruOnLinux, en: enOnLinux };
export type System = 'mac' | 'linux';
/** The languages with their own names: Русский, English */
export const LANGUAGES = Object.entries(PACKS).map(([id, pack]) => ({ id: id as Language, title: pack['language.name'] }));
export const isLanguage = (id: unknown): id is Language => typeof id === 'string' && Object.hasOwn(PACKS, id);

/** The first of the languages of the system (ru-RU, en-SE) that the app speaks, otherwise English */
export const languageFor = (preferred: string[]): Language => preferred.map((one) => one.split('-')[0]).find(isLanguage) ?? 'en';

/** In which gender the character speaks and is spoken of */
export type Gender = 'female' | 'male';
/** The ready character is neither. Whoever makes their own chooses one of the two */
export type Speaks = Gender | 'neutral';

let texts: Readonly<Record<string, string>> = ru;
let gender: Speaks = 'female';
let system: System = 'mac';

/** Texts that are no pack, for the tests. Missing keys are shown as they are */
export function useTexts(next: Readonly<Record<string, string>>) {
  texts = next;
}

/** Before the language is chosen */
export function useSystem(next: System) {
  system = next;
}

function textsOnLinux(id: Language) {
  const { replace, app } = ON_LINUX[id];
  const changes = replace.map(([ofMac, other]) => [new RegExp(ofMac, 'gm'), other] as const);
  return Object.fromEntries(Object.entries(PACKS[id]).map(([key, text]) =>
    [key, app[key] ?? changes.reduce((now, [ofMac, other]) => now.replace(ofMac, other), text)]));
}

export const useLanguage = (id: Language) => useTexts(system === 'linux' ? textsOnLinux(id) : PACKS[id]);

export function useGender(next: Speaks) {
  gender = next;
}

/** A text of the packs with one of its forms: {she|he|it}. Without the third one a neutral character takes the second */
export const inGender = (text: string, of: Speaks = gender) =>
  text.replace(/\{([^{}|"\n]*)\|([^{}|"\n]*)(?:\|([^{}|"\n]*))?\}/g, (_, she: string, he: string, it?: string) =>
    (of === 'female' ? she : of === 'male' ? he : it ?? he));

/** The text for the key. Every {name} in it is replaced once by the value of that name */
export function t(key: Key, values: Record<string, unknown> = {}): string {
  return inGender(texts[key] ?? key).replace(/\{(\w+)\}/g, (whole, name: string) =>
    (Object.hasOwn(values, name) ? String(values[name]) : whole));
}

/** Translates a wardrobe category id for the submenu (e.g. 'clothes'). An unknown one is returned as it is. */
export function localizeWardrobeCategory(category: string): string {
  return texts[`wardrobe.${category}`] ?? category;
}

/** The name of a piece of clothing by its id (e.g. 'clothes/top: sweater'). One the packs do not know keeps the name from the model */
export function localizeWardrobeItem(key: string, name: string): string {
  return texts[`wardrobe.${key}`] ?? name;
}

