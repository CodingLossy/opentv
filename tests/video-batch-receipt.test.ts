import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { setup } from './fixtures/media-retry.ts';

for (const newer of [false, true]) {
  test('recovery preserves a ' + (newer ? 'newer delivery' : 'partially unresolved batch') + ' receipt', async t => {
    const f = await setup(t, 'video', 1);
    const { args, project, store, state } = f;
    const [id, canvasId, nodeId] = args;
    state.pollFailure = { status: 401, body: {} };
    await assert.rejects(f.studio.executor.runNode(...args));
    state.pollFailure = undefined;
    const snapshot = await store.getProject(id);
    const [order] = snapshot.videoOrders!;
    const pending = newer ? 'job-newer' : order.jobId!;
    if (newer) order.supersededBy = pending;
    else order.batch!.total = 2;
    snapshot.videoOrders!.push({
      ...order, id: pending + '-other', jobId: pending, taskId: 'other', supersededBy: undefined,
      status: newer ? 'saved' : 'pending', take: { ...order.take, id: 'take-other' },
      batch: newer ? { ...order.batch!, id: 'other', key: 'other-b0-r0', awaitingDelivery: true }
        : { ...order.batch!, index: 1, key: order.batch!.id + '-b1-r0' },
    });
    await writeFile(path.join(project.rootDir, 'project.json'), JSON.stringify(snapshot));
    const receipt = new ExecutionReceipt(project.rootDir, canvasId, nodeId);
    await receipt.claim(pending);
    assert.equal((await f.reopen().recoverVideoOrder(id, order.id)).status, 'saved');
    assert.equal(await receipt.pendingJob(), pending);
  });
}

for (const count of [1, 2, 4]) {
  test('guarded delivery completes the keyed receipt for ' + count + ' video takes', async t => {
    const { args, project, studio, store } = await setup(t, 'video', count);
    const receipt = new ExecutionReceipt(project.rootDir, args[1], args[2], 'ordinary');
    const { node } = await studio.executor.runNode(...args, { guarded: true, idempotencyKey: 'ordinary' });
    assert.equal(node.data.status, 'completed');
    assert.equal(node.data.outputAssets?.length, count);
    const orders = (await store.getProject(args[0])).videoOrders!;
    assert.equal(orders.length, count);
    assert.ok(orders.every(order => order.status === 'saved' && !order.batch?.awaitingDelivery));
    assert.equal(await receipt.pendingJob(), undefined);
    await assert.rejects(receipt.check(), /already completed/);
  });
}

test('recovering the last of three replacement videos closes the original receipt after restart', async t => {
  const f = await setup(t, 'video', 3);
  const { args, project, store, state } = f;
  const [id, canvasId, nodeId] = args;
  state.onVideoAccepted = () => { if (f.keys().length === 3) state.pollFailure = { status: 401, body: {} }; };
  await assert.rejects(f.studio.executor.runNode(...args));
  state.pollFailure = state.onVideoAccepted = undefined;
  const snapshot = await store.getProject(id);
  const [first, second, last] = snapshot.videoOrders!;
  assert.equal(last.batch?.index, 2);
  assert.ok(last.taskId);
  assert.equal(last.batch?.replaces, undefined);
  // Restore the interrupted replacement layout. Only the first item links to the original.
  const receipt = new ExecutionReceipt(project.rootDir, canvasId, nodeId, 'original');
  const original = 'job-original';
  first.batch!.replaces = original;
  snapshot.videoOrders!.unshift({
    ...first, id: original, jobId: original, supersededBy: first.jobId, completionDigest: receipt.completionDigest,
    status: 'pending', taskId: '', take: { ...first.take, id: 'take-original', outputAssets: undefined },
    batch: { ...first.batch!, id: 'original', key: 'original-b0-r0', replaces: undefined },
  });
  await writeFile(path.join(project.rootDir, 'project.json'), JSON.stringify(snapshot));
  await receipt.claim(original);
  assert.equal((await f.reopen().recoverVideoOrder(id, last.id)).status, 'saved');
  assert.equal(await receipt.pendingJob(), undefined);
  await assert.rejects(receipt.check(), /already completed/);
  const disk = new ProjectStore(path.dirname(project.rootDir), {}, { OPENTV_MEDIA_BATCHES: '1' });
  const data = (await disk.getCanvas(id, canvasId)).nodes[0].data;
  assert.deepEqual(data.takeHistory?.map(take => take.id), [first.take.id, second.take.id, last.take.id]);
  const saved = (await disk.getProject(id)).videoOrders!.slice(1);
  assert.ok(saved.every(order => order.status === 'saved' && order.take.outputAssets?.length === 1));
  assert.deepEqual(data.outputAssets?.map(asset => asset.id), saved.map(order => order.take.outputAssets![0].id));
  assert.equal(f.keys().length, 3);
  await f.reopen().runNode(...args, { guarded: true, idempotencyKey: 'fresh' });
  assert.equal(f.keys().length, 6);
});
