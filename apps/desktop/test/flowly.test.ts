/** Expenses for the app Flowly: what is checked, what is asked and what lies in its folder. Flowly here is made up. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { outline } from '../src/debug-sanitize.ts';
import { t } from '../src/i18n/index.ts';
import { checkExpense, flowlyFolder, flowlyNames, leaveExpense, readFlowly } from '../src/main/flowly.ts';
import { MacAssistant } from '../src/main/mac-assistant.ts';
import { decide } from '../src/main/mac-policy.ts';
import type { ConfirmMode } from '../src/settings.ts';

const PLAN = {
  version: 1,
  currency: 'SEK',
  categories: [{ name: 'Groceries', label: 'Продукты' }, { name: 'Take Out', label: 'Еда навынос' }, { name: 'Ёлка', label: 'Ёлка' }],
  accounts: [{ id: 'chk', name: 'Основной' }],
};
const NOW = new Date(2026, 11, 5, 23, 30);

/** A home folder with Flowly in it. taken: Flowly is open and does this with every file */
function home(plan: unknown = PLAN, taken?: 'json' | 'bad') {
  const before = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const dir = mkdtempSync(join(tmpdir(), 'ledgewick-flowly-'));
  process.env.HOME = dir;
  delete process.env.XDG_CONFIG_HOME;
  const inbox = join(flowlyFolder(), 'inbox');
  mkdirSync(inbox, { recursive: true });
  if (plan) writeFileSync(join(flowlyFolder(), 'plan.json'), JSON.stringify(plan));
  const seen: Record<string, unknown>[] = [];
  const watcher = taken && watch(inbox, (_event, name) => {
    const file = join(inbox, String(name));
    if (!file.endsWith('.json') || !existsSync(file)) return;
    seen.push(JSON.parse(readFileSync(file, 'utf8')));
    if (taken === 'bad') renameSync(file, file.replace('.json', '.bad'));
    else rmSync(file);
  });
  return {
    inbox, seen,
    end: () => { watcher?.close(); Object.assign(process.env, before); if (!before.XDG_CONFIG_HOME) delete process.env.XDG_CONFIG_HOME; rmSync(dir, { recursive: true, force: true }); },
  };
}

test('Flowly tells its names, the server gets them without the inner ids', () => {
  const h = home();
  try {
    assert.deepEqual(flowlyNames(), { currency: 'SEK', categories: ['Продукты', 'Еда навынос', 'Ёлка'], accounts: ['Основной'] });
    for (const broken of ['', '{', 'null', '{"version":2,"currency":"SEK"}', '{"version":1,"currency":"кроны"}']) {
      writeFileSync(join(flowlyFolder(), 'plan.json'), broken);
      assert.equal(flowlyNames(), undefined, broken);
    }
    writeFileSync(join(flowlyFolder(), 'plan.json'), '{"version":1,"currency":"SEK","categories":[null,5,{"name":""}],"accounts":"x"}');
    assert.deepEqual(flowlyNames(), { currency: 'SEK', categories: [], accounts: [] });
  } finally {
    h.end();
  }
});

test('an expense is checked before it is written down', () => {
  const h = home();
  try {
    const plan = readFlowly()!;
    const check = (args: Record<string, unknown>) => checkExpense({ amount: 45.5, merchant: 'Кофе', ...args }, plan, NOW);
    assert.deepEqual(check({}), {
      date: '2026-12-05', amount: 45.5, currency: 'SEK', merchant: 'Кофе', category: undefined, likelyCategory: undefined, account: undefined,
    });
    const full = check({ category: 'продукты', account: 'основной', date: '2026-12-01', currency: 'sek' });
    assert.ok(!('error' in full));
    assert.deepEqual([full.category?.name, full.account?.id, full.date], ['Groceries', 'chk', '2026-12-01']);
    const guessed = check({ likelyCategory: 'елка' });
    assert.ok(!('error' in guessed) && guessed.likelyCategory?.name === 'Ёлка');
    assert.ok(!('error' in check({ likelyCategory: 'Космос' })), 'a wrong guess is not an error');
    const wrong: [Record<string, unknown>, string][] = [
      [{ amount: 0 }, t('error.expense-amount')], [{ amount: -5 }, t('error.expense-amount')], [{ amount: 'много' }, t('error.expense-amount')],
      [{ amount: undefined }, t('error.expense-amount')], [{ merchant: ' ' }, t('error.expense-merchant')], [{ date: '2026-02-30' }, t('error.expense-date')],
      [{ date: 'вчера' }, t('error.expense-date')], [{ currency: 'EUR' }, t('error.expense-currency', { currency: 'SEK' })],
      [{ category: 'Космос' }, t('error.expense-category')], [{ account: 'Чужой' }, t('error.expense-account')],
    ];
    for (const [args, error] of wrong) assert.deepEqual(check(args), { error }, JSON.stringify(args));
  } finally {
    h.end();
  }
});

test('an open Flowly takes the expense at once, a closed one finds it later', async () => {
  const expense = { date: '2026-12-05', amount: 45.5, currency: 'SEK', merchant: 'Кофе', likelyCategory: PLAN.categories[1] };
  const said = { merchant: 'Кофе', amount: 45.5, currency: 'SEK', date: '2026-12-05', category: undefined, account: undefined };
  const open = home(PLAN, 'json');
  try {
    assert.deepEqual(await leaveExpense(expense), { ok: true, data: said });
    assert.deepEqual(open.seen, [{ version: 1, date: '2026-12-05', amount: 45.5, currency: 'SEK', merchant: 'Кофе', likelyCategory: 'Take Out' }]);
  } finally {
    open.end();
  }
  const closed = home();
  try {
    assert.deepEqual(await leaveExpense(expense, undefined, 60), { ok: true, data: { ...said, note: t('flowly.waits') } });
    const files = readdirSync(closed.inbox);
    assert.equal(files.length, 1);
    assert.match(files[0], /^[\w-]{1,64}\.json$/, 'Flowly takes only such names');
  } finally {
    closed.end();
  }
  const refuses = home(PLAN, 'bad');
  try {
    assert.deepEqual(await leaveExpense(expense), { ok: false, error: t('error.expense-refused') });
    assert.deepEqual(readdirSync(refuses.inbox), []);
  } finally {
    refuses.end();
  }
});

test('the question names what will be written down, and a no leaves nothing', async () => {
  for (const mode of ['smart', 'autonomous'] as ConfirmMode[]) {
    assert.equal(decide('expense_add', {}, { mode }).ask, false);
    assert.equal(decide('expense_add', {}, { mode, foreignNow: 'письмо' }).warning, true, 'a letter must not spend money');
  }
  const asked: string[] = [];
  const mac = new MacAssistant({
    helperPath: '/nonexistent',
    getSettings: () => ({ macTools: true, confirmMode: 'strict', reminderList: '', writableDirs: [], searchProvider: 'gemini', askClaude: false, seeScreen: false }),
    confirm: async (title, detail) => { asked.push(`${title}\n${detail}`); return false; },
    openPath: async () => '',
    trash: async () => {},
  });
  const run = (args: Record<string, unknown>) => mac.execute({ id: '1', tool: 'expense_add', args });
  const h = home();
  try {
    assert.equal((await run({ amount: 45.5, merchant: 'Кофе', category: 'продукты', account: 'основной', date: '2026-12-05' })).cancelled, true);
    assert.match(asked[0], /^Записать расход в Flowly\?\n«Кофе»: 45,50\sSEK\nКогда: сб, 5 декабря.*\nКатегория: Продукты\nСчёт: Основной$/);
    assert.equal((await run({ merchant: 'Кофе' })).error, t('error.expense-amount'));
    assert.equal(asked.length, 1, 'nothing to ask about a wrong one');
    assert.deepEqual(readdirSync(h.inbox), []);
  } finally {
    h.end();
  }
  const without = home(null);
  try {
    assert.equal((await run({ amount: 5, merchant: 'Кофе' })).error, t('error.no-flowly'));
  } finally {
    without.end();
  }
});

test('the sum and the shop do not get into the log', () => {
  assert.deepEqual(outline({ amount: 45.5, merchant: 'Кофе', date: '2026-12-05' }), { amount: '<sum>', merchant: '<4 chars>', date: '2026-12-05' });
});
