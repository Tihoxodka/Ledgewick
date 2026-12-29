/** The search for a server and its installation: what other programs say, how it is understood, what is sent to a computer. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { askServer } from '../src/main/find-servers.ts';
import { ServerInstaller } from '../src/main/server-installer.ts';
import { quoted, Shell, sshArguments } from '../src/main/shell.ts';
import {
  type Answer, bestModel, computerFrom, fitOf, groupServers, hear, type Installation, neighbours, PROBLEMS, sshNames, sshProblem, sshTarget,
  isOlder, mayStop, STAGES, stagesOf, tailnet, type TalkModel, targetOf,
} from '../src/servers.ts';

const answer = (host: string, key = host, state: Answer['state'] = 'ready'): Answer =>
  ({ host, title: key, key, state, address: `ws://${host}:12393/client-ws` });

test('several addresses of one server are one server, the used address stays', () => {
  const answers = [answer('10.0.0.5', 'brain'), answer('100.64.0.7', 'brain'), answer('10.0.0.6', 'attic')];
  assert.deepEqual(groupServers(answers, []).map((one) => [one.title, one.address, one.used]), [
    ['brain', 'ws://10.0.0.5:12393/client-ws', false], ['attic', 'ws://10.0.0.6:12393/client-ws', false],
  ]);
  const used = ['ws://100.64.0.7:12393/client-ws', 'ws://10.0.0.5:12393/client-ws'];
  assert.deepEqual(groupServers(answers, used)[0], { address: used[0], title: 'brain', state: 'ready', used: true }, 'not the cable, which was found first');
  const refused = answer('10.0.0.9', '10.0.0.9', 'refused');
  assert.equal(groupServers([refused, ...answers], []).length, 2, 'perhaps it is the same server at another address');
  assert.equal(groupServers([refused], [])[0].state, 'refused');
});

test('where to look: the neighbours, Tailscale and ssh', () => {
  assert.deepEqual(neighbours(`? (192.168.1.1) at a4:91:b1:0:11:22 on en0 ifscope [ethernet]
? (192.168.1.7) at (incomplete) on en0 ifscope [ethernet]
brain (192.168.1.5) at 2:0:0:0:0:1 on en1 ifscope [ethernet]
? (192.168.1.255) at ff:ff:ff:ff:ff:ff on en0 ifscope [ethernet]
? (224.0.0.251) at 1:0:5e:0:0:fb on en0 ifscope permanent [ethernet]`), ['192.168.1.1', '192.168.1.5']);
  assert.deepEqual(neighbours(`192.168.1.1 dev enp5s0 lladdr a4:91:b1:00:11:22 REACHABLE
192.168.1.7 dev enp5s0  FAILED
192.168.1.5 dev wlan0 lladdr 02:00:00:00:00:01 STALE
fe80::1 dev enp5s0 lladdr a4:91:b1:00:11:22 router STALE`), ['192.168.1.1', '192.168.1.5'], 'the same on Linux');
  const peers = { a: { HostName: 'brain', OS: 'linux', Online: true, TailscaleIPs: ['100.64.0.7', 'fd7a::7'] }, b: { HostName: 'off', OS: 'linux', Online: false, TailscaleIPs: ['100.64.0.8'] } };
  assert.deepEqual(tailnet(JSON.stringify({ Peer: peers })), [{ host: '100.64.0.7', title: 'brain', system: 'linux' }]);
  assert.deepEqual([tailnet(''), tailnet('{"Peer":null}')], [[], []]);
  assert.deepEqual(sshNames('Host brain pc\n  HostName 10.0.0.5\nhost=attic\nHost *\n  User me\nHost *.example.com\n# Host old\nHost -oProxyCommand=x\n'), ['brain', 'attic']);
  assert.deepEqual(sshTarget('user me\nhostname 10.0.0.5\nport 22\n'), { host: '10.0.0.5', user: 'me' });
});

test('a computer typed by hand cannot become a setting of ssh', () => {
  assert.deepEqual(targetOf(' me@brain.local:2222 ', 'other', 'p'), { host: 'brain.local', user: 'me', port: '2222', password: 'p' });
  assert.deepEqual(targetOf('10.0.0.5', 'me ', ''), { host: '10.0.0.5', user: 'me', port: '', password: '' });
  for (const wrong of ['-oProxyCommand=touch x', 'a b', '', '-l@brain', 'brain;reboot']) assert.equal(targetOf(wrong, '', ''), undefined, wrong);
  assert.equal(targetOf('brain', '-oProxyCommand=x', ''), undefined);
  const args = sshArguments({ host: 'brain', user: 'me', port: '22', password: 'top secret' }, '/tmp/x', 'echo \'hi\'');
  assert.ok(!args.join(' ').includes('secret'), 'every program could read it there');
  assert.deepEqual(args.slice(-3), ['--', 'brain', `sh -c 'echo '\\''hi'\\'''`]);
  assert.ok(sshArguments({ host: 'brain', user: '', port: '', password: '' }, '/tmp/x', '').includes('BatchMode=yes'), 'without a password it never waits for one');
});

test('why ssh did not get in', () => {
  const said = {
    'ssh: Could not resolve hostname nobody: nodename nor servname provided': 'no-host',
    'me@brain: Permission denied (publickey,password).': 'login',
    'ssh: connect to host 10.0.0.5 port 22: Connection refused': 'no-ssh',
    'ssh: connect to host 10.0.0.5 port 22: Operation timed out': 'unreachable',
    'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nPermission denied': 'host-changed',
    something: 'other',
  };
  for (const [text, problem] of Object.entries(said)) assert.equal(sshProblem(text), problem);
});

test('what a computer says about itself', () => {
  const linux = computerFrom('kind=Linux x86_64\nname=brain\nuser=1000\nfree=52428800\nsystem=Ubuntu 26.04\ncard=NVIDIA GeForce RTX 3060, 12288\nsudo=password\nserver=\n');
  assert.deepEqual(linux, {
    name: 'brain', system: 'Ubuntu 26.04', chip: 'NVIDIA GeForce RTX 3060', modelsGb: 12, freeGb: 50, problem: undefined, server: '', address: '', needsPassword: true,
  });
  const mac = computerFrom('kind=Darwin arm64\nname=Studio.local\nuser=501\nfree=1048576\nsystem=macOS 27.3\nchip=Apple M4\nmemory=17179869184\nserver=/x/server\naddress=10.0.0.5:12393#a.b=\n');
  assert.deepEqual([mac.name, mac.chip, mac.modelsGb.toFixed(1), mac.needsPassword, mac.address], ['Studio', 'Apple M4', '9.6', false, '10.0.0.5:12393#a.b=']);
  const problem = (lines: string) => computerFrom(lines).problem;
  assert.equal(problem('kind=Darwin x86_64\nuser=501'), 'unsupported');
  assert.equal(problem('kind=Linux x86_64\nuser=1000\nsystemd=no'), 'unsupported');
  assert.equal(problem('kind=Linux x86_64\nuser=0'), 'root');
  assert.equal(problem('kind=Linux x86_64\nuser=1000\nsudo=none'), 'no-sudo');
});

test('which talking model to offer', () => {
  const model = (id: string, videoGb: number, recommended = false): TalkModel => ({ id, title: id, diskGb: videoGb, videoGb, recommended });
  const models = [model('middle', 10, true), model('small', 8), model('big', 22)];
  assert.deepEqual([24, 12, 8, 0].map((gb) => bestModel(models, gb).id), ['middle', 'middle', 'small', 'small'], 'a tested one goes before a bigger one');
  assert.deepEqual(models.map((one) => fitOf(one, 12)), ['tested', 'fits', 'slow']);
});

test('what the installer says becomes stages, the code never gets into the lines', () => {
  const start: Installation = { update: false, computer: '', running: true, stage: 'files', model: '', have: 0, total: 0, lines: [] };
  const now = ['@step models', '@model Gemma', '@progress 5 of 80 MB', '', 'a line', '@code 10.0.0.5:12393#print.key', `Done: 10.0.0.5:12393#${'a'.repeat(22)}.${'b-_'.repeat(8).slice(0, 22)}`, '@problem no-internet'].reduce(hear, start);
  assert.deepEqual(now, { ...start, stage: 'models', model: 'Gemma', have: 5, total: 80, lines: ['a line'], problem: 'no-internet' });
  assert.equal(hear(now, '@step service').total, 0);
  const drawn = hear(now, '######           30.4%');
  assert.deepEqual([drawn.model, drawn.have, drawn.total, drawn.lines], ['', 30, 100, ['a line']], 'a drawn line of curl is not a line to read');
  assert.equal(hear(now, '@problem nonsense').problem, 'other');
});

test('the script names only stages and problems the window knows', () => {
  const script = ['install.sh', 'common.sh', 'update.sh', 'manage.py'].map((name) => readFileSync(`../../server/${name}`, 'utf8')).join('\n');
  const said = (pattern: RegExp) => [...new Set([...script.matchAll(pattern)].map((m) => m[1]))];
  const steps = said(/(?:^ *(?:\[.*\|\| )?step |tell_app\("step )([a-z]+)/gm);
  assert.deepEqual(STAGES.filter((stage) => !steps.includes(stage)), ['files'], 'that one is of the app itself');
  assert.deepEqual(steps.filter((step) => !STAGES.includes(step as never)), []);
  const problems = said(/(?:\bfail |echo "@problem )([a-z]+(?:-[a-z]+)*)"? ?/g);
  assert.ok(problems.length > 9);
  assert.deepEqual(problems.filter((problem) => !(problem in PROBLEMS)), []);
});

test('an address is asked whether our server is there', async (t: TestContext) => {
  let [status, body] = [200, '{"set_up":false,"computer":"brain.local"}'];
  const server = createServer((_request, response) => response.writeHead(status).end(body));
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const ask = () => askServer({ host: 'localhost', title: 'typed' }, '', port);
  assert.deepEqual(await ask(), { host: 'localhost', title: 'brain', key: 'brain', state: 'ready', address: `ws://localhost:${port}/client-ws` });
  [status, body] = [403, 'Forbidden'];
  assert.equal((await ask())?.state, 'refused');
  [status, body] = [200, '<html>a printer</html>'];
  assert.equal(await ask(), null);
  [status, body] = [200, '{"set_up":"maybe"}'];
  assert.equal(await ask(), null);
});

test('a script runs here, hears its input and can be stopped', async () => {
  const shell = new Shell();
  assert.deepEqual(await shell.run('read a; echo "$a"; echo oh >&2; exit 3', { text: 'one two\n' }), { code: 3, out: 'one two\n', errors: 'oh\n' });
  assert.equal((await shell.run(`printf %s ${quoted('it\'s $HOME')}`)).out, 'it\'s $HOME');
  const stopper = new AbortController();
  const lines: string[] = [];
  const started = Date.now();
  const done = await shell.run('echo first; sleep 30; echo never', { signal: stopper.signal, onLine: (line) => { lines.push(line); stopper.abort(); } });
  assert.ok(Date.now() - started < 5000 && done.code !== 0);
  assert.deepEqual(lines, ['first']);
});

test('the installation on this computer: files, stages, what went wrong and once more', async (t: TestContext) => {
  const folder = mkdtempSync(join(tmpdir(), 'ledgewick-test-'));
  const [home, path] = [process.env.HOME, join(folder, 'home')];
  process.env.HOME = path;
  t.after(() => { process.env.HOME = home; rmSync(folder, { recursive: true, force: true }); });
  const shell = new Shell();
  // A server that says what it was asked for. The second time it works
  await shell.run(`mkdir -p ${quoted(path)} && cd ${quoted(folder)} && mkdir -p pack/server/companion pack/packs/characters/default && cat > pack/server/install.sh && tar -czf server.tar.gz -C pack .`, {
    text: 'echo "@step system"; echo "asked: $*"; cd "$(dirname "$0")"; [ -e again ] || { touch again; echo "@problem no-internet"; exit 1; }; echo "@code 127.0.0.1:12393"; echo "@step done"\n',
  });
  writeFileSync(join(folder, 'probe.sh'), 'echo "kind=Darwin arm64"; echo "name=Mac"; echo "user=501"; echo "free=99999999"; echo "memory=25769803776"');
  writeFileSync(join(folder, 'catalog.json'), '[]');
  const [seen, met]: [Installation[], string[]] = [[], []];
  let reached = false;
  const installer = new ServerInstaller({
    bundle: join(folder, 'server.tar.gz'), probe: join(folder, 'probe.sh'), catalog: join(folder, 'catalog.json'), language: () => 'en',
    onChange: (now) => { seen.push(now); },
    connect: async (address) => { met.push(address); return reached; },
    updated: async () => true,
  });
  await installer.install('gemma');
  assert.equal(seen.length, 0, 'nobody has looked at the computer yet');
  assert.equal((await installer.lookAt() as { name: string }).name, 'Mac');
  await installer.install('gemma');
  assert.deepEqual([installer.now!.problem, installer.now!.stage, installer.now!.running], ['no-internet', 'system', false]);
  assert.deepEqual(installer.now!.lines, ['asked: --talk gemma --language en']);
  // What the person has there stays when the files come again
  const top = process.platform === 'linux' ? join(path, 'ledgewick-server') : join(path, 'Library', 'Application Support', 'Ledgewick Server');
  await shell.run(`cd ${quoted(top)} && mkdir -p server/private packs/characters/mine && touch server/private/x packs/characters/mine/y server/companion/old.py`);
  await installer.install();
  assert.equal(installer.now!.problem, 'closed');
  reached = true;
  await installer.install();
  assert.deepEqual([installer.now!.problem, installer.now!.stage, met], [undefined, 'done', ['127.0.0.1:12393', '127.0.0.1:12393']]);
  assert.equal((await shell.run(`cd ${quoted(top)} && ls server/private packs/characters server/companion`)).out.match(/x|mine|old\.py/g)?.join(), 'mine,x');
  // One from before the app was called Ledgewick is updated where it is
  const older = join(path, 'Library', 'Application Support', 'Millina Server');
  writeFileSync(join(folder, 'probe.sh'), `echo "kind=Darwin arm64"; echo "name=Mac"; echo "user=501"; echo "server=${older}/server"`);
  await shell.run(`mkdir -p ${quoted(older)}/server/private && touch ${quoted(older)}/server/private/z ${quoted(older)}/server/again`);
  await installer.lookAt();
  assert.ok(installer.own);
  await installer.install();
  assert.equal((await shell.run(`ls ${quoted(older)}/server/private ${quoted(older)}/server/install.sh`)).code, 0);
});

test('which server is older than the app', () => {
  for (const [one, other] of [['', '0.1.1'], ['0.1.1', '0.1.2'], ['0.1.9', '0.1.10'], ['0.9.9', '1.0.0'], ['0.1', '0.1.1']]) {
    assert.ok(isOlder(one, other), `${one} ${other}`);
    assert.ok(!isOlder(other, one), `${other} ${one}`);
  }
  assert.ok(!isOlder('0.1.1', '0.1.1'));
  assert.ok(!stagesOf({ update: false }).includes('switch') && !stagesOf({ update: true }).includes('ollama'));
  assert.deepEqual((['libraries', 'models', 'switch', 'start'] as const).map((stage) => mayStop({ update: true, stage })), [true, true, false, false]);
});

test('the update: only of a server of the app, and what the window hears', async (t: TestContext) => {
  const folder = mkdtempSync(join(tmpdir(), 'ledgewick-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const shell = new Shell();
  const top = join(folder, 'it\'s', 'ledgewick-server');
  const script = (text: string) => shell.run(`cd ${quoted(folder)} && mkdir -p pack/server && cat > pack/server/update.sh && tar -czf server.tar.gz -C pack .`, { text });
  const probe = (server: string, more = '') => writeFileSync(join(folder, 'probe.sh'), `cat <<'E'\nkind=Linux x86_64\nname=brain\nuser=1000\nserver=${server}\n${more}\nE\n`);
  await shell.run(`mkdir -p ${quoted(top)}/server/private && echo mine > ${quoted(top)}/server/private/x`);
  writeFileSync(join(folder, 'catalog.json'), '[]');
  let asNew = true;
  const seen: Installation[] = [];
  const installer = new ServerInstaller({
    bundle: join(folder, 'server.tar.gz'), probe: join(folder, 'probe.sh'), catalog: join(folder, 'catalog.json'), language: () => 'en',
    onChange: (now) => { seen.push(now); }, connect: async () => false, updated: async () => asNew,
  });
  const why = async (known = '') => { await installer.lookAt(); return installer.whyNotUpdate(known); };
  probe('');
  assert.equal(await why(), 'not-there', 'Docker, for example');
  probe('/srv/companion/server');
  assert.equal(await why(), 'by-hand');
  await installer.update();
  assert.equal(seen.length, 0, 'even if somebody asks for it');
  probe(`${top}/server`, 'address=10.0.0.5:12393#print.key');
  assert.deepEqual([await why('print.key'), await why('other.key'), await why()], [undefined, 'other-server', 'other-server']);
  probe(`${top}/server`, 'user=0');
  assert.equal(await why(), 'root');

  probe(`${top}/server`, 'sudo=password');
  assert.equal(await why(), undefined);
  assert.ok(installer.needsPassword);
  await installer.lookAt(undefined, 'top secret');
  assert.ok(!installer.needsPassword);
  await script('read p; echo "@step system"; echo "$1 ${#p} $(cat "$(dirname "$0")/../../../server/private/x")"; echo "@step switch"; echo "@step start"; echo "@step done"\n');
  await installer.update();
  assert.deepEqual([installer.now!.stage, installer.now!.problem, installer.now!.lines], ['done', undefined, ['--password 10 mine']]);
  assert.deepEqual([...new Set(seen.map(({ stage }) => stage))], ['files', 'system', 'switch', 'start', 'done']);

  const again = async (text: string) => { await script(text); await installer.lookAt(); await installer.update(); return installer.now!.problem; };
  asNew = false;
  assert.equal(await again('echo "@step done"\n'), 'closed');
  assert.equal(await again('echo "@step switch"; echo "@problem rolled-back"; exit 1\n'), 'rolled-back');
  assert.equal(await again('echo "@step switch"; exit 255\n'), 'cut-off', 'it goes on there');
  assert.equal(await again('echo "@step models"; exit 1\n'), 'other');

  // Another one is at work: its files are not touched
  const other = shell.run(`mkdir -p ${quoted(top)}/.update; cd ${quoted(top)}/.update; echo 'sleep 3; :' > update.sh; sh update.sh & echo $! > pid; wait`);
  await new Promise((done) => { setTimeout(done, 300); });
  assert.equal(await again('echo "@step done"\n'), 'busy');
  await other;
});
