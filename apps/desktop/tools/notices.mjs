// The licences of what is packed into the app, into out/native/THIRD-PARTY-NOTICES.txt. Runs after electron-vite build, which says
// in licences.json what it has taken; Electron and Chromium bring their own files. A new library without an entry stops the build.
import { readFileSync, writeFileSync } from 'node:fs';

const top = new URL('../', import.meta.url).pathname;
const read = (file) => readFileSync(top + file, 'utf8').trim();
const text = (name) => read(`licences/${name}.txt`);
const version = (name) => JSON.parse(read(`node_modules/${name}/package.json`)).version;

const vrm = ['https://github.com/pixiv/three-vrm', 'MIT'];
/** What Vite may take: where it is from, the licence, its text if the package itself has none */
const PACKED = {
  three: ['https://github.com/mrdoob/three.js', 'MIT'],
  '@pixiv/three-vrm': vrm,
  '@pixiv/three-vrm-animation': vrm,
  '@ricky0123/vad-web': ['https://github.com/ricky0123/vad', 'ISC', 'vad-web'],
  'onnxruntime-web': ['https://github.com/microsoft/onnxruntime', 'MIT', 'onnxruntime'],
};
/** The version of sherpa-onnx whose parts are named below: after an update look into its cmake/*.cmake */
const SHERPA = '1.13.8';
/** What is compiled into libsherpa-onnx-c-api and libonnxruntime */
const INSIDE_SHERPA = [
  ['espeak-ng', 'https://github.com/csukuangfj/espeak-ng/tree/ed530aa113046142eb5115cf2fc9157854d0ffe1', 'GPL-3.0-or-later', 'gpl-3.0'],
  ['piper-phonemize', 'https://github.com/csukuangfj/piper-phonemize/tree/f3ff95afc03640bc1399e113e83361192a2fafb4', 'MIT', 'piper-phonemize'],
  ['onnxruntime', 'https://github.com/microsoft/onnxruntime/tree/v1.28.2', 'MIT', 'onnxruntime'],
  ['openfst', 'https://github.com/csukuangfj/openfst/tree/v1.8.5-2026-07-09', 'Apache-2.0', 'apache-2.0'],
  ['kaldifst', 'https://github.com/k2-fsa/kaldifst', 'Apache-2.0', 'apache-2.0'],
  ['kaldi-decoder', 'https://github.com/k2-fsa/kaldi-decoder/tree/v0.3.0', 'Apache-2.0', 'apache-2.0'],
  ['kaldi-native-fbank', 'https://github.com/csukuangfj/kaldi-native-fbank/tree/v1.22.3', 'Apache-2.0', 'apache-2.0'],
  ['simple-sentencepiece', 'https://github.com/pkufool/simple-sentencepiece/tree/v0.7', 'Apache-2.0', 'apache-2.0'],
  ['Eigen', 'https://gitlab.com/libeigen/eigen/-/tree/5.0.1', 'MPL-2.0', 'mpl-2.0'],
  ['kissfft', 'https://github.com/mborgerding/kissfft', 'BSD-3-Clause', 'kissfft'],
  ['hclust-cpp', 'https://github.com/csukuangfj/hclust-cpp/tree/2026-02-25', 'BSD-2-Clause', 'hclust-cpp'],
  ['JSON for Modern C++', 'https://github.com/nlohmann/json/tree/v3.12.0', 'MIT', 'nlohmann-json'],
];

const taken = ['main', 'preload', 'renderer'].flatMap((part) => JSON.parse(read(`out/${part}/licences.json`)).map(({ name }) => name));
const unknown = [...new Set(taken)].filter((name) => !PACKED[name]);
if (unknown.length) throw new Error(`tools/notices.mjs does not know the licence of ${unknown.join(', ')}`);
const lock = JSON.parse(read('package-lock.json')).packages;
for (const [path, { dev, version: is }] of Object.entries(lock)) {
  if (!path || dev) continue;
  if (!path.startsWith('node_modules/sherpa-onnx-')) throw new Error(`tools/notices.mjs does not know ${path}, which goes into the app`);
  if (path !== 'node_modules/sherpa-onnx-node' && is !== SHERPA) throw new Error(`sherpa-onnx is ${is}: check INSIDE_SHERPA in tools/notices.mjs`);
}

const parts = [
  ...Object.entries(PACKED).map(([name, [source, licence, file]]) => [`${name} ${version(name)}`, source, licence, file ? text(file) : read(`node_modules/${name}/LICENSE`)]),
  ['Silero VAD', 'https://github.com/snakers4/silero-vad', 'MIT', text('silero-vad')],
  [`sherpa-onnx ${SHERPA}`, `https://github.com/k2-fsa/sherpa-onnx/tree/v${SHERPA}`, 'Apache-2.0', text('apache-2.0')],
  ...INSIDE_SHERPA.map(([name, source, licence, file]) => [`${name}, inside sherpa-onnx`, source, licence, text(file)]),
  ['What onnxruntime itself is made of', 'https://github.com/microsoft/onnxruntime', 'as named below', text('onnxruntime-third-party')],
];
// The parts with the same text share it
const texts = new Map();
for (const [name, , , body] of parts) texts.set(body, [...(texts.get(body) ?? []), name]);
const line = '='.repeat(100);
const said = [
  `Ledgewick, https://github.com/Tihoxodka/Ledgewick, is under the MIT licence: see LICENSE beside this file.
What it is packed with keeps the licences below. Electron and Chromium have files of their own.

One part, espeak-ng inside sherpa-onnx, is under the GNU General Public License, version 3 or later. So the packed app as a whole
may be passed on only under the terms of that licence. The source of everything is at the addresses below and at ours; the files
of Ledgewick themselves stay under MIT.`,
  parts.map(([name, source, licence]) => `${name}\n    ${licence}, ${source}`).join('\n'),
  ...[...texts].map(([body, names]) => `${line}\n${names.join('\n')}\n${line}\n\n${body}`),
].join('\n\n');
writeFileSync(`${top}out/native/THIRD-PARTY-NOTICES.txt`, `${said}\n`);
console.log(`The licences for the app: ${parts.length} parts, ${texts.size} texts`);
