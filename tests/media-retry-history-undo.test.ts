import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { imageLedger, readImageBatches } from '../server/workflows/image-batches.ts';
import { replacement } from './fixtures/media-replacement.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

for (const kind of ['image', 'video'] as const) for (const implicit of [false, true]) {
  test(kind + (implicit ? ' implicit' : ' explicit') + ' selection survives recovery, Undo, Redo and reopening', async t => {
    const f = await replacement(t, kind, 4, true);
    const [id, cid, nodeId] = f.args;
    const keys = f.keys();
    const disk = new ProjectStore(f.root, {}, { OPENTV_MEDIA_BATCHES: '1' });
    const receipt = async () => kind === 'image'
      ? readImageBatches(imageLedger(f.project.rootDir, cid, nodeId))[0].items[3]
      : (await disk.getProject(id)).videoOrders!.find(order => order.id === f.orderId)!;
    const { taskId } = await receipt();
    assert.ok(taskId);
    const { nodes } = await f.store.getCanvas(id, cid);
    const history = nodes[0].data.takeHistory!;
    assert.ok(history.length > 1);
    if (implicit) delete nodes[0].data.activeTakeIndex;
    nodes.push({ id: 'source', type: 'text', position: { x: 0, y: 0 },
      data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'old' } });
    await f.store.updateCanvas(id, cid, { nodes, edges: [{ id: 'link', source: 'source', target: nodeId }] });

    const { useAppStore, canvasSaves } = await loadCanvasStore(t);
    const key = id + ':' + cid;
    const reload = async () => useAppStore.setState({ canvases: { [key]: await f.store.getCanvas(id, cid) } });
    useAppStore.setState({ activeProjectId: id, activeCanvasId: cid, pushToast: () => {} });
    await reload();
    const send = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) =>
      typeof input === 'string' && input.startsWith('/api/') ? f.app.request(input, init) : send(input, init));
    const editor = useAppStore.getState();
    editor.updateNode('source', { prompt: 'changed' }, true, true);
    assert.ok(await canvasSaves.flushAll());
    const { stale, staleReason, staleSince } = await f.selection();
    assert.ok(stale && staleReason && staleSince);
    editor.updateNode(nodeId, { activeTakeIndex: 0, outputAssets: history[0].outputAssets }, true, true);
    assert.ok(await canvasSaves.flushAll());
    const result = kind === 'image' ? await f.submit(await f.choose('recover'))
      : await f.app.request('/api/projects/' + id + '/video-orders/' + f.orderId + '/recover', { method: 'POST' });
    assert.equal(result.status, 200, await result.text());
    await reload();
    const recovered = await f.selection();
    assert.equal(recovered.activeTakeIndex, 0);
    assert.equal(recovered.takeHistory?.at(-1)?.id, f.takeId);
    assert.deepEqual(recovered.takeHistory?.map(take => take.id), [...history.map(take => take.id), f.takeId]);
    editor.undo();
    assert.ok(await canvasSaves.flushAll());

    const reopened = await disk.getCanvas(id, cid);
    const saved = reopened.nodes[0].data;
    assert.equal(reopened.nodes[1].data.prompt, 'changed');
    assert.partialDeepStrictEqual(saved, { stale, staleReason, staleSince });
    assert.deepEqual(saved.outputAssets, f.before.outputAssets);
    assert.deepEqual(saved.takeHistory, recovered.takeHistory);
    assert.equal(saved.activeTakeIndex, history.length - 1);
    editor.redo();
    assert.ok(await canvasSaves.flushAll());
    const redone = (await disk.getCanvas(id, cid)).nodes[0].data;
    assert.equal(redone.activeTakeIndex, 0);
    assert.deepEqual(redone.outputAssets, history[0].outputAssets);
    assert.deepEqual(redone.takeHistory, recovered.takeHistory);
    assert.partialDeepStrictEqual(redone, { stale, staleReason, staleSince });
    assert.partialDeepStrictEqual(await receipt(), { taskId, status: 'saved' });
    assert.deepEqual(f.keys(), keys);
  });
}
