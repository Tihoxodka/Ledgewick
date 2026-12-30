import { t } from '../i18n/index.ts';
import {
  allowsProactive, type Api, filterWear, type MacActionVisual, type MotionsMade, type ScreenText, type Settings,
  usesMic, usesVoiceOutput, type Wear,
} from '../settings';
import { isKnown, newOnes, roleOf, titleOf } from '../motion-roles.ts';
import { workModeFor } from '../mac-tools.ts';
import { Character } from './character.ts';
import { Conversation, type Image, mergeVoiceAudio } from './conversation.ts';
import { Gestures, requestedGesture } from './gestures.ts';
import { LocalVoice } from './local-voice.ts';
import { Mic } from './mic.ts';
import { followWording } from './page-texts.ts';
import { mayTellNews, NewsDesk } from './news.ts';
import { Timers } from './timers.ts';
import { AWAY_SECONDS, shouldSpeakUp, shouldTease, Teaser } from './proactive.ts';
import { Roam } from './roam.ts';
import { Voice } from './voice.ts';
import { looped, movements } from './vrma.ts';

declare global {
  interface Window { api: Api }
}

/** Silence this long counts as the end of a phrase. In a foreign language people think longer */
const PAUSE_MS = 1500;
const LESSON_PAUSE_MS = 1800;

const { api } = window;
followWording();
const canvas = document.querySelector<HTMLCanvasElement>('canvas')!;
const bubble = document.querySelector<HTMLElement>('#bubble')!;

addEventListener('error', (e) => {
  api.debugEvent({
    cat: 'ui',
    event: 'window_error',
    level: 'error',
    msg: e.message || String(e.error),
    data: { filename: e.filename, lineno: e.lineno, colno: e.colno },
  });
});
addEventListener('unhandledrejection', (e) => {
  const err = e.reason;
  api.debugEvent({
    cat: 'ui',
    event: 'unhandled_rejection',
    level: 'error',
    msg: err instanceof Error ? err.message : String(err),
    data: err instanceof Error ? { stack: err.stack } : undefined,
  });
});
const voice = new Voice();
const character = new Character(canvas);
const gestures = new Gestures();
const roam = new Roam();
let settings: Settings | undefined;
let sessionUnrestricted = false;
let sessionWear: Wear | null = null;
let profileSwapGen = 0;

// --- Subtitles ---

let bubbleTimer: ReturnType<typeof setTimeout>;
let workingVisual = false;
function say(text: string, ms = 8000, working = false) {
  bubble.textContent = text;
  bubble.classList.toggle('working', working);
  bubble.hidden = !text;
  clearTimeout(bubbleTimer);
  if (!working) {
    bubbleTimer = setTimeout(() => { bubble.hidden = true; }, ms);
  }
}

function handleMacAction(action: MacActionVisual) {
  workingVisual = action.active;
  character.setWorkMode(workModeFor(action));
  api.chatEvent({
    type: 'state',
    state: conversation.state,
    working: action.active ? (action.label || t('bubble.mac')) : '',
  });
  if (action.active) {
    character.setEmotion('warm');
    say(action.label || t('bubble.mac'), 60_000, true);
  } else {
    if (bubble.classList.contains('working')) {
      bubble.classList.remove('working');
      bubble.hidden = true;
    }
    if (action.done) {
      gestures.trigger({ clip: 'approve', face: 'warm' }, performance.now());
    }
  }
}

// --- Conversation ---

let calmTimer: ReturnType<typeof setTimeout>;
let onboarded = false;
/** What has already been said in this line of the lesson */
let lesson = '';

function triggerRequestedGesture(text: string) {
  if (settings?.mode === 'teacher') return;
  const req = requestedGesture(text);
  if (!req) return;
  gestures.trigger({ clip: req.clip, face: req.face }, performance.now(), req.ms ?? Infinity);
}

const localVoice = new LocalVoice(api, voice);
const news = new NewsDesk();
const timers = new Timers();

const conversation = new Conversation({
  pickUrl: (failures) => api.serverUrl(failures),
  play: (audio) => voice.play(audio),
  stop: () => voice.stop(),
  onCharacter: (name) => api.character(name),
  onSpeaks: (now) => api.serverSpeaks(now),
  onNotSetUp: () => api.notSetUp(),
  onReady: () => {
    void tellClaudeStatus();
    void tellTtsMode();
    void tellMacToolsStatus();
  },
  onNewSession: (factsCount) => {
    if (onboarded || factsCount >= 5) return;
    onboarded = true;
    setTimeout(() => {
      if (!settings || !allowsProactive(settings) || conversation.state !== 'idle') return;
      conversation.tell({ event: 'first-start', facts: factsCount });
    }, 2500);
  },
  askClaude: (question, about) => api.askClaude(question, about).finally(tellClaudeStatus), // after an answer the rest of the limit is known
  cancelClaude: () => api.cancelClaude(),
  onTimer: (timer) => {
    timers.set(timer, Date.now());
    seeToTimers();
  },
  onTimersCancelled: (ids) => {
    timers.cancel(ids);
    seeToTimers();
  },
  onMode: (mode) => api.setMode(mode),
  onWatchMode: (enabled) => api.setWatchTogether(enabled),
  onNewsJudged: (batch, worth, later) => {
    if (news.judged(batch, worth, later, Date.now())) api.newsDone(batch, false);
    else void seeToNews(); // at once, if she may still speak
  },
  prepareVoice: (text, emotion) => localVoice.prepare(text, settings?.mode ?? '', emotion),
  cancelSynth: () => api.cancelSynthesize(),
  runMacTool: (call) => api.runMacTool(call),
  cancelMacTools: () => api.cancelMacTools(),
  onMacAction: handleMacAction,
  onUserTranscript: (text) => {
    api.chatEvent({ type: 'user', text });
    triggerRequestedGesture(text);
  },
  onPicture: (picture, incognito) => api.chatEvent({ type: 'picture', picture, incognito }),
  onTurnEnd: () => {
    api.chatEvent({ type: 'assistant-done' });
  },
  onDebugEvent: (ev) => api.debugEvent(ev),
  onLine(line) {
    if (line.text) {
      api.chatEvent({ type: 'assistant-chunk', text: line.text, emotion: line.emotion, found: line.found });
      if (settings?.talkMode !== 'text') {
        // In a lesson the line stays whole: one sees how it is written
        if (settings?.mode === 'teacher') say(lesson = `${lesson} ${line.text}`.trim(), 30_000);
        else say(line.text);
      }
    }
    if (line.emotion) character.setEmotion(line.emotion);
    gestures.line(line, performance.now());
  },
  onError(text) {
    console.error(text);
    api.debugEvent({ cat: 'ui', event: 'conversation_error', level: 'error', msg: text });
    api.chatEvent({ type: 'system', text: `⚠️ ${text}` });
    if (settings?.talkMode !== 'text') say(`⚠️ ${text}`);
  },
  onState(state) {
    character.state = state;
    api.state(state);
    api.chatEvent({ type: 'state', state });
    clearTimeout(calmTimer);
    if (state === 'idle') calmTimer = setTimeout(() => character.setEmotion('neutral'), 4000);
    if (state === 'listening') bubble.hidden = true;
    if (state === 'thinking') lesson = '';
    const told = news.state(state, Date.now());
    if (told !== undefined) api.newsDone(told, true);
  },
});

const GREETING_LIMIT_MS = 30_000;
/** The server closes the connection to change the character: greet when the talk is back */
api.onSetUp(() => {
  onboarded = true;
  const until = Date.now() + GREETING_LIMIT_MS;
  const greet = () => {
    if (conversation.state === 'idle' && settings && !settings.quiet) conversation.tell({ event: 'set-up' });
    else if (Date.now() < until) setTimeout(greet, 500);
  };
  setTimeout(greet, 2500);
});

/** The cable was plugged back in: move to it when nobody is speaking */
const CABLE_CHECK_MS = 60_000;
setInterval(async () => {
  const quietFor = Date.now() - conversation.lastActivity;
  if (suspended || conversation.state !== 'idle' || quietFor < CABLE_CHECK_MS / 2) return;
  if (await api.cableIsBack(conversation.address)) conversation.reconnect();
}, CABLE_CHECK_MS);
addEventListener('online', () => conversation.checkNow());

async function tellClaudeStatus() {
  conversation.setClaude(await api.claudeStatus(), settings?.searchProvider);
}

async function tellTtsMode() {
  const voiceOutput = settings ? usesVoiceOutput(settings) : true;
  const local = settings?.voiceEngine === 'mlx' && await api.mlxTtsAvailable();
  conversation.setTtsOptions(voiceOutput, local);
}

async function tellMacToolsStatus() {
  conversation.setMacTools(await api.macToolsStatus());
}

/** The text of windows is read while the user speaks, so as not to delay the reply */
let screenText: Promise<ScreenText> = Promise.resolve([]);
const within = (ms: number) => Promise.race([
  screenText,
  new Promise<ScreenText>((r) => setTimeout(r, ms, [])),
]);

let speechGen = 0;
let deferredAudio: Float32Array | undefined;

const mic = new Mic({
  onStart: () => {
    speechGen++;
    conversation.userStartedSpeaking();
    if (settings?.mode === 'teacher') return; // its words are heard by the server, in two languages
    screenText = api.screenText();
    if (settings?.hearing === 'mac') api.prepareToHear();
  },
  onEnd: async (audio) => {
    const gen = speechGen;
    const combined = deferredAudio ? mergeVoiceAudio(deferredAudio, audio) : audio;
    deferredAudio = undefined;
    if (settings?.mode === 'teacher') return conversation.userStoppedSpeaking(combined, [], []);
    const [images, windows, heard] = await Promise.all([
      seeScreen(), within(700), settings?.hearing === 'mac' ? api.hear(combined).catch(() => null) : null,
    ]);
    if (gen !== speechGen) {
      // The user began to finish the phrase while the screen was being taken: merge it with the next piece
      deferredAudio = combined;
      return;
    }
    conversation.userStoppedSpeaking(combined, images, windows, Date.now(), heard);
  },
});

/** A screenshot with the last clicks marked by red circles. */
async function seeScreen(): Promise<Image[]> {
  try {
    const shot = await api.screenshot();
    if (!shot) return [];
    // Without recent clicks do not decode and compress the JPEG again
    if (!shot.clicks.length) {
      const data = new Uint8Array(shot.jpeg).toBase64();
      return [{ source: 'screen', data: `data:image/jpeg;base64,${data}`, mime_type: 'image/jpeg' }];
    }
    const picture = await createImageBitmap(new Blob([new Uint8Array(shot.jpeg)], { type: 'image/jpeg' }));
    const canvas = new OffscreenCanvas(picture.width, picture.height);
    const g = canvas.getContext('2d')!;
    g.drawImage(picture, 0, 0);
    g.strokeStyle = 'red';
    shot.clicks.forEach(({ x, y }, i) => {
      g.lineWidth = i === shot.clicks.length - 1 ? 6 : 2; // the last click is thicker
      g.beginPath();
      g.arc(x * picture.width, y * picture.height, 18, 0, 2 * Math.PI);
      g.stroke();
    });
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.75 });
    const data = new Uint8Array(await blob.arrayBuffer()).toBase64();
    return [{ source: 'screen', data: `data:image/jpeg;base64,${data}`, mime_type: 'image/jpeg', clicks: true }];
  } catch (e) {
    console.error('The screenshot failed:', e);
    api.debugEvent({ cat: 'ui', event: 'screenshot_error', level: 'error', msg: String(e) });
    return [];
  }
}

const teaser = new Teaser();
let teases = 0;

/** When the mouse or the keyboard was last touched, by Date */
let userActiveAt = Date.now();
let userAway = false;
let suspended = false;

function currentWear(): Wear {
  if (sessionUnrestricted) {
    return sessionWear ?? {}; // the incognito model has its own clothes, the usual settings do not apply to it
  }
  return settings ? filterWear(settings.wear) : {};
}

setInterval(async () => {
  if (!settings || suspended) return;
  const userIdleSeconds = await api.idleSeconds();
  userActiveAt = Date.now() - userIdleSeconds * 1000;
  userAway = userIdleSeconds >= AWAY_SECONDS;
  if (userIdleSeconds >= 300) teaser.left();
  if (await seeToNews()) return;
  if (!allowsProactive(settings) || settings.watchTogether || userAway || !(settings.tease || settings.proactive)) return;
  const { app, busy } = await api.front();
  const now = Date.now();
  if (app) teaser.see(app, now);
  const moment = { state: conversation.state, silentMs: now - conversation.lastActivity, userIdleSeconds, busy };
  const cue = shouldTease({ ...moment, enabled: settings.tease, waiting: conversation.waiting, sinceTeaseMs: now - teaser.lastAt })
    && teaser.cue(now);
  if (cue) {
    teaser.teased(cue, now);
    conversation.tell({ event: 'tease', ...cue, turn: teases++ });
  } else if (shouldSpeakUp({ ...moment, enabled: settings.proactive, pauseMinutes: settings.proactiveMinutes })) {
    screenText = api.screenText();
    const [images, windows] = await Promise.all([seeScreen(), within(5000)]);
    conversation.speakUp(images, windows);
  }
}, 5000);

// --- Kitchen timers ---

let keptAwake = false;
/** Also with a locked screen and in Quiet: the person asked for this sound */
function seeToTimers() {
  const now = Date.now();
  for (const { first } of timers.ringing(now)) {
    voice.ring();
    if (!first) continue;
    api.chatEvent({ type: 'system', text: t('bubble.timer') });
    if (settings?.talkMode !== 'text') say(t('bubble.timer'), 10_000);
  }
  if (conversation.state === 'idle' && settings && !settings.quiet && settings.mode !== 'teacher') {
    const over = timers.tell(now);
    if (over) conversation.tell({ event: 'timer', ...over });
  }
  if (timers.active !== keptAwake) api.keepAwake(keptAwake = timers.active);
}
setInterval(seeToTimers, 1000);

// --- New messages and letters ---

/** Returns true if she is about to tell something */
async function seeToNews(): Promise<boolean> {
  const step = news.next(Date.now());
  if (!step || !await mayTell()) return false;
  if (step === 'fetch') {
    const batch = await api.news();
    if (batch && conversation.judgeNews(batch)) news.sent(batch.id, Date.now());
    return false;
  }
  news.telling();
  conversation.tell({ event: 'news' });
  return true;
}

async function mayTell(): Promise<boolean> {
  if (!settings || suspended || sessionUnrestricted || settings.watchTogether || !(settings.newsMessages || settings.newsMail)) return false;
  const [userIdleSeconds, { busy }] = await Promise.all([api.idleSeconds(), api.front()]);
  return mayTellNews({
    enabled: settings.macTools && allowsProactive(settings) && !sessionUnrestricted,
    state: conversation.state, waiting: conversation.waiting, silentMs: Date.now() - conversation.lastActivity, userIdleSeconds, busy,
  });
}

// --- Dragging. A click or a stroke of the mouse means nothing to her ---

let press: { x: number; y: number; lastX: number; dragging: boolean } | undefined;

addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  document.body.setPointerCapture(e.pointerId);
  press = { x: e.screenX, y: e.screenY, lastX: e.screenX, dragging: false };
});
addEventListener('pointermove', (e) => {
  if (!press) return;
  if (!press.dragging && Math.hypot(e.screenX - press.x, e.screenY - press.y) > 5) {
    press.dragging = true;
    api.drag(true);
    roam.grab();
  }
  if (press.dragging) character.carry(e.screenX - press.lastX);
  press.lastX = e.screenX;
});
const release = () => {
  if (press?.dragging) {
    api.drag(false);
    void settle(true);
  }
  press = undefined;
};
addEventListener('pointerup', release);
addEventListener('pointercancel', release);
addEventListener('contextmenu', (e) => {
  e.preventDefault();
  api.menu();
});

api.onCursor((x, y) => character.moveCursor(x, y));
api.onGesture((clip, face) => {
  const timedMs = character.isLoopClip(clip) ? 6800 : Infinity;
  gestures.trigger({ clip, face }, performance.now(), timedMs);
});

// --- The person's own movements ---

/** A file with more movements than this is a library: only those with a known name are taken from it */
const LIBRARY = 10;

let newMotion = '';
const loops = (clip: string) => isKnown(clip) && character.isLoopClip(clip);

async function keepMotions(result: MotionsMade) {
  newMotion = result.made[0]?.name ?? '';
  say(await api.keepMotions(result), 20_000);
}

api.onMotionFiles(async (files) => {
  const result: MotionsMade = { made: [], failed: [] };
  const taken = (name: string) => result.made.some((one) => one.name === name);
  say(t('bubble.motions-reading'), 60_000);
  for (const file of files) {
    try {
      const bytes = await api.motionFile(file.id);
      const found = bytes ? await movements(bytes, file.kind) : [];
      const before = result.made.length;
      if (file.clip) {
        const fits = found.find((one) => one.name && roleOf(one.name) === file.clip) ?? found[0];
        if (fits) result.made.push({ name: file.clip, motion: fits.make(loops(file.clip)) });
      } else {
        for (const one of found) {
          const title = one.name || file.name;
          const role = roleOf(title);
          if (role && !taken(role)) result.made.push({ name: role, motion: one.make(loops(role)) });
          else if (found.length <= LIBRARY) {
            let name = titleOf(title);
            for (let n = 2; taken(name); n++) name = `${titleOf(title)} ${n}`;
            result.made.push({ name, motion: one.make(false) });
          }
        }
      }
      if (result.made.length === before) result.failed.push(file.name);
    } catch (e) {
      console.error(e);
      result.failed.push(file.name);
    }
  }
  await keepMotions(result);
});
api.onUseMotion((name, clip) => {
  const own = character.ownClips[name];
  if (own) void keepMotions({ made: [{ name: clip, motion: loops(clip) ? looped(own) : { ...own, loop: false } }], failed: [] });
});
/** The size and the speed of the walk are measured anew, so the model loads again */
api.onMotions(async () => {
  const clip = newMotion;
  newMotion = '';
  await loadModel();
  character.dress(currentWear());
  showFace();
  void settle();
  if (clip) gestures.trigger({ clip }, performance.now(), character.isLoopClip(clip) ? 6800 : Infinity); // to see what the file gave
});

// A model or movements can be dropped on the character
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  const files = [...e.dataTransfer?.files ?? []];
  if (files.length) api.dropFiles(files);
});

character.onHit = (hit) => api.setHit(hit || Boolean(press));

// --- Walks ---

/** The window is in a new place: fall, sit down or stay */
async function settle(released = false) {
  const place = await api.place();
  if (press?.dragging) return; // grabbed again
  roam.height = innerHeight; // the window may change its size later than the setting, then resize will come
  roam.seatLine = character.seatLine;
  roam.settle(place, performance.now(), released);
}

addEventListener('resize', () => void settle());

let starting = false;
async function setOff() {
  starting = true;
  const place = await api.place();
  starting = false;
  if (calm()) roam.go(place, performance.now());
}

const calm = () => conversation.state === 'idle' && !conversation.waiting && !press
  && (gestures.free || roam.moving);

api.onWindows((windows) => {
  roam.windows(windows, performance.now());
  move(); // at once, without waiting for a frame: otherwise it lags behind the window it sits on
});

let shownAt = { x: NaN, y: NaN };
function move() {
  if (roam.phase === 'held' || roam.phase === 'stand') return;
  const [x, y] = [Math.round(roam.x), Math.round(roam.y)];
  if (x === shownAt.x && y === shownAt.y) return;
  shownAt = { x, y };
  api.move(x, y);
}

let bodyClip: string | undefined;
let wasPhase = roam.phase;
let watching = false;

/** Walking, jumps and falls. Returns true if the body is busy with them and has no time for gestures. */
function roamFrame(now: number, dt: number) {
  if (!starting && roam.due(now, calm())) void setOff();
  const clip = roam.update({ now, dt, step: character.step, calm: calm(), done: character.done });
  move();
  character.turn(roam.facing);
  character.sit(roam.sitting);
  if (roam.watching !== watching) api.watchWindows(watching = roam.watching);
  if (roam.phase !== wasPhase) {
    api.debugEvent({ cat: 'ui', event: 'roam_phase', level: 'debug', msg: `${wasPhase} → ${roam.phase}` });
    if (roam.phase === 'stand' && wasPhase !== 'held') api.savePosition();
    if (roam.phase === 'stand') shownAt = { x: NaN, y: NaN };
    wasPhase = roam.phase;
    bubble.classList.toggle('low', roam.phase === 'perch' && roam.underTop);
  }
  if (clip !== bodyClip) {
    bodyClip = clip;
    if (clip) {
      const face = clip === 'held' ? 'notice' : undefined;
      character.perform({ clip, face });
    } else gestures.resume(now);
  }
  return Boolean(clip);
}

api.onUserChat(async (text) => {
  if (!settings || settings.quiet) return;
  triggerRequestedGesture(text);
  if (settings.mode === 'teacher' || (!settings.seeScreen && !settings.watchTogether)) {
    conversation.sendText(text, [], []);
    return;
  }
  screenText = api.screenText();
  const [images, windows] = await Promise.all([seeScreen(), within(2000)]);
  conversation.sendText(text, images, windows);
});
api.onChatInterrupt(() => conversation.stopReply());
api.onWatchChunk((chunk) => conversation.sendWatchChunk(chunk));
api.onDebugMark(({ traceId, note }) => conversation.sendDebugMark(traceId, note));
api.onSessionWear((wear) => {
  const prev = JSON.stringify(currentWear());
  sessionWear = wear;
  if (sessionUnrestricted) {
    const next = currentWear();
    character.dress(next);
    showFace();
    if (JSON.stringify(next) !== prev) gestures.dressed(performance.now());
  }
});
api.onSessionProfile((unrestricted, reloadModel) => {
  void applySessionProfile(unrestricted, Boolean(reloadModel));
});

async function applySessionProfile(unrestricted: boolean, reloadModel = false) {
  const gen = ++profileSwapGen;
  const changed = unrestricted !== sessionUnrestricted;
  sessionUnrestricted = unrestricted;
  if (!unrestricted) {
    sessionWear = null;
    if (changed && !workingVisual) {
      clearTimeout(bubbleTimer);
      bubble.textContent = '';
      bubble.hidden = true;
    }
  }
  conversation.setSessionProfile(unrestricted);
  news.reset();
  if (changed) timers.forgetSteps();
  character.setUnrestricted(unrestricted);
  gestures.setUnrestricted(unrestricted, performance.now());
  if (!changed) return;

  clearTimeout(faceTimer);
  api.face(''); // the look of incognito does not stay after it
  canvas.classList.add('morphing');
  await new Promise((r) => setTimeout(r, 220));
  if (gen !== profileSwapGen) return;
  try {
    if (reloadModel) {
      await loadModel();
      if (gen !== profileSwapGen) return;
    }
    character.dress(currentWear());
    showFace();
    void settle();
  } finally {
    if (gen === profileSwapGen) {
      canvas.classList.remove('morphing');
      gestures.trigger(
        unrestricted ? { clip: 'hairFlip', face: 'warm' } : { clip: 'sigh', face: 'warm' },
        performance.now(),
      );
    }
  }
}

// --- Settings ---

async function apply(next: Settings) {
  const previous = settings;
  settings = next;
  conversation.setQuiet(next.quiet);
  conversation.setMode(next.mode);
  conversation.setWatchTogether(next.watchTogether);
  conversation.setDebugMode(next.debugMode);
  if (previous && next.watchTogether !== previous.watchTogether) {
    const msg = next.watchTogether ? t('bubble.watch-on') : t('bubble.watch-off');
    api.chatEvent({ type: 'system', text: msg });
    if (next.talkMode !== 'text') say(msg, 4500);
    if (next.watchTogether) gestures.trigger({ clip: 'excited', face: 'laugh' }, performance.now());
  }
  if (previous && next.mode !== previous.mode) {
    gestures.setMode(next.mode, performance.now());
    if (!next.mode) {
      api.chatEvent({ type: 'system', text: t('bubble.lesson-over') });
      if (next.talkMode !== 'text') say(t('bubble.lesson-over'));
    }
  } else if (!previous) {
    gestures.setMode(next.mode);
  }
  if (next.quiet || (next.talkMode === 'text' && !workingVisual)) bubble.hidden = true;
  conversation.connect(next.wsUrl);
  void tellClaudeStatus();
  void tellTtsMode();
  void tellMacToolsStatus();
  roam.enabled = next.roam;
  const prevWear = previous ? JSON.stringify(filterWear(previous.wear)) : '';
  if (next.modelPath !== previous?.modelPath) await loadModel();
  const nextWear = currentWear();
  character.dress(nextWear); // not next: the clothes may have been changed while the model was loading
  showFace();
  if (previous && !sessionUnrestricted && next.mode === previous.mode && next.modelPath === previous.modelPath
    && JSON.stringify(filterWear(settings.wear)) !== prevWear) {
    gestures.dressed(performance.now());
  }
  void settle();
  if (!previous || usesMic(next) !== usesMic(previous) || next.headphones !== previous.headphones
    || next.mode !== previous.mode) {
    speechGen++;
    deferredAudio = undefined;
    conversation.cancelListening();
    // Not next: Quiet or another mode may have been chosen while the model was loading
    const pause = settings.mode === 'teacher' ? LESSON_PAUSE_MS : PAUSE_MS;
    await mic.set(usesMic(settings), settings.headphones, pause).catch((e) => {
      api.debugEvent({ cat: 'ui', event: 'mic_error', level: 'error', msg: String(e) });
      say(t('bubble.no-microphone', { error: e }));
    });
  }
}

api.onTakeShots(() => (sessionUnrestricted ? null : character.shots()));

let faceTimer: ReturnType<typeof setTimeout>;
/** Shows her face in the chat window, when the clothes are on and she looks at the person */
function showFace() {
  clearTimeout(faceTimer);
  faceTimer = setTimeout(() => {
    const picture = suspended ? undefined : character.portrait();
    if (picture) api.face(picture);
    else showFace();
  }, 1200);
}

async function loadModel() {
  clearTimeout(faceTimer);
  api.face('');
  try {
    character.ownClips = await api.motions();
    const bytes = await api.model();
    if (bytes) {
      await character.load(bytes);
      gestures.missing = new Set(character.missing);
      gestures.extra = newOnes(character.ownClips);
      api.wardrobe(character.wardrobe);
    } else say(t('bubble.choose-model'), 60_000);
  } catch (e) {
    console.error(e);
    say(t('bubble.no-model', { error: e }), 60_000);
  }
}

api.onSettings((s) => void apply(s));
void api.settings().then(apply);

// --- Frames: 60 when active, 30 at rest, ~8 when asleep or idle, 0 with a locked screen ---

let lastFrame = performance.now();
let rafId: number | undefined;

function frame(now: number) {
  rafId = undefined;
  if (suspended) return;
  rafId = requestAnimationFrame(frame);
  const busy = conversation.state === 'speaking' || Boolean(press) || roam.moving;
  const deepIdle = !settings?.watchTogether && (character.asleep || userAway)
    && (conversation.state === 'idle' || conversation.state === 'offline');
  const minInterval = busy ? 1000 / 62 : (deepIdle ? 1000 / 8 : 1000 / 31);
  if (now - lastFrame < minInterval) return;
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  character.mouth = voice.mouth();
  const act = roamFrame(now, dt) ? undefined : gestures.update({
    now,
    state: conversation.state,
    waiting: conversation.waiting,
    working: workingVisual,
    quietMs: settings?.watchTogether ? 0 : Date.now() - Math.max(conversation.lastActivity, userActiveAt),
    done: character.done,
    perched: roam.phase === 'perch',
    mode: settings?.mode ?? '',
  });
  if (act) character.perform(act);
  character.render(now, dt);
}

api.onSuspended((next) => {
  suspended = next;
  if (suspended && rafId !== undefined) {
    cancelAnimationFrame(rafId);
    rafId = undefined;
  } else if (!suspended && rafId === undefined) {
    lastFrame = performance.now();
    rafId = requestAnimationFrame(frame);
  }
  if (!suspended) conversation.checkNow(); // the connection may have been lost during sleep
});

rafId = requestAnimationFrame(frame);
