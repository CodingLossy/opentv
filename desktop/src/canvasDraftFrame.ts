import type { BrowserWindow, IpcMainInvokeEvent, WebFrameMain } from 'electron';
import type { DraftRequest, DraftResponse } from '../../shared/canvas-drafts.ts';
import { isUiUrl } from './window-security.ts';

export type DraftEntries = Map<string, { remove(): void; verified(): boolean }>;

interface Editor {
  url: string;
  frame: WebFrameMain;
  removals: DraftEntries;
}
export const editors = new WeakMap<BrowserWindow, Editor>();

// Grant only draft access to the document that actually committed while the
// sidecar was live. Never trust a fresh navigation to a vacated loopback port.
export function watchDraftFrame(win: BrowserWindow, current: () => string | undefined) {
  const web = win.webContents;
  const reset = () => { editors.delete(win); };
  web.on('did-navigate', (_, url) => {
    reset();
    if (isUiUrl(url, current())) editors.set(win, { url, frame: web.mainFrame, removals: new Map() });
  });
  web.on('render-process-gone', reset);
  web.on('destroyed', reset);
}

type Run = (request: DraftRequest, removals: Editor['removals']) => DraftResponse;

export function draftHandler(window: () => BrowserWindow | null, load: () => Promise<Run>) {
  let ready: Promise<Run> | undefined;
  return async ({ sender, senderFrame }: IpcMainInvokeEvent, request: DraftRequest) => {
    const win = window();
    const editor = win && editors.get(win);
    if (!win || !editor || win.isDestroyed() || sender !== win.webContents || !senderFrame ||
        senderFrame !== editor.frame || senderFrame !== sender.mainFrame || !isUiUrl(senderFrame.url, editor.url)) {
      throw new Error('Untrusted canvas draft caller');
    }
    // All cold requests share the same promise and keep their original
    // order. Reject a failed import so the renderer can warn and retry.
    const run = await (ready ??= load().catch(error => {
      ready = undefined;
      throw error;
    }));
    if (editors.get(win) !== editor || win !== window() || win.isDestroyed()) throw new Error('Canvas editor changed');
    return run(request, editor.removals);
  };
}
