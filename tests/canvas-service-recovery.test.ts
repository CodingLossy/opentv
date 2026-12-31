import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { test, type TestContext } from 'node:test';
import type { CanvasDocument } from '../shared/types.ts';
import type { createCanvasSaves } from '../web/src/store/canvasSaves.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

async function stalledCanvas(t: TestContext, attempts = 4) {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const base: CanvasDocument = {
    projectId: 'p', id: 'a', name: 'Scene', revision: 'one', createdAt: '', updatedAt: '', edges: [],
    nodes: [{
      id: 'n', type: 'text', position: { x: 0, y: 0 },
      data: { label: 'Text', nodeType: 'text', status: 'idle', prompt: 'original' },
    }],
  };
  useAppStore.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base },
    loadSessions: async () => {}, refreshCanvasMediaHealth: async () => {},
  });
  const state = useAppStore.getState();
  api.saveCanvas = async () => { throw new TypeError('offline'); };
  state.updateNode('n', { prompt: 'edited' });
  for (let i = 0; i < attempts; i++) await canvasSaves.flush('p:a');
  assert.equal(canvasSaves.statusFor('p:a'), 'error');
  return { state, api, canvasSaves, ApiError, base, useAppStore };
}

test('service recovery saves the stalled prompt once and reopening reads it from disk', async t => {
  const { state, api, canvasSaves } = await stalledCanvas(t);
  let disk: CanvasDocument | undefined;
  api.updateProject = async () => {};
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    disk = { ...structuredClone(doc), revision: 'two' };
    return structuredClone(disk);
  };
  await canvasSaves.resumeAfterRecovery();
  assert.equal(disk?.nodes[0].data.prompt, 'edited');
  let reads = 0;
  api.getCanvas = async () => { reads++; return structuredClone(disk); };
  assert.equal(canvasSaves.status(), 'synced');
  assert.ok((await state.openCanvas('p', 'a')).ok);
  assert.equal(reads, 1);
  assert.equal(state.getActiveCanvas().revision, 'two');
  assert.equal(state.getActiveCanvas().nodes[0].data.prompt, 'edited');
});

test('a newer prompt supersedes the stalled save before recovery', async t => {
  const { state, api, canvasSaves } = await stalledCanvas(t);
  const prompts: unknown[] = [];
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    prompts.push(doc.nodes[0].data.prompt);
    return doc;
  };
  state.updateNode('n', { prompt: 'latest' });
  await canvasSaves.resumeAfterRecovery();
  assert.deepEqual(prompts, []);
  t.mock.timers.tick(250);
  assert.deepEqual(prompts, ['latest']);
});

for (const discard of [true, false]) {
  test('recovery during in-app navigation waits for ' + (discard ? 'Discard' : 'Cancel'), async t => {
    const { state, api, canvasSaves, base, useAppStore } = await stalledCanvas(t);
    const opened = Promise.withResolvers<void>();
    const choice = Promise.withResolvers<boolean>();
    useAppStore.setState({ requestConfirmation: () => { opened.resolve(); return choice.promise; } });
    const leaving = state.confirmCanvasLeave();
    await opened.promise;

    let disk: CanvasDocument = base;
    api.updateProject = async () => {};
    api.getCanvas = async () => structuredClone(disk);
    api.saveCanvas = t.mock.fn(async (_: string, doc: CanvasDocument) => {
      disk = { ...structuredClone(doc), revision: 'two' };
      return structuredClone(disk);
    });
    await canvasSaves.resumeAfterRecovery();
    const writesDuringPrompt = api.saveCanvas.mock.callCount();
    choice.resolve(discard);
    assert.equal(await leaving, discard);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(canvasSaves.status(), 'synced');
    assert.ok((await state.openCanvas('p', 'a')).ok);
    assert.equal(state.getActiveCanvas().nodes[0].data.prompt, discard ? 'original' : 'edited');
    assert.equal(writesDuringPrompt, 0);
    assert.equal(api.saveCanvas.mock.callCount(), discard ? 0 : 1);
  });
}

test('cancelling navigation cannot release a native discard with a missing signal', async t => {
  const { api, canvasSaves } = await stalledCanvas(t);
  const save = t.mock.fn(async (_: string, doc: CanvasDocument) => doc);
  const leaving = await canvasSaves.canLeave(async () => {
    assert.equal(await canvasSaves.flushForNativeLeave(), false);
    api.saveCanvas = save;
    await canvasSaves.resumeAfterRecovery();
    return false;
  });
  assert.equal(leaving, false);
  await canvasSaves.resumeAfterRecovery();
  assert.equal(save.mock.callCount(), 0);
});

for (const native of [false, true]) {
  test('recovery respects ' + (native ? 'native' : 'navigation') + ' discard', async t => {
    const { api, canvasSaves } = await stalledCanvas(t);
    if (native) {
      assert.equal(await canvasSaves.flushForNativeLeave(), false);
      await canvasSaves.nativePageHide();
    } else assert.ok(await canvasSaves.canLeave(() => true));
    const save = t.mock.fn(async (_: string, doc: CanvasDocument) => doc);
    api.saveCanvas = save;
    await canvasSaves.resumeAfterRecovery();
    t.mock.timers.tick(60_000);
    assert.equal(save.mock.callCount(), 0);
  });
}

test('recovery keeps revision checks and reports a repeated conflict', async t => {
  const { api, canvasSaves, ApiError, base } = await stalledCanvas(t);
  const revisions: unknown[] = [];
  api.getCanvas = async () => ({ ...base, revision: 'two', name: 'Remote' });
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    revisions.push(doc.revision);
    throw new ApiError('conflict', 409);
  };
  await canvasSaves.resumeAfterRecovery();
  assert.deepEqual(revisions, ['one', 'two']);
  assert.equal(canvasSaves.statusFor('p:a'), 'error');
  assert.ok(await canvasSaves.canLeave(() => true));
});

test('failed recovery leaves manual Retry available without restarting backoff', async t => {
  const { api, canvasSaves } = await stalledCanvas(t);
  const save = t.mock.fn(api.saveCanvas);
  api.saveCanvas = save;
  await canvasSaves.resumeAfterRecovery();
  await canvasSaves.resumeAfterRecovery();
  t.mock.timers.tick(60_000);
  assert.equal(save.mock.callCount(), 1);
  assert.equal(canvasSaves.statusFor('p:a'), 'error');
  api.saveCanvas = async (_: string, doc: CanvasDocument) => doc;
  assert.ok(await canvasSaves.flushAll());
});

// Run the renderer entry point with only the UI and startup dependencies stubbed.
function rendererEvents(canvasSaves: ReturnType<typeof createCanvasSaves>) {
  const window = new EventTarget();
  const noop = () => {};
  const entry = readFileSync(new URL('../web/src/main.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(entry, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  runInNewContext(outputText, {
    window, document: { getElementById: noop }, exports: {},
    require: () => ({
      jsx: noop, jsxs: noop, createRoot: () => ({ render: noop }),
      installVitePreloadErrorHandler: noop, installGlobalClientDiagnostics: noop,
      initializeStore: noop, localPreferences: noop, useServiceOffline: { setState: noop },
      useAppStore: { getState: () => ({ canvasSaves, refreshMcpConfig: noop, pushToast: noop }) },
    }),
  });
  return window;
}

for (const inFlight of [false, true]) {
  test('renderer recovery retries once ' + (inFlight ? 'during the final PUT' : 'after exhaustion'), async t => {
    const { api, canvasSaves } = await stalledCanvas(t, inFlight ? 3 : 4);
    const window = rendererEvents(canvasSaves);
    const last = Promise.withResolvers<void>();
    if (inFlight) {
      api.saveCanvas = () => last.promise;
      t.mock.timers.tick(4000);
      assert.equal(canvasSaves.statusFor('p:a'), 'syncing');
    }
    const save = t.mock.fn(async (_: string, doc: CanvasDocument) => doc);
    api.saveCanvas = save;
    window.dispatchEvent(new Event('opentv:service-recovered'));
    if (inFlight) last.reject(new Error('offline'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(save.mock.callCount(), 1);
    assert.equal(canvasSaves.status(), 'synced');
  });
}
