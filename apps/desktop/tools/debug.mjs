#!/usr/bin/env node
/**
 * One command line tool to debug Ledgewick (the Mac client and the Linux server).
 *
 * Examples:
 * npm run debug -- doctor              # check the Mac, permissions, MLX, SSH, ledgewick.service, Ollama
 * npm run debug -- last [N]            # the last N talks and actions on one timeline (Mac + server)
 * npm run debug -- bugs                # 45 s around the last BUG_MARK (⌘⇧B)
 * npm run debug -- errors [minutes]    # all errors and warnings of the last N minutes
 * npm run debug -- tail [--only a,b]   # the live joint stream of events, Mac + server
 * npm run debug -- snapshot [minutes]  # save one JSON snapshot to study a bug
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, watchFile, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

const APP_DATA = join(homedir(), 'Library', 'Application Support', 'Ledgewick');
const CLIENT_LOGS = join(APP_DATA, 'logs');
const SETTINGS_PATH = join(APP_DATA, 'settings.json');
// Where the server is, as ssh knows it. Without it only the logs of the Mac are shown
const SSH_HOST = process.env.LEDGEWICK_SSH_HOST || '';
const SERVER_DIR = process.env.LEDGEWICK_SERVER_DIR || '/srv/companion/server';
const SERVER_LOGS = `${SERVER_DIR}/logs`;

const C = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  blue: '\x1b[34m',
};

const isTty = process.stdout.isTTY;
const paint = (color, text) => (isTty ? `${color}${text}${C.reset}` : text);

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function parseJsonl(raw) {
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // skip partial/corrupt lines
    }
  }
  return out;
}

function readClientEvents(days = 2) {
  if (!existsSync(CLIENT_LOGS)) return [];
  const files = readdirSync(CLIENT_LOGS)
    .filter((f) => /^client-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .sort()
    .slice(-days);
  const events = [];
  for (const f of files) {
    try {
      events.push(...parseJsonl(readFileSync(join(CLIENT_LOGS, f), 'utf8')));
    } catch {
      // ignore
    }
  }
  return events;
}

function sshRun(cmd, timeoutMs = 8000) {
  return execFileSync('ssh', ['-o', 'ConnectTimeout=4', '-o', 'BatchMode=yes', SSH_HOST, cmd], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 25 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const isLocalOnly = (args) => args.includes('--local') || !SSH_HOST;

function readServerEvents(days = 2, localOnly = false) {
  if (localOnly) return { events: [], ok: false, error: 'local-only' };
  try {
    const cmd = `ls -1 ${SERVER_LOGS}/trace-*.jsonl 2>/dev/null | sort | tail -n ${days} | xargs -r cat`;
    const raw = sshRun(cmd, 10_000);
    return { events: parseJsonl(raw), ok: true };
  } catch (e) {
    return { events: [], ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function mergeEvents(clientEvents, serverEvents) {
  return [...clientEvents, ...serverEvents].sort((a, b) => (a.ts || '').localeCompare(b.ts || ''));
}

function fmtClock(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '').slice(11, 23);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function fmtEventLine(ev, baseMs) {
  const side = ev.side === 'server' ? paint(C.magenta, 'SRV') : paint(C.cyan, 'MAC');
  const lvlColor = ev.cat === 'bug'
    ? C.magenta
    : ev.level === 'error'
      ? C.red
      : ev.level === 'warn'
        ? C.yellow
        : C.blue;
  const tag = paint(lvlColor, `${ev.cat}:${ev.event}`);
  const timeStr = baseMs !== undefined
    ? paint(C.dim, `+${String(Math.max(0, Date.parse(ev.ts) - baseMs)).padStart(5)}ms`)
    : paint(C.dim, fmtClock(ev.ts));
  const trace = ev.traceId ? ` ${paint(C.dim, `[${ev.traceId}]`)}` : '';
  const dur = typeof ev.ms === 'number'
    ? ` ${paint(ev.ms >= 3000 ? C.red : ev.ms >= 1200 ? C.yellow : C.green, `${Math.round(ev.ms)}ms`)}`
    : '';
  const msg = ev.msg ? ` ${ev.msg}` : '';
  return `${timeStr} ${side} ${tag}${trace}${dur}${msg}`;
}

function cmdLast(args) {
  const localOnly = isLocalOnly(args);
  const numArg = args.find((a) => /^\d+$/.test(a));
  const count = numArg ? Math.max(1, Number(numArg)) : 5;

  const client = readClientEvents(2);
  const srv = readServerEvents(2, localOnly);
  const merged = mergeEvents(client, srv.events);

  if (!srv.ok && !localOnly) {
    console.error(paint(C.yellow, `⚠️ The server ${SSH_HOST} does not answer (${srv.error}), only the logs of the Mac are shown.`));
  }
  if (merged.length === 0) {
    console.log('No events yet. Make sure Ledgewick is running and detailed logs are switched on in its debugging menu.');
    return;
  }

  // Group by traceId (the last N unique ones)
  const order = [];
  const groups = new Map();
  for (const ev of merged) {
    if (!ev.traceId) continue;
    if (!groups.has(ev.traceId)) {
      groups.set(ev.traceId, []);
      order.push(ev.traceId);
    }
    groups.get(ev.traceId).push(ev);
  }

  const recentTraces = order.slice(-count);
  if (recentTraces.length === 0) {
    console.log(paint(C.bold, `The last ${Math.min(30, merged.length)} events (without a traceId):`));
    for (const ev of merged.slice(-30)) console.log(' ', fmtEventLine(ev));
    return;
  }

  for (const tid of recentTraces) {
    const list = groups.get(tid);
    const t0 = Date.parse(list[0].ts);
    const tEnd = Date.parse(list[list.length - 1].ts);
    const totalMs = Math.max(0, tEnd - t0);
    const hasErr = list.some((e) => e.level === 'error');
    const hdr = `━━ ${tid} · ${fmtClock(list[0].ts)} · ${list.length} events · ${totalMs}ms ${hasErr ? '❌' : '✓'}`;
    console.log('\n' + paint(hasErr ? C.red : C.bold, hdr));
    for (const ev of list) {
      console.log('  ' + fmtEventLine(ev, t0));
      if ((ev.level === 'error' || ev.cat === 'bug' || ev.event === 'planner_step' || ev.event === 'exec_done') && ev.data) {
        const compact = JSON.stringify(ev.data);
        if (compact.length > 2) {
          console.log('    ' + paint(C.dim, compact.slice(0, 260) + (compact.length > 260 ? '…' : '')));
        }
      }
    }
  }
}

function cmdErrors(args) {
  const localOnly = isLocalOnly(args);
  const numArg = args.find((a) => /^\d+$/.test(a));
  const minutes = numArg ? Math.max(1, Number(numArg)) : 60;
  const cutoff = Date.now() - minutes * 60_000;

  const client = readClientEvents(2);
  const srv = readServerEvents(2, localOnly);
  const merged = mergeEvents(client, srv.events).filter(
    (ev) => Date.parse(ev.ts) >= cutoff && (ev.level === 'error' || ev.level === 'warn' || ev.cat === 'bug'),
  );

  console.log(paint(C.bold, `Errors, warnings and bug marks of the last ${minutes} min: ${merged.length}`));
  for (const ev of merged) {
    console.log(' ', fmtEventLine(ev));
    if (ev.data) {
      console.log('   ', paint(C.dim, JSON.stringify(ev.data).slice(0, 300)));
    }
  }
}

function cmdBugs(args) {
  const localOnly = isLocalOnly(args);
  const client = readClientEvents(3);
  const srv = readServerEvents(3, localOnly);
  const merged = mergeEvents(client, srv.events);

  const marks = merged.filter((ev) => ev.cat === 'bug' || ev.event === 'bug_mark');
  if (marks.length === 0) {
    console.log('No BUG_MARK yet. Press ⌘⇧B or the bug button in the Live Inspector.');
    return;
  }

  const last = marks[marks.length - 1];
  const center = Date.parse(last.ts);
  const windowEv = merged.filter((ev) => Math.abs(Date.parse(ev.ts) - center) <= 45_000);
  console.log(paint(C.magenta + C.bold, `🐞 The last BUG_MARK (${last.traceId || '-'}) at ${fmtClock(last.ts)}: ${last.msg || ''}`));
  console.log(paint(C.dim, `${windowEv.length} events within 45 s of it:`));
  for (const ev of windowEv) {
    console.log(' ', fmtEventLine(ev));
    if (ev.cat === 'bug' || ev.level === 'error' || ev.cat === 'mac_tools') {
      if (ev.data) console.log('   ', paint(C.dim, JSON.stringify(ev.data).slice(0, 300)));
    }
  }
}

function cmdTail(args) {
  const localOnly = isLocalOnly(args);
  const onlyIdx = args.indexOf('--only');
  const onlySet = onlyIdx >= 0 && args[onlyIdx + 1]
    ? new Set(args[onlyIdx + 1].split(',').map((s) => s.trim()).filter(Boolean))
    : null;

  const passes = (ev) => {
    if (!onlySet) return true;
    return onlySet.has(ev.cat) || onlySet.has(ev.level) || onlySet.has(ev.side);
  };

  mkdirSync(CLIENT_LOGS, { recursive: true });
  const clientFile = join(CLIENT_LOGS, `client-${todayUtc()}.jsonl`);
  let offset = existsSync(clientFile) ? statSync(clientFile).size : 0;

  console.log(paint(C.bold, `▶ Live tail: Mac (${clientFile}) + Server (${localOnly ? 'off' : SSH_HOST})`));
  if (onlySet) console.log(paint(C.dim, `  Filter: ${[...onlySet].join(', ')}`));

  const drainClient = () => {
    if (!existsSync(clientFile)) return;
    const size = statSync(clientFile).size;
    if (size < offset) offset = 0;
    if (size === offset) return;
    const buf = readFileSync(clientFile);
    const chunk = buf.subarray(offset, size).toString('utf8');
    offset = size;
    for (const ev of parseJsonl(chunk)) {
      if (passes(ev)) console.log(fmtEventLine(ev));
    }
  };
  watchFile(clientFile, { interval: 250 }, drainClient);

  let sshProc;
  if (!localOnly) {
    const remoteFile = `${SERVER_LOGS}/trace-${todayUtc()}.jsonl`;
    sshProc = spawn('ssh', ['-o', 'ConnectTimeout=5', SSH_HOST, `touch ${remoteFile} && tail -n 0 -F ${remoteFile}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let rem = '';
    sshProc.stdout.on('data', (chunk) => {
      rem += chunk.toString('utf8');
      const lines = rem.split('\n');
      rem = lines.pop() ?? '';
      for (const ev of parseJsonl(lines.join('\n'))) {
        if (passes(ev)) console.log(fmtEventLine(ev));
      }
    });
    sshProc.stderr.on('data', (d) => {
      const s = d.toString('utf8').trim();
      if (s && !s.includes('file truncated')) console.error(paint(C.yellow, `[ssh] ${s}`));
    });
  }

  process.on('SIGINT', () => {
    sshProc?.kill();
    process.exit(0);
  });
}

/** How many milliseconds the server takes to accept a connection; null if it does not answer */
function reach(rawUrl) {
  const { hostname, port } = new URL(rawUrl);
  return new Promise((done) => {
    const started = performance.now();
    const socket = connect({ host: hostname, port: Number(port) || 80, timeout: 2000 });
    const finish = (ms) => { socket.destroy(); done(ms); };
    socket.once('connect', () => finish(performance.now() - started));
    socket.once('timeout', () => finish(null));
    socket.once('error', () => finish(null));
  });
}

/**
 * Which server the app itself is connected to: the terminal can always use the cable, Ledgewick only with macOS
 * permission
 */
function appConnection() {
  try {
    const out = execFileSync('lsof', ['-nP', '-a', '-c', 'Ledgewick', '-iTCP', '-sTCP:ESTABLISHED', '-Fn'], { encoding: 'utf8' });
    return [...out.matchAll(/->(.+):(\d+)$/gm)].map(([, host, port]) => `${host}:${port}`);
  } catch {
    return []; // not running or not connected to anything
  }
}

async function cmdDoctor() {
  const ok = (label, detail) => console.log(`  ${paint(C.green, '✅')} ${label}${detail ? paint(C.dim, ` — ${detail}`) : ''}`);
  const warn = (label, detail) => console.log(`  ${paint(C.yellow, '⚠️')} ${label}${detail ? paint(C.dim, ` — ${detail}`) : ''}`);
  const fail = (label, detail) => console.log(`  ${paint(C.red, '❌')} ${label}${detail ? paint(C.dim, ` — ${detail}`) : ''}`);

  console.log(paint(C.bold, '\n=== Mac client ==='));
  if (existsSync(SETTINGS_PATH)) {
    try {
      const s = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
      ok('settings.json', `ws=${s.wsUrl}, debugMode=${s.debugMode ?? '(default)'}, voice=${s.voiceEngine}, macTools=${s.macTools}, confirm=${s.confirmMode}`);
      let cableAnswers = false;
      for (const [name, url] of [['Cable', s.cableUrl], ['Usual address', s.wsUrl]]) {
        if (!url) { warn(`${name}: not set`); continue; }
        const ms = await reach(url);
        if (ms === null) warn(`${name}: the server does not answer`, url);
        else ok(`${name}: the server answers`, `${url}, ${ms.toFixed(1)} ms`);
        if (url === s.cableUrl) cableAnswers = ms !== null;
      }
      const used = appConnection();
      const goesTo = (url) => URL.canParse(url) && used.includes(new URL(url).host);
      if (goesTo(s.cableUrl)) ok('Ledgewick is connected over the cable');
      else if (!goesTo(s.wsUrl)) warn('Ledgewick is not connected to the server', 'not running or no connection');
      else if (cableAnswers) warn('Ledgewick uses the usual address although the cable answers', 'check its access to the local network in the macOS settings');
      else ok('Ledgewick is connected over the usual address');
    } catch (e) {
      fail('settings.json is damaged', String(e));
    }
  } else {
    warn('settings.json is not found', SETTINGS_PATH);
  }

  const nativeDir = join(process.cwd(), 'out', 'native');
  for (const bin of ['mac_tools', 'audio_capture', 'screen', 'clicks', 'tts_worker.py']) {
    const p = join(nativeDir, bin);
    if (existsSync(p)) ok(`native/${bin}`, 'built');
    else warn(`native/${bin}`, 'not found in out/native (run npm run assets)');
  }

  const macToolsBin = join(nativeDir, 'mac_tools');
  if (existsSync(macToolsBin)) {
    try {
      const perms = JSON.parse(execFileSync(macToolsBin, [], {
        input: '{"cmd":"permissions_status"}\n',
        encoding: 'utf8',
        timeout: 5000,
      }));
      ok('macOS permissions', JSON.stringify(perms.data ?? perms));
    } catch (e) {
      warn('mac_tools could not check the permissions', String(e.message || e));
    }
  }

  const mlxPy = join(APP_DATA, 'tts', 'venv', 'bin', 'python');
  if (existsSync(mlxPy)) ok('MLX TTS venv', mlxPy);
  else warn('the MLX TTS environment is not found', mlxPy);

  const agyBin = join(homedir(), '.local', 'bin', 'agy');
  if (existsSync(agyBin)) ok('Antigravity CLI (agy)', agyBin);
  else warn('agy is not found', agyBin);

  const clientLogs = existsSync(CLIENT_LOGS)
    ? readdirSync(CLIENT_LOGS).filter((f) => f.startsWith('client-') && f.endsWith('.jsonl'))
    : [];
  ok('Client logs', `${clientLogs.length} files in ${CLIENT_LOGS}`);

  console.log(paint(C.bold, `\n=== Server (${SSH_HOST || 'not set'}) ===`));
  if (!SSH_HOST) {
    warn('The server is not checked', 'set LEDGEWICK_SSH_HOST and, if needed, LEDGEWICK_SERVER_DIR');
    return;
  }
  try {
    const out = sshRun(`
      echo "SERVICE=$(systemctl is-active ledgewick 2>/dev/null || echo unknown)"
      echo "TRACES=$(ls -1 ${SERVER_LOGS}/trace-*.jsonl 2>/dev/null | wc -l)"
      echo "DISK=$(df -h ${SERVER_DIR} | tail -n 1 | awk '{print $4" free ("$5" used)"}')"
      echo "OLLAMA=$(ollama ps 2>/dev/null | tail -n +2 | awk '{print $1}' | paste -sd ',' -)"
      echo "GPU=$(nvidia-smi --query-gpu=name,memory.used,memory.total,utilization.gpu --format=csv,noheader 2>/dev/null || echo n/a)"
    `, 10_000);
    const kv = Object.fromEntries(out.trim().split('\n').map((l) => {
      const idx = l.indexOf('=');
      return [l.slice(0, idx), l.slice(idx + 1)];
    }));
    if (kv.SERVICE === 'active') ok('ledgewick.service', 'active');
    else fail('ledgewick.service', kv.SERVICE);
    ok('Server trace logs', `${kv.TRACES} files in ${SERVER_LOGS}`);
    ok(`Disk of ${SERVER_DIR}`, kv.DISK);
    ok('Ollama (loaded in VRAM)', kv.OLLAMA || 'idle');
    ok('GPU', kv.GPU);
  } catch (e) {
    fail(`SSH to ${SSH_HOST} failed`, e instanceof Error ? e.message : String(e));
  }
  console.log('');
}

function cmdSnapshot(args) {
  const localOnly = isLocalOnly(args);
  const numArg = args.find((a) => /^\d+$/.test(a));
  const minutes = numArg ? Math.max(1, Number(numArg)) : 15;
  const cutoff = Date.now() - minutes * 60_000;

  const client = readClientEvents(2);
  const srv = readServerEvents(2, localOnly);
  const events = mergeEvents(client, srv.events).filter((ev) => Date.parse(ev.ts) >= cutoff);

  let settings = null;
  if (existsSync(SETTINGS_PATH)) {
    try { settings = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8')); } catch { /* ignore */ }
  }

  mkdirSync(CLIENT_LOGS, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outPath = join(CLIENT_LOGS, `snapshot-${stamp}.json`);
  writeFileSync(outPath, JSON.stringify({
    createdAt: new Date().toISOString(),
    minutes,
    serverReachable: srv.ok,
    settings,
    eventCount: events.length,
    events,
  }, null, 2), { mode: 0o600 });
  console.log(paint(C.green, `✅ The snapshot is saved (${events.length} events in ${minutes} min):`));
  console.log(`   ${outPath}`);
}

const [, , sub = 'last', ...rest] = process.argv;
switch (sub) {
  case 'last':
    cmdLast(rest);
    break;
  case 'errors':
    cmdErrors(rest);
    break;
  case 'bugs':
    cmdBugs(rest);
    break;
  case 'tail':
    cmdTail(rest);
    break;
  case 'doctor':
    await cmdDoctor();
    break;
  case 'snapshot':
    cmdSnapshot(rest);
    break;
  default:
    console.log(`Usage: npm run debug -- <doctor|last [N]|bugs|errors [min]|tail [--only cat]|snapshot [min]> [--local]`);
}
