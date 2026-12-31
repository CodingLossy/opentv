import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { MediaNodeBusyError, VideoPendingError } from '../server/providers/errors.ts';
import { falQueue, provider } from './fixtures/fal-queue.ts';
import { makeValidPng } from './fixtures/media.ts';

type Fixture = Awaited<ReturnType<typeof falQueue>>;
const all = { all: true, concurrency: 1 };
const defaults = { durationSec: 5, resolution: '720p' };

async function videos(t: TestContext, count: number, explicit = false, batches = false) {
  const f = await falQueue(t, batches);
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

async function cancelledRetry(t: TestContext, batches = false, setup?: 'style' | 'older') {
  const f = await videos(t, 4, false, batches);
  if (setup === 'older') await f.executor.runNode(...f.args);
  if (setup === 'style') {
    for (const shot of f.nodes) shot.data.presets = { styleId: 'fixture-style' };
    await f.store.updateCanvas(...f.ids, { nodes: f.nodes });
    t.mock.method(f.store, 'listMaterials', async () => [{ id: 'fixture-style', promptSnippet: 'old style' }]);
  }
  const { node: source } = await f.store.addNode(...f.ids, { type: 'text', data: { prompt: 'same scene' } });
  for (const target of f.nodes) await f.store.connectNodes(...f.ids, { source: source.id, target: target.id });
  const posts = setup === 'older' ? 5 : 4;
  await interrupt(f, posts);
  const pending = await f.order();
  const saved = (await f.current()).nodes.filter(n => n.type === 'video' && n.data.status === 'completed');
  assert.equal(saved.length, 3);
  const repo = f.disk();
  if (setup === 'style') t.mock.method(repo, 'listMaterials', f.store.listMaterials);
  const retry = f.open(repo);
  const mutate = repo.mutateCanvas.bind(repo);
  let jobId = '';
  let cancelled = false;
  t.mock.method(repo, 'mutateCanvas', async (...args: Parameters<typeof mutate>) => {
    const result = await mutate(...args);
    if (!cancelled && jobId && saved.every(s => result.canvas.nodes.find(n => n.id === s.id)?.data.stale)) {
      cancelled = retry.cancelJob(jobId);
    }
    return result;
  });
  try {
    await retry.runWorkflow(...f.ids, { ...all, onWorkflowStarted: id => { jobId = id; } });
  } catch (error) {
    if (!cancelled) throw error;
  }
  assert.ok(cancelled);
  const { nodes } = await f.current();
  assert.ok(saved.every(s => nodes.find(n => n.id === s.id)?.data.stale));
  assert.equal(nodes.find(n => n.id === source.id)?.data.takeHistory?.length, 2);
  assert.equal(pending.taskId, 'req-' + posts);
  assert.equal(pending.status, 'succeeded');
  assert.equal(f.queue.posts, posts);
  return { ...f, saved, pending, source, nodes, posts };
}

for (const [batches, version] of [[false, 3], [true, 3], [false, 2]] as const) for (const route of ['workflow', 'direct']) {
  test(`reopen cancelled Fal retry via ${route}, media batches=${batches}, v${version}`, async t => {
    const f = await cancelledRetry(t, batches);
    if (version === 2) {
      await f.store.changeVideoOrders(f.project.id, project => {
        for (const order of project.videoOrders!) {
          const fal = order.fal!;
          fal.retryDigest = 'v2:' + fal.retryDigest!.split(':')[1];
        }
      });
    }
    const reopened = f.open();
    if (route === 'workflow') {
      const { canvas } = await reopened.runWorkflow(...f.ids, all);
      for (const shot of f.saved) {
        const data = canvas.nodes.find(n => n.id === shot.id)!.data;
        assert.equal(data.stale, false);
        assert.deepEqual(data.takeHistory, shot.data.takeHistory);
      }
    } else {
      const result = await reopened.recoverVideoOrder(f.project.id, f.pending.id);
      assert.ok('delivery' in result && result.delivery === 'applied');
    }
    const data = (await f.current()).nodes.find(n => n.id === f.pending.nodeId)!.data;
    assert.equal(data.status, 'completed');
    assert.equal(data.takeHistory?.at(-1)?.id, f.pending.take.id);
    assert.equal(f.queue.downloads.at(-1), '/output/' + f.pending.taskId + '-0.mp4');
    assert.equal(f.queue.posts, 4);
  });
}

for (const edit of ['style', 'older', 'damaged', 'legacy'] as const) {
  test('cancelled Fal retry requires a choice after ' + edit, async t => {
    const f = await cancelledRetry(t, false, edit === 'style' || edit === 'older' ? edit : undefined);
    const repo = f.disk();
    const data = f.nodes.find(n => n.id === f.node.id)!.data;
    if (edit === 'style') {
      assert.match(String(f.queue.bodies.at(-1)?.prompt), /old style/);
      t.mock.method(repo, 'listMaterials', async () => [{ id: 'fixture-style', promptSnippet: 'new style' }]);
    } else if (edit === 'older') {
      assert.equal(data.takeHistory?.length, 2);
      Object.assign(data, { activeTakeIndex: 0, outputAssets: data.takeHistory![0].outputAssets });
      await f.store.updateCanvas(...f.ids, { nodes: f.nodes });
    } else if (edit === 'damaged') {
      await writeFile(await repo.resolveAssetAbsolutePath(f.project.id, data.outputAssets![0].relativePath), 'broken');
    } else {
      await repo.changeVideoOrders(f.project.id, project => {
        for (const order of project.videoOrders!) delete order.fal!.retryDigest;
      });
    }
    const reopened = f.open(repo);
    await assert.rejects(reopened.runWorkflow(...f.ids, all),
      (error: unknown) => error instanceof MediaNodeBusyError && error.needsChoice);
    if (edit === 'style' || edit === 'legacy') {
      const result = await reopened.recoverVideoOrder(f.project.id, f.pending.id);
      assert.ok('delivery' in result && result.delivery === 'needs_review');
    }
    assert.equal(f.queue.posts, f.posts);
    assert.deepEqual((await f.selection()).outputAssets, data.outputAssets);
  });
}

test('changed upstream text after cancellation cannot attach the previous order', async t => {
  const f = await cancelledRetry(t);
  f.nodes.find(n => n.id === f.source.id)!.data.prompt = 'different scene';
  await f.store.updateCanvas(...f.ids, { nodes: f.nodes });
  const result = await f.open().recoverVideoOrder(f.project.id, f.pending.id);
  assert.ok('delivery' in result && result.delivery === 'needs_review');
  assert.equal(f.queue.posts, 4);
  await assert.rejects(f.open().runWorkflow(...f.ids, all), VideoPendingError);
  assert.equal(f.queue.posts, 7);
  for (const body of f.queue.bodies.slice(4)) assert.match(String(body.prompt), /different scene/);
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
