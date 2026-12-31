import assert from 'node:assert/strict';
import { unlink, writeFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { MediaNodeBusyError, VideoPendingError } from '../server/providers/errors.ts';
import { falQueue } from './fixtures/fal-queue.ts';

type Fixture = Awaited<ReturnType<typeof falQueue>>;

async function shots(t: TestContext) {
  const f = await falQueue(t);
  for (let i = 2; i <= 5; i++) {
    await f.store.addNode(...f.ids, { type: 'video', data: { ...f.node.data, prompt: 'shot ' + i } });
  }
  return f;
}

function together(f: Fixture, count: number) {
  const ready = Promise.withResolvers<void>();
  f.queue.beforeResult = async () => {
    if (--count === 0) ready.resolve();
    await ready.promise;
  };
}

// Interleave a real client save after download but before acquiring the project lock.
function beforeAttachment(t: TestContext, f: Fixture, edit: () => Promise<void>) {
  const mutate = f.store.mutateCanvas.bind(f.store);
  const prior = f.queue.downloads.length;
  let edited = false;
  t.mock.method(f.store, 'mutateCanvas', async (...args: Parameters<typeof mutate>) => {
    if (!edited && f.queue.downloads.length > prior) {
      edited = true;
      await edit();
    }
    return mutate(...args);
  });
}

async function checkShots(f: Fixture) {
  const orders = (await f.read()).videoOrders!;
  assert.equal(f.queue.posts, 5);
  assert.equal(orders.length, 5);
  assert.equal(f.queue.downloads.length, 5);
  assert.equal(new Set(f.queue.downloads).size, 5);
  assert.deepEqual(orders.map(o => o.taskId).sort(), ['req-1', 'req-2', 'req-3', 'req-4', 'req-5']);
  for (const node of (await f.current()).nodes) {
    const order = orders.find(o => o.nodeId === node.id)!;
    assert.equal(order.status, 'saved');
    assert.equal(order.fal?.delivery, 'applied');
    assert.equal(node.data.status, 'completed');
    assert.deepEqual(node.data.takeHistory?.map(take => take.id), [order.take.id]);
    assert.equal(node.data.outputAssets?.[0].id, node.data.takeHistory![0].outputAssets![0].id);
  }
}

test('five independent Fal shots attach once across sibling completions and an unrelated edit', async t => {
  const f = await shots(t);
  together(f, 3);
  beforeAttachment(t, f, async () => {
    await f.store.updateCanvas(...f.ids, { name: 'Other edit' });
  });
  const { job } = await f.executor.runWorkflow(...f.ids, { all: true, concurrency: 3, expectedRevision: (await f.current()).revision });
  assert.equal(job.status, 'completed');
  assert.equal((await f.current()).name, 'Other edit');
  await checkShots(f);
});

test('an interrupted workflow retries the lookup and untouched shots without buying completed shots again', async t => {
  const f = await shots(t);
  f.queue.beforeResult = async () => {
    if (f.queue.posts === 3) throw new Error('third result interrupted');
  };
  await assert.rejects(f.executor.runWorkflow(...f.ids, { all: true, concurrency: 1 }), /third result interrupted/);
  assert.equal(f.queue.posts, 3);
  assert.deepEqual((await f.read()).videoOrders?.map(o => o.status), ['saved', 'saved', 'succeeded']);
  f.queue.beforeResult = undefined;
  const { job } = await f.open().runWorkflow(...f.ids, { all: true, concurrency: 3 });
  assert.equal(job.status, 'completed');
  await checkShots(f);
});

async function mixedRetry(t: TestContext, takes = 1) {
  const f = await falQueue(t);
  const { node } = await f.store.addNode(...f.ids, { type: 'video', data: { ...f.node.data, prompt: 'Other' } });
  for (let i = 0; i < takes; i++) await f.executor.runNode(...f.args);
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.ids, node.id), /poll interrupted/);
  f.queue.pollFailure = false;
  return f;
}

async function expectChoice(f: Fixture, posts: number) {
  assert.equal(f.queue.posts, posts);
  await assert.rejects(f.open().runWorkflow(...f.ids, { all: true, concurrency: 2 }),
    (error: unknown) => error instanceof MediaNodeBusyError && error.needsChoice);
  assert.equal(f.queue.posts, posts);
}

test('mixed Fal retry preserves an explicitly selected earlier take without buying another', async t => {
  const f = await mixedRetry(t, 2);
  const { nodes } = await f.current();
  const data = nodes.find(n => n.id === f.node.id)!.data;
  const first = data.takeHistory![0];
  data.activeTakeIndex = 0;
  data.outputAssets = first.outputAssets;
  await f.store.updateCanvas(...f.ids, { nodes });

  await expectChoice(f, 3);
  const after = await f.selection();
  assert.equal(after.activeTakeIndex, 0);
  assert.equal(after.takeHistory?.length, 2);
  assert.equal(after.takeHistory?.[0].id, first.id);
  assert.deepEqual(after.outputAssets, first.outputAssets);
});

for (const [state, patch] of [
  ['an error and cleared selection', { status: 'error', activeTakeIndex: undefined, outputAssets: undefined }],
  ['a different job', { lastJobId: 'newer' }],
  ['a stale flag', { stale: true }],
] as const) {
  test('mixed Fal retry stops on unchanged saved inputs with ' + state, async t => {
    const f = await mixedRetry(t);
    const { nodes } = await f.current();
    const data = nodes.find(n => n.id === f.node.id)!.data;
    Object.assign(data, patch);
    await f.store.updateCanvas(...f.ids, { nodes });
    await expectChoice(f, 2);
  });
}

for (const damage of ['missing', 'corrupt']) {
  test('mixed Fal retry stops without repurchasing a completed shot when its file is ' + damage, async t => {
    const f = await mixedRetry(t);
    const [output] = (await f.selection()).outputAssets!;
    const file = await f.store.resolveAssetAbsolutePath(f.project.id, output.relativePath);
    if (damage === 'missing') await unlink(file);
    else await writeFile(file, 'broken video');

    await expectChoice(f, 2);
  });
}

test('concurrent direct Fal recoveries preserve an unrelated canvas edit', async t => {
  const f = await falQueue(t);
  const { node } = await f.store.addNode(...f.ids, { type: 'video', data: { ...f.node.data, prompt: 'Other' } });
  f.queue.pollFailure = true;
  for (const id of [f.node.id, node.id]) await assert.rejects(f.executor.runNode(...f.ids, id), /poll interrupted/);
  f.queue.pollFailure = false;
  together(f, 2);
  beforeAttachment(t, f, async () => {
    await f.store.updateCanvas(...f.ids, { name: 'While restoring' });
  });
  const orders = (await f.read()).videoOrders!;
  const results = await Promise.all(orders.map(o => f.executor.recoverVideoOrder(f.project.id, o.id)));
  assert.ok(results.every(r => 'delivery' in r && r.delivery === 'applied'));
  assert.equal((await f.current()).name, 'While restoring');
  for (const n of (await f.current()).nodes) {
    assert.deepEqual(n.data.takeHistory?.map(take => take.id), [orders.find(o => o.nodeId === n.id)!.take.id]);
  }
  assert.deepEqual([f.queue.posts, f.queue.results, f.queue.downloads.length], [2, 2, 2]);
});

for (const recovery of [false, true]) {
  test('an incoming reference added at Fal attachment blocks selection, recovery=' + recovery, async t => {
    const f = await falQueue(t);
    if (recovery) {
      f.queue.pollFailure = true;
      await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
      f.queue.pollFailure = false;
    }
    beforeAttachment(t, f, async () => {
      const { node } = await f.store.addNode(...f.ids, { type: 'text', data: { prompt: 'New reference' } });
      await f.store.connectNodes(...f.ids, { source: node.id, target: f.node.id });
    });
    if (recovery) {
      const result = await f.executor.recoverVideoOrder(f.project.id, (await f.order()).id);
      assert.ok('delivery' in result && result.delivery === 'needs_review');
    } else {
      await assert.rejects(f.executor.runNode(...f.args), VideoPendingError);
    }
    assert.equal((await f.current()).edges.length, 1);
    assert.equal((await f.selection()).takeHistory?.length ?? 0, 0);
    assert.equal((await f.order()).status, 'succeeded');
    assert.equal(f.queue.posts, 1);
  });
}

test('a take switch during direct recovery is preserved when the new take enters history', async t => {
  const f = await falQueue(t);
  await f.executor.runNode(...f.args);
  await f.executor.runNode(...f.args);
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
  f.queue.pollFailure = false;
  const first = (await f.selection()).takeHistory![0];
  beforeAttachment(t, f, async () => {
    const { nodes } = await f.current();
    Object.assign(nodes[0].data, { activeTakeIndex: 0, outputAssets: first.outputAssets });
    await f.store.updateCanvas(...f.ids, { nodes });
  });
  const result = await f.executor.recoverVideoOrder(f.project.id, (await f.order()).id);
  assert.ok('delivery' in result && result.delivery === 'history_only');
  const data = await f.selection();
  assert.equal(data.activeTakeIndex, 0);
  assert.deepEqual(data.outputAssets, first.outputAssets);
  assert.equal(data.takeHistory?.length, 3);
  assert.equal(f.queue.posts, 3);
});

test('Fal attachment cannot take ownership back from a newer job', async t => {
  const f = await falQueue(t);
  beforeAttachment(t, f, async () => {
    const { nodes } = await f.current();
    nodes[0].data.lastJobId = 'newer';
    await f.store.updateCanvas(...f.ids, { nodes });
  });
  await assert.rejects(f.executor.runNode(...f.args), MediaNodeBusyError);
  const data = await f.selection();
  assert.equal(data.lastJobId, 'newer');
  assert.equal(data.takeHistory?.length ?? 0, 0);
  assert.equal((await f.order()).status, 'succeeded');
});
