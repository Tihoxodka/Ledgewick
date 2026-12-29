/** A letter as Mail keeps it on the disk (.emlx): the length in the first line, the letter itself (MIME), a plist with its flags. */
import { decodeXmlEntities } from './mac-xlsx.ts';

export interface LetterFile {
  headers: string;
  to: string[];
  attachments: string[];
  text: string;
  /** Marked as junk by Mail or by the person */
  junk: boolean;
}

/** "latin1" keeps every byte as one character until the charset of the part is known */
interface Part { headers: string; body: string }

const MAX_DEPTH = 12;
/** Bit 24 of the flags of a letter */
const JUNK = 2 ** 24;

function split(raw: string): Part {
  const end = /\r?\n\r?\n/.exec(raw);
  const headers = end ? raw.slice(0, end.index) : raw;
  return { headers: headers.replace(/\r?\n[ \t]+/g, ' '), body: end ? raw.slice(end.index + end[0].length) : '' };
}

const header = (headers: string, name: string) =>
  headers.split(/\r?\n/).find((l) => l.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? '';

function parameter(value: string, name: string): string {
  const encoded = new RegExp(`;\\s*${name}\\*(?:0\\*)?=\\s*"?([^";]*)`, 'i').exec(value)?.[1];
  if (encoded) {
    const [, charset, words] = /^([^']*)'[^']*'(.*)$/.exec(encoded) ?? ['', 'utf-8', encoded];
    return decode(Buffer.from(words.replace(/%([0-9a-f]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1'), charset);
  }
  const plain = new RegExp(`;\\s*${name}=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^;\\s]*))`, 'i').exec(value);
  return plain ? words(plain[1]?.replace(/\\(.)/g, '$1') ?? plain[2]) : '';
}

function decode(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes); // a charset nobody knows
  }
}

const quoted = (s: string) => s.replace(/=([0-9a-f]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)));

/** =?utf-8?B?...?= in a header. A header without it may be written in UTF-8 as it is */
function words(value: string): string {
  if (!/=\?[^?\s]+\?[bq]\?/i.test(value)) return decode(Buffer.from(value, 'latin1'), 'utf-8');
  return value.replace(/(\?=)\s+(?==\?)/g, '$1').replace(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi, (_m, charset, how, text) =>
    decode(how.toLowerCase() === 'b' ? Buffer.from(text, 'base64') : Buffer.from(quoted(text.replaceAll('_', ' ')), 'latin1'), charset));
}

function bytes({ headers, body }: Part): Buffer {
  const how = header(headers, 'content-transfer-encoding').toLowerCase();
  if (how.startsWith('base64')) return Buffer.from(body, 'base64');
  return Buffer.from(how.startsWith('quoted') ? quoted(body.replace(/=[ \t]*\r?\n/g, '')) : body, 'latin1');
}

const NAMED: Record<string, string> = {
  ndash: '–', mdash: '—', laquo: '«', raquo: '»', hellip: '…', bull: '•', middot: '·', euro: '€', copy: '©', reg: '®', trade: '™', deg: '°',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', zwnj: '', zwj: '', shy: '',
  aring: 'å', auml: 'ä', ouml: 'ö', uuml: 'ü', eacute: 'é', egrave: 'è', szlig: 'ß', Aring: 'Å', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', Eacute: 'É',
};

export function htmlText(html: string): string {
  const plain = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/table|\/blockquote)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&([a-z]+);/gi, (all, name) => NAMED[name] ?? all);
  return tidy(decodeXmlEntities(plain));
}

const tidy = (s: string) =>
  s.replace(/\r\n?/g, '\n').replace(/[\u00a0\t ]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

function read(part: Part, found: { attachments: string[] }, depth = 0): string {
  const type = header(part.headers, 'content-type') || 'text/plain';
  const kind = type.split(';')[0].trim().toLowerCase();
  const boundary = parameter(type, 'boundary');
  if (kind.startsWith('multipart/') && boundary && depth < MAX_DEPTH) {
    const pieces = `\n${part.body}`.split(`\n--${boundary}`).slice(1);
    const end = pieces.findIndex((p) => p.startsWith('--'));
    const parts = (end < 0 ? pieces : pieces.slice(0, end)).map((p) => split(p.replace(/^[^\n]*\n/, '')));
    const texts = parts.map((p) => read(p, found, depth + 1));
    // The same letter several times, the richest last: Mail shows that one
    if (kind === 'multipart/alternative') return texts.findLast(Boolean) ?? '';
    return texts.filter(Boolean).join('\n\n');
  }
  const disposition = header(part.headers, 'content-disposition');
  const name = parameter(disposition, 'filename') || parameter(type, 'name');
  if (name || /^attachment/i.test(disposition)) {
    if (name) found.attachments.push(name);
    return '';
  }
  if (kind !== 'text/plain' && kind !== 'text/html') return '';
  const text = decode(bytes(part), parameter(type, 'charset'));
  return kind === 'text/html' ? htmlText(text) : tidy(text);
}

export function readLetterFile(file: Buffer): LetterFile {
  const line = file.indexOf(0x0a);
  const size = Number(file.subarray(0, line).toString('latin1').trim());
  if (line < 0 || !Number.isSafeInteger(size) || size <= 0) throw new Error('not an emlx file');
  const letter = split(file.subarray(line + 1, line + 1 + size).toString('latin1'));
  const flags = /<key>flags<\/key>\s*<integer>(\d+)<\/integer>/.exec(file.subarray(line + 1 + size).toString('latin1'))?.[1];
  const found = { attachments: [] as string[] };
  const text = read(letter, found);
  return {
    headers: letter.headers,
    to: [...header(letter.headers, 'to').matchAll(/[^\s<>,;"]+@[^\s<>,;"]+/g)].map((m) => m[0]).slice(0, 10),
    attachments: found.attachments.slice(0, 20),
    text,
    junk: Math.floor(Number(flags ?? 0) / JUNK) % 2 === 1,
  };
}
