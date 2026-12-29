/** The connection with the server: which address to choose, how to notice a break, how long to wait for a reply. */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { test, type TestContext } from 'node:test';
import { canReach, isNearby, ServerRoute } from '../src/main/connection.ts';
import { Conversation, THINKING_LIMIT_MS } from '../src/renderer/conversation.ts';
import { isRightCertificate, keyHeader, takeCode } from '../src/server-code.ts';

const listen = () => new Promise<{ server: Server; url: string }>((done) => {
  const server = createServer((socket) => socket.on('error', () => {})).listen(0, '127.0.0.1', () => {
    const { port } = server.address() as { port: number };
    done({ server, url: `ws://127.0.0.1:${port}/client-ws` });
  });
});

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  static get last() { return FakeSocket.all.at(-1)!; }
  readyState = 1;
  sent: any[] = [];
  closed = false;
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: (e?: { code: number }) => void;
  onerror?: () => void;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  send(m: string) { this.sent.push(JSON.parse(m)); }
  close() { this.closed = true; this.readyState = 3; }
  says(m: object) { this.onmessage?.({ data: JSON.stringify(m) }); }
  /** Connected, the server sent its settings: the conversation can start */
  ready() {
    this.onopen?.();
    this.says({ type: 'set-model-and-conf', conf_uid: 'a' });
    this.says({ type: 'new-history-created', history_uid: 'h1' });
  }
  types() { return this.sent.map((m) => m.type); }
}

const settle = () => new Promise((r) => setImmediate(r));

/** A conversation with a fake socket and a clock moved by hand */
function talk(t: TestContext, hooks: Partial<ConstructorParameters<typeof Conversation>[0]> = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  FakeSocket.all = [];
  (globalThis as any).WebSocket = FakeSocket;
  const states: string[] = [];
  const errors: string[] = [];
  const events: any[] = [];
  const c = new Conversation({
    onState: (s) => states.push(s),
    onLine() {},
    onError: (e) => errors.push(e),
    play: async () => {},
    stop() {},
    onReady() {},
    askClaude: () => new Promise(() => {}),
    cancelClaude() {},
    onMode() {},
    onDebugEvent: (e) => events.push(e),
    ...hooks,
  });
  return { c, states, errors, events, wait: (ms: number) => t.mock.timers.tick(ms) };
}

test('the cable is chosen only when the server answers over it', async () => {
  const { server, url } = await listen();
  const wsUrl = 'ws://192.0.2.1:12393/client-ws';
  const reports: boolean[] = [];
  const route = new ServerRoute(() => ({ wsUrl, cableUrl: url }), (answers) => reports.push(answers));
  assert.equal(await canReach(url), true);
  assert.equal(await route.pick(), url);
  assert.equal(route.url, url);
  assert.equal(await route.cableIsBack(wsUrl), true);
  assert.equal(await route.cableIsBack(url), false, 'already on the cable');
  await new Promise((r) => server.close(r));

  assert.equal(await canReach(url), false, 'the server is off');
  assert.equal(await route.pick(), wsUrl);
  assert.equal(await route.cableIsBack(wsUrl), false);
  assert.deepEqual(reports, [false], 'logged once and not at every check');
  const noCable = new ServerRoute(() => ({ wsUrl, cableUrl: '' }));
  assert.equal(await noCable.pick(), wsUrl, 'the cable is not set up');
  assert.equal(await noCable.cableIsBack(wsUrl), false);
  assert.equal(await canReach('не адрес'), false);
});

test('the cable answers but refuses: the usual address is used, without rushing about', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { server, url } = await listen();
  t.after(() => server.close());
  const wsUrl = 'ws://192.0.2.1:12393/client-ws';
  const route = new ServerRoute(() => ({ wsUrl, cableUrl: url }));
  t.mock.timers.setTime(1_000_000_000);
  assert.equal(await route.pick(0), url);
  assert.equal(await route.pick(1), url, 'a break or one failure means nothing yet');
  assert.equal(await route.pick(2), wsUrl);
  assert.equal(await route.cableIsBack(wsUrl), false, 'has just been refused');
  assert.equal(await route.pick(3), url, 'the usual address does not work either: take turns');
  assert.equal(await route.pick(4), wsUrl);
  t.mock.timers.tick(10 * 60_000 + 1);
  assert.equal(await route.cableIsBack(wsUrl), true);
});

test('the cable is unplugged: its address is not looked for through the router', async () => {
  const net = (address: string, cidr: string) =>
    ({ address, cidr, netmask: '', mac: '', internal: false, family: address.includes(':') ? 'IPv6' : 'IPv4' }) as NetworkInterfaceInfo;
  const wifi = { en1: [net('192.168.1.21', '192.168.1.21/24'), net('fe80::1', 'fe80::1/64')] };
  const both = { ...wifi, en0: [net('10.0.0.1', '10.0.0.1/24')] };
  assert.equal(isNearby('ws://10.0.0.2:12393/client-ws', both), true);
  assert.equal(isNearby('ws://10.0.0.2:12393/client-ws', wifi), false);
  assert.equal(isNearby('ws://[fe80::2]:12393', wifi), true);
  assert.equal(isNearby('ws://[fd00::2]:12393', wifi), false);
  assert.equal(isNearby('ws://server.local:12393', wifi), true, 'a name cannot be checked');
  assert.equal(isNearby('не адрес', both), false);

  const { server, url } = await listen(); // the Mac always has 127.0.0.1, and this address is in none of its networks
  const route = new ServerRoute(() => ({ wsUrl: 'ws://usual', cableUrl: 'ws://192.0.2.1:12393/client-ws' }));
  const started = Date.now();
  assert.equal(await route.pick(), 'ws://usual');
  assert.ok(Date.now() - started < 100, 'and no waiting');
  assert.equal(await new ServerRoute(() => ({ wsUrl: 'ws://usual', cableUrl: url })).pick(), url);
  server.close();
});

test('a pulled cable does not delay: a fraction of a second at most', async () => {
  const started = Date.now();
  assert.equal(await canReach('ws://192.0.2.1:12393/client-ws', 100), false); // an address with nobody behind it
  assert.ok(Date.now() - started < 1000);
});

test('every connection chooses the address anew: cable unplugged, usual address', async (t) => {
  let address = 'ws://cable';
  const failures: number[] = [];
  const { c, wait, states } = talk(t, { pickUrl: async (n) => { failures.push(n); return address; } });
  c.connect('ws://usual');
  await settle();
  assert.equal(FakeSocket.last.url, 'ws://cable');
  FakeSocket.last.ready();
  assert.equal(c.state, 'idle');

  address = 'ws://usual';
  FakeSocket.last.onclose?.({ code: 1006 });
  assert.equal(c.state, 'offline');
  wait(1000);
  await settle();
  FakeSocket.last.onclose?.({ code: 1006 });
  wait(2000);
  await settle();
  assert.deepEqual(failures, [0, 1, 2], 'the choice knows how many times in a row it failed');
  assert.equal(FakeSocket.last.url, 'ws://usual');
  FakeSocket.last.ready();
  assert.deepEqual(FakeSocket.last.sent.find((m) => m.type.includes('history')),
    { type: 'fetch-and-set-history', history_uid: 'h1' }, 'the conversation goes on');

  // The cable came back: move silently, without "No connection"
  address = 'ws://cable';
  const before = states.length;
  c.reconnect();
  await settle();
  assert.equal(FakeSocket.last.url, 'ws://cable');
  assert.equal(FakeSocket.all.at(-2)!.closed, true);
  FakeSocket.last.ready();
  assert.equal(states.length, before);
  assert.equal(c.address, 'ws://cable');
});

test('does not move to another address in the middle of a reply', async (t) => {
  const { c } = talk(t);
  c.connect('ws://x');
  await settle();
  FakeSocket.last.ready();
  c.sendText('привет');
  c.reconnect();
  await settle();
  assert.equal(FakeSocket.all.length, 1);
  assert.equal(c.state, 'thinking');
});

test('the server is gone without a break of the socket: noticed within 25 seconds', async (t) => {
  const { c, wait, events } = talk(t);
  c.connect('ws://x');
  await settle();
  const socket = FakeSocket.last;
  socket.ready();

  wait(15_000);
  assert.equal(socket.types().at(-1), 'heartbeat');
  socket.says({ type: 'heartbeat-ack' });
  wait(10_000);
  assert.equal(c.state, 'idle', 'it answered, so it is alive');

  wait(5000); // the next check, now without an answer
  wait(10_000);
  assert.equal(c.state, 'offline');
  assert.equal(socket.closed, true);
  assert.match(events.find((e) => e.event === 'close').data.reason, /did not answer/);
  wait(1000);
  await settle();
  assert.equal(FakeSocket.all.length, 2, 'connects again');
});

test('while the server loads the lesson\'s models, silence is not a break', async (t) => {
  const { c, wait } = talk(t);
  c.connect('ws://x');
  await settle();
  FakeSocket.last.ready();
  c.setMode('teacher');
  wait(30_000);
  assert.notEqual(c.state, 'offline');
});

test('after sleep the connection is checked at once', async (t) => {
  const { c, wait } = talk(t);
  c.connect('ws://x');
  await settle();
  FakeSocket.last.ready();
  wait(5000);
  c.checkNow();
  assert.equal(FakeSocket.last.types().at(-1), 'heartbeat');
  wait(3000);
  assert.equal(c.state, 'offline');
  c.checkNow(); // and does not wait for the next attempt
  await settle();
  assert.equal(FakeSocket.all.length, 2);
});

test('no reply: stops waiting and says so if the user had asked', async (t) => {
  const { c, wait, errors } = talk(t);
  c.connect('ws://x');
  await settle();
  FakeSocket.last.ready();
  const alive = (ms: number) => { // there is a connection, just no reply
    for (let left = ms; left > 0; left -= 5000) {
      wait(5000);
      FakeSocket.last.says({ type: 'heartbeat-ack' });
    }
  };
  c.sendText('привет');
  alive(THINKING_LIMIT_MS);
  assert.equal(c.state, 'idle');
  assert.equal(errors.length, 1);
  assert.ok(FakeSocket.last.types().includes('interrupt-signal'), 'the server stops too');

  c.tell({ event: 'set-up' });
  alive(THINKING_LIMIT_MS);
  assert.equal(c.state, 'idle');
  assert.equal(errors.length, 1, 'it spoke first and failed: say nothing');
});

test('long work of a Mac program or speaking does not count as the server\'s silence', async (t) => {
  let done = (_r: { ok: boolean }) => {};
  const { c, wait, errors } = talk(t, { runMacTool: () => new Promise((r) => { done = r; }) });
  c.connect('ws://x');
  await settle();
  const socket = FakeSocket.last;
  socket.ready();
  const alive = (ms: number) => {
    for (let left = ms; left > 0; left -= 5000) {
      wait(5000);
      socket.says({ type: 'heartbeat-ack' });
    }
  };
  c.sendText('найди файл');
  socket.says({ type: 'control', text: 'conversation-chain-start' });
  socket.says({ type: 'mac-tool-call', id: '1', tool: 'fs_list', args: {} });
  alive(THINKING_LIMIT_MS * 2);
  assert.equal(c.state, 'thinking');
  done({ ok: true });
  await settle();
  assert.ok(socket.types().includes('mac-tool-result'));
  alive(THINKING_LIMIT_MS);
  assert.equal(c.state, 'idle');
  assert.equal(errors.length, 1);
});

test('an error in our code is not taken for a bad message of the server', async (t) => {
  const { c, events } = talk(t, { onMode: () => { throw new Error('сломалось'); } });
  c.connect('ws://x');
  await settle();
  FakeSocket.last.ready();
  FakeSocket.last.says({ type: 'mode', mode: '' });
  assert.match(events.at(-1).msg, /^mode: Error: сломалось/);
  assert.equal(events.at(-1).event, 'handler_error');
  FakeSocket.last.onmessage?.({ data: '{плохо' });
  assert.equal(events.at(-1).event, 'parse_error');
  assert.equal(c.state, 'idle');
});

/** Made for this test: openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj /CN=Test */
const CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBdTCCARugAwIBAgIUUD2fZ7DBTujxX7j2xIXMEzVO6iQwCgYIKoZIzj0EAwIw
DzENMAsGA1UEAwwEVGVzdDAgFw0yNjEyMjIxODQ2NTVaGA8yMTI2MTEyODE4NDY1
NVowDzENMAsGA1UEAwwEVGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABOwC
QwmK896rdikPOe00vGMEw26IkvVdrdMOzQ83nEkVJmW3NtHUUBWvxrdoiWYRdaAX
DGlZ/P9EBfPva6LWgYSjUzBRMB0GA1UdDgQWBBRd1Pl/CfY8OMDHMUGD5mtGRMWN
MDAfBgNVHSMEGDAWgBRd1Pl/CfY8OMDHMUGD5mtGRMWNMDAPBgNVHRMBAf8EBTAD
AQH/MAoGCCqGSM49BAMCA0gAMEUCIQDSglC57TH0ah1ui+PuhHuU3xczpnX0VOex
rr2VKacC0AIgLn+wFoyiwXcLlrW3PW7TBJz2o1TUd2Z+lQlx5f4/ZA4=
-----END CERTIFICATE-----`;
const CODE = 'ucrwCxHif85jH2lEws_A0Q.secret';

test('the app knows an encrypted server by its code and gives the key to nobody else', () => {
  assert.deepEqual(takeCode('wss://brain:12393/client-ws#ab.cd'), { wsUrl: 'wss://brain:12393/client-ws', serverCode: 'ab.cd' });
  assert.deepEqual(takeCode('ws://brain:12393/client-ws'), { wsUrl: 'ws://brain:12393/client-ws', serverCode: '' });
  assert.ok(isRightCertificate(CERTIFICATE, CODE));
  assert.ok(!isRightCertificate(CERTIFICATE, `A${CODE}`));
  assert.ok(!isRightCertificate(CERTIFICATE, '') && !isRightCertificate('', CODE) && !isRightCertificate(CERTIFICATE, '.secret'));

  const servers = ['wss://brain:12393/client-ws', ''];
  assert.deepEqual(keyHeader('wss://brain:12393/client-ws', servers, CODE), { 'X-Ledgewick-Key': 'secret' });
  assert.deepEqual(keyHeader('https://brain:12393/memory', servers, CODE), { 'X-Ledgewick-Key': 'secret' });
  for (const other of ['https://brain/memory', 'https://example.com:12393/', 'ws://brain:12393/client-ws', 'http://brain:12393/', 'nonsense']) {
    assert.deepEqual(keyHeader(other, servers, CODE), {}, other);
  }
  assert.deepEqual(keyHeader('ws://brain:12393/client-ws', ['ws://brain:12393/client-ws'], CODE), {}, 'not in the open');
  assert.deepEqual(keyHeader('wss://brain:12393/client-ws', servers, ''), {});
});

test('while the server draws she is busy and not lost, and the picture comes also after an interruption', async (t) => {
  const pictures: any[] = [];
  const actions: any[] = [];
  const { c, errors, wait } = talk(t, { onPicture: (picture, incognito) => pictures.push([picture, incognito]), onMacAction: (a) => actions.push(a.active) });
  c.connect('ws://x/client-ws');
  await settle();
  const ws = FakeSocket.last;
  ws.ready();
  c.sendText('Нарисуй море');
  ws.says({ type: 'control', text: 'conversation-chain-start' });
  ws.says({ type: 'audio', display_text: { text: 'Рисую.' } });
  await settle();
  assert.equal(c.state, 'speaking');
  actions.length = 0;
  for (let i = 0; i < 10; i++) {
    ws.says({ type: 'picture-state', drawing: true });
    wait(8000);
  }
  assert.equal(c.state, 'thinking', 'she has said it and works now');
  assert.deepEqual([errors, actions], [[], [true]]);
  ws.says({ type: 'picture', id: '1', image: 'AA==', title: 'море', incognito: false });
  assert.deepEqual([pictures.at(-1), actions], [[{ png: 'AA==', title: 'море' }, false], [true, false]]);

  ws.says({ type: 'picture-state', drawing: true }); // the talking model is coming back
  ws.says({ type: 'audio', display_text: { text: 'Вот море.' } });
  assert.equal(actions.at(-1), false);
  await settle();

  ws.says({ type: 'picture-state', drawing: true });
  c.userStartedSpeaking();
  assert.deepEqual(ws.sent.filter((m) => m.type === 'interrupt-signal').map((m) => m.stop), [undefined], 'speaking on does not stop a drawing');
  ws.says({ type: 'picture', id: '2', image: 'BB==', title: '', incognito: true });
  assert.deepEqual(pictures.at(-1), [{ png: 'BB==', title: '' }, true]);

  c.cancelListening();
  c.sendText('Нарисуй замок');
  c.stopReply();
  assert.equal(ws.sent.at(-1).stop, true, 'the button stops it');
});
