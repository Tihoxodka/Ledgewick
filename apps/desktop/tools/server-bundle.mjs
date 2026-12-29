// Packs the server into out/native for the app, which installs it: only the files git knows, so nothing private gets in.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { load } from 'js-yaml';

const top = new URL('../../../', import.meta.url).pathname;
const out = new URL('../out/native/', import.meta.url).pathname;
const files = execFileSync('git', ['ls-files', 'server', 'shared', 'packs', 'catalog', 'README.md', 'LICENSE'], { cwd: top, encoding: 'utf8' })
  .split('\n').filter((name) => name && !name.startsWith('server/tests/'));
if (!files.includes('server/install.sh')) throw new Error('server/install.sh is not in git');
execFileSync('tar', ['-czf', `${out}server.tar.gz`, '--no-xattrs', '-T', '-'], { cwd: top, input: files.join('\n'), env: { ...process.env, COPYFILE_DISABLE: '1' } });

const { models } = load(readFileSync(`${top}catalog/models.yaml`, 'utf8'));
const talk = models.filter(({ role }) => role === 'talk')
  .map(({ id, title, disk_gb: diskGb, video_gb: videoGb, recommended = false }) => ({ id, title, diskGb, videoGb, recommended }));
writeFileSync(`${out}catalog.json`, JSON.stringify(talk));
console.log(`The server for the app: ${files.length} files, ${talk.length} talking models`);
