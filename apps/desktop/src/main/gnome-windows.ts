/** GNOME on Wayland shows the windows and the pointer only to an extension, native/linux/gnome. It changes the desktop of the person, so it is
 *  installed only after a "yes": once at a start, later from the menu. */
import { dialog, type MenuItemConstructorOptions } from 'electron';
import { existsSync, writeFileSync } from 'node:fs';
import { t } from '../i18n';
import type { ScreenHelper } from './screen-helper';

/** Until she and the chat are on the screen: what appears later would cover the question */
const START_MS = 5000;

type State = 'none' | 'off' | 'login' | 'on';

export class GnomeWindows {
  private state: State = 'none';
  private helper: ScreenHelper;
  /** Is there once the question was asked */
  private asked: string;
  private onChange: () => void;

  constructor(helper: ScreenHelper, asked: string, onChange: () => void) {
    this.helper = helper;
    this.asked = asked;
    this.onChange = onChange;
  }

  /** `ask`: not over the window of the first start */
  async look(ask: boolean) {
    await this.run('state');
    if (this.state !== 'off' || !ask || existsSync(this.asked)) return;
    await new Promise((later) => { setTimeout(later, START_MS); });
    writeFileSync(this.asked, '');
    const { response } = await dialog.showMessageBox({
      type: 'question', message: t('gnome.ask'), detail: t('gnome.ask.detail'), buttons: [t('gnome.install'), t('button.cancel')], defaultId: 0, cancelId: 1,
    });
    if (response === 0) await this.turn(true);
  }

  menu(): MenuItemConstructorOptions[] {
    if (this.state === 'none') return [];
    return [{
      label: t(this.state === 'login' ? 'gnome.menu.login' : 'gnome.menu'), type: 'checkbox', checked: this.state !== 'off',
      click: (item) => void this.turn(item.checked),
    }];
  }

  private async turn(on: boolean) {
    await this.run(on ? 'on' : 'off');
    if (on && this.state === 'login') await dialog.showMessageBox({ message: t('gnome.installed'), detail: t('gnome.installed.detail') });
  }

  private async run(what: 'state' | 'on' | 'off') {
    try {
      this.state = (JSON.parse(await this.helper.run(['gnome', what])) as { state: State }).state;
    } catch (e) {
      if (what !== 'state') await dialog.showMessageBox({ type: 'warning', message: t('gnome.failed'), detail: e instanceof Error ? e.message : String(e) });
    }
    this.onChange();
  }
}
