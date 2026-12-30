import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import {
  closeVideoEditor,
  navigateToCanvas,
  trackUnexpectedDialogs,
  waitForPersistedSubtitleStyles,
  waitForSubtitleStyle,
} from './helpers/editor-workbench.ts';

function createTimeoutError(message: string): Error {
  const error = new Error(message);
  error.name = 'TimeoutError';
  return error;
}

function createFakePage(diagnostics: Record<string, unknown> = {}) {
  const emitter = new EventEmitter();
  return {
    emitter,
    on: emitter.on.bind(emitter),
    isClosed: () => false,
    url: () => 'http://127.0.0.1:4123/projects/p1/canvas/c1',
    evaluate: async () => diagnostics,
  };
}

describe('editor workbench browser test helpers', () => {
  it('fails immediately and dismisses unexpected beforeunload dialogs during canvas navigation', async () => {
    const fake = createFakePage({
      readyState: 'complete',
      editorPresent: true,
      editorVisible: true,
      savePillSaving: 'true',
      saveRetryVisible: false,
      recoveryVisible: false,
      openBtnVisible: false,
      video: null,
      subtitleCue: null,
    });
    const tracker = trackUnexpectedDialogs(fake as never);
    let dismissed = false;
    let rejectGoto!: (error: Error) => void;

    const page = {
      ...fake,
      goto: () => new Promise<null>((_, reject) => {
        rejectGoto = reject;
        queueMicrotask(() => {
          fake.emitter.emit('dialog', {
            type: () => 'beforeunload',
            message: () => '',
            dismiss: async () => {
              dismissed = true;
              rejectGoto(new Error('net::ERR_ABORTED'));
            },
          });
        });
      }),
      waitForSelector: async () => null,
    };

    await assert.rejects(
      () => navigateToCanvas(page as never, 'http://127.0.0.1:4123/projects/p1/canvas/c1', tracker, 'reopen after batch subtitle style'),
      (error: unknown) => {
        assert.ok(error instanceof assert.AssertionError);
        assert.match(error.message, /Step "reopen after batch subtitle style"/);
        assert.match(error.message, /Unexpected beforeunload dialog blocked navigation/);
        assert.match(error.message, /"savePillSaving":"true"/);
        assert.match(error.message, /"type":"beforeunload"/);
        return true;
      },
    );
    assert.equal(dismissed, true);
  });

  it('reports step and DOM state when navigation genuinely times out', async () => {
    const fake = createFakePage({
      readyState: 'loading',
      editorPresent: false,
      editorVisible: false,
      savePillSaving: null,
      saveRetryVisible: false,
      recoveryVisible: false,
      openBtnVisible: false,
      video: null,
      subtitleCue: null,
    });
    const tracker = trackUnexpectedDialogs(fake as never);
    const page = {
      ...fake,
      goto: async () => {
        throw createTimeoutError('Navigation timeout of 8000 ms exceeded');
      },
      waitForSelector: async () => null,
    };

    await assert.rejects(
      () => navigateToCanvas(page as never, 'http://127.0.0.1:4123/projects/p1/canvas/c1', tracker, 'reopen after individual subtitle style'),
      (error: unknown) => {
        assert.ok(error instanceof assert.AssertionError);
        assert.match(error.message, /Step "reopen after individual subtitle style"/);
        assert.match(error.message, /Navigation timeout of 8000 ms exceeded/);
        assert.match(error.message, /"readyState":"loading"/);
        return true;
      },
    );
  });

  it('reports save status when closing the video editor times out waiting for unmount', async () => {
    const fake = createFakePage({
      readyState: 'complete',
      editorPresent: true,
      editorVisible: true,
      savePillSaving: 'true',
      saveRetryVisible: false,
      recoveryVisible: false,
      openBtnVisible: false,
      video: null,
      subtitleCue: null,
    });
    const tracker = trackUnexpectedDialogs(fake as never);
    let clicked = false;
    const page = {
      ...fake,
      locator: () => ({
        click: async () => {
          clicked = true;
        },
      }),
      waitForSelector: async () => {
        throw createTimeoutError('Waiting failed: 8000ms exceeded');
      },
    };

    await assert.rejects(
      () => closeVideoEditor(page as never, tracker, 'close after batch subtitle style'),
      (error: unknown) => {
        assert.ok(error instanceof assert.AssertionError);
        assert.match(error.message, /Step "close after batch subtitle style" \(wait for video editor workbench to close\)/);
        assert.match(error.message, /"savePillSaving":"true"/);
        return true;
      },
    );
    assert.equal(clicked, true);
  });

  it('reports expected and last observed styles when persisted subtitle styles time out', async () => {
    let calls = 0;
    await assert.rejects(
      () => waitForPersistedSubtitleStyles(
        async () => {
          calls++;
          return ['vivid', 'classic'];
        },
        ['vivid', 'vivid'],
        'persist batch subtitle styles',
        60,
      ),
      (error: unknown) => {
        assert.ok(error instanceof assert.AssertionError);
        assert.match(error.message, /Step "persist batch subtitle styles" timed out after 60ms/);
        assert.match(error.message, /expected persisted subtitle styles \["vivid","vivid"\]/);
        assert.match(error.message, /last observed \["vivid","classic"\]/);
        return true;
      },
    );
    assert.ok(calls >= 1);
  });

  it('reports live cue state when a restored subtitle style is missing', async () => {
    const fake = createFakePage({
      readyState: 'complete',
      editorPresent: true,
      editorVisible: true,
      savePillSaving: 'false',
      saveRetryVisible: false,
      recoveryVisible: false,
      openBtnVisible: false,
      video: { readyState: 4, videoWidth: 320, paused: true },
      subtitleCue: { className: 'otv-ve-subtitle-cue style-classic', text: 'Second caption' },
    });
    const tracker = trackUnexpectedDialogs(fake as never);
    const page = {
      ...fake,
      waitForFunction: async () => {
        throw createTimeoutError('Waiting failed: 8000ms exceeded');
      },
    };

    await assert.rejects(
      () => waitForSubtitleStyle(page as never, 'vivid', tracker, 'restore batch vivid style on cue 2', 'Second caption'),
      (error: unknown) => {
        assert.ok(error instanceof assert.AssertionError);
        assert.match(error.message, /Step "restore batch vivid style on cue 2"/);
        assert.match(error.message, /subtitle cue "Second caption" with \.style-vivid/);
        assert.match(error.message, /style-classic/);
        return true;
      },
    );
  });
});
