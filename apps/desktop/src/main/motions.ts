/** Movements of the person, for the roles of the app and new ones. They lie beside the settings, one a file. */
import { type BrowserWindow, dialog, type MenuItemConstructorOptions, shell } from 'electron';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { t } from '../i18n/index.ts';
import { isKnown, newOnes, ROLES } from '../motion-roles.ts';
import { type Clip, MOTION_KINDS, type MotionFile, type MotionKind, type MotionsMade } from '../settings.ts';
import { debugLog } from './debug-log';
import { keepMotion, motionPaths, ownMotions, putAside } from './motion-files.ts';

const roles = ROLES.filter((role) => role !== null);
const nameOf = (clip: string) => {
  const role = roles.find((one) => one.clip === clip);
  return role ? t(role.key) : clip;
};

export interface MotionsDeps {
  folder: string;
  window(): BrowserWindow;
  onChange(): void;
}

export class Motions {
  private deps: MotionsDeps;
  /** The files the window reads now */
  private files: string[] = [];

  constructor(deps: MotionsDeps) {
    this.deps = deps;
  }

  own(): Record<string, Clip> {
    return ownMotions(this.deps.folder, (file) => debugLog.log('system', 'motion_not_read', { level: 'warn', msg: file }));
  }

  /** The window reads the files one after another and gives the movements to keep() */
  async add(paths: string[], clip?: string) {
    if (!paths.length) return;
    this.files = motionPaths(paths);
    if (!this.files.length) {
      await dialog.showMessageBox({ type: 'warning', message: t('motion.wrong'), detail: t('motion.wrong.detail') });
      return;
    }
    const files: MotionFile[] = (clip ? this.files.slice(0, 1) : this.files)
      .map((path, id) => ({ id, name: basename(path), kind: extname(path).slice(1).toLowerCase() as MotionKind, clip }));
    this.deps.window().webContents.send('motion-files', files);
  }

  /** Only the files the person has chosen */
  file(id: number): Promise<Buffer | null> {
    const path = this.files[id];
    return path ? readFile(path).catch(() => null) : Promise.resolve(null);
  }

  /** The window has made the movements of the files. What came of it, to be shown to the person */
  keep({ made, failed }: MotionsMade): string {
    for (const { name, motion } of made) keepMotion(this.deps.folder, basename(name), motion);
    if (made.length) this.changed();
    const names = (list: string[]) => list.slice(0, 8).join(', ') + (list.length > 8 ? '…' : '');
    const all = made.map(({ name }) => name);
    const [known, fresh] = [all.filter(isKnown).map(nameOf), all.filter((name) => !isKnown(name))];
    return [
      known.length && t('motion.added.roles', { names: names(known) }),
      fresh.length && t('motion.added.new', { names: names(fresh) }),
      failed.length && t('motion.added.failed', { names: names(failed) }),
    ].filter(Boolean).join('. ');
  }

  menu(): MenuItemConstructorOptions[] {
    const own = this.own();
    const show = (clip: string, face?: string) => ({ label: t('motion.show'), click: () => this.deps.window().webContents.send('gesture', clip, face) });
    const away = (clip: string) => () => { putAside(this.deps.folder, clip); this.changed(); };
    const fresh = newOnes(own);
    return [
      { label: t('motion.add'), click: () => void this.choose(true) },
      { label: t('motion.folder'), click: () => { mkdirSync(this.deps.folder, { recursive: true, mode: 0o700 }); void shell.openPath(this.deps.folder); } },
      { type: 'separator' },
      ...fresh.map((name): MenuItemConstructorOptions => ({
        label: t('motion.own', { name }),
        submenu: [
          show(name, 'warm'),
          {
            label: t('motion.use'),
            submenu: roles.map(({ clip, key }) => ({ label: t(key), click: () => this.deps.window().webContents.send('use-motion', name, clip) })),
          },
          { label: t('motion.away'), click: away(name) },
        ],
      })),
      ...(fresh.length ? [{ type: 'separator' as const }] : []),
      ...ROLES.map((role): MenuItemConstructorOptions => {
        if (!role) return { type: 'separator' };
        const { clip, key, face } = role;
        const mine = clip in own;
        return {
          label: mine ? t('motion.own', { name: t(key) }) : t(key),
          submenu: [
            show(clip, face),
            { label: t('motion.take'), click: () => void this.choose(false, clip) },
            { label: t('motion.back'), enabled: mine, click: away(clip) },
          ],
        };
      }),
    ];
  }

  private changed() {
    this.deps.window().webContents.send('motions');
    this.deps.onChange();
  }

  private async choose(many: boolean, clip?: string) {
    const { filePaths } = await dialog.showOpenDialog({
      title: t('motion.choose'),
      filters: [{ name: MOTION_KINDS.map((kind) => `.${kind}`).join(', '), extensions: [...MOTION_KINDS] }],
      properties: many ? ['openFile', 'openDirectory', 'multiSelections'] : ['openFile'],
    });
    await this.add(filePaths, clip);
  }
}
