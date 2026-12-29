/**
 * Apple Mail: reading letters, search and drafts. This code cannot send letters. Letters are read from the files of Mail (mail-index.ts). Mail
 * itself is asked through JXA (osascript) for the selected letter and for drafts, and for everything if its files cannot be read.
 */
import type { MacToolResult } from '../settings.ts';
import { runJxa } from './mac-run.ts';
import { INBOXES, mailFromFiles, type Native } from './mail-index.ts';

export const MAIL_SCRIPT = `
function handle(req) {
  var cmd = req.cmd || '';
  var args = req.args || {};
  var mail = Application('Mail');

  function safe(fn, fallback) {
    try { var v = fn(); return v === undefined || v === null ? fallback : v; } catch (e) { return fallback; }
  }
  // By this Mac's clock: from Greenwich time the model named the wrong hour
  function iso(d) {
    try { return d ? new Date(d).toLocaleString('sv-SE').replace(' ', 'T') : ''; } catch (e) { return ''; }
  }
  function formatMsg(m, maxChars, includeBody) {
    var body = includeBody ? String(safe(function () { return m.content(); }, '')) : '';
    var truncated = includeBody && body.length > maxChars;
    if (truncated) body = body.slice(0, maxChars);
    var toList = [];
    try {
      var recs = m.toRecipients();
      for (var i = 0; i < Math.min(recs.length, 10); i++) {
        var addr = safe(function () { return recs[i].address(); }, '');
        if (addr) toList.push(addr);
      }
    } catch (e) {}
    var attachments = [];
    try {
      var atts = m.mailAttachments();
      for (var j = 0; j < Math.min(atts.length, 20); j++) {
        var nm = safe(function () { return atts[j].name(); }, '');
        if (nm) attachments.push(nm);
      }
    } catch (e) {}
    var out = {
      id: safe(function () { return m.id(); }, 0),
      subject: String(safe(function () { return m.subject(); }, '')),
      sender: String(safe(function () { return m.sender(); }, '')),
      to: toList,
      date: iso(safe(function () { return m.dateReceived(); }, null)),
      read: Boolean(safe(function () { return m.readStatus(); }, true)),
      mailbox: String(safe(function () { return m.mailbox().name(); }, '')),
      attachments: attachments
    };
    if (includeBody) {
      out.truncated = truncated;
      out.content = body;
    }
    return out;
  }

  try {
    if (cmd === 'mail_ping') {
      var running = mail.running();
      var inboxCount = running ? safe(function () { return mail.inbox.messages.length; }, 0) : 0;
      return JSON.stringify({ ok: true, data: { running: running, inboxCount: inboxCount } });
    }

    if (cmd === 'mail_current') {
      if (!mail.running()) {
        return JSON.stringify({ ok: false, code: 'mail-not-running' });
      }
      var maxChars = Math.max(500, Math.min(Number(args.maxChars || 16000), 40000));
      var sel = safe(function () { return mail.selection(); }, []);
      if (!sel || sel.length === 0) {
        var viewers = safe(function () { return mail.messageViewers(); }, []);
        if (viewers && viewers.length > 0) {
          sel = safe(function () { return viewers[0].selectedMessages(); }, []);
        }
      }
      if (!sel || sel.length === 0) {
        return JSON.stringify({ ok: false, code: 'no-letter-selected' });
      }
      var picked = [];
      var count = Math.min(sel.length, 2);
      // Which ones: the files of Mail have the rest. The subject shows that the number means the same letter there
      if (args.which) {
        var ids = [];
        var subjects = [];
        for (var w = 0; w < count; w++) {
          ids.push(sel[w].id());
          subjects.push(String(safe(function () { return sel[w].subject(); }, '')));
        }
        return JSON.stringify({ ok: true, data: { ids: ids, subjects: subjects } });
      }
      var cap = Math.floor(maxChars / count);
      for (var i = 0; i < count; i++) {
        picked.push(formatMsg(sel[i], cap, true));
      }
      return JSON.stringify({ ok: true, data: { count: picked.length, messages: picked } });
    }

    if (cmd === 'mail_search') {
      if (!mail.running()) {
        return JSON.stringify({ ok: false, code: 'mail-not-running' });
      }
      var days = Math.max(1, Math.min(Number(args.days || 30), 365));
      var limit = Math.max(1, Math.min(Number(args.limit || 12), 30));
      var query = String(args.query || '').trim().toLowerCase();
      var senderQ = String(args.sender || '').trim().toLowerCase();
      var unreadOnly = Boolean(args.unreadOnly);
      var cutoff = new Date(Date.now() - days * 86400 * 1000);

      var filter = { dateReceived: { _greaterThan: cutoff } };
      if (unreadOnly) filter.readStatus = false;

      // Every question makes Mail read its whole list of letters again: one question for a property of all letters, not of each
      var groups = [];
      try {
        groups.push(columns(mail.inbox));
      } catch (e) {
        var accs = safe(function () { return mail.accounts(); }, []);
        for (var a = 0; a < accs.length; a++) {
          var mbs = safe(function () { return accs[a].mailboxes(); }, []);
          for (var b = 0; b < mbs.length; b++) {
            var n = String(safe(function () { return mbs[b].name(); }, '')).toLowerCase();
            if (${JSON.stringify(INBOXES)}.indexOf(n) !== -1) {
              var part = safe(function () { return columns(mbs[b]); }, null);
              if (part) groups.push(part);
            }
          }
        }
      }
      function columns(box) {
        var found = box.messages.whose(filter);
        return { box: box, ids: found.id(), subjects: found.subject(), senders: found.sender(), dates: found.dateReceived(), read: found.readStatus() };
      }
      // A letter came between two questions
      var mixed = groups.some(function (c) {
        return [c.subjects, c.senders, c.dates, c.read].some(function (x) { return x.length !== c.ids.length; });
      });
      if (mixed) return JSON.stringify({ ok: false, code: 'cancelled' });

      var all = [];
      groups.forEach(function (c) {
        c.ids.forEach(function (id, i) {
          all.push({
            box: c.box, id: id, subject: String(c.subjects[i] || ''), sender: String(c.senders[i] || ''),
            ts: c.dates[i] ? new Date(c.dates[i]).getTime() : 0, date: iso(c.dates[i]), read: Boolean(c.read[i])
          });
        });
      });
      all.sort(function (a, b) { return b.ts - a.ts; });
      var terms = query ? query.split(/\\s+/).filter(Boolean) : [];
      function has(text) { return terms.every(function (t) { return text.toLowerCase().indexOf(t) !== -1; }); }
      function letter(x) {
        if (!x.m) x.m = x.box.messages.whose({ id: x.id })()[0];
        return x.m;
      }
      function text(x) {
        if (x.text === undefined) x.text = String(safe(function () { return letter(x).content(); }, ''));
        return x.text;
      }
      all = all.filter(function (x) { return x.sender.toLowerCase().indexOf(senderQ) !== -1; });
      var items = all.filter(function (x) { return has(x.subject + ' ' + x.sender); }).slice(0, limit);
      var others = all.filter(function (x) { return !has(x.subject + ' ' + x.sender); }).slice(0, 15);
      for (var j = 0; j < others.length && items.length < limit; j++) {
        if (has(others[j].subject + ' ' + others[j].sender + ' ' + text(others[j]))) items.push(others[j]);
      }
      items.sort(function (a, b) { return b.ts - a.ts; });
      var trimmed = items.map(function (x) {
        return {
          id: x.id, subject: x.subject, sender: x.sender, date: x.date, read: x.read,
          mailbox: String(safe(function () { return letter(x).mailbox().name(); }, '')),
          preview: text(x).replace(/\\s+/g, ' ').trim().slice(0, 220)
        };
      });
      return JSON.stringify({ ok: true, data: { count: trimmed.length, days: days, messages: trimmed } });
    }

    // Unread letters that have come after the letter "after". Without it only says where the inbox ends now.
    // "unread": how many there were. Not more now: the search, seconds of work for Mail in a big inbox, is left out
    if (cmd === 'mail_new') {
      if (!mail.running()) return JSON.stringify({ ok: true, data: { running: false, messages: [] } });
      var unread = safe(function () { return mail.inbox.unreadCount(); }, undefined);
      if (args.unread !== undefined && unread !== undefined && unread <= args.unread) {
        return JSON.stringify({ ok: true, data: { running: true, unread: unread, same: true, messages: [] } });
      }
      var since = new Date(Date.now() - Math.max(1, Math.min(Number(args.days || 3), 30)) * 86400 * 1000);
      var recent = mail.inbox.messages.whose({ dateReceived: { _greaterThan: since } });
      var ids = recent.id();
      var last = ids.reduce(function (a, b) { return Math.max(a, b); }, Number(args.after || 0));
      var fresh = [];
      if (args.after !== undefined && last > Number(args.after)) {
        var read = recent.readStatus();
        // A letter could come between the two questions: then ask again next time
        if (read.length !== ids.length) return JSON.stringify({ ok: false, code: 'cancelled' });
        fresh = ids.filter(function (id, i) { return id > Number(args.after) && !read[i]; }).sort(function (a, b) { return a - b; });
      }
      var most = Math.max(1, Math.min(Number(args.limit || 20), 50));
      var letters = fresh.slice(-most).map(function (id) {
        var m = mail.inbox.messages.whose({ id: id })()[0];
        if (!m || safe(function () { return m.junkMailStatus(); }, false)) return null;
        var headers = String(safe(function () { return m.allHeaders(); }, ''));
        return {
          id: id,
          from: String(safe(function () { return m.sender(); }, '')),
          subject: String(safe(function () { return m.subject(); }, '')),
          at: iso(safe(function () { return m.dateReceived(); }, null)),
          text: String(safe(function () { return m.content(); }, '')).slice(0, 4000),
          bulk: /^(?:list-unsubscribe|list-id):|^precedence:\\s*(?:bulk|list|junk)/im.test(headers)
        };
      }).filter(Boolean);
      return JSON.stringify({ ok: true, data: { running: true, unread: unread, last: last, messages: letters, more: Math.max(0, fresh.length - most) } });
    }

    if (cmd === 'mail_read') {
      if (!mail.running()) {
        return JSON.stringify({ ok: false, code: 'mail-not-running' });
      }
      var targetId = Number(args.id || 0);
      if (!targetId) {
        return JSON.stringify({ ok: false, code: 'no-letter-id' });
      }
      var maxChars = Math.max(500, Math.min(Number(args.maxChars || 16000), 40000));
      var found = safe(function () { return mail.inbox.messages.whose({ id: targetId })(); }, []);
      if (!found || found.length === 0) {
        var accs = safe(function () { return mail.accounts(); }, []);
        for (var a = 0; a < accs.length && (!found || found.length === 0); a++) {
          var mbs = safe(function () { return accs[a].mailboxes(); }, []);
          for (var b = 0; b < mbs.length && (!found || found.length === 0); b++) {
            found = safe(function () { return mbs[b].messages.whose({ id: targetId })(); }, []);
          }
        }
      }
      if (!found || found.length === 0) {
        return JSON.stringify({ ok: false, code: 'letter-not-found', values: { id: targetId } });
      }
      return JSON.stringify({ ok: true, data: formatMsg(found[0], maxChars, true) });
    }

    if (cmd === 'mail_draft') {
      var subject = String(args.subject || '').trim();
      var content = String(args.content || '');
      var to = String(args.to || '').trim();
      var replace = args.replace !== false;
      if (!subject && !content) {
        return JSON.stringify({ ok: false, code: 'no-draft-text' });
      }
      var addrs = to
        ? to.split(/[,;]+/).map(function (s) { return s.trim(); }).filter(Boolean)
        : [];
      var replaced = 0;
      var kept = 0;
      var own = args.ownDrafts || [];
      var norm = function (s) { return String(s || '').replace(/\\s+/g, ' ').trim(); };
      if (replace) {
        var normSubj = function (s) {
          return String(s || '').replace(/^(?:(?:re|fw|fwd|sv|vb)\\s*:\\s*)+/i, '').trim().toLowerCase();
        };
        var targetSubj = normSubj(subject);
        var targetAddrs = {};
        for (var ai = 0; ai < addrs.length; ai++) targetAddrs[addrs[ai].toLowerCase()] = true;
        try {
          var existing = mail.outgoingMessages();
          for (var ei = existing.length - 1; ei >= 0; ei--) {
            var om = existing[ei];
            var sameRecipient = false;
            try {
              var recs = om.toRecipients();
              for (var ri = 0; ri < recs.length; ri++) {
                var rAddr = String(recs[ri].address() || '').trim().toLowerCase();
                if (rAddr && targetAddrs[rAddr]) { sameRecipient = true; break; }
              }
            } catch (e) {}
            var sameSubj = false;
            try {
              var eSubj = normSubj(om.subject());
              if (targetSubj && eSubj && eSubj === targetSubj) sameSubj = true;
            } catch (e) {}
            if (sameRecipient || sameSubj) {
              // An untouched draft of ours is replaced; one the user has edited goes to Drafts and is not lost
              var untouched = own.indexOf(norm(safe(function () { return om.content(); }, ''))) !== -1;
              try {
                om.close({ saving: untouched ? 'no' : 'yes' });
                if (untouched) replaced++; else kept++;
              } catch (e) {}
            }
          }
        } catch (e) {}
      }
      var msg = mail.OutgoingMessage({ subject: subject, content: content, visible: true });
      mail.outgoingMessages.push(msg);
      for (var i = 0; i < addrs.length; i++) {
        msg.toRecipients.push(mail.ToRecipient({ address: addrs[i] }));
      }
      mail.activate();
      return JSON.stringify({
        ok: true,
        data: {
          created: true, replaced: replaced > 0, sent: false, to: to, subject: subject, chars: content.length,
          keptInDrafts: kept, shown: norm(safe(function () { return msg.content(); }, content))
        }
      });
    }

    return JSON.stringify({ ok: false, code: 'mail-command', values: { command: cmd } });
  } catch (e) {
    var msgText = String(e && e.message ? e.message : e);
    if (/-1743|not authorized|permission|apple events/i.test(msgText)) {
      return JSON.stringify({
        ok: false,
        permission: 'mail',
        code: 'mail-closed'
      });
    }
    return JSON.stringify({ ok: false, code: 'mail', values: { error: msgText } });
  }
}
`;

/** What each of our drafts looked like right after creation: this shows whether the user has edited it */
let ownDrafts: string[] = [];

/** One question at a time: a second one would only wait inside Mail and hold it longer */
let queue: Promise<unknown> = Promise.resolve();

function askMail(cmd: string, args: Record<string, unknown>, timeoutMs: number): Promise<MacToolResult> {
  const answer = queue.then(() => runJxa('mail', MAIL_SCRIPT, { cmd, args }, timeoutMs));
  queue = answer.catch(() => {});
  return answer;
}

const FROM_FILES = new Set(['mail_new', 'mail_search', 'mail_read']);

async function withoutMail(native: Native, cmd: string, args: Record<string, unknown>, timeoutMs: number): Promise<MacToolResult | undefined> {
  if (FROM_FILES.has(cmd)) return mailFromFiles(native, cmd, args);
  if (cmd !== 'mail_current' || !await mailFromFiles(native, cmd, { ids: [] })) return undefined;
  const which = await askMail(cmd, { which: true }, timeoutMs);
  return which.ok ? mailFromFiles(native, cmd, { ...args, ...which.data as object }) : which;
}

/** "native" runs our Swift helper: with it Mail is asked only for what its files do not have */
export async function runMail(cmd: string, args: Record<string, unknown>, native?: Native, timeoutMs = 25_000): Promise<MacToolResult> {
  const files = native && await withoutMail(native, cmd, args, timeoutMs);
  if (files) return files;
  const request = cmd === 'mail_draft' ? { ...args, ownDrafts } : args;
  const res = await askMail(cmd, request, timeoutMs);
  const data = res.data as { shown?: string } | undefined;
  if (cmd !== 'mail_draft' || !res.ok || typeof data?.shown !== 'string') return res;
  const { shown, ...rest } = data;
  ownDrafts = [...ownDrafts, shown].slice(-10);
  return { ...res, data: rest };
}
