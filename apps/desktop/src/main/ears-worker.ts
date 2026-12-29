/** Speech recognition on this Mac: a process of its own, so that the window and the menus do not wait for it.
 *  What it hears is written nowhere. */
import { join } from 'node:path';
import { OfflineRecognizer } from 'sherpa-onnx-node';
import type { EarsAnswer, EarsRequest } from './ears.ts';

const SAMPLE_RATE = 16_000;
/** As in server/companion/asr.py: the English model hears nothing in a phrase with pauses of absolute silence */
const HISS = 3e-4;

let recognizer: OfflineRecognizer | undefined;
let hiss = false;

function load({ folder, kind }: Extract<EarsRequest, { op: 'load' }>) {
  const file = (name: string) => join(folder, name);
  hiss = kind === 'nemo-transducer';
  const model = hiss
    ? { transducer: { encoder: file('encoder.onnx'), decoder: file('decoder.onnx'), joiner: file('joiner.onnx') }, modelType: 'nemo_transducer' }
    : { nemoCtc: { model: file('model.onnx') } };
  recognizer = new OfflineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: hiss ? 128 : 80 },
    modelConfig: { ...model, tokens: file('tokens.txt'), numThreads: 4, provider: 'cpu', debug: 0 },
  });
}

const noise = () => HISS * Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());

function hear(samples: Float32Array): string {
  if (!recognizer) throw new Error('The model is not loaded');
  const stream = recognizer.createStream();
  stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: hiss ? samples.map((x) => x + noise()) : samples });
  recognizer.decode(stream);
  return recognizer.getResult(stream).text.replaceAll('<unk>', '').trim();
}

process.parentPort.on('message', ({ data }: { data: EarsRequest }) => {
  const answer: EarsAnswer = { id: data.id };
  try {
    if (data.op === 'load') load(data);
    else answer.text = hear(data.samples);
  } catch (e) {
    answer.error = String(e);
  }
  process.parentPort.postMessage(answer);
});
