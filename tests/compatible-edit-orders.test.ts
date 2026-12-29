import { getOpenDesignVideoQueue } from '../server/providers/opendesign-video-queue.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { clientProject, ProjectStore } from '../server/projects/store.ts';
import { configureCompatibleProxy } from '../server/providers/compatible.ts';
import { confirmRun, reviewRun } from '../server/workflows/run-review.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { requestedVideoEdit } from '../server/providers/media-model.ts';
import { videoOrderInputsChanged } from '../shared/video-order-inputs.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';

const providerId = 'studio';
const model = 'snow';
const mode = 'video-to-video';
const baseUrl = 'https://edit.example.invalid/v1';

async function pendingEdit(t: TestContext, inferred = false, firstReplacementStatus?: number | 'timeout', secondReplacementStatus?: number) {
  const root = await mkdtemp(join(tmpdir(), 'edit-orders-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const service = new ProviderService(join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: providerId, kind: 'openai-compatible', apiKey: 'offline', baseUrl });
  configureCompatibleProxy({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:1' });
  t.after(() => configureCompatibleProxy({}));
  const calls: string[] = [];
  const keys: (string | null)[] = [];
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === baseUrl + '/models') return Response.json({ data: [{ id: model, type: mode }, { id: 'sun', type: 'video' }] });
    assert.ok('dispatcher' in init, 'submission, polling and download must use the configured proxy');
    calls.push((init.method ?? 'GET') + ' ' + url.slice(baseUrl.length));
    if (init.method === 'POST') {
      const submission = keys.push(new Headers(init.headers).get('Idempotency-Key'));
      if (url.endsWith('/edits')) assert.ok(init.body instanceof FormData && init.body.has('video'));
      if (submission === 1) {
        controller.abort();
        return Response.json({ id: 'original', status: 'queued' });
      }
      if (firstReplacementStatus === 'timeout') throw new DOMException('timeout', 'TimeoutError');
      if (firstReplacementStatus && submission === 2) return new Response(null, { status: firstReplacementStatus });
      if (secondReplacementStatus && submission === 3) return new Response(null, { status: secondReplacementStatus });
      return Response.json({ id: 'replacement', status: 'completed' });
    }
    return url.endsWith('/content') ? new Response(VALID_MP4_BUFFER) : Response.json({ id: url.split('/').at(-1), status: 'completed' });
  });
  const { project, canvas } = await store.createProject({ name: 'Orders' });
  const ids = [project.id, canvas.id] as const;
  const save = (filename: string) => store.saveAssetBuffer(project.id, { kind: 'video', filename, buffer: VALID_MP4_BUFFER });
  const source = await save('original.mp4');
  const replacement = await save('replacement.mp4');
  const { node } = await store.addNode(...ids, { type: 'video', data: { model, providerId, mode, prompt: 'Snow', inputAssets: [source] } });
  if (inferred) delete node.data.mode;
  await store.updateCanvas(...ids, { nodes: [node] });
  const adapter = createWorkflowProviderAdapter(service);
  const executor = new WorkflowExecutor(store, adapter);
  await assert.rejects(executor.runNode(...ids, node.id, { signal: controller.signal }), () => controller.signal.aborted);
  assert.deepEqual(calls, ['POST /videos/edits']);
  const current = await store.getProject(project.id);
  const [order] = current.videoOrders!;
  assert.equal(order.status, 'pending');
  assert.equal(order.take.mode, mode);
  return { executor, adapter, store, keys, ids, node, replacement, order, current, calls, service };
}

for (const workflow of [false, true]) {
  for (const draft of [{ seed: 7 }, { model: 'removed', mode: 'text-to-video' }]) {
    test((workflow ? 'workflow' : 'node') + ' retrieves an edit before checking draft ' + JSON.stringify(draft), async t => {
      const { executor, store, ids, node, replacement, calls } = await pendingEdit(t);
      Object.assign(node.data, draft, { inputAssets: [replacement] });
      await store.updateCanvas(...ids, { nodes: [node] });
      if (workflow) await executor.runWorkflow(...ids, { nodeIds: [node.id] });
      else await executor.runNode(...ids, node.id);
      assert.deepEqual(calls, ['POST /videos/edits', 'GET /videos/original', 'GET /videos/original/content']);
      assert.equal((await store.getProject(ids[0])).videoOrders?.[0].status, 'saved');
    });
  }
}

for (const confirm of [false, true]) {
  test('replacement source ' + (confirm ? 'places exactly one confirmed edit' : 'only checks the original edit'), async t => {
    const { executor, store, ids, node, replacement, order, current, calls } = await pendingEdit(t, true);
    const visible = clientProject(current).videoOrders![0];
    for (const receipt of [order, visible]) {
      assert.equal(videoOrderInputsChanged(receipt, current, undefined, node), false);
    }
    node.data.inputAssets = [replacement];
    node.data.batchCount = 3;
    await store.updateCanvas(...ids, { nodes: [node] });
    for (const receipt of [order, visible]) assert.equal(videoOrderInputsChanged(receipt, current, undefined, node), true);
    await executor.runNode(...ids, node.id, { confirmedVideoOrderId: confirm ? order.id : undefined });
    assert.deepEqual(calls, ['POST /videos/edits', ...(confirm
      ? ['POST /videos/edits', 'GET /videos/replacement/content']
      : ['GET /videos/original', 'GET /videos/original/content'])]);
    assert.equal(Boolean((await store.getProject(ids[0])).videoOrders?.[0].supersededBy), confirm);
    await assert.rejects(executor.runNode(...ids, node.id, { confirmedVideoOrderId: order.id }), /Video order changed/);
    assert.equal(calls.filter(call => call.startsWith('POST')).length, confirm ? 2 : 1);
    if (confirm) {
      const before = (await store.getCanvas(...ids)).nodes[0].data;
      calls.length = 0;
      await executor.recoverVideoOrder(ids[0], order.id);
      const after = (await store.getCanvas(...ids)).nodes[0].data;
      assert.deepEqual(calls, ['GET /videos/original', 'GET /videos/original/content']);
      assert.equal(after.takeHistory?.length, 2);
      assert.equal(after.takeHistory?.at(-1)?.id, order.take.id);
      assert.equal(after.activeTakeIndex, before.activeTakeIndex);
      assert.deepEqual(after.outputAssets, before.outputAssets);
    }
  });
}

for (const status of [422, 502]) {
  test('replacement confirmation after HTTP ' + status + ' retries only a definite rejection', async t => {
    const { executor, store, ids, node, replacement, order, calls } = await pendingEdit(t, true, status);
    node.data.inputAssets = [replacement];
    await store.updateCanvas(...ids, { nodes: [node] });
    const confirm = () => executor.runNode(...ids, node.id, { confirmedVideoOrderId: order.id });
    await assert.rejects(confirm(), new RegExp(String(status)));
    if (status === 422) await confirm();
    else await assert.rejects(confirm(), /outcome unknown/);
    assert.equal(calls.filter(call => call === 'POST /videos/edits').length, status === 422 ? 3 : 2);
  });
}

test('a mixed model binds the source bytes to review only when the draft uses editing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'edit-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const service = new ProviderService(join(root, 'config.json'));
  await service.upsertProvider({ id: providerId, kind: 'openai-compatible', apiKey: 'offline', baseUrl, defaultVideoModel: model });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, baseUrl + '/models');
    return Response.json({ data: [{ id: model, type: 'video', capabilities: { supported_modes: [mode, 'text-to-video'] } }] });
  });
  const models = await service.listModels({ providerId });
  const { project, canvas } = await store.createProject({ name: 'Review' });
  const ids = [project.id, canvas.id] as const;
  const source = await store.saveAssetBuffer(project.id, { kind: 'video', filename: 'original.mp4', buffer: VALID_MP4_BUFFER });
  const { node } = await store.addNode(...ids, { type: 'video', data: { providerId, prompt: 'Snow', inputAssets: [source] } });
  delete node.data.mode;
  delete node.data.model;
  await store.updateCanvas(...ids, { nodes: [node] });
  const review = async () => reviewRun(store, ...ids, { all: true }, (await store.getCanvas(...ids)).revision!, models, () => true, service);
  const original = await review();
  assert.equal(original.rows[0].state, 'run');
  const file = join(project.rootDir, source.relativePath);
  await writeFile(file, Buffer.concat([VALID_MP4_BUFFER, Buffer.from('new')]));
  assert.notEqual((await review()).signature, original.signature);
  node.data.mode = 'text-to-video';
  await store.updateCanvas(...ids, { nodes: [node] });
  const creation = await review();
  await writeFile(file, VALID_MP4_BUFFER);
  assert.equal((await review()).signature, creation.signature);
});

for (const input of ['missing video', 'first_frame', 'last_frame'] as const) {
  test('implicit mixed model blocks text generation for ' + input, async t => {
    const root = await mkdtemp(join(tmpdir(), 'mixed-input-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const service = new ProviderService(join(root, 'config.json'));
    await service.upsertProvider({ id: providerId, kind: 'openai-compatible', apiKey: 'offline', baseUrl });
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url === baseUrl + '/models') return Response.json({ data: [{ id: model, type: 'video',
        capabilities: { supported_modes: [mode, 'text-to-video', 'image-to-video'], first_frame: true } }] });
      calls.push(init.method + ' ' + new URL(url).pathname);
      return Response.json({ error: 'unexpected submission' }, { status: 422 });
    });
    const { project, canvas } = await store.createProject({ name: 'Input' });
    const ids = [project.id, canvas.id] as const;
    const { node } = await store.addNode(...ids, { type: 'video', data: { model, providerId, prompt: 'Snow' } });
    delete node.data.mode;
    if (input === 'missing video') {
      const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: VALID_MP4_BUFFER, filename: 'missing.mp4' });
      node.data.inputAssets = [source];
      await rm(join(project.rootDir, source.relativePath));
      await store.updateCanvas(...ids, { nodes: [node] });
    } else {
      const { node: image } = await store.addNode(...ids, { type: 'image', data: { prompt: 'Sky' } });
      await store.updateCanvas(...ids, { nodes: [node, image],
        edges: [{ id: 'edge', source: image.id, target: node.id, targetHandle: input }] });
    }
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    const error = await executor.runNode(...ids, node.id).then(() => undefined, e => e);
    assert.deepEqual(calls, []);
    assert.equal(error?.code, input === 'missing video' ? 'media_input_missing' : 'video_i2v_missing_first_frame');
  });
}

test('a replacement text-to-video 502 cannot resubmit the same edit confirmation', async t => {
  const { executor, store, ids, node, order, calls } = await pendingEdit(t, true, 502);
  Object.assign(node.data, { model: 'sun', mode: 'text-to-video', inputAssets: [] });
  await store.updateCanvas(...ids, { nodes: [node] });
  const run = () => executor.runNode(...ids, node.id, { confirmedVideoOrderId: order.id });
  await assert.rejects(run(), /502/);
  const retry = await run().then(() => undefined, e => e);
  assert.deepEqual(calls, ['POST /videos/edits', 'POST /videos']);
  assert.match(retry?.message ?? '', /outcome unknown/);
});

test('an unavailable mixed model is an edit request only with video input or explicit edit mode', () => {
  const mixed = [mode, 'text-to-video'];
  assert.ok(!requestedVideoEdit({ nodeMode: '', hasVideoInput: false }, mixed));
  assert.ok(requestedVideoEdit({ nodeMode: '', hasVideoInput: true }, mixed));
  assert.ok(requestedVideoEdit({ nodeMode: '' }, [mode]));
  assert.ok(requestedVideoEdit({ nodeMode: mode }, mixed));
});

test('reviewing a sibling keeps an outstanding edit in the workflow without validating its new draft', async t => {
  const { store, ids, node, service, calls } = await pendingEdit(t, true);
  Object.assign(node.data, { model: 'black-forest-labs/flux-video-upscale', mode: 'upscale', prompt: '', inputAssets: [] });
  const { node: sibling } = await store.addNode(...ids, { type: 'video', data: {
    providerId, model: 'sun', mode: 'text-to-video', prompt: 'Sun', durationSec: 9,
  } });
  await store.updateCanvas(...ids, { nodes: [node, sibling] });
  const canvas = await store.getCanvas(...ids);
  const models = await service.listModels({ providerId });
  const sun = models.find(m => m.id === 'sun')!;
  sun.capabilities = { ...sun.capabilities, durations: [5] };
  const review = await reviewRun(store, ...ids, { all: true }, canvas.revision!, models, () => true, service);
  assert.deepEqual(review.rows.map(row => row.state), ['run', 'blocked']);
  const checked = confirmRun(review, { signature: review.signature, selections: { [sibling.id]: 0 } },
    canvas, models, await store.getProject(ids[0]));
  assert.deepEqual(checked.nodeIds, [node.id, sibling.id]);
  assert.deepEqual(calls, ['POST /videos/edits']);
});

for (const first of ['second edit', 'creation', 'recovery']) {
  const both = first === 'second edit';
  test('executor recovers an edit alongside ' + (both ? 'a second edit' : `new creation (${first} first)`), async t => {
    const { store, ids, node, order, executor, adapter, calls } = await pendingEdit(t, true);
    const { node: sibling } = await store.addNode(...ids, { type: 'video', data: {
      providerId, model: 'sun', mode: 'text-to-video', prompt: 'Sky',
    } });
    Object.assign(node.data, { model: 'removed', mode: 'image-to-video', inputAssets: [] });
    if (both) {
      sibling.data.prompt = '';
      await store.addProjectCost(ids[0], 0, { ...order, id: 'second', taskId: 'second', jobId: 'second',
        nodeId: sibling.id, take: { ...order.take, id: 'take-second' } });
    } else {
      const finished = Promise.withResolvers<void>();
      const { generateVideo, recoverVideo } = adapter;
      adapter.generateVideo = async input => {
        if (first === 'recovery') await finished.promise;
        return generateVideo(input).finally(finished.resolve);
      };
      adapter.recoverVideo = async (...args) => {
        if (first === 'creation') await finished.promise;
        return recoverVideo(...args).finally(finished.resolve);
      };
    }
    await store.updateCanvas(...ids, { nodes: [node, sibling] });
    calls.length = 0;
    await executor.runWorkflow(...ids, { all: true });
    assert.deepEqual(calls.sort(), ['GET /videos/original', 'GET /videos/original/content', ...(both
      ? ['GET /videos/second', 'GET /videos/second/content'] : ['POST /videos', 'GET /videos/replacement/content'])].sort());
    const orders = (await store.getProject(ids[0])).videoOrders!;
    assert.equal(orders[0].id, order.id);
    assert.deepEqual(orders.map(o => [o.nodeId, o.taskId, o.status]), [
      [node.id, 'original', 'saved'],
      [sibling.id, both ? 'second' : 'replacement', 'saved'],
    ]);
  });
}

test('restoring a compatible edit skips OpenDesign model resolution and ticket allocation', async t => {
  const { service, store, ids, node, calls } = await pendingEdit(t, true);
  const adapter = createWorkflowProviderAdapter(service);
  const resolve = t.mock.method(adapter, 'isOpenDesignVideo');
  const ticket = t.mock.method(getOpenDesignVideoQueue(), 'allocateTicket');
  Object.assign(node.data, { model: 'opendesign:happywan', providerId: 'opendesign-account', inputAssets: [] });
  const { node: sibling } = await store.addNode(...ids, { type: 'video', data: {
    model: 'sun', providerId, mode: 'text-to-video', prompt: 'Sky',
  } });
  await store.updateCanvas(...ids, { nodes: [node, sibling] });
  calls.length = 0;
  await new WorkflowExecutor(store, adapter).runWorkflow(...ids, { all: true });
  assert.deepEqual({ models: resolve.mock.calls.map(c => c.arguments[0].data.model), tickets: ticket.mock.callCount() },
    { models: ['sun'], tickets: 0 });
  assert.deepEqual(calls.sort(), ['GET /videos/original', 'GET /videos/original/content', 'GET /videos/replacement/content', 'POST /videos']);
});

for (const outcome of [422, 408, 409, 502, 'timeout'] as const) {
  test('changed replacement after ' + outcome + ' rotates the gateway key only on definite rejection', async t => {
    const { executor, store, ids, node, order, replacement, keys, calls } = await pendingEdit(t, true, outcome);
    node.data.inputAssets = [replacement];
    await store.updateCanvas(...ids, { nodes: [node] });
    const confirm = () => executor.runNode(...ids, node.id, { confirmedVideoOrderId: order.id });
    await assert.rejects(confirm(), new RegExp(String(outcome)));
    node.data.prompt = 'Rain';
    await store.updateCanvas(...ids, { nodes: [node] });
    if (outcome === 422) {
      await confirm();
      assert.ok(keys[1] && keys[2]);
      assert.ok(keys[1] !== keys[2], 'the gateway received the rejected key again');
    } else {
      await assert.rejects(confirm(), /outcome unknown/);
      assert.deepEqual(calls, ['POST /videos/edits', 'POST /videos/edits']);
    }
  });
}

test('a new source after 422 gets one fresh attempt that remains guarded after 502', async t => {
  const { executor, store, ids, node, order, replacement, keys } = await pendingEdit(t, true, 422, 502);
  node.data.inputAssets = [replacement];
  await store.updateCanvas(...ids, { nodes: [node] });
  const confirm = () => executor.runNode(...ids, node.id, { confirmedVideoOrderId: order.id });
  await assert.rejects(confirm(), /422/);
  const current = await store.getProject(ids[0]);
  const attempts = current.videoOrders![0].replacementAttempts;
  assert.equal(Object.keys(attempts ?? {}).length, 1);
  assert.equal(Object.hasOwn(clientProject(current).videoOrders![0], 'replacementAttempts'), false);
  node.data.inputAssets = [await store.saveAssetBuffer(ids[0], { kind: 'video', filename: 'third.mp4',
    buffer: Buffer.concat([VALID_MP4_BUFFER, Buffer.from('change')]) })];
  await store.updateCanvas(...ids, { nodes: [node] });
  await assert.rejects(confirm(), /502/);
  node.data.prompt = 'Snow again';
  await store.updateCanvas(...ids, { nodes: [node] });
  await assert.rejects(confirm(), /outcome unknown/);
  assert.deepEqual((await store.getProject(ids[0])).videoOrders![0].replacementAttempts, attempts);
  assert.equal(keys.length, 3);
  assert.ok(keys[1] && keys[2] && keys[1] !== keys[2]);
});

test('a confirmed replacement reports one request even when login fails before dispatch', async t => {
  const { store, service, ids, node, replacement, order, calls, keys } = await pendingEdit(t, true);
  node.data.inputAssets = [replacement];
  node.data.batchCount = 3;
  await store.updateCanvas(...ids, { nodes: [node] });
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service), {}, tracker);
  const before = [...keys];
  await assert.rejects(executor.runNode(...ids, node.id, {
    confirmedVideoOrderId: order.id,
    checkLogin: async () => { throw new Error('session ended'); },
  }), /session ended/);
  assert.deepEqual(calls, ['POST /videos/edits']);
  assert.deepEqual(keys, before);
  const events = capture.mock.calls.filter(call => call.arguments[0] === 'generation_finished');
  assert.equal(events.length, 1);
  assert.partialDeepStrictEqual(events[0].arguments[1], { requested_count: 1, succeeded_count: 0, failed_count: 1 });
});
