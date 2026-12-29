import { t } from '../i18n/index.ts';
import type { ChatApi, ChatMessage, ChatSnapshot, TalkMode } from '../settings';
import { followWording } from './page-texts';
import { showPicture } from './picture-message';

declare global {
  interface Window { chatApi: ChatApi }
}

const { chatApi } = window;

const shellEl = document.querySelector<HTMLElement>('.shell')!;
const faceEls = [...document.querySelectorAll<HTMLImageElement>('.face img')];
const tagEl = document.querySelector<HTMLElement>('#tag')!;
const hintEl = document.querySelector<HTMLElement>('#hint')!;
const hintDetailEl = document.querySelector<HTMLElement>('#hint-detail')!;
const clearBtn = document.querySelector<HTMLButtonElement>('#clear')!;
const nameEl = document.querySelector<HTMLElement>('#name')!;
const dotEl = document.querySelector<HTMLElement>('#dot')!;
const statusEl = document.querySelector<HTMLElement>('#status')!;
const quietBanner = document.querySelector<HTMLElement>('#quiet-banner')!;
const workBanner = document.querySelector<HTMLElement>('#work-banner')!;
const offlineBanner = document.querySelector<HTMLElement>('#offline-banner')!;
const messagesEl = document.querySelector<HTMLElement>('#messages')!;
const emptyEl = document.querySelector<HTMLElement>('#empty')!;
const typingEl = document.querySelector<HTMLElement>('#typing')!;
const inputEl = document.querySelector<HTMLTextAreaElement>('#input')!;
const sendBtn = document.querySelector<HTMLButtonElement>('#send')!;
const stopBtn = document.querySelector<HTMLButtonElement>('#stop')!;
const modeButtons = [...document.querySelectorAll<HTMLButtonElement>('.mode-btn')];

followWording();

let current: ChatSnapshot = {
  character: { name: '', to: '', with: '', gender: 'female' },
  messages: [],
  talkMode: 'voice',
  quiet: false,
  mode: '',
  state: 'offline',
  working: '',
  incognito: false,
};

/** Messages of one side closer than this stand together, with one time under them */
const TOGETHER_MS = 3 * 60_000;

const emptyHints = (her: string): Record<TalkMode, { title: string; detail: string }> => ({
  voice: {
    title: t('chat.hint.voice'),
    detail: t('chat.hint.voice.detail'),
  },
  text_voice: {
    title: t('chat.hint.text_voice', { her }),
    detail: t('chat.hint.text_voice.detail', { her }),
  },
  text: {
    title: t('chat.hint.text'),
    detail: t('chat.hint.text.detail', { her }),
  },
});

function statusLabel(snap: ChatSnapshot): string {
  if (snap.quiet) return t('menu.quiet');
  switch (snap.state) {
    case 'offline': return t('chat.state.offline');
    case 'listening': return t('chat.state.listening');
    case 'thinking': return t('chat.state.thinking');
    case 'speaking': return t(snap.talkMode === 'text' ? 'chat.state.answering' : 'chat.state.speaking');
    default: return t('chat.state.idle');
  }
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function isNearBottom(): boolean {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 48;
}

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function syncMessages(messages: ChatMessage[]) {
  const pinBottom = isNearBottom();
  const existing = new Map<string, HTMLElement>();
  for (const el of messagesEl.querySelectorAll<HTMLElement>('.msg[data-id]')) {
    existing.set(el.dataset.id!, el);
  }

  const wantedIds = new Set(messages.map((m) => m.id));
  for (const [id, el] of existing) {
    if (!wantedIds.has(id)) el.remove();
  }

  for (const [i, msg] of messages.entries()) {
    let el = existing.get(msg.id);
    if (!el) {
      el = document.createElement('div');
      el.className = `msg ${msg.role}`;
      el.dataset.id = msg.id;
      const body = document.createElement('div');
      body.className = 'msg-body';
      el.appendChild(body);
      if (msg.role !== 'system') {
        const time = document.createElement('span');
        time.className = 'msg-time';
        time.textContent = formatTime(msg.at);
        el.appendChild(time);
      }
      messagesEl.insertBefore(el, typingEl);
      if (msg.picture) showPicture(el, msg, chatApi, () => { if (pinBottom) scrollToBottom(); });
    }
    const body = el.querySelector<HTMLElement>('.msg-body')!;
    if (body.textContent !== msg.text) {
      body.textContent = msg.text;
    }
    const next = messages[i + 1];
    el.classList.toggle('joined', next?.role === msg.role && next.at - msg.at < TOGETHER_MS);
  }

  const hint = emptyHints(current.character.name)[current.talkMode];
  emptyEl.hidden = messages.length > 0;
  if (messages.length === 0) {
    hintEl.textContent = hint.title;
    hintDetailEl.textContent = hint.detail;
  }
  clearBtn.disabled = messages.length === 0;

  const hasStreaming = messages.at(-1)?.role === 'assistant' && Boolean(messages.at(-1)?.streaming);
  typingEl.hidden = current.state !== 'thinking' || hasStreaming;

  if (messages.length === 0) messagesEl.scrollTop = 0;
  else if (pinBottom) scrollToBottom();
}

function updateComposerState() {
  const disabled = current.quiet || current.state === 'offline';
  inputEl.disabled = disabled;
  if (current.quiet) {
    inputEl.placeholder = t('chat.input.quiet');
  } else if (current.state === 'offline') {
    inputEl.placeholder = t('chat.input.offline');
  } else if (current.mode === 'teacher') {
    inputEl.placeholder = t('chat.input.lesson');
  } else {
    inputEl.placeholder = t('chat.input', { to: current.character.to });
  }
  sendBtn.disabled = disabled || !inputEl.value.trim();
  const busy = current.state === 'thinking' || current.state === 'speaking';
  stopBtn.hidden = !busy;
  // One button in the field: stop while there is nothing to send
  sendBtn.hidden = busy && sendBtn.disabled;
}

function autoSize() {
  inputEl.style.height = 'auto';
  inputEl.style.height = `${Math.min(120, inputEl.scrollHeight)}px`;
}

function render(snap: ChatSnapshot) {
  current = snap;
  document.title = t('chat.title', { with: snap.character.with });
  nameEl.textContent = snap.character.name;
  dotEl.className = `dot ${snap.quiet ? 'quiet' : snap.state}`;
  statusEl.textContent = statusLabel(snap);
  shellEl.classList.toggle('incognito', snap.incognito);
  tagEl.hidden = !snap.incognito && snap.mode !== 'teacher';
  tagEl.textContent = t(snap.incognito ? 'menu.incognito' : 'menu.lesson');

  for (const btn of modeButtons) {
    btn.setAttribute('aria-pressed', String(btn.dataset.mode === snap.talkMode));
  }

  quietBanner.hidden = !snap.quiet;
  offlineBanner.hidden = snap.state !== 'offline';
  workBanner.hidden = !snap.working;
  if (snap.working) workBanner.textContent = snap.working;

  syncMessages(snap.messages);
  updateComposerState();
}

function showFace(picture: string) {
  for (const img of faceEls) {
    if (picture) img.src = picture;
    else img.removeAttribute('src');
    img.parentElement!.classList.toggle('none', !picture);
  }
}

function submit() {
  const text = inputEl.value.trim();
  if (!text || current.quiet || current.state === 'offline') return;
  inputEl.value = '';
  autoSize();
  updateComposerState();
  chatApi.send(text);
  scrollToBottom();
  inputEl.focus();
}

sendBtn.addEventListener('click', submit);
stopBtn.addEventListener('click', () => chatApi.interrupt());
clearBtn.addEventListener('click', () => chatApi.clear());
document.querySelector('#close')!.addEventListener('click', () => chatApi.hide());
document.querySelector('#unquiet')!.addEventListener('click', () => chatApi.setQuiet(false));

for (const btn of modeButtons) {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.mode as TalkMode;
    chatApi.setTalkMode(mode);
  });
}

inputEl.addEventListener('input', () => {
  autoSize();
  updateComposerState();
});

inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    chatApi.hide();
  }
});

chatApi.onSnapshot(render);
chatApi.onFace(showFace);
void chatApi.face().then(showFace);
chatApi.onFocus(() => {
  if (!inputEl.disabled) inputEl.focus();
});

void chatApi.snapshot().then((snap) => {
  render(snap);
  if (snap.messages.length) scrollToBottom();
  if (!inputEl.disabled) inputEl.focus();
});
