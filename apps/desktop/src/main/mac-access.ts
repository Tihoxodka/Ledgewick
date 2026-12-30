/** The menu item for access to the Mac: macOS permissions, folders for writing, when to ask. */
import { dialog, type MenuItemConstructorOptions, shell } from 'electron';
import { basename } from 'node:path';
import { t } from '../i18n/index.ts';
import { macToolsFingerprint } from '../mac-tools';
import type { ConfirmMode, MacPermissions, MacToolsStatus, Settings } from '../settings';
import { flowlyNames } from './flowly';
import type { MacAssistant } from './mac-assistant';
import type { News } from './news';
import { effectiveWritableDirs } from './mac-policy';
import { LINUX } from './system';

type Target = 'reminders' | 'calendar' | 'contacts' | 'accessibility' | 'full_disk_access' | 'mail' | 'safari';

interface Deps {
  assistant: MacAssistant;
  news: News;
  settings(): Settings;
  update(patch: Partial<Settings>): void;
  /** Permissions have changed: draw the menu again */
  onPermissions(): void;
}

const openPrivacy = (pane: string) =>
  void shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?Privacy_${pane}`);

export class MacAccess {
  permissions?: MacPermissions;
  private deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  async refresh() {
    this.permissions = await this.deps.assistant.permissions();
    this.deps.onPermissions();
  }

  async status(): Promise<MacToolsStatus> {
    this.permissions ??= await this.deps.assistant.permissions();
    const settings = this.deps.settings();
    return {
      enabled: settings.macTools,
      confirmMode: settings.confirmMode,
      reminderList: settings.reminderList || settings.character.name,
      writableDirs: effectiveWritableDirs(settings.writableDirs),
      permissions: this.permissions,
      flowly: flowlyNames(),
      timers: true,
      fingerprint: macToolsFingerprint(),
    };
  }

  menu(): MenuItemConstructorOptions[] {
    const settings = this.deps.settings();
    const { update } = this.deps;
    const p = this.permissions;
    const mark = (ok: boolean | undefined) => (ok ? '✅' : '⚠️');
    const right = (label: string, target: Target): MenuItemConstructorOptions => ({ label, click: () => void this.ask(target) });
    const confirmItem = (label: string, mode: ConfirmMode): MenuItemConstructorOptions => ({
      label,
      type: 'radio',
      checked: settings.confirmMode === mode,
      click: () => update({ confirmMode: mode }),
    });
    const dirs = effectiveWritableDirs(settings.writableDirs);
    const customDirs = settings.writableDirs.length > 0;
    return [
      {
        label: t('access.on'),
        type: 'checkbox',
        checked: settings.macTools,
        click: (i) => update({ macTools: i.checked }),
      },
      { type: 'separator' },
      {
        label: t('access.confirm'),
        submenu: [
          confirmItem(t('access.confirm.smart'), 'smart'),
          confirmItem(t('access.confirm.autonomous'), 'autonomous'),
          confirmItem(t('access.confirm.strict'), 'strict'),
        ],
      },
      {
        label: t('access.permissions'),
        submenu: [
          right(t('access.permissions.reminders', { mark: mark(p?.reminders === 'granted') }), 'reminders'),
          right(t('access.permissions.calendar', { mark: mark(p?.calendar === 'granted') }), 'calendar'),
          right(t('access.permissions.accessibility', { mark: mark(p?.accessibility) }), 'accessibility'),
          ...(LINUX ? [] : [
            right(t('access.permissions.messages', { mark: mark(p?.full_disk_access) }), 'full_disk_access'),
            right(t('access.permissions.contacts', { mark: mark(p?.contacts === 'granted') }), 'contacts'),
          ]),
          right(t('access.permissions.mail'), 'mail'),
          right(t('access.permissions.safari'), 'safari'),
          { type: 'separator' },
          { label: t('access.permissions.refresh'), click: () => void this.refresh().then(() => update({})) },
        ],
      },
      {
        label: t('access.folders'),
        submenu: [
          ...dirs.map((d): MenuItemConstructorOptions => ({
            label: `📁 ${basename(d)}`,
            toolTip: d,
            enabled: customDirs && dirs.length > 1,
            click: () => update({ writableDirs: dirs.filter((x) => x !== d) }),
          })),
          { type: 'separator' },
          { label: t('access.folders.add'), click: () => void this.addWritableDir() },
          {
            label: t('access.folders.reset'),
            enabled: customDirs,
            click: () => update({ writableDirs: [] }),
          },
        ],
      },
      { type: 'separator' },
      { label: t('access.list', { list: settings.reminderList || settings.character.name }), enabled: false },
    ];
  }

  /** The menu item about new messages and letters. What macOS keeps closed is said here and nowhere else */
  newsMenu(): MenuItemConstructorOptions[] {
    const { macTools, newsMessages, newsMail } = this.deps.settings();
    const { news, update } = this.deps;
    const messages = newsMessages && !LINUX;
    const noMessages = this.permissions?.full_disk_access === false || news.closed.has('messages');
    const closed = (label: string, target: Target, visible: boolean): MenuItemConstructorOptions =>
      ({ label: `⚠️ ${label}`, visible, click: () => void this.ask(target) });
    return [
      {
        label: t('news.messages'),
        type: 'checkbox',
        visible: !LINUX,
        checked: newsMessages,
        enabled: macTools,
        click: (i) => { update({ newsMessages: i.checked }); if (i.checked) void this.openMessages(); },
      },
      closed(t('news.messages.closed'), 'full_disk_access', messages && noMessages),
      closed(t('news.contacts.closed'), 'contacts', messages && !noMessages && this.permissions?.contacts !== 'granted'),
      {
        label: t('news.mail'),
        type: 'checkbox',
        checked: newsMail,
        enabled: macTools,
        click: (i) => update({ newsMail: i.checked }),
      },
      closed(t('news.mail.closed'), 'mail', newsMail && news.closed.has('mail')),
      { label: t('news.no-tools'), enabled: false, visible: !macTools },
    ];
  }

  /** The person has just turned the messages on: now is the time for the questions of macOS */
  private async openMessages() {
    await this.refresh();
    if (!this.permissions?.full_disk_access) await this.ask('full_disk_access');
    else if (this.permissions.contacts === 'not_determined') await this.ask('contacts');
  }

  private async addWritableDir() {
    const { filePaths } = await dialog.showOpenDialog({
      title: t('access.folders.choose', { name: this.deps.settings().character.name }),
      properties: ['openDirectory', 'createDirectory'],
    });
    const picked = filePaths[0];
    if (!picked) return;
    const current = effectiveWritableDirs(this.deps.settings().writableDirs);
    if (!current.includes(picked)) this.deps.update({ writableDirs: [...current, picked] });
  }

  /** Linux has no settings to open for this */
  private async explain(what = '') {
    await dialog.showMessageBox({ type: 'warning', message: what });
  }

  /** Asks macOS for a permission and explains what to do next */
  private async ask(target: Target) {
    const { assistant } = this.deps;
    const her = this.deps.settings().character.name;
    switch (target) {
      case 'safari': {
        const res = await assistant.requestPermission('safari');
        if (!res.ok) return LINUX ? this.explain(res.error) : openPrivacy('Automation');
        const jsEnabled = (res.data as { jsEnabled?: boolean | null } | undefined)?.jsEnabled;
        await dialog.showMessageBox(jsEnabled === true
          ? {
            message: t('access.safari.full'),
            detail: t('access.safari.full.detail', { her }),
          }
          : {
            message: t('access.safari.part'),
            detail: t('access.safari.part.detail', { her }),
          });
        return;
      }
      case 'mail': {
        const res = await assistant.requestPermission('mail');
        if (LINUX && !(res.data as { searches?: boolean } | undefined)?.searches) return this.explain(res.error ?? t('error.no-mail-index'));
        if (!res.ok) return openPrivacy('Automation');
        await dialog.showMessageBox({
          message: t('access.mail'),
          detail: t('access.mail.detail', { her }),
        });
        return;
      }
      case 'contacts':
      case 'reminders':
      case 'calendar': {
        const res = await assistant.requestPermission(target);
        await this.refresh();
        const granted = (res.data as { granted?: boolean } | undefined)?.granted;
        if (LINUX) return granted ? undefined : this.explain(res.error ?? t(target === 'calendar' ? 'error.calendar-closed' : 'error.reminders-closed'));
        if (!granted) openPrivacy({ reminders: 'Reminders', calendar: 'Calendars', contacts: 'Contacts' }[target]);
        return;
      }
      case 'accessibility':
        if (LINUX) {
          const res = await assistant.requestPermission('accessibility');
          await this.refresh();
          if (!this.permissions?.accessibility) return this.explain(res.error);
          await dialog.showMessageBox({ message: t('access.accessibility'), detail: t('access.accessibility.detail', { her }) });
          return;
        }
        await assistant.requestPermission('accessibility');
        openPrivacy('Accessibility');
        setTimeout(() => void this.refresh(), 2000);
        return;
      case 'full_disk_access': {
        const { response } = await dialog.showMessageBox({
          message: t('access.messages'),
          detail: t('access.messages.detail', { her }),
          buttons: [t('button.settings'), t('button.close')],
          cancelId: 1,
        });
        if (response === 0) openPrivacy('AllFiles');
      }
    }
  }
}
