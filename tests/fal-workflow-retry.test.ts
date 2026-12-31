import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { MediaNodeBusyError, VideoPendingError } from '../server/providers/errors.ts';
import { falQueue, provider } from './fixtures/fal-queue.ts';
import { makeValidPng } from './fixtures/media.ts';

type Fixture = Awaited<ReturnType<typeof falQueue>>;
const all = { all: true, concurrency: 1 };
const defaults = { durationSec: 5, resolution: '720p' };

async function videos(t: TestContext, count: number, explicit = false) {
  const f = await falQueue(t);
  const nodes = [f.node];
  if (explicit) {
    Object.assign(f.node.data, defaults);
    await f.store.updateCanvas(...f.ids, { nodes });
  }
  while (nodes.length < count) {
    const { node } = await f.store.addNode(...f.ids, { type: 'video', data: { ...f.node.data, prompt: 'shot ' + nodes.length } });
    nodes.push(node);
  }
  return { ...f, nodes };
}

async function interrupt(f: Fixture, count: number) {
  f.queue.beforeResult = async () => {
    if (f.queue.posts === count) throw new Error('result interrupted');
  };
  await assert.rejects(f.executor.runWorkflow(...f.ids, all), /result interrupted/);
  assert.equal(f.queue.posts, count);
  f.queue.beforeResult = undefined;
}

test('downstream Fal retry runs the shared text again without repurchasing identical shots', async t => {
  const f = await videos(t, 3, true);
  const { node } = await f.store.addNode(...f.ids, { type: 'text', data: { prompt: 'scene' } });
  for (const target of f.nodes) await f.store.connectNodes(...f.ids, { source: node.id, target: target.id });
  await interrupt(f, 3);
  const { job, canvas } = await f.open().runWorkflow(...f.ids, { ...all, concurrency: 3 });
  assert.equal(f.queue.posts, 3);
  assert.equal(job.status, 'completed');
  assert.equal(canvas.nodes.find(n => n.id === node.id)?.data.takeHistory?.length, 2);
  for (const n of canvas.nodes.filter(n => n.type === 'video')) {
    assert.equal(n.data.stale, false);
    assert.equal(n.data.takeHistory?.length, 1);
    assert.equal(n.data.lastJobId, (await f.read()).videoOrders!.find(o => o.nodeId === n.id)?.jobId);
  }
  assert.equal(job.progress, 100);
  await f.open().runWorkflow(...f.ids, all);
  assert.equal(f.queue.posts, 6, 'a fully settled workflow explicitly runs again');
});

async function pending(f: Fixture, ids: string[]) {
  f.queue.pollFailure = true;
  for (const id of ids) await assert.rejects(f.executor.runNode(...f.ids, id), /poll interrupted/);
  f.queue.pollFailure = false;
}

for (const edit of ['key order', 'label']) test('mixed Fal retry preserves a saved shot after changing ' + edit, async t => {
  const f = await videos(t, 2);
  await f.executor.runNode(...f.args);
  await pending(f, [f.nodes[1].id]);
  const { nodes } = await f.current();
  const shot = nodes.find(n => n.id === f.node.id)!;
  const original = shot.data.takeHistory![0].id;
  if (edit === 'label') shot.data.label = 'another name';
  else shot.data = Object.fromEntries(Object.entries(shot.data).reverse()) as typeof shot.data;
  await f.store.updateCanvas(...f.ids, { nodes });
  await f.open().runWorkflow(...f.ids, { ...all, concurrency: 2 });
  assert.equal(f.queue.posts, 2);
  assert.deepEqual((await f.selection()).takeHistory?.map(take => take.id), [original]);
});

test('a legacy Fal digest mismatch requires a choice before purchasing again', async t => {
  const f = await videos(t, 2);
  await f.executor.runNode(...f.args);
  await pending(f, [f.nodes[1].id]);
  await f.store.changeVideoOrders(f.project.id, project => {
    project.videoOrders![0].fal!.retryDigest = 'a'.repeat(64);
  });
  const { nodes } = await f.current();
  nodes.find(n => n.id === f.node.id)!.data.label = 'renamed';
  await f.store.updateCanvas(...f.ids, { nodes });
  await assert.rejects(f.open().runWorkflow(...f.ids, all), MediaNodeBusyError);
  assert.equal(f.queue.posts, 2);
});

test('a paid history-only result needs a choice before retrying a sibling', async t => {
  const f = await videos(t, 2);
  await f.executor.runNode(...f.args);
  await f.executor.runNode(...f.args);
  await pending(f, f.nodes.map(n => n.id));
  const { nodes } = await f.current();
  const first = nodes[0].data.takeHistory![0];
  Object.assign(nodes[0].data, { activeTakeIndex: 0, outputAssets: first.outputAssets });
  await f.store.updateCanvas(...f.ids, { nodes });
  const order = (await f.read()).videoOrders!.findLast(o => o.nodeId === f.node.id)!;
  const result = await f.open().recoverVideoOrder(f.project.id, order.id);
  assert.ok('delivery' in result && result.delivery === 'history_only');
  assert.equal(f.queue.posts, 4);
  const error = await f.open().runWorkflow(...f.ids, all).catch((cause: unknown) => cause);
  assert.equal(f.queue.posts, 4);
  assert.ok(error instanceof MediaNodeBusyError && error.needsChoice);
  const data = await f.selection();
  assert.equal(data.activeTakeIndex, 0);
  assert.equal(data.takeHistory?.length, 3);
  assert.deepEqual(data.outputAssets, first.outputAssets);
});

test('guarded retries still reject a completed key before a second POST', async t => {
  const f = await videos(t, 2);
  const options = { ...all, guarded: true, idempotencyKey: 'guarded-retry' };
  f.queue.beforeResult = async () => {
    if (f.queue.posts === 2) throw new Error('second interrupted');
  };
  await assert.rejects(f.executor.runWorkflow(...f.ids, options), /second interrupted/);
  f.queue.beforeResult = undefined;
  await assert.rejects(f.open().runWorkflow(...f.ids, options), /already completed/);
  assert.equal(f.queue.posts, 2);
});

test('a changed upstream prompt regenerates completed work but cannot attach the pending old result', async t => {
  const f = await videos(t, 2);
  const { node } = await f.store.addNode(...f.ids, { type: 'text', data: { prompt: 'old text' } });
  for (const target of f.nodes) await f.store.connectNodes(...f.ids, { source: node.id, target: target.id });
  await interrupt(f, 2);
  const { nodes } = await f.current();
  nodes.find(n => n.id === node.id)!.data.prompt = 'new text';
  await f.store.updateCanvas(...f.ids, { nodes });
  await assert.rejects(f.open().runWorkflow(...f.ids, all), VideoPendingError);
  assert.equal(f.queue.posts, 3);
  assert.match(String(f.queue.bodies[2].prompt), /new text/);
  assert.equal((await f.selection()).takeHistory?.length, 2);
  assert.equal((await f.current()).nodes[1].data.takeHistory?.length ?? 0, 0);
});

test('direct Fal recovery with omitted defaults followed by a mixed retry keeps four purchases', async t => {
  const f = await videos(t, 4);
  await pending(f, f.nodes.map(n => n.id));
  const orders = (await f.read()).videoOrders!;
  for (const order of orders.slice(0, 3)) {
    const result = await f.executor.recoverVideoOrder(f.project.id, order.id);
    assert.ok('delivery' in result && result.delivery === 'applied');
  }
  assert.equal(f.queue.posts, 4);
  const { job } = await f.open().runWorkflow(...f.ids, all);
  assert.equal(f.queue.posts, 4);
  assert.equal(job.status, 'completed');
  assert.deepEqual(f.queue.bodies, f.nodes.map(n => ({ prompt: n.data.prompt })));
  for (const { data } of (await f.current()).nodes) {
    assert.equal(data.durationSec, undefined);
    assert.equal(data.resolution, undefined);
    assert.equal(data.takeHistory?.length, 1);
    assert.equal(data.takeHistory[0].durationSec, defaults.durationSec);
    assert.equal(data.takeHistory[0].resolution, defaults.resolution);
  }
});

test('root and two downstream levels survive a second interruption and still run untouched work', async t => {
  const f = await videos(t, 5);
  const { node: a } = await f.store.addNode(...f.ids, { type: 'text', data: { prompt: 'scene' } });
  const { node: b } = await f.store.addNode(...f.ids, { type: 'text', data: { prompt: 'details' } });
  for (const [source, target] of [[a, b], [a, f.nodes[1]], [b, f.nodes[2]], [b, f.nodes[3]], [b, f.nodes[4]]]) {
    await f.store.connectNodes(...f.ids, { source: source.id, target: target.id });
  }
  await interrupt(f, 4);
  await interrupt(f, 4);
  const { canvas } = await f.open().runWorkflow(...f.ids, all);
  assert.equal(f.queue.posts, 5);
  for (const n of canvas.nodes) {
    assert.equal(n.data.takeHistory?.length, n.type === 'video' ? 1 : 3);
    assert.equal(n.data.stale, false);
  }
});

test('two lookups protect equal defaults but allow duration, resolution, prompt, model and provider edits', async t => {
  const f = await videos(t, 8);
  const other = 'studio/clip/other-text-to-video';
  f.queue.models.push({ endpoint_id: other, category: 'text-to-video' });
  await f.service.upsertProvider({ ...provider, id: 'another-fal' });
  for (const node of f.nodes.slice(0, 6)) await f.executor.runNode(...f.ids, node.id);
  await pending(f, f.nodes.slice(6).map(n => n.id));
  const { nodes } = await f.current();
  const changes = [defaults, { durationSec: 7 }, { resolution: '1080p' }, { prompt: 'new scene' },
    { model: 'fal:' + other }, { providerId: 'another-fal' }];
  changes.forEach((patch, i) => Object.assign(nodes[i].data, patch));
  await f.store.updateCanvas(...f.ids, { nodes });
  const { canvas } = await f.open().runWorkflow(...f.ids, { ...all, concurrency: 3 });
  assert.equal(f.queue.posts, 13);
  assert.deepEqual(canvas.nodes.map(n => n.data.takeHistory?.length), [1, 2, 2, 2, 2, 2, 1, 1]);
  assert.equal(canvas.nodes[4].data.takeHistory?.at(-1)?.modelId, 'fal:' + other);
  assert.equal(canvas.nodes[5].data.takeHistory?.at(-1)?.providerId, 'another-fal');
});

test('regenerated image bytes at dispatch decide reuse even when the planned input matched', async t => {
  const f = await videos(t, 2);
  const model = 'studio/clip/image-to-video';
  const image = 'studio/frame/text-to-image';
  f.queue.models.push({ endpoint_id: model, category: 'image-to-video' }, { endpoint_id: image, category: 'text-to-image' });
  Object.assign(f.node.data, { mode: 'image-to-video', model: 'fal:' + model });
  await f.store.updateCanvas(...f.ids, { nodes: f.nodes });
  const { node } = await f.store.addNode(...f.ids, { type: 'image', data: {
    mode: 'text-to-image', providerId: 'fal', model: 'fal:' + image, prompt: 'frame',
  } });
  await f.store.connectNodes(...f.ids, { source: node.id, target: f.node.id, targetHandle: 'first_frame' });
  let buffer = makeValidPng(255, 0, 0, 64, 64);
  const generate = t.mock.method(f.service, 'generateImage', async () => ({
    outputs: [{ buffer, mimeType: 'image/png' }], modelId: 'fal:' + image, providerId: 'fal',
  }));
  await f.executor.runNode(...f.ids, node.id);
  await f.executor.runNode(...f.args);
  await pending(f, [f.nodes[1].id]);
  await f.open(f.disk(), f.service).runWorkflow(...f.ids, all);
  assert.equal(f.queue.posts, 2);
  assert.equal((await f.selection()).stale, false);
  buffer = makeValidPng(0, 0, 255, 64, 64);
  await pending(f, [f.nodes[1].id]);
  await f.open(f.disk(), f.service).runWorkflow(...f.ids, all);
  assert.equal(generate.mock.callCount(), 3);
  assert.equal(f.queue.posts, 4);
  assert.equal((await f.selection()).takeHistory?.length, 2);
  assert.notEqual(f.queue.bodies[0].image_url, f.queue.bodies[3].image_url);
});

test('direct Fal recovery preserves explicit settings, including partial defaults', async t => {
  const f = await videos(t, 4);
  const settings = [defaults, { durationSec: 8 }, { resolution: '1080p' }, {}];
  f.nodes.forEach((n, i) => Object.assign(n.data, settings[i]));
  await f.store.updateCanvas(...f.ids, { nodes: f.nodes });
  await pending(f, f.nodes.map(n => n.id));
  for (const order of (await f.read()).videoOrders!.slice(0, 3)) await f.executor.recoverVideoOrder(f.project.id, order.id);
  await f.open().runWorkflow(...f.ids, all);
  assert.equal(f.queue.posts, 4);
  for (const [i, { data }] of (await f.current()).nodes.entries()) {
    assert.equal(data.durationSec, settings[i].durationSec);
    assert.equal(data.resolution, settings[i].resolution);
  }
});
