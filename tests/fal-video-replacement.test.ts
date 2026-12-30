import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Hono } from 'hono';
import type { VideoOrder } from '../shared/types.ts';
import { MediaNodeBusyError } from '../server/providers/errors.ts';
import { registerFalRelease } from '../server/workflows/node-run-request.ts';
import { videoOrderApi } from '../web/src/api/video-orders.ts';
import { falQueue } from './fixtures/fal-queue.ts';

async function switched(t: TestContext, batches: boolean, ark = true) {
  const f = await falQueue(t, batches);
  const original: VideoOrder = {
    id: 'job-old', jobId: 'job-old', taskId: 'old-task', accountHash: 'old-channel',
    nodeId: f.node.id, canvasId: f.ids[1], status: 'pending',
    ...(ark ? { compatible: { protocol: 'ark-video' as const, providerId: 'ark' } } : { workspaceId: 'studio' }),
    take: { id: 'take-job-old', modelId: ark ? 'ark:previous' : 'opendesign:previous',
      providerId: ark ? 'ark' : 'opendesign-account', prompt: 'prior', createdAt: new Date(0).toISOString() },
  };
  await f.store.addProjectCost(f.project.id, 0, original);
  const confirm = { confirmedVideoOrderId: original.id, expectedRevision: (await f.current()).revision };
  return { ...f, original, confirm };
}

for (const batches of [false, true]) {
  test('Ark to Fal commits the replacement with its reservation, batches=' + batches, async t => {
    const f = await switched(t, batches);
    const { confirmedVideoOrderId, expectedRevision } = f.confirm;
    assert.ok(expectedRevision);
    await assert.rejects(f.open().runNode(...f.args, { confirmedVideoOrderId, expectedRevision: 'stale' }));
    await assert.rejects(f.open().runNode(...f.args, { confirmedVideoOrderId: 'wrong', expectedRevision }));
    await assert.rejects(f.open().runNode(...f.args, { ...f.confirm, guarded: true }));
    assert.deepEqual(await f.order(), f.original);
    assert.equal(f.queue.posts, 0);

    const change = f.store.changeVideoOrders.bind(f.store);
    let reservations = 0;
    t.mock.method(f.store, 'changeVideoOrders', async (...args: Parameters<typeof change>) => {
      const project = await change(...args);
      const [old, next] = project.videoOrders!;
      assert.equal(old.supersededBy, next.id);
      assert.equal(next.fal?.replaces, old.id);
      if (!next.taskId) {
        assert.equal(f.queue.posts, 0);
        reservations++;
      }
      return project;
    });
    const result = await f.executor.runNode(...f.args, f.confirm);
    assert.equal(reservations, 1);
    const [old, saved] = (await f.read()).videoOrders!;
    assert.deepEqual(old, { ...f.original, supersededBy: result.job.id });
    assert.equal(saved.status, 'saved');
    assert.equal(saved.taskId, 'req-1');
    assert.equal(result.node.data.takeHistory?.length, 1);
    await assert.rejects(f.open().runNode(...f.args, { ...f.confirm, expectedRevision: (await f.current()).revision }));
    assert.equal(f.queue.posts, 1);
  });

  test('Ark to Fal rollback restores the old task before transport, batches=' + batches, async t => {
    const f = await switched(t, batches);
    const controller = new AbortController();
    const change = f.store.changeVideoOrders.bind(f.store);
    t.mock.method(f.store, 'changeVideoOrders', async (...args: Parameters<typeof change>) => {
      const project = await change(...args);
      if (project.videoOrders?.at(-1)?.fal) controller.abort();
      return project;
    });
    await assert.rejects(f.executor.runNode(...f.args, { ...f.confirm, signal: controller.signal }));
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual((await f.read()).videoOrders, [f.original]);
    await assert.rejects(f.open().runNode(...f.args, f.confirm));
    assert.equal(f.queue.posts, 0);
    const latest = (await f.current()).revision;
    await f.open().runNode(...f.args, { ...f.confirm, expectedRevision: latest });
    assert.equal(f.queue.posts, 1);
  });

  test('a lost Fal response never rolls back to Ark or replays the confirmation, batches=' + batches, async t => {
    const f = await switched(t, batches);
    f.queue.loseResponse = true;
    await assert.rejects(f.executor.runNode(...f.args, f.confirm), /lost response/);
    const [old, next] = (await f.read()).videoOrders!;
    assert.equal(old.supersededBy, next.id);
    assert.equal(next.fal?.needsReview, 'submit_unknown');
    await assert.rejects(f.open().runNode(...f.args, { ...f.confirm, expectedRevision: (await f.current()).revision }));
    assert.equal(f.queue.posts, 1);
  });
}

test('a confirmed OpenDesign order can be replaced by a single Fal request', async t => {
  const f = await switched(t, false, false);
  await f.executor.runNode(...f.args, f.confirm);
  const [old, saved] = (await f.read()).videoOrders!;
  assert.equal(old.supersededBy, saved.id);
  assert.equal(old.workspaceId, 'studio');
  assert.equal(saved.status, 'saved');
  assert.equal(f.queue.posts, 1);
});

test('a changed predecessor with the same local ID cannot be replaced', async t => {
  const f = await switched(t, false);
  const change = f.store.changeVideoOrders.bind(f.store);
  t.mock.method(f.store, 'changeVideoOrders', async (...args: Parameters<typeof change>) => {
    await change(f.project.id, project => { project.videoOrders![0].taskId = 'different-task'; });
    return change(...args);
  });
  await assert.rejects(f.executor.runNode(...f.args, f.confirm), /order changed/);
  assert.equal((await f.order()).taskId, 'different-task');
  assert.equal((await f.order()).supersededBy, undefined);
  assert.equal(f.queue.posts, 0);
});

test('the replacement hint compares the saved draft without exposing private order fields', async t => {
  const f = await falQueue(t);
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
  const order = await f.order();
  const version = order.fal!.confirmationVersion;
  const app = new Hono();
  registerFalRelease(app, f.store, (_c, id) => id === f.project.id);
  const client = videoOrderApi(async <T>(url: string, init?: RequestInit) => {
    assert.equal(init?.method ?? 'GET', 'GET');
    const response = await app.request(url, init);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const result = await response.json() as T;
    assert.deepEqual(Object.keys(result as object), ['eligible']);
    return result;
  });
  const hint = (revision: string, v = version) => client.falReplacement(f.project.id, order.id, v, revision);
  const current = await f.current();
  assert.deepEqual(await hint(current.revision!), { eligible: false });
  await assert.rejects(f.open().runNode(...f.args, await f.confirm()), MediaNodeBusyError);
  current.nodes[0].data.prompt = 'edited prompt';
  const edited = await f.store.updateCanvas(...f.ids, { nodes: current.nodes });
  assert.deepEqual(await hint(edited.revision!), { eligible: true });
  assert.deepEqual(await hint(current.revision!), { eligible: false });
  assert.deepEqual(await hint(edited.revision!, version + 1), { eligible: false });
  current.nodes[0].data.batchCount = 2;
  const batch = await f.store.updateCanvas(...f.ids, { nodes: current.nodes });
  assert.deepEqual(await hint(batch.revision!), { eligible: false });
  assert.deepEqual(await f.order(), order);
  assert.deepEqual([f.queue.posts, f.queue.polls], [1, 1]);
});
