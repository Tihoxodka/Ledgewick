/** What the confirmation window says: in plain words, and only what was checked, not what the model said. */
import { basename, dirname } from 'node:path';
import { homedir } from 'node:os';
import { t } from '../i18n/index.ts';
import type { Expense } from './flowly.ts';
import { type FileKind, plainLine, preview } from './mac-policy.ts';

export interface Question {
  title: string;
  detail: string;
  confirmLabel: string;
}

/** What is seen on the screen (the helper's answer to ui_target) */
export interface UiTarget {
  app: string;
  bundleId?: string;
  pid: number;
  windowTitle?: string;
  focused?: string;
  element?: { label: string; role: string };
  fields?: { found: boolean; label?: string; role?: string }[];
}

/** The helper's answer to calendar_move with "look" */
export interface CalendarMove {
  id: string;
  title: string;
  from: string;
  start: string;
  repeats: boolean;
}

export interface QuestionFacts {
  /** The checked path of the file */
  path?: string;
  kind?: FileKind;
  target?: UiTarget;
  /** The event to be moved, as it stands in the Calendar */
  event?: CalendarMove;
  /** The expense as it will be written down */
  expense?: Expense;
  /** For the cloud: what leaves and where to */
  files?: string[];
  chars?: number;
  provider?: string;
}

const place = (path: string) => dirname(path).replace(homedir(), '~');

/** "2026-12-22T10:00" as a short date with the weekday */
export function when(raw: unknown): string {
  const s = String(raw ?? '').trim();
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d))?/.exec(s);
  if (!m) return plainLine(s, 40);
  const [y, mo, d, h, mi] = m.slice(1).map((x) => Number(x ?? 0));
  const day = new Date(y, mo - 1, d, h, mi);
  const year = y === new Date().getFullYear() ? {} : { year: 'numeric' as const };
  const date = day.toLocaleDateString(t('locale'), { weekday: 'short', day: 'numeric', month: 'long', ...year });
  return m[4] === undefined ? date : `${date}, ${m[4]}:${m[5]}`;
}

const lines = (...all: (string | false | undefined)[]) => all.filter(Boolean).join('\n');
const list = (items: unknown[]) => {
  const shown = items.slice(0, 12).map((t) => `• ${plainLine(t)}`);
  return items.length > 12 ? [...shown, t('ask.more', { count: items.length - 12 })].join('\n') : shown.join('\n');
};

function reminderTitles(args: Record<string, unknown>): string[] {
  const many = Array.isArray(args.titles) ? args.titles : [];
  return [args.title, ...many].map((t) => String(t ?? '').trim()).filter(Boolean);
}

export function questionFor(tool: string, args: Record<string, unknown>, facts: QuestionFacts = {}): Question {
  const { path, target } = facts;
  const name = path ? `«${plainLine(basename(path), 70)}»` : '';
  const app = `«${plainLine(target?.app || args.app || t('ask.active-window'), 40)}»`;
  const windowLine = target?.windowTitle ? t('ask.window', { title: plainLine(target.windowTitle, 90) }) : '';

  switch (tool) {
    // --- Changes something ---
    case 'reminders_add': {
      const titles = reminderTitles(args);
      return {
        title: titles.length > 1 ? t('ask.reminders-add', { count: titles.length }) : t('ask.reminder-add'),
        detail: lines(list(titles), Boolean(args.due) && t('ask.when', { when: when(args.due) }), Boolean(args.notes) && preview(args.notes), t('ask.list', { list: plainLine(args.list, 60) })),
        confirmLabel: t('ask.do.add'),
      };
    }
    case 'reminders_create_list':
      return { title: t('ask.list-create'), detail: `«${plainLine(args.list, 80)}»`, confirmLabel: t('ask.do.create') };
    case 'reminders_complete':
      return {
        title: t('ask.tick'),
        detail: lines(list(reminderTitles(args)) || t('ask.number', { id: plainLine(args.id, 60) }), t('ask.list', { list: plainLine(args.list, 60) })),
        confirmLabel: t('ask.do.tick'),
      };
    case 'calendar_add':
      return {
        title: t('ask.calendar-add'),
        detail: lines(
          `«${plainLine(args.title)}»`,
          t('ask.start', { when: when(args.start) }),
          Boolean(args.end) && t('ask.end', { when: when(args.end) }),
          Boolean(args.location) && t('ask.place', { place: plainLine(args.location) }),
          Boolean(args.notes) && preview(args.notes),
        ),
        confirmLabel: t('ask.do.add'),
      };
    case 'calendar_move':
      return {
        title: t('ask.calendar-move'),
        detail: lines(
          `«${plainLine(facts.event?.title)}»`,
          t('ask.was', { when: when(facts.event?.from) }),
          t('ask.becomes', { when: when(facts.event?.start) }),
          facts.event?.repeats && t('ask.only-this-one'),
        ),
        confirmLabel: t('ask.do.move'),
      };
    case 'expense_add': {
      const { merchant, amount, currency = 'EUR', date, category, account } = facts.expense ?? {};
      return {
        title: t('ask.expense-add'),
        detail: lines(
          `«${plainLine(merchant)}»: ${(amount ?? 0).toLocaleString(t('locale'), { style: 'currency', currency })}`,
          t('ask.when', { when: when(date) }),
          category && t('ask.category', { category: category.label }),
          account && t('ask.account', { account: account.name }),
        ),
        confirmLabel: t('ask.do.add'),
      };
    }
    case 'mail_draft':
      return {
        title: t('ask.draft'),
        detail: t('ask.draft.detail', {
          to: plainLine(args.to || t('ask.draft.nobody')),
          subject: plainLine(args.subject || t('ask.draft.no-subject')),
          text: preview(args.content),
        }),
        confirmLabel: t('ask.do.draft'),
      };
    case 'safari_open': {
      const url = String(args.url ?? '').trim();
      return url
        ? { title: t('ask.link-open'), detail: preview(url, 600), confirmLabel: t('ask.do.open') }
        : { title: t('ask.tab-switch'), detail: t('ask.tab-switch.detail', { window: Number(args.windowIndex ?? 1), tab: Number(args.tabIndex ?? 1) }), confirmLabel: t('ask.do.switch') };
    }
    case 'fs_write': {
      const mode = String(args.mode);
      return {
        title: mode === 'append' ? t('ask.file-append', { name }) : mode === 'overwrite' ? t('ask.file-replace', { name }) : t('ask.file-create', { name }),
        detail: lines(t('ask.folder', { folder: place(path ?? '') }), mode === 'overwrite' && t('ask.file-replace.detail'), `\n${preview(args.content)}`),
        confirmLabel: mode === 'append' ? t('ask.do.append') : mode === 'overwrite' ? t('ask.do.replace') : t('ask.do.create'),
      };
    }
    case 'fs_open':
      return {
        title: facts.kind === 'program' ? t('ask.program-start', { name }) : t('ask.file-open', { name }),
        detail: t('ask.folder', { folder: place(path ?? '') }),
        confirmLabel: facts.kind === 'program' ? t('ask.do.start') : t('ask.do.open'),
      };
    case 'ui_set_values': {
      const fields = Array.isArray(args.fields) ? args.fields as Record<string, unknown>[] : [];
      const shown = fields.slice(0, 20).map((f, i) => {
        const real = target?.fields?.[i];
        const label = real?.found === false ? t('ask.field-not-found') : real?.label || t('ask.field-no-label');
        return `• ${plainLine(label, 60)}: ${plainLine(f.value, 160)}`;
      });
      return { title: t('ask.fields-fill', { app }), detail: lines(windowLine, ...shown), confirmLabel: t('ask.do.fill') };
    }
    case 'ui_type_text': {
      const where = { append: t('ask.where.end'), replace: t('ask.where.instead') }[String(args.mode)] ?? t('ask.where.cursor');
      return {
        title: t('ask.text-insert', { app }),
        detail: lines(windowLine, Boolean(target?.focused) && t('ask.field', { field: plainLine(target?.focused, 60) }), t('ask.where', { where }), `\n${preview(args.text)}`),
        confirmLabel: t('ask.do.insert'),
      };
    }
    case 'ui_click': {
      const shown = plainLine(target?.element?.label, 60);
      const said = plainLine(args.label, 60);
      const differs = said && !shown.toLowerCase().includes(said.toLowerCase());
      return {
        title: t('ask.press', { button: shown ? `«${shown}»` : t('ask.press.no-label'), app }),
        detail: lines(windowLine, differs ? t('ask.press.other-label', { said }) : '') || t('ask.press.detail'),
        confirmLabel: t('ask.do.press'),
      };
    }
    case 'cloud_analyze':
      return {
        title: t('ask.cloud', { provider: facts.provider }),
        detail: t('ask.cloud.detail', {
          files: list(facts.files ?? []),
          chars: facts.chars ?? 0,
          question: preview(args.question),
        }),
        confirmLabel: t('ask.do.send'),
      };

    // --- Reads: only the strict mode asks ---
    case 'fs_read':
      return { title: t('ask.file-read', { name: name || t('ask.file-read.any') }), detail: t('ask.folder', { folder: place(path ?? '') }), confirmLabel: t('ask.do.read') };
    case 'fs_list':
      return { title: t('ask.folder-look'), detail: plainLine(path ?? args.path, 200), confirmLabel: t('ask.do.look') };
    case 'fs_find':
      return {
        title: t('ask.files-search'),
        detail: t('ask.files-search.detail', { query: plainLine(args.query), folder: plainLine(path ?? args.dir ?? '~', 200) }),
        confirmLabel: t('ask.do.search'),
      };
    case 'messages_search':
      return {
        title: t('ask.messages-read'),
        detail: lines(Boolean(args.query) && t('ask.words', { words: plainLine(args.query) }), Boolean(args.sender) && t('ask.sender', { sender: plainLine(args.sender) }), t('ask.days', { days: Number(args.days ?? 30) })),
        confirmLabel: t('ask.do.read'),
      };
    case 'mail_current':
    case 'mail_read':
      return { title: t('ask.letter-read'), detail: tool === 'mail_current' ? t('ask.letter-read.open') : t('ask.letter-read.found'), confirmLabel: t('ask.do.read') };
    case 'mail_search':
      return {
        title: t('ask.letters-search'),
        detail: lines(Boolean(args.query) && t('ask.words', { words: plainLine(args.query) }), Boolean(args.sender) && t('ask.sender', { sender: plainLine(args.sender) }), t('ask.letters-search.where')),
        confirmLabel: t('ask.do.search'),
      };
    case 'safari_page':
      return { title: t('ask.page-read'), detail: args.tabIndex ? t('ask.page-read.tab', { tab: Number(args.tabIndex) }) : t('ask.page-read.open'), confirmLabel: t('ask.do.read') };
    case 'safari_tabs':
      return { title: t('ask.tabs-look'), detail: t('ask.tabs-look.detail'), confirmLabel: t('ask.do.look') };
    case 'reminders_list':
      return { title: t('ask.reminders-look'), detail: args.list ? t('ask.list', { list: plainLine(args.list, 60) }) : t('ask.reminders-look.all'), confirmLabel: t('ask.do.look') };
    case 'calendar_list':
      return { title: t('ask.calendar-look'), detail: t('ask.calendar-look.detail'), confirmLabel: t('ask.do.look') };
    case 'ui_inspect':
      return { title: t('ask.window-look', { app }), detail: t('ask.window-look.detail'), confirmLabel: t('ask.do.look') };
    default:
      return { title: t('ask.anything', { tool: plainLine(tool, 40) }), detail: preview(JSON.stringify(args, null, 2), 400), confirmLabel: t('button.allow') };
  }
}
