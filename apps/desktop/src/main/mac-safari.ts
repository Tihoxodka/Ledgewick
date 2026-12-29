/** Safari through JXA (osascript), and a spare way to read public pages from the internet. */
import { lookup as dnsLookup } from 'node:dns';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import type { LookupFunction } from 'node:net';
import type { MacToolResult } from '../settings.ts';
import { isLocalAddress, isPrivateOrLocalUrl } from './mac-policy.ts';
import { runJxa } from './mac-run.ts';
import { decodeXmlEntities } from './mac-xlsx.ts';

const SAFARI_SCRIPT = `
function handle(req) {
  var cmd = req.cmd || '';
  var args = req.args || {};
  var safari = Application('Safari');

  function safe(fn, fallback) {
    try { var v = fn(); return v === undefined || v === null ? fallback : v; } catch (e) { return fallback; }
  }

  var EXTRACT_JS = "(function(){"
    + "var sel = (window.getSelection && window.getSelection().toString() || '').trim();"
    + "var root = document.querySelector('article, main, [role=main]') || document.body;"
    + "var text = (root && root.innerText) ? root.innerText : (document.body ? document.body.innerText : '');"
    + "if (root !== document.body && text.trim().length < 400 && document.body) { text = document.body.innerText || text; }"
    + "text = String(text || '').replace(/\\\\n{3,}/g, '\\\\n\\\\n').trim();"
    + "return JSON.stringify({ title: document.title || '', selection: sel.slice(0, 2000), text: text });"
    + "})()";

  try {
    if (cmd === 'safari_ping') {
      var running = safari.running();
      var tabsCount = 0;
      var jsEnabled = null;
      if (running) {
        var wins = safe(function () { return safari.windows(); }, []);
        for (var i = 0; i < wins.length; i++) {
          tabsCount += safe(function () { return wins[i].tabs().length; }, 0);
        }
        if (wins.length > 0) {
          var tab = safe(function () { return wins[0].currentTab(); }, null);
          if (tab) {
            try {
              safari.doJavaScript('1+1', { in: tab });
              jsEnabled = true;
            } catch (je) {
              var jm = String(je && je.message ? je.message : je);
              if (/javascript|apple events/i.test(jm)) jsEnabled = false;
            }
          }
        }
      }
      return JSON.stringify({ ok: true, data: { running: running, tabsCount: tabsCount, jsEnabled: jsEnabled } });
    }

    if (cmd === 'safari_tabs') {
      if (!safari.running()) {
        return JSON.stringify({ ok: false, code: 'safari-not-running' });
      }
      var wins = safe(function () { return safari.windows(); }, []);
      var tabs = [];
      for (var w = 0; w < wins.length && tabs.length < 40; w++) {
        var curTab = safe(function () { return wins[w].currentTab(); }, null);
        var curUrl = curTab ? String(safe(function () { return curTab.url(); }, '')) : '';
        var curName = curTab ? String(safe(function () { return curTab.name(); }, '')) : '';
        var wTabs = safe(function () { return wins[w].tabs(); }, []);
        for (var t = 0; t < wTabs.length && tabs.length < 40; t++) {
          var tb = wTabs[t];
          var url = String(safe(function () { return tb.url(); }, ''));
          var title = String(safe(function () { return tb.name(); }, ''));
          var isCur = (w === 0 && url === curUrl && title === curName);
          tabs.push({
            windowIndex: w + 1,
            tabIndex: t + 1,
            active: isCur,
            title: title.slice(0, 160),
            url: url.slice(0, 300)
          });
        }
      }
      return JSON.stringify({ ok: true, data: { count: tabs.length, tabs: tabs } });
    }

    if (cmd === 'safari_page') {
      if (!safari.running()) {
        return JSON.stringify({ ok: false, code: 'safari-not-running' });
      }
      var wins = safe(function () { return safari.windows(); }, []);
      if (!wins || wins.length === 0) {
        return JSON.stringify({ ok: false, code: 'safari-no-window' });
      }
      var wIdx = Math.max(1, Number(args.windowIndex || 1)) - 1;
      if (wIdx >= wins.length) wIdx = 0;
      var winObj = wins[wIdx];
      var tab = null;
      if (args.tabIndex) {
        var tIdx = Math.max(1, Number(args.tabIndex)) - 1;
        var wTabs = safe(function () { return winObj.tabs(); }, []);
        if (tIdx < wTabs.length) tab = wTabs[tIdx];
      }
      if (!tab) tab = safe(function () { return winObj.currentTab(); }, null);
      if (!tab) {
        return JSON.stringify({ ok: false, code: 'safari-no-tab' });
      }
      var url = String(safe(function () { return tab.url(); }, ''));
      var title = String(safe(function () { return tab.name(); }, ''));
      var maxChars = Math.max(500, Math.min(Number(args.maxChars || 16000), 40000));

      try {
        var jsOut = safari.doJavaScript(EXTRACT_JS, { in: tab });
        var parsed = JSON.parse(String(jsOut || '{}'));
        var fullText = String(parsed.text || '');
        var truncated = fullText.length > maxChars;
        return JSON.stringify({
          ok: true,
          data: {
            title: parsed.title || title,
            url: url,
            selection: parsed.selection || '',
            source: 'safari_dom',
            truncated: truncated,
            text: fullText.slice(0, maxChars)
          }
        });
      } catch (je) {
        var jm = String(je && je.message ? je.message : je);
        return JSON.stringify({
          ok: true,
          data: {
            title: title,
            url: url,
            jsBlocked: true,
            jsError: jm
          }
        });
      }
    }

    if (cmd === 'safari_open') {
      var url = String(args.url || '').trim();
      if (url) {
        if (!/^https?:\\/\\//i.test(url)) {
          return JSON.stringify({ ok: false, code: 'safari-only-links' });
        }
        safari.activate();
        var wins = safe(function () { return safari.windows(); }, []);
        if (wins.length === 0) {
          safari.Document({ url: url }).make();
        } else {
          var newTab = safari.Tab({ url: url });
          wins[0].tabs.push(newTab);
          wins[0].currentTab = newTab;
        }
        return JSON.stringify({ ok: true, data: { opened: url } });
      }
      if (args.tabIndex) {
        if (!safari.running()) return JSON.stringify({ ok: false, code: 'safari-not-running.short' });
        var wins = safe(function () { return safari.windows(); }, []);
        var wIdx = Math.max(1, Number(args.windowIndex || 1)) - 1;
        var tIdx = Math.max(1, Number(args.tabIndex)) - 1;
        if (wIdx < wins.length) {
          var wTabs = safe(function () { return wins[wIdx].tabs(); }, []);
          if (tIdx < wTabs.length) {
            wins[wIdx].currentTab = wTabs[tIdx];
            safari.activate();
            return JSON.stringify({
              ok: true,
              data: { switched: true, title: safe(function () { return wTabs[tIdx].name(); }, ''), url: safe(function () { return wTabs[tIdx].url(); }, '') }
            });
          }
        }
        return JSON.stringify({ ok: false, code: 'safari-tab-not-found' });
      }
      return JSON.stringify({ ok: false, code: 'safari-no-address' });
    }

    return JSON.stringify({ ok: false, code: 'safari-command', values: { command: cmd } });
  } catch (e) {
    var msgText = String(e && e.message ? e.message : e);
    if (/-1743|not authorized|permission|apple events/i.test(msgText)) {
      return JSON.stringify({
        ok: false,
        permission: 'safari',
        code: 'safari-closed'
      });
    }
    return JSON.stringify({ ok: false, code: 'safari', values: { error: msgText } });
  }
}
`;

export const runSafari = (cmd: string, args: Record<string, unknown>, timeoutMs = 20_000): Promise<MacToolResult> =>
  runJxa('safari', SAFARI_SCRIPT, { cmd, args }, timeoutMs);

export function stripHtmlToText(html: string): string {
  return decodeXmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<\/(?:p|div|li|tr|h[1-6]|br|section|article)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/[ \t]*\n[ \t]*/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  );
}

const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const PAGE_TIMEOUT_MS = 8_000;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15';

/** What checks the addresses; tests replace it */
export interface PageNet {
  lookup: typeof dnsLookup;
  isLocal(address: string): boolean;
}

/**
 * A page without the user's login, straight from the internet. Neither the address, nor a name that stands for a home
 * address, nor a redirect gets into the home network: what is checked is where the connection really goes.
 */
export async function fetchPublicPageText(
  rawUrl: string,
  maxChars: number,
  net: PageNet = { lookup: dnsLookup, isLocal: isLocalAddress },
): Promise<{ text: string; truncated: boolean } | null> {
  const signal = AbortSignal.timeout(PAGE_TIMEOUT_MS);
  const lookup: LookupFunction = (host, options, done) => {
    net.lookup(host, { ...options, all: true }, (err, found) => {
      if (err) return done(err, []);
      if (!found.length || found.some((a) => net.isLocal(a.address))) {
        return done(Object.assign(new Error('The address is not on the internet'), { code: 'ELOCAL' }), []);
      }
      if (options.all) done(null, found);
      else done(null, found[0].address, found[0].family);
    });
  };
  try {
    let url = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (isPrivateOrLocalUrl(url)) return null;
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        const get = url.startsWith('https:') ? httpsGet : httpGet;
        get(url, { lookup, signal, headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'identity' } }, resolve)
          .on('error', reject);
      });
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.destroy();
        url = new URL(res.headers.location, url).href;
        continue;
      }
      const type = res.headers['content-type'] ?? '';
      const tooLong = Number(res.headers['content-length'] ?? 0) > MAX_PAGE_BYTES;
      if (status < 200 || status >= 300 || !/text|html|json|xml/i.test(type) || tooLong) {
        res.destroy();
        return null;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res) {
        chunks.push(chunk as Buffer);
        size += (chunk as Buffer).length;
        if (size >= MAX_PAGE_BYTES) break; // the start of the page is enough
      }
      const raw = decodePage(Buffer.concat(chunks).subarray(0, MAX_PAGE_BYTES), type);
      const text = /html/i.test(type) ? stripHtmlToText(raw) : raw.trim();
      return text.length < 40 ? null : { text: text.slice(0, maxChars), truncated: text.length > maxChars };
    }
    return null;
  } catch {
    return null;
  }
}

/** Old sites are not always in UTF-8: the encoding is named in the header or in the page itself */
function decodePage(body: Buffer, type: string): string {
  const named = /charset=["']?([\w-]+)/i;
  const charset = (named.exec(type) ?? named.exec(body.subarray(0, 2048).toString('latin1')))?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return body.toString('utf8');
  }
}
