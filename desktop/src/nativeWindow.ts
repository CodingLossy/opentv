import { BrowserWindow, Menu, nativeTheme, screen, type BrowserWindowConstructorOptions, type DownloadItem, type WebContents } from 'electron';
import path from 'node:path';
import type { UiThemeMode } from '../../shared/ui-preferences.ts';
import type { nativeStrings, NativeLocale } from './i18n.ts';
import type { resolveDesktopStartupTheme } from './preferences.ts';
import { buildWindowOptions, rememberWindow, restoreWindow } from './windowState.ts';

interface WindowSetup {
  srcDir: string;
  profile: string;
  platform: string;
  savedTheme?: UiThemeMode;
  iconPath?: string;
  partition?: string;
  additionalArguments: string[];
  isTrusted: (url: string) => boolean;
  strings: () => (typeof nativeStrings)[NativeLocale];
  resolveTheme: typeof resolveDesktopStartupTheme;
}

export function createNativeWindow({
  srcDir, profile, platform, savedTheme, iconPath, partition, additionalArguments, isTrusted, strings, resolveTheme,
}: WindowSetup) {
  // Reopened windows must sample the current system theme, not the last override.
  if (savedTheme === 'system' || savedTheme === undefined) nativeTheme.themeSource = 'system';
  const theme = resolveTheme(savedTheme, Boolean(nativeTheme.shouldUseDarkColors));
  nativeTheme.themeSource = theme.themeSource;
  const stateFile = path.join(profile, 'window-state.json');
  const { bounds, maximized } = restoreWindow(stateFile, screen);
  const options = buildWindowOptions(path.join(srcDir, 'preload.cjs'), platform, theme.resolved, iconPath, partition);
  const win = createZoomableWindow({ ...options, ...bounds, webPreferences: { ...options.webPreferences, additionalArguments } });
  rememberWindow(stateFile, win);
  if (maximized) win.maximize();
  // Electron defaults the title to the full download URL. Keep its generated
  // path so the export's download attribute and last save directory still apply.
  const { session } = win.webContents;
  const onDownload = (_event: Electron.Event, item: DownloadItem, sender: WebContents) => {
    if (sender === win.webContents && isTrusted(sender.getURL()) && isTrusted(item.getURL())) {
      item.setSaveDialogOptions({ title: strings().saveAs });
    }
  };
  session.on('will-download', onDownload);
  win.once('closed', () => session.off('will-download', onDownload));
  let request = 0;
  win.webContents.on('context-menu', (_event, params) => {
    const current = ++request;
    if (!params.isEditable && !params.selectionText) return;
    const url = win.webContents.getURL();
    if (!isTrusted(url)) return;
    void import('./textMenu.ts').then(({ showTextMenu }) => {
      if (current !== request || win.isDestroyed() || win.webContents.isDestroyed()) return;
      if (win.webContents.getURL() !== url || !isTrusted(url)) return;
      showTextMenu(Menu, win, params, strings());
    }).catch(() => console.warn('Desktop text menu unavailable'));
  });
  return { win, theme: theme.resolved };
}

export function createZoomableWindow(options: BrowserWindowConstructorOptions) {
  const win = new BrowserWindow(options);
  // Electron 45 can reject before the main frame is ready. Navigation can replace it.
  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed()) return;
    void win.webContents.setVisualZoomLevelLimits(1, 3).catch(() => {
      if (!win.isDestroyed()) console.warn('Could not set pinch zoom limits');
    });
  });
  return win;
}
