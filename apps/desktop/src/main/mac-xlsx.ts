/** Reads XLSX tables without extra packages: it is a ZIP with XML inside. */
import { basename } from 'node:path';
import { inflateRawSync } from 'node:zlib';

/** A character by its number; a number outside Unicode occurs only in a damaged file */
const char = (code: number) => (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '');

export function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_m, n) => char(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => char(parseInt(h, 16)))
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&'); // last: "&amp;lt;" is "&lt;" written out
}

function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  // Look for the End of Central Directory (0x06054b50) from the end of the buffer
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return entries;
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const cdCount = buf.readUInt16LE(eocd + 10);
  let pos = cdOffset;
  for (let i = 0; i < cdCount && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    try {
      if (method === 0) entries.set(name, raw);
      else if (method === 8) entries.set(name, inflateRawSync(raw));
    } catch { /* skip a damaged entry */ }
  }
  return entries;
}

export function extractXlsxText(buf: Buffer, maxChars = 16_000): string {
  const entries = readZipEntries(buf);
  const shared: string[] = [];
  const ssXml = entries.get('xl/sharedStrings.xml')?.toString('utf8') ?? '';
  for (const m of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const parts = [...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXmlEntities(t[1]));
    shared.push(parts.join(''));
  }

  const sheets = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort();

  const out: string[] = [];
  let total = 0;
  for (const sheetKey of sheets) {
    const xml = entries.get(sheetKey)?.toString('utf8') ?? '';
    out.push(`=== ${basename(sheetKey, '.xml')} ===`);
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cellMatch[1];
        const body = cellMatch[2];
        const type = attrs.match(/\bt="([^"]+)"/)?.[1] ?? '';
        const val = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        const inline = body.match(/<t\b[^>]*>([\s\S]*?)<\/t>/)?.[1];
        let text = '';
        if (type === 's' && val !== undefined) text = shared[Number(val)] ?? '';
        else if (inline !== undefined) text = decodeXmlEntities(inline);
        else if (val !== undefined) text = decodeXmlEntities(val);
        if (text.trim()) cells.push(text.trim());
      }
      if (!cells.length) continue;
      const line = cells.join(' | ');
      out.push(line);
      total += line.length + 1;
      if (total >= maxChars) return out.join('\n').slice(0, maxChars);
    }
  }
  return out.join('\n').slice(0, maxChars);
}
