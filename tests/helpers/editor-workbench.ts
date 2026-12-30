import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Dialog, Page } from 'puppeteer-core';

const WORKBENCH_SELECTOR = '[data-testid="video-editor-workbench"]';
const CLOSE_EDITOR_SELECTOR = '[data-testid="close-video-editor-btn"]';
const CANVAS_EDITOR_ACTIONS_SELECTOR = '.otv-editor-card-actions button';
const OPEN_EDITOR_SELECTOR = '.otv-editor-card-actions [data-testid="open-video-editor-btn"]';

export interface UnexpectedDialog {
  type: string;
  message: string;
}

export interface DialogTracker {
  readonly dialogs: UnexpectedDialog[];
  onNextDialog(listener: (entry: UnexpectedDialog) => void): () => void;
}

class UnexpectedDialogError extends Error {
  readonly dialog: UnexpectedDialog;

  constructor(dialog: UnexpectedDialog) {
    super(`Unexpected ${dialog.type} dialog blocked navigation${dialog.message ? `: ${dialog.message}` : ''}`);
    this.name = 'UnexpectedDialogError';
    this.dialog = dialog;
  }
}

export function trackUnexpectedDialogs(page: Pick<Page, 'on' | 'isClosed'>): DialogTracker {
  const dialogs: UnexpectedDialog[] = [];
  const listeners = new Set<(entry: UnexpectedDialog) => void>();
  page.on('dialog', (dialog: Dialog) => {
    const entry: UnexpectedDialog = { type: dialog.type(), message: dialog.message() };
    dialogs.push(entry);
    const pending = Array.from(listeners);
    listeners.clear();
    for (const listener of pending) listener(entry);
    // Dismissing avoids leaving a native beforeunload/alert modal open, which
    // otherwise stalls failure screenshots until browser teardown aborts Chrome.
    void dialog.dismiss().catch((error: unknown) => {
      if (!page.isClosed()) console.warn('Unable to dismiss unexpected browser dialog', error);
    });
  });
  return {
    dialogs,
    onNextDialog(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function readWorkbenchDiagnostics(
  page: Pick<Page, 'url' | 'evaluate'>,
  dialogs: readonly UnexpectedDialog[],
): Promise<Record<string, unknown>> {
  const url = page.url();
  try {
    const dom = await page.evaluate(() => {
      const workbench = document.querySelector<HTMLElement>('[data-testid="video-editor-workbench"]');
      const savePill = document.querySelector<HTMLElement>('.otv-ve-save-pill');
      const retryBtn = document.querySelector<HTMLElement>('[data-testid="editor-save-retry"]');
      const recovery = document.querySelector<HTMLElement>('[data-testid="editor-save-recovery"]');
      const openBtn = document.querySelector<HTMLElement>('.otv-editor-card-actions [data-testid="open-video-editor-btn"]');
      const video = document.querySelector<HTMLVideoElement>('.otv-ve-stage-layer video');
      const cue = document.querySelector<HTMLElement>('.otv-ve-subtitle-cue');
      return {
        readyState: document.readyState,
        editorPresent: Boolean(workbench),
        editorVisible: Boolean(workbench?.checkVisibility()),
        savePillSaving: savePill?.getAttribute('data-saving') ?? null,
        saveRetryVisible: Boolean(retryBtn?.checkVisibility()),
        recoveryVisible: Boolean(recovery?.checkVisibility()),
        openBtnVisible: Boolean(openBtn?.checkVisibility()),
        video: video
          ? { readyState: video.readyState, videoWidth: video.videoWidth, paused: video.paused }
          : null,
        subtitleCue: cue
          ? { className: cue.className, text: cue.textContent?.trim() ?? '' }
          : null,
      };
    });
    return { url, ...dom, dialogs: [...dialogs] };
  } catch (error) {
    return { url, dialogs: [...dialogs], inspectError: errorMessage(error) };
  }
}

async function failStep(
  page: Pick<Page, 'url' | 'evaluate'>,
  dialogs: readonly UnexpectedDialog[],
  step: string,
  substep: string,
  cause: unknown,
): Promise<never> {
  const state = await readWorkbenchDiagnostics(page, dialogs);
  assert.fail(`Step "${step}" (${substep}) failed: ${errorMessage(cause)} (state=${JSON.stringify(state)})`);
}

export async function closeVideoEditor(
  page: Pick<Page, 'locator' | 'waitForSelector' | 'url' | 'evaluate'>,
  tracker: DialogTracker,
  step = 'close video editor',
): Promise<void> {
  try {
    await page.locator(CLOSE_EDITOR_SELECTOR).click();
  } catch (error) {
    await failStep(page, tracker.dialogs, step, 'click close video editor button', error);
  }
  // useEditorSave flushes pending canvasSaves writes and keeps the workbench
  // mounted until saves.statusFor(key) === 'synced', so waiting for unmount
  // ensures no unacknowledged PUT remains to trigger beforeunload on reload.
  try {
    await page.waitForSelector(WORKBENCH_SELECTOR, { hidden: true });
  } catch (error) {
    await failStep(page, tracker.dialogs, step, 'wait for video editor workbench to close', error);
  }
}

export async function navigateToCanvas(
  page: Pick<Page, 'goto' | 'waitForSelector' | 'url' | 'evaluate'>,
  canvasUrl: string,
  tracker: DialogTracker,
  step = 'open canvas',
): Promise<void> {
  const dialogsBefore = tracker.dialogs.length;
  let unsubscribeDialog: (() => void) | undefined;
  let deferredGotoError: unknown;
  try {
    const dialogBlocked = new Promise<never>((_, reject) => {
      unsubscribeDialog = tracker.onNextDialog(entry => {
        reject(new UnexpectedDialogError(entry));
      });
    });
    const gotoPromise = page.goto(canvasUrl, { waitUntil: 'domcontentloaded' });
    const trackedGoto = gotoPromise.then(
      response => response,
      (error: unknown) => {
        deferredGotoError = error;
        throw error;
      },
    );
    // Attach a rejection consumer so racing against dialogBlocked never leaks an unhandled rejection.
    void trackedGoto.then(
      () => undefined,
      (error: unknown) => {
        deferredGotoError = error;
      },
    );
    await Promise.race([trackedGoto, dialogBlocked]);
    if (tracker.dialogs.length > dialogsBefore) {
      throw new UnexpectedDialogError(tracker.dialogs[dialogsBefore]);
    }
  } catch (error) {
    const detail = error instanceof UnexpectedDialogError && deferredGotoError
      ? new Error(`${error.message}; navigation ended with ${errorMessage(deferredGotoError)}`)
      : error;
    await failStep(page, tracker.dialogs, step, `navigate to ${canvasUrl}`, detail);
  } finally {
    unsubscribeDialog?.();
  }

  try {
    await page.waitForSelector(CANVAS_EDITOR_ACTIONS_SELECTOR, { visible: true });
  } catch (error) {
    await failStep(page, tracker.dialogs, step, 'wait for canvas editor card actions', error);
  }
}

export async function openVideoEditorFromCanvas(
  page: Pick<Page, 'locator' | 'waitForSelector' | 'waitForFunction' | 'url' | 'evaluate'>,
  tracker: DialogTracker,
  step = 'open video editor',
): Promise<void> {
  try {
    // Initial canvas layout can move the card after it becomes visible.
    // Let the locator wait for a stable bounding box before clicking.
    await page.locator(OPEN_EDITOR_SELECTOR).click();
  } catch (error) {
    await failStep(page, tracker.dialogs, step, 'click open video editor button', error);
  }
  try {
    await page.waitForSelector(WORKBENCH_SELECTOR, { visible: true });
  } catch (error) {
    await failStep(page, tracker.dialogs, step, 'wait for video editor workbench', error);
  }
  try {
    await page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>('.otv-ve-stage-layer video');
      return Boolean(video && video.readyState >= 2 && video.videoWidth > 0);
    });
  } catch (error) {
    await failStep(page, tracker.dialogs, step, 'wait for preview video frame', error);
  }
}

export async function waitForSubtitleStyle(
  page: Pick<Page, 'waitForFunction' | 'url' | 'evaluate'>,
  expectedStyle: string,
  tracker: DialogTracker,
  step: string,
  expectedText?: string,
): Promise<void> {
  try {
    await page.waitForFunction(
      (styleName: string, text?: string) => {
        const cue = document.querySelector<HTMLElement>(`.otv-ve-subtitle-cue.style-${styleName}`);
        if (!cue) return false;
        return text === undefined || cue.textContent?.trim() === text;
      },
      {},
      expectedStyle,
      expectedText,
    );
  } catch (error) {
    const target = expectedText === undefined
      ? `subtitle cue .style-${expectedStyle}`
      : `subtitle cue "${expectedText}" with .style-${expectedStyle}`;
    await failStep(page, tracker.dialogs, step, `wait for ${target}`, error);
  }
}

export async function waitForPersistedSubtitleStyles(
  readStyles: () => Promise<string[]>,
  expected: readonly string[],
  step: string,
  timeoutMs = 8000,
): Promise<void> {
  const expectedJson = JSON.stringify(expected);
  const deadline = Date.now() + timeoutMs;
  let lastObserved: string[] | undefined;
  while (true) {
    lastObserved = await readStyles();
    if (JSON.stringify(lastObserved) === expectedJson) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      assert.fail(
        `Step "${step}" timed out after ${timeoutMs}ms: expected persisted subtitle styles ${expectedJson}, last observed ${JSON.stringify(lastObserved)}`,
      );
    }
    await delay(Math.min(50, remaining));
  }
}
