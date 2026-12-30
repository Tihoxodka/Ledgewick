/** Pure helpers that format and clean debug events (they work both in Node and in the browser). */

import type { DebugEvent } from './settings';

const SECRET_RE = /(sk-ant-oat[\w-]{10,}|sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})/g;
const DATA_URI_RE = /^data:([^;]+);base64,(.+)$/s;
const B64_RE = /^[A-Za-z0-9+/=\r\n]+$/;
const REDACTED_KEYS = new Set(['token', 'password', 'api_key', 'apikey', 'authorization', 'secret']);
const BLOB_KEYS = new Set(['pcm16', 'audio', 'jpeg', 'image', 'data']);

export function newTraceId(prefix = 't'): string {
  const bytes = new Uint8Array(4);
  globalThis.crypto?.getRandomValues?.(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}-${hex || Math.random().toString(16).slice(2, 10)}`;
}

export function sanitizeDebugString(raw: string, maxLen = 1200): string {
  const uri = DATA_URI_RE.exec(raw);
  if (uri) return `<data:${uri[1]};base64 ${uri[2].length} chars>`;
  if (raw.length > 300 && B64_RE.test(raw.slice(0, 256))) {
    return `<base64 ${raw.length} chars>`;
  }
  const cleaned = raw.replace(SECRET_RE, '<REDACTED>').replace(/[\u2028\u2029]/g, '\n');
  if (cleaned.length > maxLen) {
    return `${cleaned.slice(0, maxLen)}… (+${cleaned.length - maxLen} chars)`;
  }
  return cleaned;
}

export function sanitizeDebugValue(value: unknown, maxLen = 1200, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'boolean' || t === 'number') return value;
  if (t === 'string') return sanitizeDebugString(value as string, maxLen);
  if (value instanceof Uint8Array) {
    return `<bytes ${value.byteLength}>`;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeDebugString(value.message, 400),
      stack: value.stack ? sanitizeDebugString(value.stack, 800) : undefined,
    };
  }
  if (depth >= 5) return sanitizeDebugString(String(value), 200);
  if (Array.isArray(value)) {
    const out = value.slice(0, 25).map((item) => sanitizeDebugValue(item, maxLen, depth + 1));
    if (value.length > 25) out.push(`<+${value.length - 25} items>`);
    return out;
  }
  if (t === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < entries.length; i++) {
      if (i >= 30) {
        out.__truncated__ = `+${entries.length - 30} keys`;
        break;
      }
      const [k, v] = entries[i];
      const lower = k.toLowerCase();
      if (REDACTED_KEYS.has(lower)) {
        out[k] = '<REDACTED>';
      } else if (BLOB_KEYS.has(lower) && typeof v === 'string' && v.length > 96) {
        const uri = DATA_URI_RE.exec(v);
        out[k] = uri ? `<data:${uri[1]};base64 ${uri[2].length} chars>` : `<base64 ${v.length} chars>`;
      } else {
        out[k] = sanitizeDebugValue(v, maxLen, depth + 1);
      }
    }
    return out;
  }
  return sanitizeDebugString(String(value), maxLen);
}

/** Fields of a tool call that hold no foreign text (the same list is on the server, mac_tools.py) */
const PLAIN_ARGS = new Set(['path', 'paths', 'dir', 'list', 'mode', 'app', 'id', 'windowIndex', 'tabIndex']);
const ISO_DATE_RE = /^\d{4}-\d\d-\d\d(T\d\d:\d\d)?$/;

/** The kind and size instead of the contents: this way a tool call can be written to disk */
export function outline(value: unknown, key = ''): unknown {
  if (PLAIN_ARGS.has(key)) return value;
  if (key === 'amount') return '<sum>'; // of an expense
  if (typeof value === 'string') return ISO_DATE_RE.test(value) ? value : `<${value.length} chars>`;
  if (Array.isArray(value)) return `<${value.length} items>`;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, outline(v, k)]));
  return value;
}

/** Filters events for the Live Inspector and the CLI by category, side, level and search text */
export function matchesDebugFilter(
  ev: DebugEvent,
  filter: { side?: string; cat?: string; level?: string; query?: string },
): boolean {
  if (filter.side && filter.side !== 'all' && ev.side !== filter.side) return false;
  if (filter.cat && filter.cat !== 'all' && ev.cat !== filter.cat) return false;
  if (filter.level && filter.level !== 'all') {
    if (filter.level === 'warn+' && ev.level !== 'warn' && ev.level !== 'error') return false;
    if (filter.level === 'error' && ev.level !== 'error') return false;
  }
  if (filter.query && filter.query.trim()) {
    const q = filter.query.trim().toLowerCase();
    const hay = [
      ev.cat,
      ev.event,
      ev.traceId ?? '',
      ev.msg ?? '',
      ev.data !== undefined ? JSON.stringify(ev.data) : '',
    ].join(' ').toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}
