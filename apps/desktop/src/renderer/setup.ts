/** The window of the first start. The answers stay in the fields until the last step, then all go at once. */
import { type Gender, type Key, LANGUAGES, type Language, t, useGender, useLanguage, useSystem } from '../i18n/index.ts';
import {
  bestModel, type Computer, fitOf, type FoundServer, type Installation, mayStop, type OldServer, type Problem, PROBLEMS, spaceFor, STAGE_TEXTS, stagesOf, type TalkModel,
} from '../servers.ts';
import {
  type AppChoices, COUNTRIES, emergencyNumber, listOf, type Model, type ReadyCharacter, readyFor, serverAddress, type ServerAnswers,
  type ServerLanguage, type ServerSetup, type SetupApi, type SetupStart, stressIn, VOICE_MODES, type VoiceDraft, type VoiceMode, type VoiceProblem,
  type VoicesNow, type VoiceSource, type VoiceWishes, vowelsOf, withPlus,
} from '../setup.ts';
import { $, el } from './dom.ts';
import { fillPage } from './page-texts.ts';
import { showPortrait } from './setup-portrait.ts';

declare global {
  interface Window { setupApi: SetupApi }
}

const { setupApi } = window;
const input = (id: string) => $<HTMLInputElement & HTMLTextAreaElement & HTMLSelectElement>(`#${id}`);
const ALL_STEPS: [id: string, title: Key][] = [
  ['server', 'setup.step.server'], ['model', 'setup.step.model'], ['name', 'setup.step.name'], ['character', 'setup.step.character'],
  ['voice', 'setup.step.voice'], ['you', 'setup.step.you'], ['talk', 'setup.step.talk'], ['done', 'setup.step.done'],
];
/** The voice from a recording speaks only on a Mac, on Linux the server speaks */
const STEPS = ALL_STEPS.filter(([id]) => id !== 'voice' || window.wording.now.system === 'mac');

/** Of the app. The server has to speak it too before the window goes on */
let { language } = window.wording.now;
let server: ServerSetup | null = null;
let old: OldServer | null = null;
let app: AppChoices;
let models: Model[] = [];
let step = 0;
/** What a ready character fills in */
const TEXTS = ['text', 'interests', 'avoid'] as const;
/** The furthest step reached: those before it can be opened from the list */
let reached = 0;
let manner: Record<string, string> = {};
let forms: Record<string, string> = {};
/** Who the companion is and in which gender it speaks. '': the person has not said it yet */
let kind: 'woman' | 'man' | 'other' | '' = '';
let gender: Gender | '' = '';
let localVoice: Record<Gender, boolean> = { female: false, male: false };
let pronoun = '';
let incognitoOwn = false;
/** Which letter of the name is stressed */
let stress: number | undefined;
/** What the window filled in by itself, to change it again when the answer it came from changes */
const suggested = new Map<string, string>();

// --- Small pieces ---

function press(group: Element, value: string) {
  for (const button of group.querySelectorAll<HTMLButtonElement>('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.value === value));
  }
}

/** Fills a field the person has not written into, or one that still holds the last suggestion */
function suggest(id: string, value: string) {
  const field = input(id);
  if (!value || (field.value.trim() && field.value !== suggested.get(id))) return;
  field.value = value;
  suggested.set(id, value);
}

function later(run: () => void, ms = 350) {
  let timer: ReturnType<typeof setTimeout>;
  return () => { clearTimeout(timer); timer = setTimeout(run, ms); };
}

// --- The language ---

$('#language').replaceChildren(...LANGUAGES.map(({ id, title }) => {
  const button = el('button', { type: 'button', textContent: title, onclick: () => void speak(id) });
  button.dataset.value = id;
  return button;
}));

/** All the words of the window that do not come from the server */
function write() {
  useSystem(window.wording.now.system);
  useLanguage(language);
  fillPage();
  press($('#language'), language);
  // What a language does not need has an empty title in its pack: name forms, the level of Swedish
  for (const title of document.querySelectorAll<HTMLElement>('label.field > span:first-child')) title.parentElement!.hidden = !title.textContent;
  greet();
  showServers();
  showForm();
  if (shown && view === 'installing') showInstallation(shown);
  showModel();
  showStress();
  showVoices();
  show();
}

function greet() {
  const { name } = server?.character ?? { name: '' };
  $('#hello').textContent = t(server?.set_up ? 'setup.hello.again' : 'setup.hello', { name });
  $('#hello-text').textContent = t(server?.set_up ? 'setup.hello.again.text' : 'setup.hello.text', { name });
}

function speak(next: Language) {
  language = next;
  setupApi.speak(language);
  tell('');
  write();
  return matchServer();
}

const mismatch = () => Boolean(server) && server!.person.language !== language;

function showServerLanguage(now: ServerLanguage | null) {
  const { model, progress = '', busy = false, available } = now ?? {};
  const size = available?.[language];
  const [, have, total] = /([\d.]+) of ([\d.]+)/.exec(progress) ?? [];
  $('#server-language-text').textContent = !busy
    ? [t('setup.language.other'), size === undefined ? t('setup.language.old') : size ? t('setup.language.size', { size }) : ''].join(' ').trim()
    : model && total ? t('install.downloaded', { model, have, total }) : model || t('setup.language.changing');
  const bar = $<HTMLProgressElement>('#language-progress');
  bar.hidden = !busy;
  if (total) Object.assign(bar, { max: Number(total), value: Number(have) });
  else bar.removeAttribute('value');
  $('#change-language').parentElement!.hidden = busy || size === undefined;
  for (const button of $('#language').querySelectorAll('button')) button.disabled = busy;
}

let watching = false;
/** Shows what the server of another language needs and waits while it changes. ask: the person has said yes */
async function matchServer(ask = false) {
  $('#server-language').hidden = !mismatch();
  if (!mismatch() || watching) return;
  watching = true;
  const country = input('country').value && new Intl.DisplayNames([t('locale')], { type: 'region' }).of(input('country').value);
  let now = await (ask ? setupApi.changeLanguage({ language, country: country || '' }) : setupApi.serverLanguage());
  const changing = now?.busy;
  for (let silent = 0; now?.busy && silent < 20; silent++) {
    showServerLanguage(now);
    await new Promise((next) => { setTimeout(next, 1000); });
    const said = await setupApi.serverLanguage();
    if (said) [now, silent] = [said, 0];
  }
  showServerLanguage(now?.busy ? { ...now, busy: false } : now);
  watching = false;
  if (changing && now?.busy) return void tell(t('setup.server.lost'));
  if (now?.problem && (ask || changing)) tell(now.problem === 'no-internet' ? t('install.problem.no-internet') : t('setup.language.failed', { error: now.problem }));
  if (!now || now.language === server?.person.language) return;
  const start = await setupApi.start();
  filledFrom = ''; // its characters are in the other language now
  keepReady(() => fill(start));
  showCharacter();
  showServers();
}
$('#change-language').onclick = () => { tell(''); void matchServer(true); };

// --- The server ---

/** The server the fields were filled from */
let filledFrom = '';

function fill(start: SetupStart) {
  ({ server, models, old } = start);
  app ??= start.app;
  ({ localVoice } = start);
  showApp();
  showModel();
  if (server && filledFrom !== start.address) {
    fillFromServer(server);
    filledFrom = start.address;
  }
  greet();
  tell('');
  show();
  void matchServer();
}

let found: FoundServer[] = [];
let looking = false;
/** The server that waits for its code */
let asked: FoundServer | undefined;

function showServers() {
  $('#server-dot').className = `dot ${looking ? '' : found.length ? 'on' : 'off'}`;
  $('#server-state').textContent = t(looking ? 'setup.server.looking' : found.length ? 'setup.server.choose' : 'setup.server.none');
  $<HTMLButtonElement>('#search-again').disabled = looking;
  $('#servers').replaceChildren(...found.map((one) => {
    const chosen = Boolean(server) && one.address === filledFrom;
    const state = t(chosen ? 'setup.server.used' : one.state === 'ready' ? 'setup.server.ready' : one.state === 'code' ? 'setup.server.code' : 'setup.server.refused');
    const card = el('button', { className: 'card', onclick: () => void useServer(one) }, el('strong', { textContent: one.title }),
      el('span', { textContent: state }), el('span', { textContent: new URL(one.address).host }));
    card.setAttribute('aria-pressed', String(chosen));
    return card;
  }));
  $('#server-code').hidden = !asked;
  $('#old-server').hidden = !old;
  if (!old) return;
  const offer = t('update.offer', { from: old.from || t('update.before'), to: old.to });
  $('#old-server-text').textContent = old.by === 'app' ? offer : `${offer} ${t(old.by === 'docker' ? 'update.docker' : 'update.hand')}`;
  $('#update-server').parentElement!.hidden = old.by !== 'app';
}

async function lookForServers() {
  looking = true;
  showServers();
  found = await setupApi.findServers();
  looking = false;
  showServers();
}

async function connect(address: string): Promise<boolean> {
  tell('');
  const start = await setupApi.connect(address);
  if (!start) return !tell(t('setup.server.wrong-code'));
  fill(start);
  // The certificate is the right one, but the key after it is not: the server does not let in
  if (!start.server) return !tell(t(address.includes('#') ? 'setup.server.wrong-code' : 'setup.server.lost'));
  asked = undefined;
  // Typed by hand: it was not among those found
  if (!found.some((one) => one.address === start.address)) {
    found = [...found, { address: start.address, title: new URL(start.address).hostname, state: 'ready', used: true }];
  }
  showServers();
  return true;
}

async function useServer(one: FoundServer) {
  asked = one.state === 'code' ? one : undefined;
  if (one.state === 'ready') return void await connect(one.address);
  if (one.state === 'refused') tell(t('setup.server.refused.hint', { name: one.title }));
  else tell('');
  $('#server-code-hint').textContent = t('setup.server.code.hint', { name: one.title });
  showServers();
  if (asked) input('code').focus();
}
$('#search-again').onclick = () => void lookForServers();
$('#use-code').onclick = async () => {
  const code = input('code').value.trim().replace(/^.*#/, ''); // the whole address is pasted as well
  if (code && asked && await connect(`${asked.address}#${code}`)) input('code').value = '';
};
$('#connect').onclick = () => {
  const address = serverAddress(input('address').value);
  if (address) void connect(address);
  else tell(t('setup.server.wrong'));
};

// --- A new server ---

type View = 'choose-server' | 'new-server' | 'installing';
let view: View = 'choose-server';
let there = false;
/** The new version goes over the server in use */
let updating = false;
let talkModel = '';

function showView(next: View) {
  view = next;
  for (const id of ['choose-server', 'new-server', 'installing']) $(`#${id}`).hidden = id !== view;
  $('#hello-text').hidden = view !== 'choose-server';
  tell('');
  show();
}

function showForm() {
  $('#new-server-title').textContent = t(updating ? 'update.title' : there ? 'install.there' : 'install.here');
  $('#there-lead').textContent = t(updating ? 'update.there.lead' : 'install.there.lead');
  $('#look').textContent = t(updating ? 'update.start' : 'install.look');
}

async function newServer(elsewhere: boolean, update = false) {
  [there, updating] = [elsewhere, update];
  showForm();
  $('#there').hidden = !there;
  for (const part of document.querySelectorAll<HTMLElement>('[data-elsewhere]')) part.hidden = !there;
  input('computer-password').value = '';
  $('#computer').hidden = true;
  showView('new-server');
  if (!there) return look(true);
  const computers = await setupApi.computers();
  $('#computers').replaceChildren(...computers.map(({ host, title, user }) => {
    const button = el('button', { type: 'button', textContent: title, onclick: () => {
      input('computer-host').value = host;
      input('computer-user').value = user;
      press($('#computers'), host);
    } });
    button.dataset.value = host;
    return button;
  }));
  if (!updating || !old) return;
  const known = computers.find(({ host, address }) => [host, address].includes(old!.host));
  input('computer-host').value = known?.host ?? old.host;
  input('computer-user').value = known?.user ?? '';
  if (known) press($('#computers'), known.host);
  await look(true); // with a key nothing has to be typed
}

/** first: the person has not typed anything yet, so nothing they wrote is wrong */
async function lookToUpdate(first: boolean): Promise<string> {
  const password = input('computer-password').value;
  const looked = there ? await setupApi.lookToUpdate(input('computer-host').value.trim(), input('computer-user').value, password) : await setupApi.lookToUpdate('', '', password);
  if ('problem' in looked) return t(first && looked.problem === 'login' ? 'update.login' : PROBLEMS[looked.problem]);
  if (!looked.needsPassword) return '';
  $('#there').hidden = false;
  return t('update.sudo');
}

async function look(first = false) {
  const button = $<HTMLButtonElement>('#look');
  button.disabled = true;
  $('#computer').hidden = true;
  $('#looking').hidden = false;
  tell('');
  if (updating) {
    const wrong = await lookToUpdate(first);
    button.disabled = false;
    $('#looking').hidden = true;
    return wrong ? void tell(wrong) : setupApi.update();
  }
  const address = input('computer-host').value.trim();
  const looked = there ? await setupApi.lookAt(address, input('computer-user').value, input('computer-password').value) : await setupApi.lookAt('', '', input('computer-password').value);
  button.disabled = false;
  $('#looking').hidden = true;
  if ('problem' in looked) return void tell(t(PROBLEMS[looked.problem]));
  const { computer, models: talk, start } = looked;
  if (start) {
    fill(start);
    showView('choose-server');
    tell(t('install.there.already'), true);
    return void lookForServers();
  }
  showComputer(computer, talk);
}

function showComputer(computer: Computer, talk: TalkModel[]) {
  const gb = (size: number) => t('install.gb', { size: Math.round(size) });
  const mac = !there || computer.system.startsWith('macOS');
  const facts: [Key, string][] = [
    ['install.system', [computer.name, computer.system].filter(Boolean).join(', ')],
    [mac ? 'install.chip' : 'install.card', computer.chip || t('install.card.none')],
    ...(computer.modelsGb ? [['install.memory', gb(computer.modelsGb)] as [Key, string]] : []),
    ['install.disk', gb(computer.freeGb)],
  ];
  $('#computer-facts').replaceChildren(...facts.flatMap(([title, text]) => [el('dt', { textContent: t(title) }), el('dd', { textContent: text })]));
  const room = talk.filter((model) => spaceFor(model, computer) <= computer.freeGb);
  talkModel = bestModel(room.length ? room : talk, computer.modelsGb).id;
  const words = { tested: 'install.model.tested', fits: 'install.model.fits', slow: 'install.model.slow' } as const;
  $('#talk-models').replaceChildren(...talk.map((model) => {
    const card = el('button', { className: 'card', disabled: spaceFor(model, computer) > computer.freeGb, onclick: () => { talkModel = model.id; press($('#talk-models'), talkModel); } },
      el('strong', { textContent: model.title }),
      el('span', { textContent: t('install.model.size', { size: Math.round(model.diskGb) }) + t(words[fitOf(model, computer.modelsGb)]) }));
    card.dataset.value = model.id;
    return card;
  }));
  press($('#talk-models'), talkModel);
  $('#computer').hidden = false;
  $('#computer').scrollIntoView({ block: 'end' });
  const locked = computer.needsPassword && !input('computer-password').value;
  $<HTMLButtonElement>('#install').disabled = Boolean(computer.problem) || locked;
  if (computer.problem) tell(t(PROBLEMS[computer.problem]));
  else if (locked) {
    $('#there').hidden = false; // here only the password is asked for
    tell(t('install.sudo'));
  }
}

/** What went wrong. Before the change of versions the old server has not noticed anything, and that is worth saying */
const whatWrong = (now: Installation, problem: Problem) =>
  (now.update && mayStop(now) ? `${t(PROBLEMS[problem])} ${t('update.safe')}` : t(PROBLEMS[problem]));

let shown: Installation | undefined;
function showInstallation(now: Installation) {
  shown = now;
  if (view !== 'installing') showView('installing');
  const { computer: name, update } = now;
  $('#installing-title').textContent = name ? t(update ? 'update.where.there' : 'install.where.there', { name }) : t(update ? 'update.where.here' : 'install.where.here');
  $('#install-time').textContent = t(update ? 'update.time' : 'install.time');
  const stages = stagesOf(now);
  const at = now.stage === 'done' ? stages.length : stages.indexOf(now.stage);
  $('#stages').replaceChildren(...stages.map((stage, i) => {
    const row = el('li', { className: i < at ? 'done' : i === at ? (now.running ? 'now' : 'now failed') : '' }, t(STAGE_TEXTS[stage]));
    if (i === at && now.total) {
      const { model, have, total } = now;
      row.append(el('small', { textContent: model ? t('install.downloaded', { model, have, total }) : `${have} %` }), el('progress', { max: total, value: have }));
    } else if (i === at && now.running && now.lines.length) {
      row.append(el('small', { textContent: now.lines.at(-1) })); // it is alive
    }
    return row;
  }));
  $('#install-stop').hidden = !now.running || !mayStop(now);
  $('#install-again').hidden = $('#install-leave').hidden = now.running;
  $('#install-lines').textContent = now.lines.join('\n');
  if (now.running) return;
  if (now.problem) return void tell(whatWrong(now, now.problem));
  setupApi.forgetInstallation();
  void setupApi.start().then((start) => {
    fill(start);
    showView('choose-server');
    void lookForServers();
    if (update) return void tell(t('update.done'), true);
    go(1);
    tell(t('install.done'), true);
  });
}

function leaveInstallation() {
  setupApi.forgetInstallation();
  showView('choose-server');
  void lookForServers();
}
$('#install-here').onclick = () => void newServer(false);
$('#install-there').onclick = () => void newServer(true);
$('#install-back').onclick = () => showView('choose-server');
$('#install-leave').onclick = leaveInstallation;
$<HTMLFormElement>('#there').onsubmit = (e) => { e.preventDefault(); void look(); };
$('#install').onclick = () => setupApi.install(talkModel);
$('#install-again').onclick = () => { if (shown?.update) setupApi.update(); else setupApi.install(talkModel); };
$('#install-stop').onclick = () => { if (confirm(t(shown?.update ? 'update.stop.sure' : 'install.stop.sure'))) setupApi.stopInstalling(); };
$('#update-server').onclick = () => { if (old) void newServer(Boolean(old.host), true); };
setupApi.onInstallation(showInstallation);

function fillFromServer({ character, person, private_names: names, manner: choices }: ServerSetup) {
  input('her-name').value = character.name;
  forms = character.forms;
  input('her-to').value = forms.to ?? '';
  input('her-with').value = forms.with ?? '';
  input('her-latin').value = character.latin_name;
  suggested.set('her-to', forms.to ?? '').set('her-with', forms.with ?? '').set('her-latin', character.latin_name);
  input('her-heard').value = character.heard_as.join(', ');
  showForms();

  $('#manner').replaceChildren(...choices.map(({ id, title, options }) => {
    const group = el('div', { className: 'segments' }, ...options.map((option) => {
      const button = el('button', { textContent: option.title, onclick: () => choose(id, option.id) });
      button.dataset.value = option.id;
      return button;
    }));
    group.dataset.manner = id;
    return el('div', { className: 'choice' }, el('span', { className: 'label', textContent: title }), group);
  }));
  for (const field of ['usual', 'interests', 'avoid', 'incognito'] as const) input(field).value = character[field];
  manner = { ...character.manner };
  incognitoOwn = Boolean(character.incognito);
  input('kind-who').value = character.kind;
  gender = character.gender;
  chooseKind(!gender ? '' : character.kind ? 'other' : gender === 'male' ? 'man' : 'woman');

  input('your-name').value = person.name;
  pronoun = person.pronoun;
  press($('#pronoun'), pronoun);
  stress = stressIn(person.stressed_names, person.name);
  showStress();
  const regions = new Intl.DisplayNames([t('locale')], { type: 'region' });
  const countries = COUNTRIES.map((code) => [regions.of(code) ?? code, code]).sort(([a], [b]) => a.localeCompare(b, t('locale')));
  input('country').replaceChildren(new Option('—', ''), ...countries.map(([name, code]) => new Option(name, code)));
  input('country').value = person.home_town.country;
  const zones = Intl.supportedValuesOf('timeZone');
  const zone = person.time_zone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  input('zone').replaceChildren(...[...new Set([zone, ...zones])].map((name) => new Option(name.replaceAll('_', ' '), name)));
  input('zone').value = zone;
  input('town').value = person.home_town.name;
  input('town-local').value = person.home_town.local;
  input('town-heard').value = person.home_town.heard_as.join(', ');
  input('signature').value = person.signature;
  input('emergency').value = person.emergency_number;
  input('in-country').value = person.in_country;
  suggested.set('emergency', person.emergency_number).set('in-country', person.in_country);
  input('swedish').value = person.swedish_level;
  input('private-names').value = names.join(', ');
}

// --- Who the companion is, the name and the character ---

/** The ready characters for the one that was chosen */
const ready = () => (server ? readyFor(server.ready, gender || 'female', kind !== 'other') : []);

/** A ready character that nobody has changed goes on in the other gender or language; for a dog instead of a woman there is none */
function keepReady(change: () => void) {
  const begun = ready().find((one) => one.id !== 'blank' && one.text.trim() === input('usual').value.trim());
  change();
  if (!begun) return;
  const same = ready().find((one) => one.id === begun.id);
  for (const field of TEXTS) input(field === 'text' ? 'usual' : field).value = same?.[field].trim() ?? '';
  if (!same) manner = {};
}

/** The gender changes the words of the whole window, and which characters are offered */
function chooseKind(next: typeof kind, of: Gender | '' = next === 'woman' ? 'female' : next === 'man' ? 'male' : gender) {
  keepReady(() => { [kind, gender] = [next, of]; });
  press($('#kind'), kind);
  press($('#gender'), gender);
  $('#other-kind').hidden = kind !== 'other';
  $('#name-hint').hidden = !gender;
  useGender(gender || 'female');
  fillPage();
  const facts = server?.facts;
  $('#about-hint').textContent = facts ? t('setup.you.about.known', { count: facts }) : t('setup.you.about.hint');
  showApp();
  $('#ready').replaceChildren(...ready().map((one) => {
    const card = el('button', { className: 'card', onclick: () => begin(one) }, el('strong', { textContent: one.title }), el('span', { textContent: one.about }));
    card.dataset.value = one.id;
    return card;
  }));
  showCharacter();
}
for (const button of $('#kind').querySelectorAll('button')) {
  button.onclick = () => {
    tell('');
    chooseKind(button.dataset.value as typeof kind);
    input(kind === 'other' ? 'kind-who' : 'her-name').focus();
  };
}
for (const button of $('#gender').querySelectorAll('button')) {
  button.onclick = () => { tell(''); chooseKind('other', button.dataset.value as Gender); };
}

const showForms = () => {
  const name = input('her-name').value.trim();
  $('#her-forms').textContent = name
    ? t('setup.name.forms', { name, to: input('her-to').value || name, with: input('her-with').value || name }) : '';
};

const askForms = later(async () => {
  const name = input('her-name').value.trim();
  const answer = await setupApi.suggest({ name });
  if (name !== input('her-name').value.trim()) return;
  forms = answer.forms;
  suggest('her-to', forms.to ?? name);
  suggest('her-with', forms.with ?? name);
  suggest('her-latin', answer.latin);
  // How the old name is misheard says nothing about the new one
  const { name: old, heard_as: heard } = server!.character;
  if (name !== old && input('her-heard').value === heard.join(', ')) input('her-heard').value = '';
  showForms();
});
input('her-name').oninput = () => { askForms(); showForms(); };
input('her-to').oninput = input('her-with').oninput = showForms;

/** Begins with a ready character. What the person wrote is not thrown away without a question */
function begin(one: ReadyCharacter) {
  const written = (field: typeof TEXTS[number]) => input(field === 'text' ? 'usual' : field).value.trim();
  const own = TEXTS.some((field) => written(field) && !ready().some((other) => other[field].trim() === written(field)));
  if (own && !confirm(t('setup.character.replace'))) return;
  for (const field of TEXTS) input(field === 'text' ? 'usual' : field).value = one[field].trim();
  manner = { ...one.manner };
  showCharacter();
  if (!one.text) input('usual').focus();
}

/** A second press takes the choice back: then it is as the text says */
function choose(id: string, value: string) {
  if (manner[id] === value) delete manner[id];
  else manner[id] = value;
  showCharacter();
}

function showCharacter() {
  const text = input('usual').value.trim();
  press($('#ready'), (text && ready().find((one) => one.text.trim() === text)?.id) || ''); // nothing is chosen for the person
  for (const group of document.querySelectorAll<HTMLElement>('[data-manner]')) press(group, manner[group.dataset.manner!] ?? '');
  press($('#incognito-same'), incognitoOwn ? 'other' : 'same');
  $('#incognito-own').hidden = !incognitoOwn;
}
input('usual').oninput = showCharacter;
for (const button of $('#incognito-same').querySelectorAll('button')) {
  button.onclick = () => {
    incognitoOwn = button.dataset.value === 'other';
    if (incognitoOwn && !input('incognito').value.trim()) input('incognito').value = input('usual').value;
    showCharacter();
  };
}
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-file]')) {
  button.onclick = async () => {
    const text = await setupApi.pickText();
    if (!text) return;
    input(button.dataset.file!).value = text;
    // A whole text of somebody's own says everything itself
    if (button.dataset.file === 'usual') {
      manner = {};
      input('interests').value = input('avoid').value = '';
    }
    showCharacter();
  };
}

// --- The model ---

/** Without the empty space around her */
async function trimmed(url: string): Promise<string> {
  const img = new Image();
  img.src = url;
  await img.decode();
  const canvas = el('canvas', { width: img.width, height: img.height });
  const paint = canvas.getContext('2d', { willReadFrequently: true })!;
  paint.drawImage(img, 0, 0);
  const { data } = paint.getImageData(0, 0, img.width, img.height);
  let [left, top, right, bottom] = [img.width, img.height, -1, -1];
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 20) continue;
    const x = (i >> 2) % img.width;
    const y = Math.floor((i >> 2) / img.width);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = y;
  }
  if (right < 0) return ''; // she has not appeared yet
  Object.assign(canvas, { width: right - left + 1, height: bottom - top + 1 });
  paint.drawImage(img, -left, -top);
  return canvas.toDataURL();
}

async function showPicture() {
  const whole = await setupApi.picture();
  const picture = whole && await trimmed(whole);
  for (const img of document.querySelectorAll<HTMLImageElement>('.portrait')) {
    if (picture) img.src = picture;
    img.hidden = !picture;
  }
}

function showModel() {
  const [model] = models;
  // Whether she is a woman, a man or a dog is known only after the first time
  showPortrait(server ? model : undefined, Boolean(server?.set_up));
  $('#model').hidden = !model;
  $('#no-model').hidden = Boolean(model);
  if (!model) return;
  $('#model-name').textContent = model.name;
  $('#model-size').textContent = t('setup.model.size', { size: model.megabytes });
}
$('#dress').onclick = () => setupApi.dress();
$('#vroid').onclick = () => setupApi.vroidSite();
$('#choose-model').onclick = $('#other-model').onclick = $('#made-model').onclick = async () => {
  models = await setupApi.chooseModel();
  showModel();
  show();
};
$('#ready-model').onclick = async () => {
  const button = $<HTMLButtonElement>('#ready-model');
  button.disabled = true;
  button.textContent = t('setup.model.ready.loading');
  models = await setupApi.readyModel();
  button.disabled = false;
  button.textContent = t('setup.model.ready');
  showModel();
  show();
};
// After the clothes have changed, and while she loads
setInterval(() => { if (STEPS[step][0] === 'model' && !document.hidden) void showPicture(); }, 1500);

// --- The voice ---

const VOICE_TITLES: Record<VoiceMode, Key> = { usual: 'setup.voice.usual', incognito: 'menu.incognito', lesson: 'menu.lesson' };
const VOICE_PROBLEMS: Record<VoiceProblem, Key> = {
  unreadable: 'setup.voice.problem.unreadable', long: 'setup.voice.problem.long', short: 'setup.voice.problem.short', quiet: 'setup.voice.problem.quiet',
};
let voicesNow: VoicesNow = { engine: false, modes: {} };
/** Recordings picked in this window and not saved yet */
const drafts: Partial<Record<VoiceMode, VoiceDraft & { from: number }>> = {};
/** Without a recording: back to the voice before, or incognito as usual */
const otherVoice: Partial<Record<VoiceMode, 'before' | 'usual'>> = {};
/** What the window waits for: one thing at a time, there is one voice */
let voiceBusy: { mode?: VoiceMode; text: Key } | undefined;
let playing: HTMLAudioElement | undefined;

async function askVoices() {
  const of = gender || 'female';
  const now = await setupApi.voices(of);
  if (of !== (gender || 'female')) return;
  voicesNow = now;
  localVoice = { ...localVoice, [of]: now.engine && Boolean(now.modes.usual?.seconds) };
  showVoices();
  showApp();
}

/** Says what is going on while run works, and lets nothing else begin */
async function busyWith<T>(text: Key, mode: VoiceMode | undefined, run: () => Promise<T>): Promise<T> {
  tell('');
  playing?.pause();
  voiceBusy = { mode, text };
  showVoices();
  try {
    return await run();
  } finally {
    voiceBusy = undefined;
    showVoices();
  }
}

function play(wav: string | null) {
  playing?.pause();
  if (!wav) return void tell(t('setup.voice.silent'));
  playing = new Audio(`data:audio/wav;base64,${wav}`);
  void playing.play().catch(() => tell(t('setup.voice.silent')));
}

function takeVoice(mode: VoiceMode, picked: VoiceDraft | { problem: VoiceProblem } | null, from = 0) {
  if (!picked) return;
  if ('problem' in picked) return void tell(t(VOICE_PROBLEMS[picked.problem]));
  drafts[mode] = { ...picked, from };
  delete otherVoice[mode];
  app = { ...app, voiceEngine: 'mlx' };
  showApp();
}

function voiceCard(mode: VoiceMode, now: { seconds: number; before: boolean }) {
  const draft = drafts[mode];
  const other = otherVoice[mode];
  const source: VoiceSource | undefined = draft ? 'recording' : other === 'before' ? 'before' : !other && now.seconds ? 'now' : undefined;
  const state = draft ? t('setup.voice.new', { seconds: draft.seconds })
    : other === 'before' ? t('setup.voice.earlier')
      : source === 'now' ? t('setup.voice.now', { seconds: now.seconds })
        : t(mode === 'incognito' ? 'setup.voice.as-usual' : 'setup.voice.none');
  const button = (text: Key, onclick: () => void) => el('button', { type: 'button', className: 'btn small', textContent: t(text), disabled: Boolean(voiceBusy), onclick });
  const change = (next?: 'before' | 'usual') => () => {
    tell('');
    delete drafts[mode];
    if (next) otherVoice[mode] = next;
    else delete otherVoice[mode];
    showVoices();
    showApp();
  };
  const buttons = [button('setup.voice.pick', () => void busyWith('setup.voice.listening', mode, () => setupApi.pickVoice(mode)).then((picked) => {
    takeVoice(mode, picked);
    showVoices();
  }))];
  if (source && voicesNow.engine) {
    buttons.push(button('setup.voice.try', () => {
      if (draft && !draft.words.trim()) return void tell(t('setup.need.words'));
      void busyWith('setup.voice.preparing', mode, () => setupApi.tryVoice({ mode, gender: gender || 'female', from: source, words: draft?.words })).then(play);
    }));
  }
  if (draft) buttons.push(button('setup.voice.recording', () => void setupApi.recording(mode).then(play)));
  if (draft || other) buttons.push(button('setup.voice.undo', change()));
  else {
    if (now.before) buttons.push(button('setup.voice.back', change('before')));
    if (mode === 'incognito' && now.seconds) buttons.push(button('setup.voice.like-usual', change('usual')));
  }
  const card = el('div', { className: 'box voice' }, el('strong', { textContent: t(VOICE_TITLES[mode]) }), el('span', { className: 'hint', textContent: state }));
  if (draft && draft.total > draft.seconds + 1) {
    const start = el('input', { type: 'range', min: '0', max: String(Math.max(0, draft.total - 4)), value: String(draft.from), disabled: Boolean(voiceBusy) });
    const label = el('span', { textContent: t('setup.voice.from', { second: draft.from }) });
    start.oninput = () => { label.textContent = t('setup.voice.from', { second: start.value }); };
    start.onchange = () => {
      const from = Number(start.value);
      void busyWith('setup.voice.listening', mode, () => setupApi.cutVoice(mode, from)).then((cut) => {
        takeVoice(mode, cut, from);
        showVoices();
      });
    };
    card.append(el('label', { className: 'field' }, label, start));
  }
  if (draft) {
    const words = el('textarea', { value: draft.words, disabled: Boolean(voiceBusy), oninput: () => { draft.words = words.value; } });
    card.append(el('label', { className: 'field' }, el('span', { textContent: t('setup.voice.words') }), words,
      el('span', { className: 'hint', textContent: t(mode === 'lesson' ? 'setup.voice.words.lesson' : 'setup.voice.words.hint') })));
  }
  card.append(el('div', { className: 'row' }, ...buttons));
  if (voiceBusy?.mode === mode) card.append(el('span', { className: 'hint', textContent: t(voiceBusy.text) }));
  return card;
}

function showVoices() {
  $('#voice-install').hidden = voicesNow.engine;
  $<HTMLButtonElement>('#install-voice').disabled = Boolean(voiceBusy);
  $('#install-voice').textContent = t(voiceBusy && !voiceBusy.mode ? voiceBusy.text : 'setup.voice.install');
  $('#voices').replaceChildren(...VOICE_MODES.flatMap((mode) => {
    const now = voicesNow.modes[mode];
    return now ? [voiceCard(mode, now)] : [];
  }));
}

$('#install-voice').onclick = async () => {
  const problem = await busyWith('setup.voice.installing', undefined, () => setupApi.installVoice());
  await askVoices();
  if (problem) tell(t('setup.voice.not-installed', { error: problem }));
};
setupApi.onVoiceBusy((what) => {
  if (!voiceBusy?.mode) return;
  const text: Key = what === 'download' ? 'setup.voice.downloading' : 'setup.voice.preparing';
  if (voiceBusy.text === text) return;
  voiceBusy = { ...voiceBusy, text };
  showVoices();
});

const wordless = () => VOICE_MODES.some((mode) => drafts[mode] && !drafts[mode].words.trim());

const voiceWishes = (): VoiceWishes => Object.fromEntries(VOICE_MODES.flatMap((mode) => {
  const wish = drafts[mode] ? { from: 'recording', words: drafts[mode].words } : otherVoice[mode] ? { from: otherVoice[mode] } : undefined;
  return wish ? [[mode, wish]] : [];
}));

// --- The person ---

function showStress() {
  const name = input('your-name').value.trim();
  const choices = vowelsOf(name, t('setup.vowels'));
  if (stress !== undefined && !choices.includes(stress)) stress = undefined;
  $('#stress').hidden = choices.length === 0;
  $('#letters').replaceChildren(...[...name].map((letter, i) => {
    if (!choices.includes(i)) return el('i', { textContent: letter });
    const button = el('button', { type: 'button', textContent: letter, onclick: () => { stress = stress === i ? undefined : i; showStress(); } });
    button.setAttribute('aria-pressed', String(stress === i));
    return button;
  }), el('small', { textContent: t('setup.you.stress.hint') }));
}
input('your-name').oninput = showStress;
for (const button of $('#pronoun').querySelectorAll('button')) {
  button.onclick = () => {
    pronoun = pronoun === button.dataset.value ? '' : button.dataset.value!;
    press($('#pronoun'), pronoun);
  };
}
input('country').onchange = async () => {
  const code = input('country').value;
  suggest('emergency', emergencyNumber(code));
  const country = code ? input('country').selectedOptions[0].text : '';
  const answer = await setupApi.suggest({ country });
  if (code === input('country').value) suggest('in-country', answer.in_country);
};

// --- The settings of the app ---

const appFields = () => document.querySelectorAll<HTMLElement>('[data-app]');

function showApp() {
  for (const field of appFields()) {
    const value = app[field.dataset.app as keyof AppChoices];
    if (field instanceof HTMLInputElement) field.checked = Boolean(value);
    else press(field, String(value));
  }
  $('#voice-engine').hidden = !localVoice[gender || 'female'] && !drafts.usual;
  $('#pause').hidden = !app.proactive;
  $('#confirm').hidden = !app.macTools;
}
for (const field of appFields()) {
  const set = (value: unknown) => {
    app = { ...app, [field.dataset.app!]: value };
    showApp();
  };
  if (field instanceof HTMLInputElement) field.onchange = () => set(field.checked);
  else for (const button of field.querySelectorAll('button')) {
    button.onclick = () => set('number' in field.dataset ? Number(button.dataset.value) : button.dataset.value);
  }
}

// --- Steps ---

/** What has to be filled in: the step, the field and what to say */
const NEEDED: [step: string, field: string, problem: Key][] = [
  ['name', 'her-name', 'setup.need.name'], ['character', 'usual', 'setup.need.character'], ['you', 'your-name', 'setup.need.you'],
];

function problemOn(id: string): boolean {
  if (id === 'server' && !server) return tell(t('setup.need.server'));
  if (id === 'server' && mismatch()) return tell(t('setup.need.language'));
  if (id === 'name' && !kind) return tell(t('setup.need.kind'));
  if (id === 'name' && kind === 'other' && !input('kind-who').value.trim()) {
    input('kind-who').focus();
    return tell(t('setup.need.who'));
  }
  if (id === 'name' && !gender) return tell(t('setup.need.gender'));
  if (id === 'voice' && wordless()) return tell(t('setup.need.words'));
  const missing = NEEDED.find(([where, field]) => where === id && !input(field).value.trim());
  if (!missing) return tell('');
  input(missing[1]).classList.add('wrong');
  input(missing[1]).focus();
  return tell(t(missing[2]));
}

/** Says what is wrong at the bottom of the window. Returns whether anything is */
function tell(problem: string, good = false): boolean {
  $('#problem').textContent = problem;
  $('#problem').classList.toggle('good', good);
  $('#problem').hidden = !problem;
  return Boolean(problem);
}
addEventListener('input', (e) => {
  if (e.target instanceof HTMLElement) e.target.classList.remove('wrong');
  tell('');
});

function show() {
  const [id] = STEPS[step];
  reached = server?.set_up ? STEPS.length - 1 : Math.max(reached, step);
  document.documentElement.style.setProperty('--step-progress', `${((step + 1) / STEPS.length) * 100}%`);
  for (const section of document.querySelectorAll<HTMLElement>('[data-step]')) section.hidden = section.dataset.step !== id;
  $('#steps').replaceChildren(...STEPS.map(([, title], i) => {
    const button = el('button', { disabled: i > reached || !server, className: i < step ? 'done' : '', onclick: () => go(i) },
      el('span', { className: 'number', textContent: i < step ? '✓' : String(i + 1) }), t(title));
    if (i === step) button.setAttribute('aria-current', 'step');
    return button;
  }));
  $('#back').hidden = step === 0;
  $('#later').textContent = t(server?.set_up ? 'button.cancel' : 'setup.later');
  $('#next').textContent = t(id === 'done' ? (server?.set_up ? 'setup.save' : 'setup.start') : id === 'model' && !models.length ? 'setup.model.skip' : 'setup.next');
  $('#next').hidden = id === 'server' && view !== 'choose-server';
  if (id === 'done') showSummary();
}

function go(to: number) {
  if (to > step && problemOn(STEPS[step][0])) return;
  tell('');
  playing?.pause();
  step = to;
  show();
  if (STEPS[to][0] === 'voice') void askVoices();
  $('#main').scrollTop = 0;
}

function answers(): ServerAnswers {
  const value = (id: string) => input(id).value.trim();
  const { person } = server!;
  const name = value('your-name');
  // Other names marked by hand in the file stay
  const others = person.stressed_names.filter((marked) => stressIn([marked], person.name) === undefined && stressIn([marked], name) === undefined);
  return {
    character: {
      name: value('her-name'),
      gender,
      kind: kind === 'other' ? value('kind-who') : '',
      forms: { ...forms, to: value('her-to') || value('her-name'), with: value('her-with') || value('her-name') },
      heard_as: listOf(value('her-heard')),
      latin_name: value('her-latin'),
      manner,
      interests: value('interests'),
      avoid: value('avoid'),
      usual: value('usual'),
      incognito: incognitoOwn ? value('incognito') : '',
    },
    person: {
      ...person,
      name,
      pronoun,
      time_zone: value('zone'),
      signature: value('signature'),
      stressed_names: [...others, ...(stress === undefined ? [] : [withPlus(name, stress)])],
      emergency_number: value('emergency') || '112',
      home_town: { name: value('town'), local: value('town-local'), country: value('country'), heard_as: listOf(value('town-heard')) },
      in_country: value('in-country'),
      swedish_level: value('swedish'),
    },
    private_names: value('private-names').split(/[\s,;]+/).filter(Boolean),
    about: [...document.querySelectorAll<HTMLInputElement>('[data-about]')]
      .filter((field) => field.value.trim())
      .map((field) => `${t(field.dataset.about as Key)}: ${field.value.trim().replace(/\s+/g, ' ')}`),
  };
}

function showSummary() {
  const { character, person, about, private_names: names } = answers();
  const [model] = models;
  $('#done-lead').textContent = t(server!.set_up ? 'setup.done.again' : 'setup.done.lead', { name: character.name });
  const begun = ready().find((one) => one.text.trim() === character.usual);
  const choices = server!.manner.flatMap(({ id, title, options }) => options.filter((option) => option.id === manner[id]).map((option) => `${title.toLowerCase()} ${option.title}`));
  const chosen = (name: keyof AppChoices) => document.querySelector(`[data-app="${name}"] [aria-pressed="true"]`)?.textContent ?? '';
  const rows: [Key, string][] = [
    ['setup.step.name', [character.name, character.kind].filter(Boolean).join(', ')],
    ['setup.step.character', `${begun?.title ?? t('setup.done.own')}${choices.length ? `: ${choices.join(', ')}` : ''}`],
    ['setup.character.incognito', t(character.incognito ? 'setup.character.incognito.other' : 'setup.character.incognito.same')],
    ['setup.step.voice', t(app.voiceEngine === 'server' || !(voicesNow.engine && (drafts.usual || otherVoice.usual || localVoice[gender || 'female']))
      ? 'setup.talk.speaks.server' : Object.keys(voiceWishes()).length ? 'setup.voice.changed' : 'setup.talk.speaks.mac')],
    ['setup.step.model', model ? `${model.name}, ${chosen('height').toLowerCase()}` : t('setup.done.no-model')],
    ['setup.you.name', [person.name, person.home_town.name, person.in_country].filter(Boolean).join(', ')],
    ['setup.you.about', about.join('. ') || '—'],
    ['setup.you.private', names.join(', ') || t('setup.done.no-private')],
    ['menu.talk-mode', chosen('talkMode')],
    ['setup.talk.search', chosen('search')],
  ];
  $('#summary').replaceChildren(...rows.flatMap(([title, text]) => [el('dt', { textContent: t(title) }), el('dd', { textContent: text })]));
}

async function finish() {
  const missing = STEPS.findIndex(([id]) => (id === 'name' && !gender) || (id === 'voice' && wordless()) || NEEDED.some(([where, field]) => where === id && !input(field).value.trim()));
  if (missing >= 0) {
    step = missing;
    show();
    return void problemOn(STEPS[missing][0]);
  }
  const next = $<HTMLButtonElement>('#next');
  next.disabled = true;
  next.textContent = t('setup.saving');
  const result = await setupApi.save({ server: answers(), app, voices: voiceWishes() });
  if (result.ok) return; // the window closes
  next.disabled = false;
  show();
  tell(t('setup.not-saved', { error: result.error }));
}

$('#back').onclick = () => go(step - 1);
$('#next').onclick = () => (step === STEPS.length - 1 ? void finish() : go(step + 1));
$('#later').onclick = () => setupApi.close();

write();
void lookForServers();
void setupApi.start().then((start) => {
  fill(start);
  showServers();
  if (start.installation) showInstallation(start.installation);
  else if (location.hash === '#update' && old?.by === 'app') void newServer(Boolean(old.host), true);
  else if (location.hash === '#model' && server?.set_up) go(1);
});
