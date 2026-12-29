/** Messages of the current session for the chat window. */
import type { ChatMessage, ChatPicture } from './settings';

const MAX_MESSAGES = 200;

export class ChatHistory {
  private items: ChatMessage[] = [];
  private incognitoSnapshot: ChatMessage[] | null = null;
  private seq = 0;
  /** Only here: leaves together with its message */
  private pictures = new Map<string, ChatPicture>();

  get messages(): ChatMessage[] {
    return this.items.map((m) => ({ ...m }));
  }

  /** Incognito starts: the usual history is put aside, so that nothing of incognito is left after it */
  beginIncognito() {
    if (this.incognitoSnapshot !== null) return;
    this.finishAssistant();
    this.incognitoSnapshot = this.items.map((m) => ({ ...m }));
  }

  /** Incognito ends: its messages are erased and the usual history comes back */
  endIncognito() {
    if (this.incognitoSnapshot === null) return;
    this.items = this.incognitoSnapshot.map((m) => ({ ...m }));
    this.incognitoSnapshot = null;
    this.forgetPictures();
  }

  private nextId(): string {
    return `m-${++this.seq}`;
  }

  private trim() {
    if (this.items.length > MAX_MESSAGES) {
      this.items = this.items.slice(-MAX_MESSAGES);
      this.forgetPictures();
    }
  }

  private forgetPictures() {
    const kept = new Set([...this.items, ...this.incognitoSnapshot ?? []].map(({ id }) => id));
    for (const id of this.pictures.keys()) if (!kept.has(id)) this.pictures.delete(id);
  }

  addPicture(picture: ChatPicture, at = Date.now()): ChatMessage {
    this.finishAssistant();
    const msg: ChatMessage = { id: this.nextId(), role: 'assistant', text: '', at, picture: { title: picture.title } };
    this.pictures.set(msg.id, picture);
    this.items.push(msg);
    this.trim();
    return { ...msg };
  }

  picture(id: string): ChatPicture | undefined {
    return this.pictures.get(id);
  }

  addUser(text: string, at = Date.now()): ChatMessage | null {
    const clean = text.trim();
    if (!clean) return null;
    this.finishAssistant();
    const msg: ChatMessage = { id: this.nextId(), role: 'user', text: clean, at };
    this.items.push(msg);
    this.trim();
    return { ...msg };
  }

  appendAssistantChunk(text: string, emotion?: string, at = Date.now()): ChatMessage | null {
    const clean = text.trim();
    if (!clean) return null;
    const last = this.items.at(-1);
    if (last && last.role === 'assistant' && last.streaming) {
      const sep = last.text.endsWith('\n') || clean.startsWith('\n') ? '' : ' ';
      last.text = `${last.text}${sep}${clean}`;
      if (emotion) last.emotion = emotion;
      return { ...last };
    }
    const msg: ChatMessage = {
      id: this.nextId(),
      role: 'assistant',
      text: clean,
      at,
      emotion,
      streaming: true,
    };
    this.items.push(msg);
    this.trim();
    return { ...msg };
  }

  finishAssistant() {
    const last = this.items.at(-1);
    if (last && last.role === 'assistant' && last.streaming) {
      last.streaming = false;
    }
  }

  addSystem(text: string, at = Date.now()): ChatMessage | null {
    const clean = text.trim();
    if (!clean) return null;
    this.finishAssistant();
    const msg: ChatMessage = { id: this.nextId(), role: 'system', text: clean, at };
    this.items.push(msg);
    this.trim();
    return { ...msg };
  }

  clear() {
    this.items = [];
    this.forgetPictures();
  }
}
