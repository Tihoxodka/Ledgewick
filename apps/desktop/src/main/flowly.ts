/**
 * Expenses for Flowly (github.com/Tihoxodka/Flowly), the person's budget on the same computer. Flowly tells the currency, the
 * categories and the accounts in companion/plan.json beside its data, and takes every expense as a file from companion/inbox,
 * the next time it is opened too. Nothing else of Flowly is read, its own data is never touched.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unwatchFile, watchFile } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { t } from '../i18n/index.ts';
import type { FlowlyNames, MacToolResult } from '../settings.ts';
import { plainLine } from './mac-policy.ts';
import { LINUX } from './system.ts';

interface FlowlyPlan {
  currency: string;
  /** label: as the person sees it, name: as Flowly keeps it */
  categories: { name: string; label: string }[];
  accounts: { id: string; name: string }[];
}

export interface Expense {
  date: string;
  amount: number;
  currency: string;
  merchant: string;
  category?: FlowlyPlan['categories'][number];
  /** The model's own guess: Flowly takes it only for a merchant it does not know */
  likelyCategory?: FlowlyPlan['categories'][number];
  account?: FlowlyPlan['accounts'][number];
}

const MOST_NAMES = 80;
const LOOK_MS = 10_000;
/** An open Flowly takes the file at once */
const TAKEN_MS = 2000;
const LOOK_AGAIN_MS = 50;

export function flowlyFolder(home = homedir()): string {
  const data = LINUX ? process.env.XDG_CONFIG_HOME || join(home, '.config') : join(home, 'Library', 'Application Support');
  return join(data, 'Flowly', 'companion');
}

/** What Flowly has told about itself; nothing without Flowly or with one that takes no expenses yet */
export function readFlowly(folder = flowlyFolder()): FlowlyPlan | undefined {
  try {
    const plan = JSON.parse(readFileSync(join(folder, 'plan.json'), 'utf8'));
    if (plan?.version !== 1 || !/^[A-Z]{3}$/.test(plan.currency)) return undefined;
    const list = <T>(items: unknown, take: (item: Record<string, unknown>) => T | undefined): T[] =>
      (Array.isArray(items) ? items : []).slice(0, MOST_NAMES).flatMap((item) => (item && take(item)) || []);
    return {
      currency: plan.currency,
      categories: list(plan.categories, ({ name, label }) =>
        (typeof name === 'string' && name.trim() ? { name, label: plainLine(label || name, 60) } : undefined)),
      accounts: list(plan.accounts, ({ id, name }) =>
        (typeof id === 'string' && typeof name === 'string' && name.trim() ? { id, name: plainLine(name, 60) } : undefined)),
    };
  } catch {
    return undefined;
  }
}

/** The names for the server, so that the model chooses among real ones */
export function flowlyNames(plan = readFlowly()): FlowlyNames | undefined {
  return plan && { currency: plan.currency, categories: plan.categories.map((c) => c.label), accounts: plan.accounts.map((a) => a.name) };
}

/** Calls back when Flowly appears, goes or changes its names. Returns how to stop */
export function watchFlowly(changed: () => void, folder = flowlyFolder()): () => void {
  const file = join(folder, 'plan.json');
  watchFile(file, { interval: LOOK_MS, persistent: false }, changed);
  return () => unwatchFile(file, changed);
}

const same = (a: string, b: string) => {
  const plain = (s: string) => s.trim().toLowerCase().replaceAll('ё', 'е');
  return plain(a) === plain(b);
};

export function today(now = new Date()): string {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}

/** Checks what the model gave. A category or an account that Flowly does not have is an error, a wrong guess is left out */
export function checkExpense(args: Record<string, unknown>, plan: FlowlyPlan, now = new Date()): Expense | { error: string } {
  const word = (key: string) => (typeof args[key] === 'string' ? plainLine(args[key]) : '');
  const amount = Math.round(Number(args.amount) * 100) / 100;
  if (!(amount > 0 && amount < 1e9)) return { error: t('error.expense-amount') };
  const merchant = word('merchant');
  if (!merchant) return { error: t('error.expense-merchant') };
  const date = word('date') || today(now);
  const day = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) {
    return { error: t('error.expense-date') };
  }
  const currency = word('currency').toUpperCase();
  if (currency && currency !== plan.currency) return { error: t('error.expense-currency', { currency: plan.currency }) };

  const categoryOf = (name: string) => plan.categories.find((c) => same(c.label, name) || same(c.name, name));
  const category = categoryOf(word('category'));
  if (word('category') && !category) return { error: t('error.expense-category') };
  const account = plan.accounts.find((a) => same(a.name, word('account')));
  if (word('account') && !account) return { error: t('error.expense-account') };
  return { date, amount, currency: plan.currency, merchant, category, likelyCategory: categoryOf(word('likelyCategory')), account };
}

/** Leaves the expense for Flowly and looks whether it has been taken */
export async function leaveExpense(expense: Expense, folder = flowlyFolder(), takenMs = TAKEN_MS): Promise<MacToolResult> {
  const { date, amount, currency, merchant, category, likelyCategory, account } = expense;
  const inbox = join(folder, 'inbox');
  const file = join(inbox, randomUUID());
  await mkdir(inbox, { recursive: true, mode: 0o700 });
  const entry = { version: 1, date, amount, currency, merchant, category: category?.name, likelyCategory: likelyCategory?.name, account: account?.id };
  // Under another name first: Flowly must not see half a file
  await writeFile(`${file}.tmp`, JSON.stringify(entry), { mode: 0o600 });
  await rename(`${file}.tmp`, `${file}.json`);

  const until = Date.now() + takenMs;
  while (existsSync(`${file}.json`) && Date.now() < until) await wait(LOOK_AGAIN_MS);
  if (existsSync(`${file}.bad`)) {
    await rm(`${file}.bad`, { force: true });
    return { ok: false, error: t('error.expense-refused') };
  }
  const logged = { merchant, amount, currency, date, category: category?.label, account: account?.name };
  return { ok: true, data: existsSync(`${file}.json`) ? { ...logged, note: t('flowly.waits') } : logged };
}
