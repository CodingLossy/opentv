import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CanvasDocument, CanvasNodeData } from '../shared/types.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { replacement } from './fixtures/media-replacement.ts';

for (const kind of ['image', 'video'] as const) for (const complete of [true, false]) {
  test(kind + ' old editor cannot write lookup state over a ' + (complete ? 'complete' : 'partial') + ' selection', async t => {
    const f = await replacement(t, kind, 4, complete);
    const { args, before, store, studio, state } = f;
    const [id, cid] = args;
    const url = f.url.split('/nodes/')[0];
    const read = () => store.getCanvas(id, cid);
    const put = (canvas: CanvasDocument, patch: Partial<CanvasNodeData>) => {
      const node = canvas.nodes[0];
      return f.app.request(url, { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedRevision: canvas.revision, nodes: [{ ...node, data: { ...node.data, ...patch } }] }) });
    };
    const keys = f.keys();
    const original = await read();
    const gate = Promise.withResolvers<void>();
    let polling = false;
    state.beforePoll = () => { polling = true; return gate.promise; };
    const recovery = kind === 'image' ? f.submit(await f.choose('recover'))
      : f.app.request('/api/projects/' + id + '/video-orders/' + f.orderId + '/recover', { method: 'POST' });
    try {
      await t.waitFor(() => assert.ok(polling), { timeout: 5000 });
      assert.equal((await put(original, { status: 'running', errorMessage: undefined, prompt: 'changed' })).status, 200);
      assert.equal((await f.selection()).status, before.status);
      assert.equal((await f.selection()).errorMessage, before.errorMessage);
    } finally {
      gate.resolve();
      const result = await recovery;
      assert.equal(result.status, 200, await result.text());
    }
    const old = { status: complete ? 'error' : 'completed', errorMessage: complete ? 'lookup failed' : undefined } as const;
    assert.equal((await put(original, old)).status, 409);
    const latest = await read();
    assert.equal((await put(latest, { ...old, takeHistory: before.takeHistory })).status, 200);
    const saved = await f.selection();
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
  });
}
