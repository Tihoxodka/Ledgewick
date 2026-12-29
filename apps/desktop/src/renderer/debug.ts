import { matchesDebugFilter } from '../debug-sanitize';
import { t } from '../i18n/index.ts';
import type { DebugApi, DebugEvent, DebugStateSnapshot } from '../settings';
import { followWording } from './page-texts';

declare global {
  interface Window {
    debugApi: DebugApi;
  }
}

const { debugApi } = window;

followWording();

const statusPillsEl = document.querySelector<HTMLElement>('#statusPills')!;
const debugModeEl = document.querySelector<HTMLInputElement>('#debugMode')!;
const bugNoteEl = document.querySelector<HTMLInputElement>('#bugNote')!;
const btnBug = document.querySelector<HTMLButtonElement>('#btnBug')!;
const btnCopy = document.querySelector<HTMLButtonElement>('#btnCopy')!;
const btnLogs = document.querySelector<HTMLButtonElement>('#btnLogs')!;
const btnClear = document.querySelector<HTMLButtonElement>('#btnClear')!;
const searchEl = document.querySelector<HTMLInputElement>('#search')!;
const autoScrollEl = document.querySelector<HTMLInputElement>('#autoScroll')!;
const traceFilterEl = document.querySelector<HTMLElement>('#traceFilter')!;
const counterEl = document.querySelector<HTMLElement>('#counter')!;
const feedEl = document.querySelector<HTMLElement>('#feed')!;
const toolNameEl = document.querySelector<HTMLSelectElement>('#toolName')!;
const toolArgsEl = document.querySelector<HTMLInputElement>('#toolArgs')!;
const btnRunTool = document.querySelector<HTMLButtonElement>('#btnRunTool')!;
const toolOutEl = document.querySelector<HTMLElement>('#toolOut')!;
const toastEl = document.querySelector<HTMLElement>('#toast')!;

const MAX_EVENTS = 1500;
let events: DebugEvent[] = [];
let filterSide = 'all';
let filterCat = 'all';
let filterLevel = 'all';
let filterTrace = '';
let filterQuery = '';
let toastTimer: ReturnType<typeof setTimeout> | undefined;

const TOOL_DEFAULT_ARGS: Record<string, string> = {
  safari_tabs: '{}',
  safari_page: '{"maxChars": 4000}',
  mail_current: '{}',
  mail_search: '{"query": "", "limit": 5}',
  reminders_list: '{"includeCompleted": false}',
  calendar_list: '{"days": 7}',
  messages_search: '{"days": 7, "limit": 10}',
  fs_list: '{"path": "~/Desktop"}',
  ui_inspect: '{}',
};

function showToast(text: string) {
  toastEl.textContent = text;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 23);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function renderState(st: Omit<DebugStateSnapshot, 'events'>) {
  debugModeEl.checked = st.debugMode;
  const pills: { text: string; cls: string }[] = [];
  const online = st.state !== 'offline';
  pills.push({ text: st.status, cls: online ? 'ok' : 'err' });
  pills.push({ text: `TTS: ${st.voiceEngine}`, cls: '' });
  pills.push({ text: `MacTools: ${st.macTools ? st.confirmMode : 'off'}`, cls: st.macTools ? 'ok' : 'warn' });
  if (st.watchTogether) pills.push({ text: t('inspector.watch'), cls: 'ok' });
  if (st.mode === 'teacher') pills.push({ text: 'Svenska', cls: 'ok' });
  if (st.quiet) pills.push({ text: t('menu.quiet'), cls: 'warn' });
  statusPillsEl.innerHTML = '';
  for (const p of pills) {
    const span = document.createElement('span');
    span.className = `pill ${p.cls}`.trim();
    const dot = document.createElement('span');
    dot.className = 'dot';
    span.append(dot, document.createTextNode(p.text));
    statusPillsEl.append(span);
  }
}

function passesFilter(ev: DebugEvent): boolean {
  if (filterTrace && ev.traceId !== filterTrace) return false;
  return matchesDebugFilter(ev, {
    side: filterSide,
    cat: filterCat,
    level: filterLevel,
    query: filterQuery,
  });
}

function buildRow(ev: DebugEvent): HTMLElement {
  const row = document.createElement('div');
  row.className = `row level-${ev.level} cat-${ev.cat}`;

  const head = document.createElement('div');
  head.className = 'row-head';

  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = formatTime(ev.ts);

  const side = document.createElement('span');
  side.className = `side ${ev.side}`;
  side.textContent = ev.side === 'client' ? 'MAC' : 'SRV';

  const cat = document.createElement('span');
  cat.className = 'cat';
  cat.textContent = `${ev.cat}:${ev.event}`;

  head.append(ts, side, cat);

  if (ev.traceId) {
    const tr = document.createElement('span');
    tr.className = 'trace';
    tr.textContent = ev.traceId;
    tr.title = t('inspector.trace.filter');
    tr.addEventListener('click', (e) => {
      e.stopPropagation();
      setTraceFilter(filterTrace === ev.traceId ? '' : (ev.traceId ?? ''));
    });
    head.append(tr);
  }

  if (typeof ev.ms === 'number') {
    const ms = document.createElement('span');
    ms.className = `ms${ev.ms >= 4000 ? ' very-slow' : ev.ms >= 1500 ? ' slow' : ''}`;
    ms.textContent = `${Math.round(ev.ms)}ms`;
    head.append(ms);
  }

  const msg = document.createElement('span');
  msg.className = 'msg';
  msg.textContent = ev.msg ?? (ev.data !== undefined ? JSON.stringify(ev.data) : '');
  head.append(msg);

  const details = document.createElement('pre');
  details.className = 'details';
  details.textContent = JSON.stringify(ev, null, 2);

  head.addEventListener('click', () => {
    row.classList.toggle('expanded');
  });

  row.append(head, details);
  return row;
}

function renderAll() {
  const filtered = events.filter(passesFilter);
  counterEl.textContent = t('inspector.events', { shown: filtered.length, all: events.length });
  feedEl.innerHTML = '';
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = events.length ? t('inspector.nothing') : t('inspector.waiting');
    feedEl.append(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const ev of filtered) {
    frag.append(buildRow(ev));
  }
  feedEl.append(frag);
  if (autoScrollEl.checked) {
    feedEl.scrollTop = feedEl.scrollHeight;
  }
}

function appendEvent(ev: DebugEvent) {
  events.push(ev);
  if (events.length > MAX_EVENTS) {
    events.splice(0, events.length - MAX_EVENTS);
  }
  if (!passesFilter(ev)) {
    const shown = feedEl.querySelectorAll('.row').length;
    counterEl.textContent = t('inspector.events', { shown, all: events.length });
    return;
  }
  const empty = feedEl.querySelector('.empty');
  if (empty) empty.remove();
  feedEl.append(buildRow(ev));
  while (feedEl.childElementCount > MAX_EVENTS) {
    feedEl.firstElementChild?.remove();
  }
  counterEl.textContent = t('inspector.events', { shown: feedEl.childElementCount, all: events.length });
  if (autoScrollEl.checked) {
    feedEl.scrollTop = feedEl.scrollHeight;
  }
}

function setTraceFilter(traceId: string) {
  filterTrace = traceId;
  if (traceId) {
    traceFilterEl.textContent = `trace: ${traceId} ×`;
    traceFilterEl.classList.add('visible');
  } else {
    traceFilterEl.textContent = '';
    traceFilterEl.classList.remove('visible');
  }
  renderAll();
}

function bindChipGroup(selector: string, attr: string, onChange: (val: string) => void) {
  const container = document.querySelector<HTMLElement>(selector)!;
  container.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button.chip');
    if (!btn) return;
    const val = btn.getAttribute(attr);
    if (!val) return;
    container.querySelectorAll('button.chip').forEach((b) => b.classList.toggle('active', b === btn));
    onChange(val);
    renderAll();
  });
}

bindChipGroup('#sideFilters', 'data-side', (v) => { filterSide = v; });
bindChipGroup('#catFilters', 'data-cat', (v) => { filterCat = v; });
bindChipGroup('#levelFilters', 'data-level', (v) => { filterLevel = v; });

traceFilterEl.addEventListener('click', () => setTraceFilter(''));
searchEl.addEventListener('input', () => {
  filterQuery = searchEl.value;
  renderAll();
});

debugModeEl.addEventListener('change', () => {
  debugApi.setDebugMode(debugModeEl.checked);
  showToast(debugModeEl.checked ? t('inspector.logs.on') : t('inspector.logs.off'));
});

btnBug.addEventListener('click', async () => {
  const note = bugNoteEl.value.trim();
  const traceId = await debugApi.markBug(note);
  bugNoteEl.value = '';
  showToast(t('inspector.bug.saved', { id: traceId }));
});

bugNoteEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') btnBug.click();
});

btnCopy.addEventListener('click', async () => {
  const count = await debugApi.copyRecent(5);
  showToast(t('inspector.copied', { count }));
});

btnLogs.addEventListener('click', () => debugApi.openLogsFolder());

btnClear.addEventListener('click', () => {
  debugApi.clear();
  events = [];
  renderAll();
  showToast(t('inspector.cleared'));
});

toolNameEl.addEventListener('change', () => {
  toolArgsEl.value = TOOL_DEFAULT_ARGS[toolNameEl.value] ?? '{}';
});

btnRunTool.addEventListener('click', async () => {
  const tool = toolNameEl.value;
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(toolArgsEl.value || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
  } catch (err) {
    toolOutEl.style.display = 'block';
    toolOutEl.textContent = t('inspector.bad-json', { error: err });
    return;
  }
  btnRunTool.disabled = true;
  toolOutEl.style.display = 'block';
  toolOutEl.textContent = t('inspector.running', { tool });
  try {
    const res = await debugApi.runTool(tool, args);
    toolOutEl.textContent = JSON.stringify(res, null, 2);
  } catch (err) {
    toolOutEl.textContent = t('inspector.error', { error: err });
  } finally {
    btnRunTool.disabled = false;
  }
});

addEventListener('keydown', (e) => {
  if (e.key === 'Escape') debugApi.hide();
});

debugApi.onEvent((ev) => appendEvent(ev));
debugApi.onState((st) => renderState(st));

void debugApi.snapshot().then((snap) => {
  renderState(snap);
  events = snap.events.slice(-MAX_EVENTS);
  renderAll();
});
