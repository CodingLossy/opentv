import { BRAND } from '../../shared/brand.ts';
import { nativeStrings, type NativeLocale } from './i18n.ts';
import type { BrowserWindow, dialog } from 'electron';
import type { startDiagnostics } from './observability.ts';

export type Incident = { type: 'Renderer' | 'Sidecar'; reason: string };
type Diagnostics = Pick<ReturnType<typeof startDiagnostics>, 'incidentId' | 'exportArchive' | 'openLogs'>;
// Electron also reports modal crashes on app. Keep the original workspace
// failure available to the native fallback even after the modal is destroyed.
const recoveryContents = new WeakSet<BrowserWindow['webContents']>();
export function isRecoveryPage(contents: BrowserWindow['webContents']) {
  return recoveryContents.has(contents);
}

const logsUrl = 'https://recovery.invalid/logs';
const retryUrl = 'https://recovery.invalid/retry';
const exportUrl = 'https://recovery.invalid/export';

// A sandboxed child with no preload keeps unsaved canvas edits intact, even when
// the service is offline. No action needs an IPC endpoint or a live server.
export function showRecoveryPage(
  createWindow: typeof import('./nativeWindow.ts').createZoomableWindow,
  dialogs: typeof dialog, parent: BrowserWindow,
  diagnostics: Diagnostics, incident: Incident, locale: NativeLocale,
  retry: () => Promise<void>, onDismiss: () => void,
) {
  const service = incident.type === 'Sidecar';
  const t = nativeStrings[locale];
  const title = service ? t.serviceUnavailable : t.workspaceUnavailable;
  const detail = incident.reason === 'oom' || incident.reason === 'memory-eviction' ? t.lowMemory : t.recoveryPaused;
  const button = service ? t.restartService : t.reloadWorkspace;
  const exportLabel = t.exportDiagnostics;
  const logsLabel = t.openLogs;
  const page = createWindow({
    parent, modal: true, width: 560, height: 360, title: BRAND.displayName, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  recoveryContents.add(page.webContents);
  let busy = false;
  async function act(url: string) {
    if (busy || parent.isDestroyed() || page.isDestroyed()) return;
    busy = true;
    try {
      if (url === retryUrl) {
        await retry();
      } else if (url === exportUrl) {
        await diagnostics.exportArchive(undefined, page);
      } else if (url === logsUrl) {
        await diagnostics.openLogs();
      }
    } catch {
      if (!parent.isDestroyed() && !page.isDestroyed()) {
        dialogs.showErrorBox(BRAND.displayName, t.actionFailed);
      }
    } finally {
      busy = false;
    }
  }
  // A renderer-initiated window.close() can skip the native 'close' event.
  page.once('closed', onDismiss);
  page.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.webContents.on('will-redirect', event => event.preventDefault());
  page.webContents.on('will-attach-webview', event => event.preventDefault());
  page.webContents.on('will-navigate', event => {
    event.preventDefault();
    void act(event.url);
  });
  // Never start another automatic reload loop if even the offline page fails.
  const fallback = async () => {
    if (parent.isDestroyed() || page.isDestroyed()) return;
    // The native dialog takes over dismissal until the user chooses an action.
    page.off('closed', onDismiss);
    page.destroy();
    const result = await dialogs.showMessageBox(parent, {
      type: 'info', message: title, detail: detail + '\n' + diagnostics.incidentId,
      buttons: [t.cancel, button, exportLabel, logsLabel], defaultId: 1, cancelId: 0,
    }).catch(() => ({ response: 0 }));
    if (parent.isDestroyed()) return;
    if (result.response === 1) await retry();
    else {
      if (result.response === 2) await diagnostics.exportArchive(undefined, parent);
      if (result.response === 3) await diagnostics.openLogs();
      onDismiss();
    }
  };
  page.webContents.on('render-process-gone', () => void fallback());
  const reason = incident.reason.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const html = `<!doctype html><html lang="${locale}"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <title>${BRAND.displayName}</title><style>
    body{color-scheme:light dark;font:15px/1.5 system-ui;margin:32px;color:CanvasText;background:Canvas}
    h1{font-size:23px}code{display:block;font-size:12px;opacity:.75;margin:20px 0 30px}
    a{display:inline-block;padding:8px 10px;margin:0 6px 6px 0;font-size:14px;text-decoration:none;border-radius:8px;color:inherit;border:1px solid GrayText}
    a:first-of-type{background:CanvasText;color:Canvas;border-color:CanvasText}
    </style><h1>${title}</h1><p>${detail}</p><code>${reason} · ${diagnostics.incidentId}</code>
    <a href="${retryUrl}">${button}</a><a href="${exportUrl}">${exportLabel}</a><a href="${logsUrl}">${logsLabel}</a></html>`;
  if (!parent.isVisible()) parent.show();
  void page.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    .then(() => { if (!page.isDestroyed()) page.show(); }, fallback);
  return page;
}
