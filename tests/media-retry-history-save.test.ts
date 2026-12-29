import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CanvasDocument, CanvasNodeData } from '../shared/types.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { replacement } from './fixtures/media-replacement.ts';
import { setup } from './fixtures/media-retry.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

for (const kind of ['image', 'video'] as const) for (const complete of [true, false]) {
  test(kind + ' old editor cannot write lookup state over a ' + (complete ? 'complete' : 'partial') + ' selection', async t => {
    const f = await replacement(t, kind, 4, complete);
    const { args, before, store, studio, state } = f;
    const [id, cid, nodeId] = args;
    const url = f.url.split('/nodes/')[0];
    const read = () => store.getCanvas(id, cid);
    const put = (canvas: CanvasDocument, patch: Partial<CanvasNodeData>) => {
      const node = canvas.nodes[0];
      return f.app.request(url, { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedRevision: canvas.revision, nodes: [{ ...node, data: { ...node.data, ...patch } }] }) });
    };
    const keys = f.keys();
    const warning = { stale: true, staleReason: 'upstream changed', staleSince: '2026-01-01T00:00:00.000Z' };
    const cleared = { stale: false, staleReason: undefined, staleSince: undefined };
    assert.equal((await put(await read(), warning)).status, 200);
    const original = await read();
    assert.partialDeepStrictEqual(original.nodes[0].data, warning);
    const lookup = structuredClone(original.nodes);
    Object.assign(lookup[0].data, cleared, { status: 'running', prompt: 'unrelated edit' });
    assert.partialDeepStrictEqual(f.reopen().mergeClientCanvasNodes(original, lookup)[0].data, warning);
    // A legacy save can match the selected prompt without undoing the upstream change.
    const reverted = structuredClone(original.nodes);
    Object.assign(reverted[0].data, cleared, { status: 'error', errorMessage: 'lookup failed',
      prompt: before.takeHistory!.at(before.activeTakeIndex ?? -1)!.prompt });
    const changed = structuredClone(original);
    changed.nodes[0].data.prompt = 'changed';
    assert.partialDeepStrictEqual(f.reopen().mergeClientCanvasNodes(changed, reverted)[0].data, warning);
    assert.equal(f.reopen().mergeClientCanvasNodes(changed, reverted, true)[0].data.stale, false);

    const { useAppStore, canvasSaves } = await loadCanvasStore(t);
    useAppStore.setState({
      activeProjectId: id, activeCanvasId: cid, canvases: { [id + ':' + cid]: original },
      projects: [await store.getProject(id)], accountStatus: await studio.providers.getAccountStatus(),
      refreshProjectAssets: async () => {}, refreshProjects: async () => {}, pushToast: () => {},
    });
    const editor = useAppStore.getState();
    const send = globalThis.fetch;
    const saves: CanvasDocument[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
      if (input === url && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        assert.ok(!('historyRestore' in body));
        saves.push(body);
      }
      return typeof input === 'string' && input.startsWith('/api/') ? f.app.request(input, init) : send(input, init);
    });
    const gate = Promise.withResolvers<void>();
    let polling = false;
    state.beforePoll = () => { polling = true; return gate.promise; };
    const recovery = kind === 'image' ? editor.runNode(nodeId, undefined, undefined, await f.choose('recover'))
      : editor.recoverVideoOrder(f.orderId);
    try {
      await t.waitFor(() => assert.ok(polling), { timeout: 5000 });
      // Explicit recovery leaves the warning intact. An older optimistic run can
      // also be captured by the next edit while the order is being checked.
      await editor.saveActiveCanvas(true);
      assert.partialDeepStrictEqual(saves.at(-1)!.nodes[0].data, warning);
      const status = kind === 'video' ? 'queued' : 'running';
      editor.updateNode(nodeId, { ...cleared, status, errorMessage: undefined, errorCode: undefined }, false);
      editor.updateNode(nodeId, { prompt: 'changed' });
      assert.ok(await canvasSaves.flushAll());
      assert.partialDeepStrictEqual(saves.at(-1)!.nodes[0].data, { status, stale: false });
      assert.partialDeepStrictEqual(await f.selection(), { ...warning, status: before.status });
      assert.equal((await f.selection()).errorMessage, before.errorMessage);
    } finally {
      gate.resolve();
      await recovery;
    }
    const old = { ...cleared, status: complete ? 'error' : 'completed', errorMessage: complete ? 'lookup failed' : undefined } as const;
    assert.equal((await put(original, old)).status, 409);
    const latest = await read();
    assert.partialDeepStrictEqual(latest.nodes[0].data, warning);
    // A late save may have the same settled status but lack the appended take.
    assert.equal((await put(latest, { ...cleared, takeHistory: before.takeHistory })).status, 200);
    const saved = await f.selection();
    assert.partialDeepStrictEqual(saved, warning);
    assert.equal(saved.status, before.status);
    assert.equal(saved.errorMessage, before.errorMessage);
    assert.equal(saved.prompt, 'changed');
    assert.deepEqual(saved.outputAssets, before.outputAssets);
    assert.equal(saved.takeHistory?.at(-1)?.id, f.takeId);
    assert.deepEqual(f.keys(), keys);
    const incoming = structuredClone(latest.nodes);
    Object.assign(incoming[0].data, old);
    assert.equal(f.reopen().mergeClientCanvasNodes(latest, incoming)[0].data.status, before.status);
    const off = new WorkflowExecutor(new ProjectStore(f.root, {}, {}), createWorkflowProviderAdapter(studio.providers));
    assert.equal(off.mergeClientCanvasNodes(latest, incoming)[0].data.status, old.status);
    // A different selection is an actual undo, not a status-only write.
    const first = before.takeHistory![0];
    Object.assign(incoming[0].data, { activeTakeIndex: 0, outputAssets: first.outputAssets });
    assert.equal(f.reopen().mergeClientCanvasNodes(latest, incoming)[0].data.status, old.status);

    if (complete) {
      const run = await f.submit();
      assert.equal(run.status, 200, await run.text());
      assert.equal(f.keys().length, keys.length + 4);
      const regenerated = await f.selection();
      assert.equal(regenerated.stale, false);
      assert.equal(regenerated.staleReason, undefined);
      assert.equal(regenerated.staleSince, undefined);
    }
  });
}

for (const kind of ['image', 'video'] as const) {
  for (const [scenario, connected, localPrompt, edit, client] of [
    ['old editor prompt', false, 'original', 'prompt', 'legacy'],
    ['old editor seed', false, 'original', 'seed', 'legacy'],
    ['interrupted prompt', false, 'original', 'prompt', 'draft'],
    ['prompt', false, 'original', 'prompt'],
    ['seed', false, 'original', 'seed'],
    ['connected prompt', true, 'original', 'prompt'],
    ['upstream text', true, 'original', 'text'],
    ['empty prompt', true, '', 'prompt'],
    ['missing prompt', true, undefined, 'prompt'],
    ['upstream text with empty prompt', true, '', 'text'],
    ['upstream text with missing prompt', true, undefined, 'text'],
  ] as const) test(kind + ' ' + scenario + ' undo restores a current take across saves and Run Stale Nodes', async t => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(projectId, canvasId);
    if (connected) {
      const { nodes } = await read();
      if (localPrompt === undefined) delete nodes[0].data.prompt;
      else nodes[0].data.prompt = localPrompt;
      nodes.push({ id: 'text', type: 'text', position: { x: 0, y: 0 },
        data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'upstream' } });
      await f.store.updateCanvas(projectId, canvasId, { nodes, edges: [{ id: 'link', source: 'text', target: nodeId }] });
    }
    const generated = await f.submit();
    assert.equal(generated.status, 200, await generated.text());
    const original = await read();
    assert.equal(f.keys().length, 1);
    assert.equal(original.nodes[0].data.takeHistory?.length, 1);

    if (connected) assert.match(original.nodes[0].data.takeHistory![0].prompt!, /upstream/);
    const { useAppStore, canvasSaves, api, server } = await loadCanvasStore(t);
    const legacy = client === 'legacy';
    if (legacy) {
      // Main sends the same canvas PUT, but its saveCanvas takes only three arguments.
      const save = api.saveCanvas;
      api.saveCanvas = (id: string, canvas: CanvasDocument, clientSaveId: string) => save(id, canvas, clientSaveId);
    }
    const headers = { 'content-type': 'application/json' };
    const send = globalThis.fetch;
    const saves: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
      if (input !== url) return send(input, init);
      const result = await f.app.request(url, init);
      assert.equal(result.status, 200);
      saves.push(JSON.parse(String(init?.body)).historyRestore);
      return result;
    });
    const key = projectId + ':' + canvasId;
    useAppStore.setState({
      activeProjectId: projectId, activeCanvasId: canvasId, canvases: { [key]: original },
      pushToast: () => {},
      runWorkflow: async (scope: { nodeIds: string[] }) => {
        const result = await f.app.request(url + '/run?wait=1', { method: 'POST', headers, body: JSON.stringify(scope) });
        assert.equal(result.status, 200, await result.text());
      },
    });
    const state = useAppStore.getState();
    const target = edit === 'text' ? 1 : 0;
    const patch = edit === 'seed' ? { seed: 42 } : { prompt: 'changed' };
    state.updateNode(original.nodes[target].id, patch, true, true);
    assert.ok(await canvasSaves.flushAll());
    const edited = await read();
    assert.partialDeepStrictEqual(edited.nodes[target].data, patch);
    assert.equal(edited.nodes[0].data.stale, true);
    if (client === 'draft') {
      // Reopen after Undo updated the local graph but before its PUT.
      const { encodeDraft, decodeDraft } = await server.ssrLoadModule('/src/store/canvasDrafts.ts');
      const draftKey = ['local', f.project.rootDir, projectId, canvasId, 'writer'];
      useAppStore.setState({ saveCanvas: async () => {} });
      state.undo();
      const { historyPast, historyFuture } = useAppStore.getState();
      const payload = encodeDraft(state.getActiveCanvas(), historyPast[key], historyFuture[key], edited);
      useAppStore.setState({
        saveCanvas: state.saveCanvas, accountStatus: { signedIn: false }, projects: [f.project], canvases: { [key]: edited },
      });
      assert.ok(state.restoreCanvasDraft(draftKey, decodeDraft(draftKey, payload), edited));
    } else state.undo();
    assert.ok(await canvasSaves.flushAll());
    const restored = await read();
    useAppStore.setState({ canvases: { [key]: restored } });
    await state.runStaleNodes();
    const { prompt, stale, staleReason, staleSince, takeHistory } = restored.nodes[0].data;
    assert.equal(prompt, localPrompt);
    assert.equal(restored.nodes[0].data.seed, original.nodes[0].data.seed);
    if (connected) assert.equal(restored.nodes[1].data.prompt, 'upstream');
    assert.deepEqual(takeHistory, original.nodes[0].data.takeHistory);
    assert.deepEqual({ stale, staleReason, staleSince, requests: f.keys().length, takes: (await read()).nodes[0].data.takeHistory?.length },
      { stale: false, staleReason: undefined, staleSince: undefined, requests: 1, takes: 1 });

    state.redo();
    assert.ok(await canvasSaves.flushAll());
    const redone = await read();
    assert.partialDeepStrictEqual(redone.nodes[target].data, patch);
    assert.partialDeepStrictEqual(redone.nodes[0].data, { stale: true,
      staleReason: edited.nodes[0].data.staleReason, staleSince: edited.nodes[0].data.staleSince });
    assert.equal(f.keys().length, 1);
    assert.equal(redone.nodes[0].data.takeHistory?.length, 1);
    assert.ok(!('historyRestore' in restored) && !('historyRestore' in redone));
    await state.saveActiveCanvas(true);
    assert.deepEqual(saves, [undefined, client ? undefined : true, legacy ? undefined : true, undefined]);
  });
}

test('history intent survives coalescing and a conflict retry, then stops at its own acknowledgement', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const node = { id: 'shot', type: 'image', position: { x: 0, y: 0 }, data: { prompt: 'original' } };
  const canvas = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [node], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas } });
  const state = useAppStore.getState();
  api.saveCanvas = async (_: string, doc: CanvasDocument) => ({ ...doc, revision: 'edited' });
  state.updateNode('shot', { prompt: 'edit' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  const remote = { ...state.getActiveCanvas(), name: 'Remote', revision: 'two' };
  api.getCanvas = async () => remote;
  const saves: (boolean | undefined)[] = [];
  api.saveCanvas = async (_: string, doc: CanvasDocument, _client: string, historyRestore?: boolean) => {
    saves.push(historyRestore);
    if (doc.revision === 'edited') throw new ApiError('conflict', 409);
    if (doc.revision === 'two') state.updateNode('shot', { label: 'after dispatch' });
    return { ...doc, revision: 'three' };
  };
  state.undo();
  state.updateNode('shot', { label: 'coalesced' });
  assert.ok(await canvasSaves.flushAll());
  assert.deepEqual(saves, [true, true, undefined]);
  assert.equal(state.getActiveCanvas().name, 'Remote');
  assert.partialDeepStrictEqual(state.getActiveCanvas().nodes[0].data, { prompt: 'original', label: 'after dispatch' });
});

for (const slot of [1, 4]) for (const complete of [true, false]) {
  test('Jobs preserves an implicit ' + (complete ? 'complete' : 'partial') + ' video selection at slot ' + slot, async t => {
    const f = await replacement(t, 'video', slot, complete);
    const [id, cid] = f.args;
    const { nodes } = await f.store.getCanvas(id, cid);
    delete nodes[0].data.activeTakeIndex;
    await f.store.updateCanvas(id, cid, { nodes });
    const keys = f.keys();
    const order = async () => (await f.store.getProject(id)).videoOrders!.find(item => item.id === f.orderId)!;
    const { taskId } = await order();
    const result = await f.app.request('/api/projects/' + id + '/video-orders/' + f.orderId + '/recover', { method: 'POST' });
    assert.equal(result.status, 200, await result.text());
    const latest = await f.store.getCanvas(id, cid);
    // Undo sends the pre-recovery snapshot with the current revision.
    const save = await f.app.request(f.url.split('/nodes/')[0], { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: latest.revision, nodes }) });
    assert.equal(save.status, 200, await save.text());
    const saved = await f.selection();
    assert.equal(saved.takeHistory?.at(-1)?.id, f.takeId);
    const index = f.before.takeHistory!.length;
    for (const data of [latest.nodes[0].data, saved]) {
      assert.equal(data.activeTakeIndex, index - 1);
      assert.deepEqual(data.outputAssets, f.before.outputAssets);
      assert.equal(data.status, f.before.status);
    }
    const { node } = await f.reopen().selectNodeTake(...f.args, index);
    assert.deepEqual(node.data.outputAssets, saved.takeHistory![index].outputAssets);
    const receipt = await order();
    assert.equal(receipt.taskId, taskId);
    assert.equal(receipt.status, 'saved');
    assert.deepEqual(f.keys(), keys);
  });
}
