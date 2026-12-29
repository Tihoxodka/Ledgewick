/** Reminders on Linux: they are files, and no program of the desktop has to be there to say that it is time. So the app says it. */
import { Notification } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { t } from '../i18n';
import type { MacToolResult } from '../settings';
import { when } from './mac-questions';

const EVERY_MS = 30_000;
/** What became due while the computer was off is said at the next start, if it is not older */
const LATE_S = 24 * 3600;

interface Due { kind: 'reminder' | 'event'; title: string; at: string }

export function hearReminders(file: string, native: (cmd: string, args: Record<string, unknown>) => Promise<MacToolResult>) {
  /** Until when everything is said */
  let after = Date.now() / 1000;
  try {
    const { until } = JSON.parse(readFileSync(file, 'utf8')) as { until: number };
    if (Number.isFinite(until)) after = Math.min(after, Math.max(until, after - LATE_S));
  } catch { /* the first start */ }
  let busy = false;
  const shown = new Set<Notification>(); // without it a click on an old one would find nobody

  const look = async () => {
    if (busy) return;
    busy = true;
    const until = Date.now() / 1000;
    const res = await native('due_now', { after, until }).finally(() => { busy = false; });
    if (!res.ok) return;
    after = until;
    writeFileSync(file, JSON.stringify({ until }), { mode: 0o600 });
    for (const { title, at } of (res.data as { due: Due[] }).due) {
      const note = new Notification({ title: t('reminder.title'), body: `${title}\n${when(at)}`, urgency: 'critical' });
      shown.add(note);
      note.on('close', () => shown.delete(note));
      note.show();
    }
  };
  void look();
  setInterval(() => void look(), EVERY_MS);
}
