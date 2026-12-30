/** The conversation with the server: protocol, queue of lines, interruptions. */

import { t } from '../i18n/index.ts';
import {
  type CharacterName, characterName, type ChatPicture, type ClaudeAnswer, type ClaudeStatus, type DebugEventInput, type MacActionCategory,
  type MacActionVisual, type MacToolCall, type MacToolResult, type MacToolsStatus, type Mode, type ScreenText,
  type NewsBatch, type SearchAbout, type SearchProvider, type ServerSpeaks, type State, type WatchChunk,
} from '../settings.ts';
import { newTraceId } from '../debug-sanitize.ts';
import type { PreparedVoice } from './local-voice.ts';
import type { Cue } from './proactive.ts';
import type { KitchenTimer } from './timers.ts';

/** What happens besides words. The server tells it to the character in the language of the talk */
export type CompanionEvent =
  | { event: 'first-start'; facts: number }
  | { event: 'set-up' }
  | { event: 'tease'; kind: Cue['kind']; apps: string[]; turn: number }
  | { event: 'news' }
  | { event: 'timer'; id: string; seconds: number; step: number }
  | { event: 'lesson-started' };

export interface Line {
  /** Without emotion marks; empty if the line held only a mark */
  text: string;
  /** WAV in base64, null for a line without a voice */
  audio: string | null;
  /** An emotion mark of the server, e.g. joy */
  emotion?: string;
  /** The first line with what was found out from Claude */
  found?: boolean;
}

export interface Image {
  source: 'screen';
  /** The app has drawn circles on it where the person clicked */
  clicks?: true;
  data: string;
  mime_type: string;
}

interface Hooks {
  /**
   * The fastest address of the server right now (cable or usual), counting failures in a row; without the hook always
   * the usual one
   */
  pickUrl?(failures: number): Promise<string>;
  onState(state: State): void;
  onLine(line: Line): void;
  onError(text: string): void;
  /** Plays the sound to the end or until stop() */
  play(audio: string): Promise<void>;
  stop(): void;
  /** Which character the server has */
  onCharacter?(name: CharacterName): void;
  onSpeaks?(now: ServerSpeaks): void;
  /** The server is connected: the right moment to send setClaude() */
  onReady(): void;
  askClaude(question: string, about?: SearchAbout): Promise<ClaudeAnswer>;
  cancelClaude(): void;
  /** The server created a new history at the app's start; factsCount: how many facts are in the memory */
  onNewSession?(factsCount: number): void;
  /** Nobody has filled in the window of the first start yet */
  onNotSetUp?(): void;
  /** The user started or ended a lesson by voice, or the lesson did not start */
  onMode(mode: Mode): void;
  /** How many of the new messages and letters are worth telling. later: the server had no time for them */
  onNewsJudged?(batch: number, worth: number, later: boolean): void;
  onTimer?(timer: KitchenTimer): void;
  onTimersCancelled?(ids: string[]): void;
  /** The user switched "Watch together" on or off by voice */
  onWatchMode?(enabled: boolean): void;
  /** The voice on the Mac (MLX): starts preparing a sentence at once. Not set: the sound comes from the server */
  prepareVoice?(text: string, emotion?: string): PreparedVoice;
  cancelSynth?(): void;
  /** Run a local macOS tool at the server's request */
  runMacTool?(call: MacToolCall): Promise<MacToolResult>;
  cancelMacTools?(): void;
  /** Updates the animation and the label of work with macOS programs */
  onMacAction?(action: MacActionVisual): void;
  /** The text of the user's speech from the server (ASR) */
  onUserTranscript?(text: string): void;
  /** She has drawn a picture */
  onPicture?(picture: ChatPicture, incognito: boolean): void;
  /** The current reply has ended or was interrupted */
  onTurnEnd?(): void;
  /** Debug events of the client and those forwarded from the server */
  onDebugEvent?(event: DebugEventInput): void;
}

interface QueuedLine extends Line {
  ttsText?: string;
  voice?: PreparedVoice;
}

const AUDIO_CHUNK = 65_536; // ~4 s of speech per message (~175 KB of base64 Int16 instead of ~1.2 MB of floats in JSON)
/** Pauses between attempts to connect: quick at first, then less often */
const RETRY_MS = [1000, 2000, 4000, 8000, 15_000];
/** How often to ask the server whether it is alive and how long to wait: the socket itself may not notice a break */
const HEARTBEAT_MS = 15_000;
const HEARTBEAT_ANSWER_MS = 10_000;
/** After these messages the server changes models and is silent all that time */
const MODEL_CHANGE_MS = 90_000;
const changesModels = (m: { type?: string; mode?: string }) =>
  m.type === 'mode' && m.mode === 'teacher';
/** This long without a word from the server means there will be no reply */
export const THINKING_LIMIT_MS = 45_000;
/** Later than this Claude's answer is out of place */
const ANSWER_FRESH_MS = 120_000;
/** How many sentences the MLX voice prepares at the same time (so that long replies do not pile up) */
const MAX_PRESYNTH = 2;
/** The merge window: the user went on speaking soon after a pause while the character is still thinking */
export const VOICE_CONTINUATION_MS = 2500;
/** Silence between merged pieces of speech (0.3 s at 16 kHz) */
export const VOICE_GAP_SAMPLES = 4800;
/** The longest merged voice message (45 s at 16 kHz) */
export const MAX_MERGED_AUDIO_SAMPLES = 45 * 16_000;

/** Whether the string has letters or digits worth sending to the voice */
export function hasSpeakableText(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/**
 * Merges two pieces of 16 kHz sound with a short silence between them (over the limit the tail is kept, and the
 * beginning is not lost entirely)
 */
export function mergeVoiceAudio(
  prev: Float32Array,
  next: Float32Array,
  gapSamples = VOICE_GAP_SAMPLES,
): Float32Array {
  if (!prev.length) return next;
  if (!next.length) return prev;
  const total = prev.length + gapSamples + next.length;
  if (total <= MAX_MERGED_AUDIO_SAMPLES) {
    const merged = new Float32Array(total);
    merged.set(prev, 0);
    merged.set(next, prev.length + gapSamples);
    return merged;
  }
  if (next.length >= MAX_MERGED_AUDIO_SAMPLES) {
    return next.subarray(next.length - MAX_MERGED_AUDIO_SAMPLES);
  }
  const merged = new Float32Array(MAX_MERGED_AUDIO_SAMPLES);
  const availForPrevAndGap = MAX_MERGED_AUDIO_SAMPLES - next.length;
  const gap = Math.min(gapSamples, availForPrevAndGap);
  const keepPrev = availForPrevAndGap - gap;
  if (keepPrev > 0) {
    merged.set(prev.subarray(prev.length - keepPrev), 0);
  }
  merged.set(next, keepPrev + gap);
  return merged;
}

/** Float32 [-1..1] -> little-endian Int16 PCM in base64 (about 10 times shorter than a JSON array of floats) */
export function encodePcm16(samples: Float32Array): string {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return new Uint8Array(pcm.buffer).toBase64();
}

/** A timer that does not keep the Node process alive in tests */
function later(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(fn, ms);
  (timer as { unref?(): void }).unref?.();
  return timer;
}

export class Conversation {
  state: State = 'offline';
  lastActivity = Date.now();

  private hooks: Hooks;
  private url = '';
  /** The address of the present connection, or of the one being made */
  address = '';
  private ws?: WebSocket;
  private attempt = 0;
  private failures = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private beatTimer?: ReturnType<typeof setTimeout>;
  private answerTimer?: ReturnType<typeof setTimeout>;
  private thinkTimer?: ReturnType<typeof setTimeout>;
  /** When the server last sent anything */
  private heardAt = 0;
  /** Until this time the server's silence does not count as a break */
  private patientUntil = 0;
  /** Whether the user waits for a reply, or the character spoke first */
  private askedByUser = false;
  private confUid?: string;
  private historyUid?: string;
  /** false after an interruption: the rest of the old reply is skipped until a new one */
  private accepting = false;
  private queue: QueuedLine[] = [];
  private playing = false;
  private playGen = 0;
  /** When the previous sentence of this reply ended */
  private quietSince?: number;
  private localTts = false;
  private voiceOutput = true;
  private heard = '';
  private synthComplete = 0;
  private chainEnded = false;
  /** Questions to Claude still waiting for an answer */
  private asked = new Set<string>();
  /** The server draws: the talking model is away, and she is silent on purpose */
  private drawing = false;
  /** Local macOS tools running now */
  private macRunning = new Set<string>();
  /** Claude has answered, but the character has not told about it yet */
  private found = false;
  /** Quiet: starts nothing by itself and takes no lines */
  private quiet = false;
  private mode: Mode = '';
  private watchTogether = false;
  private debugMode = false;
  private sessionUnrestricted = false;
  private currentTraceId?: string;
  private lastSentTtsLocal?: boolean;
  private lastSentClaudeJson?: string;
  private lastSentMacToolsJson?: string;
  private answers: { id: string; answer: ClaudeAnswer; at: number }[] = [];
  /** The last sent sound, so that the beginning of a phrase is not lost at a short pause */
  private lastVoice?: { audio: Float32Array; at: number };
  /** The beginning of a phrase to be merged with the user's next one */
  private pendingVoicePrefix?: Float32Array;

  constructor(hooks: Hooks) {
    this.hooks = hooks;
  }

  connect(url: string) {
    if (url === this.url) return;
    this.url = url;
    this.detach();
    void this.open();
  }

  /** Move to another address without showing a break: the conversation goes on from the same place */
  reconnect() {
    if (this.state !== 'idle' || this.waiting) return;
    this.detach();
    this.resetSyncCache();
    void this.open();
  }

  /** The Mac woke up or the network changed: do not wait for the next check */
  checkNow() {
    if (this.state === 'offline' && this.url) {
      this.failures = 0;
      this.detach();
      void this.open();
    } else {
      this.checkLink(3000);
    }
  }

  private emitDebug(ev: DebugEventInput) {
    if (this.sessionUnrestricted) return;
    this.hooks.onDebugEvent?.(ev);
  }

  /** Forgets the present socket: whatever it sends later is not ours any more */
  private detach() {
    this.attempt++;
    clearTimeout(this.retryTimer);
    clearTimeout(this.beatTimer);
    clearTimeout(this.answerTimer);
    this.answerTimer = undefined;
    const ws = this.ws;
    this.ws = undefined;
    ws?.close();
  }

  private async open() {
    const attempt = ++this.attempt;
    this.address = this.url;
    if (this.hooks.pickUrl) {
      this.address = await this.hooks.pickUrl(this.failures).catch(() => this.url);
      if (attempt !== this.attempt) return; // started again meanwhile
    }
    this.emitDebug({ cat: 'ws', event: 'connect', msg: this.address });
    const ws = new WebSocket(this.address);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.emitDebug({ cat: 'ws', event: 'open', msg: this.address });
      this.heardAt = Date.now();
      this.scheduleHeartbeat();
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.emitDebug({ cat: 'ws', event: 'error', level: 'error', msg: `WS error (${this.address})` });
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.heardAt = Date.now();
      let m: any;
      try {
        m = JSON.parse(e.data);
      } catch (err) {
        this.emitDebug({ cat: 'ws', event: 'parse_error', level: 'error', msg: String(err) });
        return;
      }
      if (m?.type === 'heartbeat-ack') return;
      try {
        this.handle(m);
      } catch (err) {
        // An error in our code and not in the message: the journal must show where
        this.emitDebug({
          cat: 'ws', event: 'handler_error', level: 'error', traceId: this.currentTraceId, msg: `${m?.type}: ${err}`, data: err,
        });
      }
      this.limitThinking();
    };
    ws.onclose = (ev) => this.lost(ws, ev?.code ?? 0, ev?.reason);
  }

  private lost(ws: WebSocket, code: number, reason?: string) {
    if (this.ws !== ws) return;
    this.emitDebug({ cat: 'ws', event: 'close', level: 'warn', msg: `WS closed (code=${code})`, data: { code, reason } });
    this.detach();
    this.drop();
    this.forgetQuestions();
    this.clearVoiceContinuation();
    this.resetSyncCache();
    this.setState('offline');
    const wait = RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)];
    this.retryTimer = later(() => void this.open(), wait);
  }

  private scheduleHeartbeat() {
    clearTimeout(this.beatTimer);
    this.beatTimer = later(() => {
      this.checkLink();
      this.scheduleHeartbeat();
    }, HEARTBEAT_MS);
  }

  /**
   * Asks the server whether it is alive. Silence means there is no connection, though the socket does not know it yet
   */
  private checkLink(limitMs = HEARTBEAT_ANSWER_MS) {
    const { ws } = this;
    if (!ws || this.answerTimer || !this.send({ type: 'heartbeat' })) return;
    const askedAt = Date.now();
    this.answerTimer = later(() => {
      this.answerTimer = undefined;
      if (this.ws !== ws || this.heardAt >= askedAt || Date.now() < this.patientUntil) return;
      this.lost(ws, 0, `the server did not answer within ${Math.round(limitMs / 1000)} s`);
    }, limitMs);
  }

  /** Limits "Thinking": the count starts anew with every message of the server */
  private limitThinking() {
    clearTimeout(this.thinkTimer);
    if (this.state !== 'thinking') return;
    this.thinkTimer = later(() => {
      if (this.state !== 'thinking') return;
      // We are not waiting for the server: the reply is here and is being spoken, or a program works on the Mac
      if (this.waiting || this.playing) return this.limitThinking();
      this.emitDebug({
        cat: 'turn', event: 'thinking_timeout', level: 'error', traceId: this.currentTraceId,
        msg: `The server has been silent for ${THINKING_LIMIT_MS / 1000} s`,
      });
      this.interrupt();
      this.setState('idle');
      if (this.askedByUser) this.hooks.onError(t('bubble.no-answer'));
    }, THINKING_LIMIT_MS);
  }

  private send(message: object): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    if (changesModels(message)) this.patientUntil = Date.now() + MODEL_CHANGE_MS;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  private resetSyncCache() {
    this.lastSentTtsLocal = undefined;
    this.lastSentClaudeJson = undefined;
    this.lastSentMacToolsJson = undefined;
  }

  private setState(state: State) {
    if (state !== 'offline') this.lastActivity = Date.now();
    if (state === 'speaking' || state === 'idle') this.lastVoice = undefined;
    if (state === this.state) return;
    const prev = this.state;
    this.state = state;
    this.limitThinking();
    this.emitDebug({ cat: 'turn', event: 'state', level: 'debug', traceId: this.currentTraceId, msg: `${prev} → ${state}` });
    this.hooks.onState(state);
    if (state === 'idle') this.deliver();
  }

  private handle(m: any) {
    switch (m.type) {
      case 'set-model-and-conf': {
        this.failures = 0;
        if (m.conf_uid !== this.confUid) this.historyUid = undefined;
        this.confUid = m.conf_uid;
        const character = characterName(m.character);
        if (character) this.hooks.onCharacter?.(character);
        this.hooks.onSpeaks?.({ language: m.set_up ? m.language : undefined, lesson: m.lesson !== false });
        if (m.set_up === false) this.hooks.onNotSetUp?.();
        // After a break go on with the same conversation
        this.send(this.historyUid
          ? { type: 'fetch-and-set-history', history_uid: this.historyUid }
          : { type: 'create-new-history' });
        // "Off" too: the lesson may have ended without a connection, and the server remembers it
        this.send({ type: 'mode', mode: this.mode });
        if (this.watchTogether) this.send({ type: 'watch-mode', enabled: true });
        if (this.debugMode) this.send({ type: 'debug-mode', enabled: true });
        if (this.sessionUnrestricted) this.send({ type: 'session-profile', unrestricted: true });
        this.resetSyncCache();
        this.emitDebug({ cat: 'ws', event: 'ready', msg: `conf=${m.conf_uid}`, data: { historyUid: this.historyUid } });
        this.setState('idle');
        this.hooks.onReady();
        break;
      }
      case 'debug-event':
        if (m.event && typeof m.event === 'object') {
          this.emitDebug({ ...m.event, side: 'server' });
        }
        break;
      case 'claude-ask':
        void this.ask(m.id, m.question, m.about === 'recipe' ? 'recipe' : undefined);
        break;
      case 'timer':
        this.hooks.onTimer?.({ id: String(m.id ?? ''), seconds: Number(m.seconds) || 0, step: Number(m.step) || 0 });
        break;
      case 'timer-cancel':
        this.hooks.onTimersCancelled?.(Array.isArray(m.ids) ? m.ids.map(String) : []);
        break;
      case 'watch-brief-ask':
        void this.fetchWatchBrief(String(m.id ?? ''), String(m.title ?? ''), String(m.question ?? ''));
        break;
      case 'mode':
        this.hooks.onMode(m.mode);
        break;
      case 'watch-mode':
        this.hooks.onWatchMode?.(Boolean(m.enabled));
        break;
      case 'news-judged':
        this.hooks.onNewsJudged?.(Number(m.id), Number(m.worth) || 0, Boolean(m.later));
        break;
      case 'claude-cancel':
        this.forgetQuestions();
        break;
      case 'mac-tool-call':
        void this.executeMacTool({
          id: String(m.id ?? ''),
          tool: String(m.tool ?? ''),
          args: (m.args && typeof m.args === 'object' ? m.args : {}) as Record<string, unknown>,
          label: typeof m.label === 'string' ? m.label : undefined,
          category: typeof m.category === 'string' ? (m.category as MacActionCategory) : undefined,
          traceId: typeof m.trace_id === 'string' ? m.trace_id : this.currentTraceId,
        });
        break;
      case 'mac-action-done':
        this.hooks.onMacAction?.({ active: false, done: Boolean(m.mutated) });
        break;
      case 'mac-tool-cancel':
        this.abortMacTools();
        break;
      case 'new-history-created':
        this.historyUid = m.history_uid;
        if (typeof m.facts_count === 'number') this.hooks.onNewSession?.(m.facts_count);
        break;
      case 'control':
        if (m.text === 'conversation-chain-start') {
          if (typeof m.trace_id === 'string' && m.trace_id) {
            this.currentTraceId = m.trace_id;
          }
          this.drop();
          if (this.quiet) break; // a reply the server started before Quiet
          this.accepting = true;
          this.setState('thinking');
        } else if (m.text === 'conversation-chain-end' && this.accepting) {
          this.chainEnded = true;
          this.setDrawing(false);
          this.settle();
        }
        break;
      case 'audio': {
        if (!this.accepting) break;
        this.setDrawing(false); // she speaks again
        const text = (m.display_text?.text ?? '').replace(/\[[a-z_]+\]/gi, '').trim();
        const rawTtsText = (typeof m.tts_text === 'string' ? m.tts_text : text).trim();
        const ttsText = hasSpeakableText(rawTtsText) ? rawTtsText : undefined;
        const audio: string | null = this.voiceOutput ? (m.audio || null) : null;
        const emotion = m.actions?.expressions?.[0]?.toString();
        this.queue.push({
          text,
          ttsText,
          audio,
          emotion,
          found: this.found,
        });
        this.found = false;
        void this.pump();
        this.prepareNext();
        break;
      }
      case 'picture-state':
        if (this.accepting) this.setDrawing(Boolean(m.drawing));
        break;
      case 'picture': // also after an interruption: the person asked for it
        this.setDrawing(false);
        if (typeof m.image === 'string') {
          this.hooks.onPicture?.({ png: m.image, title: typeof m.title === 'string' ? m.title : '' }, Boolean(m.incognito));
        }
        break;
      case 'user-input-transcription':
        if (typeof m.text === 'string' && m.text.trim()) {
          this.hooks.onUserTranscript?.(m.text.trim());
        }
        break;
      case 'backend-synth-complete':
        if (!this.accepting) break;
        this.synthComplete++;
        this.settle();
        break;
      case 'error':
        this.emitDebug({ cat: 'ws', event: 'server_error', level: 'error', traceId: this.currentTraceId, msg: String(m.message ?? '') });
        this.hooks.onError(m.message);
        if (this.state === 'thinking') this.setState('idle');
        break;
    }
  }

  private setDrawing(on: boolean) {
    // What she said before it has sounded: from now on she is busy and not speaking
    if (on && !this.playing && !this.queue.length) this.setState('thinking');
    if (on === this.drawing) return;
    this.drawing = on;
    // With the notepad and the pen, as for a reminder
    this.hooks.onMacAction?.({ active: on, category: 'reminders', label: on ? t('bubble.drawing') : undefined });
  }

  private async ask(id: string, question: string, about?: SearchAbout) {
    if (this.quiet) return;
    this.asked.add(id);
    const answer = await this.hooks.askClaude(question, about).catch((): ClaudeAnswer => ({ error: 'network' }));
    if (!this.asked.delete(id)) return; // cancelled, or the connection was lost
    this.answers.push({ id, answer, at: Date.now() });
    this.deliver();
  }

  /**
   * A silent background request for facts about a match or video (without interrupting the talk and without a voice)
   */
  private async fetchWatchBrief(id: string, title: string, question: string) {
    if (!id || !question || this.quiet || !this.watchTogether) return;
    const answer = await this.hooks.askClaude(question).catch((): ClaudeAnswer => ({ error: 'network' }));
    if (this.quiet || !this.watchTogether || 'error' in answer || !answer.text?.trim()) return;
    this.send({ type: 'watch-brief-answer', id, title, text: answer.text.trim() });
  }

  /** The answer is given only when nobody speaks: otherwise the user's phrase would be lost. */
  private deliver() {
    if (this.state !== 'idle' || this.quiet) return;
    this.answers = this.answers.filter((a) => Date.now() - a.at < ANSWER_FRESH_MS);
    const next = this.answers.shift();
    if (!next) return;
    this.send({ type: 'claude-answer', id: next.id, ...next.answer });
    this.found = !('error' in next.answer);
    this.askedByUser = true;
    this.setState('thinking');
  }

  private async executeMacTool(call: MacToolCall) {
    if (!call.id || !call.tool) return;
    const t0 = Date.now();
    if (this.quiet || !this.hooks.runMacTool) {
      this.emitDebug({
        cat: 'mac_tools',
        event: 'tool_rejected',
        level: 'warn',
        traceId: call.traceId,
        msg: `${call.tool}: not available (quiet=${this.quiet})`,
      });
      this.send({ type: 'mac-tool-result', id: call.id, ok: false, error: t('error.no-tools') });
      return;
    }
    this.macRunning.add(call.id);
    this.hooks.onMacAction?.({ active: true, tool: call.tool, category: call.category, label: call.label });
    const result = await this.hooks.runMacTool(call).catch((e): MacToolResult => ({
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    }));
    if (!this.macRunning.delete(call.id)) {
      this.emitDebug({
        cat: 'mac_tools',
        event: 'tool_dropped',
        level: 'warn',
        traceId: call.traceId,
        ms: Date.now() - t0,
        msg: `${call.tool}: the result is dropped (cancelled or disconnected)`,
      });
      return; // interrupted, or the connection was lost
    }
    this.send({ type: 'mac-tool-result', id: call.id, ...result });
  }

  private abortMacTools() {
    if (this.macRunning.size > 0) {
      this.macRunning.clear();
      this.hooks.cancelMacTools?.();
    }
    this.hooks.onMacAction?.({ active: false });
  }

  private forgetQuestions() {
    this.asked.clear();
    this.answers = [];
    this.hooks.cancelClaude();
    this.abortMacTools();
  }

  /** Whether an answer of Claude or a macOS tool is awaited */
  get waiting() {
    return this.asked.size > 0 || this.macRunning.size > 0;
  }

  /** Tells the server the status and permissions of the local macOS tools */
  setMacTools(status: MacToolsStatus) {
    const payload = { type: 'mac-tools-status', ...status };
    const key = JSON.stringify(payload);
    if (key === this.lastSentMacToolsJson) return;
    if (this.send(payload)) this.lastSentMacToolsJson = key;
  }

  /** Switches "Watch together" on the server */
  setWatchTogether(enabled: boolean) {
    if (enabled === this.watchTogether) return;
    this.watchTogether = enabled;
    this.send({ type: 'watch-mode', enabled });
  }

  /** Switches JSONL debugging on the server and the stream of debug-event over WS */
  setDebugMode(enabled: boolean) {
    if (enabled === this.debugMode) return;
    this.debugMode = enabled;
    this.send({ type: 'debug-mode', enabled });
  }

  /** Sends a bug marker to the server at the same time, to mark the same second in its journal */
  sendDebugMark(traceId: string, note: string) {
    this.send({ type: 'debug-mark', trace_id: traceId, note });
  }

  /** The profile of the current session (neither logged nor saved) */
  setSessionProfile(unrestricted: boolean) {
    const was = this.sessionUnrestricted;
    this.sessionUnrestricted = unrestricted;
    if (was && !unrestricted) this.forgetQuestions();
    this.send({ type: 'session-profile', unrestricted });
  }

  /** Sends a chunk of the system sound and a frame in "Watch together" */
  sendWatchChunk(chunk: WatchChunk) {
    if (!this.watchTogether || this.quiet || this.state === 'offline') return;
    this.emitDebug({
      cat: 'watch',
      event: chunk.silent ? 'chunk_silent' : 'chunk_send',
      level: 'debug',
      msg: chunk.silent
        ? `silence (${chunk.app || '-'})`
        : `${chunk.app || '-'} (${chunk.durationSec ?? 0}s, frames=${chunk.frames?.length ?? (chunk.image ? 1 : 0)})`,
      data: {
        app: chunk.app,
        silent: chunk.silent,
        durationSec: chunk.durationSec,
        pcmChars: chunk.pcm16?.length ?? 0,
        hasImage: Boolean(chunk.image),
        frameCount: chunk.frames?.length ?? (chunk.image ? 1 : 0),
      },
      live: { title: chunk.title },
    });
    this.send({ type: 'watch-chunk', ...chunk });
  }

  /** Whether Gemini / Claude may be asked now */
  setClaude(status: ClaudeStatus, provider?: SearchProvider) {
    if (status === 'off') this.forgetQuestions();
    const payload = provider ? { type: 'claude-status', status, provider } : { type: 'claude-status', status };
    const key = JSON.stringify(payload);
    if (key === this.lastSentClaudeJson) return;
    if (this.send(payload)) this.lastSentClaudeJson = key;
  }

  /** Switches the local voice on the client (MLX) */
  setLocalTts(local: boolean) {
    this.localTts = local;
    this.syncServerTtsMode();
  }

  /** Switches the spoken reply (false: text only, neither the server nor the client spends anything on a voice) */
  setVoiceOutput(on: boolean) {
    const changed = this.voiceOutput !== on;
    this.voiceOutput = on;
    this.syncServerTtsMode();
    if (changed && !on) {
      this.hooks.cancelSynth?.();
      this.hooks.stop();
    }
  }

  /** Updates both voice settings with one message to the server */
  setTtsOptions(voiceOutput: boolean, localTts: boolean) {
    const voiceChanged = this.voiceOutput !== voiceOutput;
    this.voiceOutput = voiceOutput;
    this.localTts = localTts;
    this.syncServerTtsMode();
    if (voiceChanged && !voiceOutput) {
      this.hooks.cancelSynth?.();
      this.hooks.stop();
    }
  }

  private syncServerTtsMode() {
    const local = !this.voiceOutput || this.localTts;
    if (local === this.lastSentTtsLocal) return;
    if (this.send({ type: 'tts-mode', local })) this.lastSentTtsLocal = local;
  }

  /** The voice on the Mac takes up a sentence. Does nothing if the server speaks or there is nothing to say */
  private startVoice(line: QueuedLine): PreparedVoice | undefined {
    if (!this.voiceOutput || !this.localTts || line.audio || !line.ttsText) return undefined;
    return line.voice ??= this.hooks.prepareVoice?.(line.ttsText, line.emotion);
  }

  /** While one sentence sounds, the voice prepares the next ones, but not more than MAX_PRESYNTH */
  private prepareNext() {
    let started = 0;
    for (const line of this.queue) {
      if (started === MAX_PRESYNTH) return;
      if (this.startVoice(line)) started++;
    }
  }

  private async pump() {
    if (this.playing) return;
    this.playing = true;
    const token = this.playGen;
    try {
      for (let line = this.queue.shift(); line; line = this.queue.shift()) {
        const { text } = line;
        const audio = this.voiceOutput ? line.audio : null;
        const voice = this.voiceOutput && !audio ? line.voice ?? this.startVoice(line) : undefined;
        this.prepareNext();
        let shown = false;
        const show = () => {
          if (shown || token !== this.playGen) return;
          shown = true;
          this.reportSilence();
          this.setState('speaking');
          this.heard += `${text} `;
          this.hooks.onLine({ ...line, audio });
        };
        if (!voice) show();
        const sound = voice ? voice.play(show) : audio ? this.hooks.play(audio) : undefined;
        await sound?.catch((e) => this.hooks.onError(t('bubble.no-sound', { error: e })));
        if (token !== this.playGen) return;
        show(); // the voice failed: the text remains
        if (voice || audio) this.quietSince = performance.now();
      }
    } finally {
      if (token === this.playGen) {
        this.playing = false;
        this.settle();
      }
    }
  }

  /** How long it was silent between sentences of one reply */
  private reportSilence() {
    if (this.quietSince === undefined) return;
    this.emitDebug({
      cat: 'tts', event: 'silence', level: 'debug', traceId: this.currentTraceId, ms: Math.round(performance.now() - this.quietSince),
    });
    this.quietSince = undefined;
  }

  /** Everything the server expects after the last line. */
  private settle() {
    if (this.playing || !this.accepting) return;
    for (; this.synthComplete > 0; this.synthComplete--) this.send({ type: 'frontend-playback-complete' });
    if (this.chainEnded) {
      this.accepting = false;
      this.quietSince = undefined;
      this.heard = '';
      this.hooks.onTurnEnd?.();
      this.setState('idle');
    }
  }

  private drop() {
    this.setDrawing(false);
    this.playGen++;
    this.quietSince = undefined;
    this.playing = false;
    this.accepting = false;
    this.queue = [];
    this.heard = '';
    this.synthComplete = 0;
    this.chainEnded = false;
    this.hooks.cancelSynth?.();
    this.hooks.stop();
  }

  private clearVoiceContinuation() {
    this.lastVoice = undefined;
    this.pendingVoicePrefix = undefined;
  }

  /** The user began to speak; if the character was replying, it falls silent. */
  userStartedSpeaking(now = Date.now()) {
    if (this.state === 'offline' || this.quiet) return;
    const canContinue = this.state === 'thinking'
      && this.heard === ''
      && this.lastVoice !== undefined
      && now - this.lastVoice.at <= VOICE_CONTINUATION_MS;
    if (canContinue) {
      this.pendingVoicePrefix = this.lastVoice!.audio;
    } else if (this.state !== 'listening') {
      this.pendingVoicePrefix = undefined;
    }
    this.lastVoice = undefined;
    this.interrupt(canContinue);
    this.send({ type: 'user-speaks' }); // the server wakes the video card while the user finishes the phrase
    this.setState('listening');
  }

  /** stop: the person wants nothing more, a drawing neither */
  private interrupt(continuation = false, stop = false) {
    this.abortMacTools();
    if (this.state === 'thinking' || this.state === 'speaking') {
      if (continuation) {
        this.emitDebug({
          cat: 'turn',
          event: 'voice_continue',
          level: 'debug',
          traceId: this.currentTraceId,
          msg: 'The spoken phrase goes on (merged)',
        });
      } else {
        this.emitDebug({
          cat: 'turn',
          event: 'interrupt',
          level: 'warn',
          traceId: this.currentTraceId,
          msg: `Interrupted (heard ${this.heard.trim().length} chars)`,
        });
      }
      this.send({ type: 'interrupt-signal', text: this.heard.trim(), ...(stop ? { stop } : {}) });
      this.drop();
      this.hooks.onTurnEnd?.();
    }
    this.found = false;
  }

  /** Interrupt the current reply with the Stop button of the chat window */
  stopReply() {
    this.clearVoiceContinuation();
    if (this.state === 'thinking' || this.state === 'speaking') {
      this.interrupt(false, true);
      this.setState('idle');
    } else if (this.waiting) {
      this.forgetQuestions();
    }
  }

  setQuiet(quiet: boolean) {
    if (quiet === this.quiet) return;
    this.quiet = quiet;
    if (!quiet) {
      this.lastActivity = Date.now(); // count the silence anew, or it would speak at once
      return;
    }
    this.clearVoiceContinuation();
    this.forgetQuestions();
    this.interrupt();
    if (this.state !== 'offline') this.setState('idle');
  }

  setMode(mode: Mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.clearVoiceContinuation();
    this.forgetQuestions();
    this.interrupt();
    this.send({ type: 'mode', mode });
    if (this.state !== 'offline') this.setState('idle');
    if (mode === 'teacher') this.tell({ event: 'lesson-started' });
  }

  /** heard: the words, if this Mac has recognized them. Without them the server gets the sound */
  userStoppedSpeaking(audio: Float32Array, images: Image[], screen: ScreenText, now = Date.now(), heard: string | null = null) {
    if (this.state !== 'listening') return;
    const prefix = this.pendingVoicePrefix;
    this.pendingVoicePrefix = undefined;
    const finalAudio = prefix ? mergeVoiceAudio(prefix, audio) : audio;
    const merged = prefix !== undefined && finalAudio !== audio;
    if (merged) heard = null; // these words are only the end of the phrase
    const traceId = newTraceId('v');
    this.currentTraceId = traceId;
    this.askedByUser = true;
    this.heard = '';
    this.lastVoice = { audio: finalAudio, at: now };
    this.emitDebug({
      cat: 'turn',
      event: 'voice_send',
      traceId,
      msg: merged
        ? `Sound ${(finalAudio.length / 16000).toFixed(1)}s (merged ${(prefix.length / 16000).toFixed(1)}s + ${(audio.length / 16000).toFixed(1)}s), img=${images.length}, win=${screen.length}`
        : `Sound ${(finalAudio.length / 16000).toFixed(1)}s, img=${images.length}, win=${screen.length}`,
      data: {
        samples: finalAudio.length,
        merged,
        heardHere: heard !== null,
        images: images.length,
        screenApps: screen.slice(0, 5).map((w) => w.app),
      },
    });
    for (let i = 0; heard === null && i < finalAudio.length; i += AUDIO_CHUNK) {
      this.send({ type: 'mic-audio-data', pcm16: encodePcm16(finalAudio.subarray(i, i + AUDIO_CHUNK)) });
    }
    this.send({ type: 'mic-audio-end', images, screen, ...(heard === null ? {} : { heard }), ...(this.debugMode ? { trace_id: traceId } : {}) });
    this.setState('thinking');
  }

  /** The microphone was switched off in the middle of a phrase */
  cancelListening() {
    this.clearVoiceContinuation();
    if (this.state === 'listening') this.setState('idle');
  }

  /** A text message of the user from the chat window. May interrupt the current reply. */
  sendText(text: string, images: Image[] = [], screen: ScreenText = []): boolean {
    const clean = text.trim();
    if (!clean || this.state === 'offline' || this.quiet) return false;
    this.clearVoiceContinuation();
    if (this.state === 'listening') this.setState('idle');
    this.interrupt();
    const traceId = newTraceId('c');
    this.currentTraceId = traceId;
    this.askedByUser = true;
    this.emitDebug({
      cat: 'turn',
      event: 'text_send',
      traceId,
      msg: clean.slice(0, 180),
      data: { text: clean, images: images.length, screenApps: screen.slice(0, 5).map((w) => w.app) },
    });
    this.send(this.debugMode ? { type: 'text-input', text: clean, images, screen, trace_id: traceId } : { type: 'text-input', text: clean, images, screen });
    this.setState('thinking');
    return true;
  }

  /** Gives the server new messages and letters to think about, in silence. Their text goes into no journal */
  judgeNews(batch: NewsBatch): boolean {
    if (this.state !== 'idle' || this.quiet || this.sessionUnrestricted) return false;
    this.emitDebug({ cat: 'turn', event: 'news', level: 'debug', msg: `${batch.items.length} new` });
    return this.send({ type: 'news', ...batch });
  }

  /** Something happened, e.g. a lesson has begun. Only when the character is free. */
  tell(about: CompanionEvent) {
    if (this.state !== 'idle' || this.quiet) return;
    const traceId = newTraceId('e');
    this.currentTraceId = traceId;
    this.askedByUser = false;
    this.emitDebug({ cat: 'turn', event: 'tell', level: 'debug', traceId, msg: about.event });
    this.send(this.debugMode ? { type: 'event', ...about, trace_id: traceId } : { type: 'event', ...about });
    this.setState('thinking');
  }

  /** Speak first; what to say is decided by the prompt on the server. */
  speakUp(images: Image[], screen: ScreenText) {
    if (this.state !== 'idle' || this.quiet) return;
    const traceId = newTraceId('p');
    this.currentTraceId = traceId;
    this.askedByUser = false;
    this.emitDebug({ cat: 'turn', event: 'proactive', level: 'debug', traceId, msg: `img=${images.length}, win=${screen.length}` });
    this.send(this.debugMode ? { type: 'ai-speak-signal', images, screen, trace_id: traceId } : { type: 'ai-speak-signal', images, screen });
    this.setState('thinking');
  }
}
