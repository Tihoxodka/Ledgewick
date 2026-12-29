/** The part of the package that ears-worker.ts uses; it has no types of its own */
declare module 'sherpa-onnx-node' {
  interface Stream {
    acceptWaveform(sound: { sampleRate: number; samples: Float32Array }): void;
  }
  export class OfflineRecognizer {
    constructor(config: object);
    createStream(): Stream;
    decode(stream: Stream): void;
    getResult(stream: Stream): { text: string };
  }
}
