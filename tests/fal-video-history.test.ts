import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { createServer } from './fixtures/server.ts';
import { falQueue, model } from './fixtures/fal-queue.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';

type FalFixture = Awaited<ReturnType<typeof falQueue>>;

async function previousTake(f: FalFixture) {
  const ref = await f.store.saveAssetBuffer(f.project.id, { kind: 'video', filename: 'previous.mp4', buffer: VALID_MP4_BUFFER });
  const take = { id: 'previous', modelId: model, providerId: 'fal', prompt: 'older prompt',
    createdAt: new Date(0).toISOString(), outputAssets: [ref] };
  const { nodes } = await f.current();
  Object.assign(nodes[0].data, { takeHistory: [take], outputAssets: [ref], status: 'completed' });
  await f.store.updateCanvas(...f.ids, { nodes });
  return take;
}

for (const delivery of ['applied', 'history_only'] as const) {
  test('Fal crash settlement invalidates downstream only once for an applied take: ' + delivery, async t => {
    const f = await falQueue(t);
    const previous = await previousTake(f);
    const { nodes } = await f.current();
    nodes.push({ id: 'edit', type: 'editor', position: { x: 200, y: 0 }, data: {
      label: 'Editor', nodeType: 'editor', status: 'completed', stale: false, outputAssets: previous.outputAssets,
    } });
    await f.store.updateCanvas(...f.ids, { nodes, edges: [{ id: 'edge', source: f.node.id, target: 'edit' }] });
    const downstream = async () => (await f.current()).nodes.find(n => n.id === 'edit')!.data;
    if (delivery === 'applied') {
      // Simulate exit immediately after attaching the take, before downstream propagation.
      Reflect.set(f.executor, 'propagateDownstreamStale', async () => { throw new Error('stop before propagation'); });
      await assert.rejects(f.executor.runNode(...f.args), /stop before propagation/);
    } else {
      f.queue.beforeResult = async () => {
        const current = await f.current();
        current.nodes[0].data.prompt = 'Use the earlier selection';
        await f.store.updateCanvas(...f.ids, { nodes: current.nodes });
      };
      const write = f.store.addProjectCost.bind(f.store);
      t.mock.method(f.store, 'addProjectCost', (...args: Parameters<typeof write>) => {
        if (args[2]?.status === 'saved') throw new Error('stop before settlement');
        return write(...args);
      });
      await assert.rejects(f.executor.runNode(...f.args), /stop before settlement/);
    }
    assert.equal((await f.order()).status, 'succeeded');
    assert.equal((await f.selection()).takeHistory?.length, 2);
    assert.equal((await downstream()).stale, false);
    const result = await f.recover();
    assert.ok('delivery' in result && result.delivery === delivery);
    assert.equal((await downstream()).stale, delivery === 'applied');
    assert.equal((await f.order()).status, 'saved');

    const fresh = await f.store.saveAssetBuffer(f.project.id, { kind: 'video', filename: 'new-edit.mp4', buffer: VALID_MP4_BUFFER });
    const after = await f.current();
    const editor = after.nodes.find(n => n.id === 'edit')!;
    Object.assign(editor.data, { stale: false, staleReason: undefined, staleSince: undefined, outputAssets: [fresh] });
    await f.store.updateCanvas(...f.ids, { nodes: after.nodes });
    assert.equal((await f.recover()).status, 'saved');
    assert.equal((await downstream()).stale, false);
    assert.equal((await downstream()).outputAssets?.[0].id, fresh.id);
    assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results, f.queue.downloads.length], [1, 1, 1, 1]);
  });
}

for (const implicit of [false, true]) {
  test('Fal Undo/Redo keeps later takes across reopen without media batches, implicit=' + implicit, async t => {
    const f = await falQueue(t);
    const previous = await previousTake(f);
    const before = await f.current();
    if (!implicit) before.nodes[0].data.activeTakeIndex = 0;
    // Cover both immediate generation and delivery after a restart.
    if (implicit) {
      f.queue.pollFailure = true;
      await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
      f.queue.pollFailure = false;
      assert.equal((await f.recover()).status, 'saved');
    } else {
      await f.executor.runNode(...f.args);
    }
    const after = await f.current();
    const order = await f.order();
    const ids = [previous.id, order.take.id];
    const outputs = after.nodes[0].data.takeHistory![1].outputAssets!;
    const restore = async (snapshot: typeof before) => {
      const { canvas } = await f.store.mutateCanvas(...f.ids, current => ({
        patch: { nodes: f.executor.mergeClientCanvasNodes(current, snapshot.nodes, true) }, meta: undefined,
      }), { historyRestore: true });
      return canvas.nodes[0].data;
    };
    const undo = await restore(before);
    assert.deepEqual(undo.takeHistory?.map(take => take.id), ids);
    assert.equal(undo.activeTakeIndex, 0);
    assert.equal(undo.outputAssets?.[0].id, previous.outputAssets[0].id);
    const redo = await restore(after);
    assert.deepEqual(redo.takeHistory?.map(take => take.id), ids);
    assert.equal(redo.activeTakeIndex, 1);
    assert.equal(redo.outputAssets?.[0].id, outputs[0].id);
    await f.store.updateCanvas(...f.ids, { nodes: before.nodes }, { historyRestore: true });
    const reopened = f.disk();
    const read = async () => (await reopened.getCanvas(...f.ids)).nodes[0].data;
    assert.deepEqual((await read()).takeHistory?.map(take => take.id), ids);
    const result = await f.open(reopened).recoverVideoOrder(f.project.id, order.id);
    assert.ok('delivery' in result && result.delivery === 'history_only');
    const data = await read();
    assert.equal(data.activeTakeIndex, 0);
    assert.equal(data.outputAssets?.[0].id, previous.outputAssets[0].id);
    assert.equal(data.takeHistory?.[1].outputAssets?.[0].id, outputs[0].id);
    assert.deepEqual([f.queue.posts, f.queue.results, f.queue.downloads.length], [1, 1, 1]);
  });
}

test('canvas HTTP history restore retains the paid Fal take through stale reconciliation', async t => {
  const f = await falQueue(t);
  const previous = await previousTake(f);
  const before = await f.current();
  before.nodes[0].data.activeTakeIndex = 0;
  await f.executor.runNode(...f.args);
  const after = await f.current();
  const order = await f.order();
  const studio = await createServer({
    projectsDir: join(f.root, 'projects'), configPath: join(f.root, 'fixture.json'),
    templatesPath: join(f.root, 'templates.json'), enableWatcher: false, tracking: { spmA: null },
  });
  try {
    const url = `/api/projects/${f.project.id}/canvases/${f.ids[1]}`;
    const restore = async (snapshot: typeof before) => {
      const response = await studio.app.request(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nodes: snapshot.nodes, historyRestore: true, expectedRevision: (await f.current()).revision }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return (await f.current()).nodes[0].data;
    };
    const undone = await restore(before);
    assert.deepEqual(undone.takeHistory?.map(take => take.id), [previous.id, order.take.id]);
    assert.equal(undone.activeTakeIndex, 0);
    assert.equal(undone.outputAssets?.[0].id, previous.outputAssets[0].id);
    const redone = await restore(after);
    assert.equal(redone.activeTakeIndex, 1);
    assert.equal(redone.outputAssets?.[0].id, after.nodes[0].data.takeHistory?.[1].outputAssets?.[0].id);
    assert.deepEqual([f.queue.posts, f.queue.results, f.queue.downloads.length], [1, 1, 1]);
  } finally {
    await studio.close();
  }
});

test('Undo preserves only attached Fal order takes and permits an intentional clear', async t => {
  const f = await falQueue(t);
  const previous = await previousTake(f);
  const before = await f.current();
  await f.executor.runNode(...f.args);
  const order = await f.order();
  const after = await f.current();
  // An unrelated version using the same provider does not belong to this order.
  after.nodes[0].data.takeHistory!.push({ ...previous, id: 'unrelated' });
  await f.store.updateCanvas(...f.ids, { nodes: after.nodes });
  const restored = await f.store.updateCanvas(...f.ids, { nodes: before.nodes }, { historyRestore: true });
  assert.deepEqual(restored.nodes[0].data.takeHistory?.map(take => take.id), [previous.id, order.take.id]);
  const clear = structuredClone(before.nodes);
  Object.assign(clear[0].data, { status: 'idle', takeHistory: [], activeTakeIndex: undefined, outputAssets: [] });
  await f.store.updateCanvas(...f.ids, { nodes: clear }, { historyRestore: true });
  assert.deepEqual((await f.selection()).takeHistory, []);
  assert.equal(f.queue.posts, 1);
});

test('a workflow does not report an unknown Fal charge as zero', async t => {
  const f = await falQueue(t);
  const { job } = await f.executor.runWorkflow(...f.ids, { nodeIds: [f.node.id] });
  assert.equal(job.status, 'completed');
  assert.equal(job.totalCostUsd, undefined);
  assert.equal((await f.selection()).lastCostUsd, undefined);
  assert.equal((await f.order()).fal?.delivery, 'applied');
  assert.equal(f.queue.posts, 1);
});

test('editing during the first Fal submission does not implicitly select a new first take', async t => {
  const f = await falQueue(t);
  f.queue.beforeResult = async () => {
    const { nodes } = await f.current();
    nodes[0].data.prompt = 'Keep this new draft';
    await f.store.updateCanvas(...f.ids, { nodes });
  };
  await assert.rejects(f.executor.runNode(...f.args));
  const data = await f.selection();
  assert.equal(data.prompt, 'Keep this new draft');
  assert.equal(data.outputAssets?.length ?? 0, 0);
  assert.equal(data.takeHistory?.length ?? 0, 0);
  assert.equal((await f.order()).status, 'succeeded');
  assert.equal(f.queue.posts, 1);
});

test('editing a draft with no previous take leaves the Fal order available for review', async t => {
  const f = await falQueue(t);
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
  f.queue.pollFailure = false;
  f.queue.beforeResult = async () => {
    const { nodes } = await f.current();
    nodes[0].data.prompt = 'Edited during retrieval';
    await f.store.updateCanvas(...f.ids, { nodes });
  };
  const result = await f.recover();
  assert.ok('delivery' in result && result.delivery === 'needs_review');
  const data = await f.selection();
  assert.equal(data.prompt, 'Edited during retrieval');
  assert.equal(data.takeHistory?.length ?? 0, 0);
  assert.equal((await f.order()).status, 'succeeded');
  assert.equal(f.queue.posts, 1);
});

test('guarded history-only recovery consumes the lookup key without replacing the current take', async t => {
  const f = await falQueue(t);
  const initial = await f.executor.runNode(...f.args);
  const selected = initial.node.data.takeHistory![0].id;
  f.queue.pollFailure = true;
  await assert.rejects(f.open().runNode(...f.args), /poll interrupted/);
  const { nodes } = await f.current();
  nodes[0].data.prompt = 'Keep this draft';
  await f.store.updateCanvas(...f.ids, { nodes });
  f.queue.pollFailure = false;
  const lookup = { guarded: true, externalMcp: true, idempotencyKey: 'look-up-old-video' };
  await assert.rejects(f.open().runNode(...f.args, lookup), /history only/);
  assert.equal((await f.order()).fal?.delivery, 'history_only');
  await assert.rejects(f.open().runNode(...f.args, lookup), /already completed/);
  const data = await f.selection();
  assert.equal(data.takeHistory?.length, 2);
  assert.equal(data.takeHistory?.at(data.activeTakeIndex ?? -1)?.id, selected);
  assert.equal(f.queue.posts, 2);
});

test('history-only Fal recovery preserves an implicit selection and blocks dependent paid work', async t => {
  const f = await falQueue(t);
  const old = await previousTake(f);
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
  const pending = await f.order();
  const edited = await f.current();
  Object.assign(edited.nodes[0].data, { prompt: 'New draft', durationSec: 9, stale: true, errorMessage: 'Preserve this error' });
  await f.store.updateCanvas(...f.ids, { nodes: edited.nodes });
  const child = await f.store.addNode(...f.ids, { type: 'video', data: {
    model, providerId: 'fal', prompt: 'Dependent clip', mode: 'text-to-video',
  } });
  await f.store.connectNodes(...f.ids, { source: f.node.id, target: child.node.id });
  f.queue.pollFailure = false;
  const before = await f.selection();
  const { job } = await f.open().runWorkflow(...f.ids, { nodeIds: [f.node.id, child.node.id], stopOnError: false });
  assert.equal(job.status, 'error');
  assert.ok(job.nodeFailures?.some(n => n.nodeId === child.node.id && n.reason === 'skipped'));
  const after = await f.selection();
  assert.equal((await f.order()).fal?.delivery, 'history_only');
  assert.deepEqual(after.takeHistory?.map(take => take.id), [old.id, pending.take.id]);
  assert.equal(after.takeHistory?.at(after.activeTakeIndex ?? -1)?.id, old.id);
  assert.equal(after.takeHistory?.[1].prompt, '');
  for (const key of ['outputAssets', 'durationSec', 'prompt', 'stale', 'errorMessage'] as const) {
    assert.deepEqual(after[key], before[key]);
  }
  assert.equal(f.queue.posts, 1);
});

test('an incomplete attached take repairs in place before the Fal order can be saved', async t => {
  const f = await falQueue(t);
  f.queue.outputs = 2;
  const add = f.store.addProjectCost.bind(f.store);
  t.mock.method(f.store, 'addProjectCost', (...args: Parameters<typeof add>) => {
    if (args[2]?.status === 'saved') throw new Error('crash before saved');
    return add(...args);
  });
  await assert.rejects(f.executor.runNode(...f.args), /crash before saved/);
  const canvas = await f.current();
  const take = canvas.nodes[0].data.takeHistory![0];
  const data = canvas.nodes[0].data;
  data.outputAssets = take.outputAssets = take.outputAssets!.slice(0, 1);
  await f.store.updateCanvas(...f.ids, { nodes: canvas.nodes });
  const result = await f.recover();
  assert.equal(result.status, 'saved');
  const repaired = await f.selection();
  assert.equal(repaired.takeHistory?.length, 1);
  assert.equal(repaired.takeHistory?.[0].id, take.id);
  assert.equal(repaired.takeHistory?.[0].outputAssets?.length, 2);
  assert.equal(f.queue.downloads.length, 4);
  assert.equal(f.queue.posts, 1);
});

test('retrying a 401, 403, 429 or 503 does not turn a lookup into submission', async t => {
  const f = await falQueue(t);
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
  f.queue.pollFailure = false;
  for (const status of [401, 403, 429, 503]) {
    f.queue.statusCode = status;
    await assert.rejects(f.recover());
    assert.equal((await f.order()).status, 'pending');
  }
  assert.deepEqual([f.queue.posts, f.queue.results, f.queue.downloads.length], [1, 0, 0]);
});
