import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ffmpegMedia } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { imageLedger, readImageBatches } from '../server/workflows/image-batches.ts';
import type { CanvasNodeData } from '../shared/types.ts';
import { activeVisualTake, outputDuration } from '../web/src/utils/takeSpecs.ts';
import { replacement } from './fixtures/media-replacement.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

for (const kind of ['image', 'video'] as const) for (const implicit of [false, true]) {
  test(kind + (implicit ? ' implicit' : ' explicit') + ' selection survives recovery, Undo, Redo and reopening', async t => {
    const f = await replacement(t, kind, 4, true);
    const [id, cid, nodeId] = f.args;
    const keys = f.keys();
    const disk = new ProjectStore(f.root, {}, { OPENTV_MEDIA_BATCHES: '1' });
    const receipts = async () => kind === 'image'
      ? readImageBatches(imageLedger(f.project.rootDir, cid, nodeId)).flatMap(batch =>
        batch.items.map(item => ({ id: 'take-' + item.key, taskId: item.taskId, status: item.status })))
      : (await disk.getProject(id)).videoOrders!;
    const receiptId = kind === 'image' ? f.takeId : f.orderId;
    const { taskId } = (await receipts()).find(item => item.id === receiptId)!;
    assert.ok(taskId);
    const { nodes } = await f.store.getCanvas(id, cid);
    const history = nodes[0].data.takeHistory!;
    assert.ok(history.length > 1);
    const initial = implicit ? history.length - 1 : 0;
    const other = implicit ? 0 : history.length - 1;
    if (kind === 'video') {
      // Legacy assets can carry a requested duration even when the file was never measured.
      for (const take of history) {
        delete take.outputMetadataSource;
        take.outputAssets![0].durationSec = 9;
      }
      t.mock.method(ffmpegMedia, 'probeMedia', async () => ({ hasVideo: true, durationSec: 9 }));
    }
    nodes[0].data.outputAssets = history[initial].outputAssets;
    if (implicit) delete nodes[0].data.activeTakeIndex;
    else nodes[0].data.activeTakeIndex = initial;
    nodes.push({ id: 'source', type: 'text', position: { x: 0, y: 0 },
      data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'old' } });
    await f.store.updateCanvas(id, cid, { nodes, edges: [{ id: 'link', source: 'source', target: nodeId }] });

    const { useAppStore, canvasSaves } = await loadCanvasStore(t);
    const key = id + ':' + cid;
    const reload = async () => {
      const canvas = await disk.getCanvas(id, cid);
      useAppStore.setState({ canvases: { [key]: canvas } });
      return canvas;
    };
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
    editor.updateNode(nodeId, { activeTakeIndex: other, outputAssets: history[other].outputAssets }, true, true);
    assert.ok(await canvasSaves.flushAll());
    const result = kind === 'image' ? await f.submit(await f.choose('recover'))
      : await f.app.request('/api/projects/' + id + '/video-orders/' + f.orderId + '/recover', { method: 'POST' });
    assert.equal(result.status, 200, await result.text());
    const recovered = (await reload()).nodes[0].data;
    const appended = recovered.takeHistory!.at(-1)!;
    assert.equal(appended.id, f.takeId);
    assert.deepEqual(recovered.takeHistory, [...history, appended]);
    assert.ok(appended.outputAssets?.length);
    if (kind === 'video') {
      assert.equal(outputDuration({ ...recovered, activeTakeIndex: history.length, outputAssets: appended.outputAssets }), 9);
    }

    function checkSelection(data: CanvasNodeData, index: number) {
      assert.equal(activeVisualTake(data)?.id, history[index].id);
      assert.deepEqual(data.outputAssets, history[index].outputAssets);
      if (kind === 'video') assert.equal(outputDuration(data), undefined);
    }
    assert.equal(recovered.activeTakeIndex, other);
    checkSelection(recovered, other);
    for (const index of [initial, other]) {
      if (index === initial) editor.undo();
      else editor.redo();
      checkSelection(editor.getActiveCanvas().nodes[0].data, index);
      assert.ok(await canvasSaves.flushAll());
      checkSelection(editor.getActiveCanvas().nodes[0].data, index);
      const reopened = await reload();
      assert.equal(reopened.nodes[1].data.prompt, 'changed');
      const label = 'Saved after ' + (index === initial ? 'Undo' : 'Redo');
      editor.updateNode(nodeId, { label });
      assert.ok(await canvasSaves.flushAll());
      const saved = (await disk.getCanvas(id, cid)).nodes[0].data;
      assert.equal(saved.label, label);
      for (const data of [reopened.nodes[0].data, saved]) {
        checkSelection(data, index);
        assert.equal(data.activeTakeIndex, index);
        assert.deepEqual(data.takeHistory, recovered.takeHistory);
        assert.partialDeepStrictEqual(data, { stale, staleReason, staleSince });
      }
    }
    const assets = await disk.listAssets(id);
    const outputs = recovered.takeHistory!.flatMap(take => take.outputAssets ?? []);
    for (const asset of appended.outputAssets) {
      assert.equal(outputs.filter(item => item.id === asset.id).length, 1);
      assert.equal(assets.filter(item => item.id === asset.id).length, 1);
    }
    const saved = (await receipts()).filter(item => item.id === receiptId || item.taskId === taskId);
    assert.equal(saved.length, 1);
    assert.partialDeepStrictEqual(saved[0], { id: receiptId, taskId, status: 'saved' });
    assert.deepEqual(f.keys(), keys);
  });
}
