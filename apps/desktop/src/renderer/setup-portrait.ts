/** The portrait and the outfits in the step "Model": by them the server draws her. Nothing is shown if its addition for pictures is not there. */
import { type Key, t } from '../i18n/index.ts';
import { type AlbumState, type Model, modelId, type PortraitDraft } from '../setup.ts';
import { $, el } from './dom.ts';

const { setupApi } = window;
const input = (id: string) => $<HTMLInputElement & HTMLTextAreaElement>(`#${id}`);

let model = '';
let known = false;
let album: AlbumState | null = null;
let draft: PortraitDraft | null = null;
/** What is being done now */
let doing: Key | '' = '';
let problem: Key | '' = '';
let stopped = false;
/** Pictures of the album by their ids, asked for once */
let pictures = new Map<string, string>();

/** now: her 3D model, if there is one and a server. setUp: the server knows who she is */
export function showPortrait(now: Model | undefined, setUp: boolean) {
  model = now ? modelId(now) : '';
  known = setUp;
  show();
  if (now) void look();
}

async function look() {
  const { status, data } = await setupApi.album('GET', '');
  await use(status === 200 ? data as AlbumState : null);
}

async function use(next: AlbumState | null) {
  album = next?.installed ? next : null;
  const wanted = album?.portrait ? ['portrait', ...album.outfits.map(({ id }) => id)] : [];
  const loaded = await Promise.all(wanted.map(async (id) => [id, pictures.get(id) || await setupApi.albumPicture(id)] as const));
  pictures = new Map(loaded);
  show();
}

function show() {
  $('#portrait').hidden = !model || !album;
  if (!album) return;
  const has = album.portrait;
  $('#portrait-later').hidden = known;
  $('#portrait-busy').hidden = !doing;
  if (doing) $('#portrait-doing').textContent = t(doing);
  $('#portrait-problem').hidden = !problem;
  if (problem) $('#portrait-problem').textContent = t(problem);
  $('#portrait-other').hidden = !known || !has || album.model === model || Boolean(draft);
  $('#portrait-draft').hidden = !draft;
  $('#portrait-now').hidden = !has || Boolean(draft);
  $('#portrait-make').hidden = !known || Boolean(draft);
  $('#portrait-make').textContent = t(has ? 'setup.portrait.new' : 'setup.portrait.make');
  $('#portrait-make').classList.toggle('main', !has || album.model !== model);
  for (const one of $('#portrait').querySelectorAll<HTMLButtonElement>('button, input, textarea')) one.disabled = Boolean(doing) && one.id !== 'portrait-stop';
  if (draft) {
    $<HTMLImageElement>('#draft-picture').src = draft.picture ? `data:image/png;base64,${draft.picture}` : '';
    $('#draft-picture').hidden = !draft.picture;
    $('#draft-accept').hidden = !draft.picture;
  }
  if (!has) return;
  $<HTMLImageElement>('#portrait-picture').src = pictures.get('portrait') ?? '';
  $('#outfits').replaceChildren(...album.outfits.map(({ id, name, worn }) => {
    const card = el('button', { className: 'card', disabled: Boolean(doing), onclick: () => { if (!worn) void run('setup.portrait.saving', 'POST', `outfits/${id}`); } },
      el('img', { src: pictures.get(id) ?? '', alt: '' }), el('strong', { textContent: name }), el('span', { textContent: worn ? t('setup.portrait.worn') : '' }));
    card.setAttribute('aria-pressed', String(worn));
    const drop = el('button', { className: 'btn link small', disabled: Boolean(doing), hidden: worn, textContent: t('setup.portrait.drop'), onclick: () => {
      if (confirm(t('setup.portrait.drop.sure', { name }))) void run('setup.portrait.saving', 'DELETE', `outfits/${id}`);
    } });
    return el('div', {}, card, drop);
  }));
}

/** One request at a time. true: it worked */
async function run(what: Key, method: 'POST' | 'DELETE', path: string, body: object = {}): Promise<boolean> {
  if (doing) return false;
  [doing, problem, stopped] = [what, '', false];
  show();
  const { status, data } = await setupApi.album(method, path, body);
  doing = '';
  if (status !== 200) {
    problem = stopped ? '' : status === 409 ? 'setup.portrait.busy' : status === 422 ? 'setup.portrait.refused' : 'setup.portrait.failed';
    show();
    return false;
  }
  if ('installed' in data) await use(data as AlbumState);
  else {
    draft = data as PortraitDraft;
    input('draft-look').value = draft.look;
    input('draft-clothes').value = draft.clothes;
    input('draft-words').value = '';
    show();
  }
  return true;
}

async function make() {
  problem = '';
  const images = await setupApi.shots();
  if (!images) {
    problem = 'setup.portrait.no-shots';
    return show();
  }
  if (await run('setup.portrait.looking', 'POST', 'describe', { images, model })) await redraw();
}

const redraw = () => run('setup.portrait.drawing', 'POST', 'again', { look: input('draft-look').value, clothes: input('draft-clothes').value, words: input('draft-words').value });

$('#portrait-make').onclick = () => void make();
$('#draft-again').onclick = () => void redraw();
$('#portrait-correct').onclick = async () => {
  // The same description, to be changed by words
  draft = { look: album!.look, clothes: album!.outfits.find(({ worn }) => worn)?.clothes ?? '', picture: '' };
  await setupApi.album('POST', 'forget');
  input('draft-look').value = draft.look;
  input('draft-clothes').value = draft.clothes;
  input('draft-words').value = '';
  show();
  input('draft-words').focus();
};
$('#draft-accept').onclick = async () => {
  if (album?.portrait && !confirm(t('setup.portrait.accept.sure'))) return;
  const before = draft;
  pictures.clear();
  draft = null;
  if (await run('setup.portrait.keeping', 'POST', 'accept')) return;
  draft = before; // nothing is lost: it can be accepted again
  show();
};
$('#draft-cancel').onclick = () => {
  draft = null;
  problem = '';
  show();
};
$('#portrait-stop').onclick = () => {
  stopped = true;
  void setupApi.album('POST', 'cancel');
};
$('#outfit-draw').onclick = async () => {
  const words = input('outfit-words').value.trim();
  if (words.length > 1 && await run('setup.portrait.drawing', 'POST', 'outfits', { words })) input('outfit-words').value = '';
};
