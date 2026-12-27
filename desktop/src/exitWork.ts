import { BRAND } from '../../shared/brand.ts';
import type { BrowserWindow, dialog, MessageBoxOptions } from 'electron';
import type { nativeStrings, NativeLocale } from './i18n.ts';
import type { DesktopSidecarManager } from './sidecar.ts';

export type ExitMode = 'automatic' | 'quit' | 'restart' | 'relaunch';

export async function protectExit(
  sidecar: Pick<DesktopSidecarManager, 'quiesce'>, mode: ExitMode, win: BrowserWindow | null,
  dialogs: typeof dialog, t: typeof nativeStrings[NativeLocale], mandatory?: boolean,
) {
  const check = await sidecar.quiesce(false);
  async function approve(resume: typeof check.resume) {
    try {
      if ((mode === 'quit' || mode === 'relaunch') && win && !win.isDestroyed()) win.hide();
      return resume;
    } catch (error) {
      await resume();
      throw error;
    }
  }
  if (check.state === 'idle') return approve(check.resume);
  if (mode === 'automatic') return false;
  if (mode === 'restart') {
    if (!mandatory) dialogs.showErrorBox(BRAND.displayName, t.waitForTasks);
    return false;
  }
  const options: MessageBoxOptions = {
    title: BRAND.displayName, type: 'warning',
    message: check.state === 'busy' ? t.stopTasks : t.unknownTasks,
    buttons: mode === 'relaunch' ? [t.stopButtons[0], t.stopRestart] : t.stopButtons,
    defaultId: 0, cancelId: 0,
  };
  const result = await (win && !win.isDestroyed() ? dialogs.showMessageBox(win, options) : dialogs.showMessageBox(options));
  if (result.response !== 1) return false;
  return approve((await sidecar.quiesce(true)).resume);
}
