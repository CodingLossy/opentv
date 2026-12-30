import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { reserveFalOrder, rollbackFalOrder, settleFalOrder } from '../server/projects/fal-order.ts';
import { falBase, falRoute } from '../server/providers/fal-video.ts';
import { extractFalOutputs } from '../server/providers/fal.ts';
import { nodeRunRequest, registerFalRelease } from '../server/workflows/node-run-request.ts';
import { trustedProject } from '../server/workflows/fal-orders.ts';
import { videoOrderApi } from '../web/src/api/video-orders.ts';
import type { VideoOrder } from '../shared/types.ts';
import { falQueue, model } from './fixtures/fal-queue.ts';

function draft(projectId: string, id: string, replaces?: string): VideoOrder {
  return {
    id, jobId: id, canvasId: 'canvas-1', nodeId: 'shot', taskId: '', status: 'pending',
    compatible: { protocol: 'fal-video', providerId: 'fal' }, accountHash: 'opaque',
    fal: { version: 1, projectId, replaces, confirmationVersion: 0, needsReview: 'submit_unknown' },
    take: { id: 'take-' + id, modelId: model, prompt: '', providerId: 'fal', createdAt: new Date(0).toISOString() },
  };
}

test('Fal upgrades a reservation in place, never reassigns an ID or downgrades success', async t => {
  const { project } = await falQueue(t);
  const first = draft(project.id, 'job-one');
  reserveFalOrder(project, first);
  const current = () => project.videoOrders![0];
  const received = { ...first, taskId: 'queue-1' };
  settleFalOrder(project, received);
  assert.throws(() => settleFalOrder(project, received), /order changed/);
  for (const changes of [{ taskId: '' }, { taskId: 'queue-2' }, { nodeId: 'other' },
    { accountHash: 'other' }, { canvasId: 'other' }, { fal: { ...current().fal!, projectId: 'other' } }]) {
    assert.throws(() => settleFalOrder(project, { ...current(), ...changes }), /order changed/);
  }
  settleFalOrder(project, { ...current(), status: 'succeeded' });
  for (const status of ['pending', 'failed'] as const) {
    settleFalOrder(project, { ...current(), status });
    assert.equal(current().status, 'succeeded');
  }
  assert.equal(project.videoOrders?.length, 1);
  const second = { ...draft(project.id, 'job-two'), nodeId: 'different-node' };
  reserveFalOrder(project, second);
  assert.throws(() => settleFalOrder(project, { ...second, taskId: 'queue-1' }), /order changed/);
  assert.equal(project.videoOrders![1].taskId, '');
});

test('replacement consumes the original confirmation even on pre-dispatch rollback', async t => {
  const { store, project, read } = await falQueue(t);
  const first = draft(project.id, 'job-one');
  await store.changeVideoOrders(project.id, p => reserveFalOrder(p, first));
  const replacement = draft(project.id, 'job-two', first.id);
  const replace = (version: number) => store.changeVideoOrders(project.id, p =>
    reserveFalOrder(p, replacement, first.id, version));
  await assert.rejects(store.changeVideoOrders(project.id, p => {
    reserveFalOrder(p, replacement, first.id, 0);
    throw new Error('before atomic write');
  }));
  assert.equal((await read()).videoOrders![0].supersededBy, undefined);
  await replace(0);
  const orders = (await read()).videoOrders!;
  assert.equal(orders.length, 2);
  assert.equal(orders[0].supersededBy, orders[1].id);
  await assert.rejects(replace(0));
  await store.changeVideoOrders(project.id, p => rollbackFalOrder(p, replacement));
  const [restored] = (await read()).videoOrders!;
  assert.equal(restored.supersededBy, undefined);
  assert.equal(restored.fal?.confirmationVersion, 1);
  await assert.rejects(replace(0));
  await replace(1);
  assert.equal((await read()).videoOrders?.length, 2);
});

test('only the original queue, app and ID can supply durable Fal routes', () => {
  const base = falBase();
  assert.equal(base, falBase('  '));
  assert.equal(base, falBase('https://queue.fal.run/'));
  assert.notEqual(base, falBase(base + '/tenant'));
  assert.throws(() => falBase('https://user:secret@example.invalid'));
  const result = base + '/studio/clip/requests/task-1';
  const status = new URL(result + '/status');
  assert.deepEqual(falRoute(base, model, 'task-1', status, new URL(result)), {
    resultPath: '/studio/clip/requests/task-1', statusPath: '/studio/clip/requests/task-1/status',
  });
  for (const value of [result + '?token=secret', result + '#fragment', result.replace('studio', 'other'),
    result.replace('task-1', 'task-2'), result.replace('queue.fal.run', 'outside.invalid')]) {
    assert.equal(falRoute(base, model, 'task-1', status, new URL(value)), undefined);
  }
  assert.equal(falRoute(base, model, '../task-1', status, new URL(result)), undefined);
  assert.throws(() => extractFalOutputs({ videos: ['one', {}] }, 'video', true));
  assert.throws(() => extractFalOutputs({ outputs: Array(9).fill('video') }, 'video', true));
});

test('Fal release checks the projected version and revision without dispatching', async t => {
  const f = await falQueue(t);
  f.queue.loseResponse = true;
  await assert.rejects(f.executor.runNode(...f.args), /lost response/);
  const { confirmedVideoOrderId, confirmedVideoOrderVersion, expectedRevision } = await f.confirm();
  assert.ok(expectedRevision);
  const app = new Hono();
  registerFalRelease(app, f.store, () => true);
  app.post('/run', async c => c.json(await nodeRunRequest(c, false)));
  const post = (data: object) => app.request('/run', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const response = await post({ confirmedVideoOrderId, confirmedVideoOrderVersion, expectedRevision });
  const parsed = await response.json() as { confirmedVideoOrderVersion: number; overrides: object };
  assert.equal(parsed.confirmedVideoOrderVersion, 0);
  assert.deepEqual(parsed.overrides, {});
  const client = videoOrderApi(async <T>(url: string, init?: RequestInit) => {
    const response = await app.request(url, init);
    assert.equal(response.status, 200);
    return await response.json() as T;
  });
  const result = await client.releaseFalOrder(f.project.id, confirmedVideoOrderId, confirmedVideoOrderVersion, expectedRevision);
  assert.ok(result.released);
  assert.ok((await f.order()).supersededBy);
  assert.equal(f.queue.posts, 1);
  assert.equal(await trustedProject(f.store, { ...f.project, linkedExternal: true }), false);
});

test('explicit payment confirmation is required for a missing completed result', async t => {
  const f = await falQueue(t);
  f.queue.resultCode = 410;
  await assert.rejects(f.executor.runNode(...f.args));
  const order = await f.order();
  assert.equal(order.fal?.needsReview, 'result_missing');
  await assert.rejects(f.open().runNode(...f.args));
  assert.equal(f.queue.posts, 1);
  f.queue.resultCode = 200;
  await f.open().runNode(...f.args, await f.confirm());
  const [old, current] = (await f.read()).videoOrders!;
  assert.equal(old.supersededBy, current.id);
  assert.equal(old.status, 'succeeded');
  assert.equal(f.queue.posts, 2);
  const recovered = await f.recover();
  assert.equal(recovered.status, 'saved');
  const prior = await f.open().recoverVideoOrder(f.project.id, old.id);
  assert.ok('delivery' in prior && prior.delivery === 'history_only');
  assert.equal((await f.selection()).activeTakeIndex, 0);
  assert.equal(f.queue.posts, 2);
});
