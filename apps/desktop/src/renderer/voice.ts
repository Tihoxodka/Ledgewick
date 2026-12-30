export interface PcmChunk {
  pcm16: string;
  sampleRate: number;
}

export interface VoiceStream {
  push(chunk: PcmChunk): void;
  finish(): Promise<void>;
  /** stop() came after beginStream(): this sound is not needed any more */
  stopped(): boolean;
}

/** Plays lines (WAV or streamed PCM16 chunks) and decides by the sound how open the mouth is. */
export class Voice {
  private ctx = new AudioContext();
  private analyser = this.ctx.createAnalyser();
  private spectrum: Uint8Array<ArrayBuffer>;
  private wave: Float32Array<ArrayBuffer>;
  private activeSources = new Set<AudioBufferSourceNode>();
  private finishWaiters = new Set<() => void>();
  private generation = 0;

  constructor() {
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.5;
    this.spectrum = new Uint8Array(this.analyser.frequencyBinCount);
    this.wave = new Float32Array(this.analyser.fftSize);
    this.analyser.connect(this.ctx.destination);
  }

  async play(base64: string) {
    const generation = this.generation;
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    const buffer = await this.ctx.decodeAudioData(Uint8Array.fromBase64(base64).buffer);
    if (generation !== this.generation) return; // stopped while the sound was being decoded
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.analyser);
    this.activeSources.add(source);
    await new Promise<void>((resolve) => {
      const done = () => {
        this.activeSources.delete(source);
        this.finishWaiters.delete(done);
        resolve();
      };
      this.finishWaiters.add(done);
      source.onended = done;
      source.start();
    });
  }

  /** Opens a seamless queue of PCM16 chunks with one analyser for the lips */
  beginStream(): VoiceStream {
    const generation = this.generation;
    const stopped = () => generation !== this.generation;
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    let nextStart = 0;
    let pending = 0;
    let ended = false;
    let resolveDone: (() => void) | undefined;

    const tryFinish = () => {
      if (resolveDone && (stopped() || (ended && pending === 0))) {
        const fn = resolveDone;
        resolveDone = undefined;
        this.finishWaiters.delete(tryFinish);
        fn();
      }
    };
    this.finishWaiters.add(tryFinish);

    return {
      push: ({ pcm16, sampleRate }) => {
        if (stopped() || !pcm16) return;
        const bytes = Uint8Array.fromBase64(pcm16);
        const usable = bytes.byteLength - (bytes.byteLength % 2);
        if (usable <= 0) return;
        const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, usable / 2);
        const samples = new Float32Array(pcm.length);
        for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;

        const rate = sampleRate > 0 ? sampleRate : 24000;
        const buffer = this.ctx.createBuffer(1, samples.length, rate);
        buffer.copyToChannel(samples, 0);

        const source = this.ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(this.analyser);
        this.activeSources.add(source);
        pending++;

        const now = this.ctx.currentTime;
        const startAt = nextStart > now + 0.005 ? nextStart : now + 0.02;
        nextStart = startAt + buffer.duration;

        source.onended = () => {
          this.activeSources.delete(source);
          pending = Math.max(0, pending - 1);
          tryFinish();
        };
        source.start(startAt);
      },
      finish: () => {
        ended = true;
        if (stopped() || pending === 0) {
          this.finishWaiters.delete(tryFinish);
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          resolveDone = resolve;
          tryFinish();
        });
      },
      stopped,
    };
  }

  /** A kitchen timer: three short notes, twice. Not one of her lines, so stop() leaves it alone and the lips do not move */
  ring() {
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    const start = this.ctx.currentTime + 0.05;
    for (const at of [0, 0.18, 0.36, 0.9, 1.08, 1.26]) {
      const note = this.ctx.createOscillator();
      const loudness = this.ctx.createGain();
      note.frequency.value = 1320;
      loudness.gain.setValueAtTime(0.25, start + at);
      loudness.gain.exponentialRampToValueAtTime(0.001, start + at + 0.15);
      note.connect(loudness).connect(this.ctx.destination);
      note.start(start + at);
      note.stop(start + at + 0.16);
    }
  }

  stop() {
    this.generation++;
    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch { /* already stopped */ }
    }
    this.activeSources.clear();
    const waiters = [...this.finishWaiters];
    this.finishWaiters.clear();
    for (const done of waiters) done();
  }

  /** How open the mouth is (aa) and how wide (ih) or rounded (ou), 0..1 */
  mouth() {
    if (this.activeSources.size === 0) return { aa: 0, ih: 0, ou: 0 };
    this.analyser.getFloatTimeDomainData(this.wave);
    const rms = Math.sqrt(this.wave.reduce((sum, v) => sum + v * v, 0) / this.wave.length);
    const open = Math.min(1, rms * 7);
    // The second resonance of vowels: high for "i" and "e", low for "u" and "o"
    this.analyser.getByteFrequencyData(this.spectrum);
    const band = (from: number, to: number) => {
      const hz = this.ctx.sampleRate / this.analyser.fftSize;
      const part = this.spectrum.subarray(Math.round(from / hz), Math.round(to / hz));
      return part.reduce((a, b) => a + b, 0) / part.length;
    };
    const high = band(1700, 2800);
    const tone = high / (high + band(500, 1100) + 1);
    const wide = Math.max(0, Math.min(1, (tone - 0.42) * 6));
    const round = Math.max(0, Math.min(1, (0.36 - tone) * 6));
    return { aa: open * (1 - 0.6 * Math.max(wide, round)), ih: open * wide * 0.7, ou: open * round * 0.7 };
  }
}
