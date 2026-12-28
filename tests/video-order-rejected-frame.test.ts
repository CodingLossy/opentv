import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { videoOrderInputsChanged } from '../shared/video-order-inputs.ts';
import { matchesOrderImages } from '../server/workflows/run-review.ts';
import { eventBus } from '../server/events.ts';
import type { CanvasNode } from '../shared/types.ts';
import { toAssetRef } from '../server/projects/asset-paths.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { VideoPendingError } from '../server/providers/errors.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { imageInputSnapshot, unchangedRejectedImage } from '../shared/rejected-image.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';

async function pendingShot(t: TestContext, crossProject = false, template?: 'webp' | 'png', pair = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pending-frame-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Shot' });
  const ids = [project.id, canvas.id] as const;
  const source = crossProject ? (await store.createProject({ name: 'Library' })).project : project;
  const frame = async (r: number) => toAssetRef(await store.saveAssetBuffer(source.id, {
    filename: 'frame.png', kind: 'image', role: 'first_frame', buffer: makeValidPng(r),
  }));
  const first = await frame(1), second = await frame(2);
  if (crossProject) first.sourceProjectId = source.id;
  await store.addNode(...ids, { id: 'shot', type: 'video',
    data: { mode: pair ? 'reference-to-video' : 'image-to-video', prompt: 'Pan', inputAssets: template ? [] : [first] } });
  if (template) {
    const asset = { ...first, relativePath: 'remote/still.' + template, url: 'https://libtv-res.liblib.art/still.' + template };
    await store.addNode(...ids, { id: 'source', type: 'image', data: { status: 'completed', outputAssets: [asset] } });
    const edges = [{ id: 'e', source: 'source', target: 'shot' }];
    if (pair) {
      const other = { ...asset, id: second.id, url: 'https://libtv-res.liblib.art/other.png' };
      await store.addNode(...ids, { id: 'other', type: 'image', data: { status: 'completed', outputAssets: [other] } });
      edges.push({ id: 'e2', source: 'other', target: 'shot' });
    }
    await store.updateCanvas(...ids, { edges });
  }
  let submittedFrame: string | undefined;
  let requests = 0;
  const unexpected = async () => { throw new Error('Unexpected generation'); };
  const providers: ProviderGatewayLike = {
    generateImage: unexpected, generateAudio: unexpected, generateText: unexpected,
    async generateVideo(input) {
      if (++requests === 1) {
        submittedFrame = input.firstFramePath;
        await input.onReceipt!({ taskId: 'task', accountHash: 'mock', status: 'pending', modelId: 'mock' });
        throw new VideoPendingError('task', true);
      }
      return { model: 'mock', outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }] };
    },
    recoverVideo: async () => undefined,
  };
  let executor = new WorkflowExecutor(store, providers);
  const single = () => executor.runNode(...ids, 'shot');
  const workflow = () => executor.runWorkflow(...ids, { all: true });
  await assert.rejects(single, VideoPendingError);
  const order = (await store.getProject(project.id)).videoOrders![0];
  assert.ok(order.imageInputs?.digest);
  const read = async () => (await store.getCanvas(...ids)).nodes.find(n => n.id === 'shot')!;
  const change = () => store.updateNode(...ids, 'shot', { data: { inputAssets: [second] } });
  const reject = (during?: () => Promise<unknown>) => {
    providers.recoverVideo = async (_order, update) => {
      await during?.();
      await update('failed', 0, undefined, 'input_image_rejected');
      return undefined;
    };
  };
  return { executor, store, providers, ids, first, submittedFrame, read, change, reject, order, single, workflow, requests: () => requests,
    restart: () => { executor = new WorkflowExecutor(store, providers); },
    recover: (access?: (id: string) => boolean) => executor.recoverVideoOrder(project.id, order.id, access) };
}

test('locked suffix does not invalidate an unchanged pending frame', async t => {
  const { store, ids, first, read, order } = await pendingShot(t);
  const project = await store.updateProject(ids[0], { entities: [{ id: 'actor', kind: 'character', name: 'Actor',
    description: '', visualPrompt: '', refAssetPath: first.relativePath + '\u00a0' }] });
  const canvas = await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['actor'] } });
  assert.equal(videoOrderInputsChanged(order, project, canvas, await read()), false);
  assert.equal(await matchesOrderImages(store, project, canvas, await read(), order), true);
});

for (const route of ['single', 'workflow'] as const) {
  test(route + ' recheck stores the original rejection and only submits again after a frame change', async t => {
    const shot = await pendingShot(t);
    // A preceding workflow can leave a waiting child as the current node owner.
    if (route === 'single') await assert.rejects(shot.workflow, VideoPendingError);
    shot.reject();
    await assert.rejects(shot[route], { code: 'input_image_rejected' });
    const node = await shot.read();
    assert.deepEqual(node.data.rejectedImage, shot.order.imageInputs);
    assert.equal(node.data.errorCode, 'input_image_rejected');
    assert.ok(unchangedRejectedImage(await shot.store.getCanvas(...shot.ids), node));
    await assert.rejects(shot.single, { code: 'input_image_rejected' });
    assert.equal(shot.requests(), 1);
    await shot.change();
    assert.equal((await shot.single()).job.status, 'completed');
    assert.equal(shot.requests(), 2);
  });
}

for (const route of ['single', 'workflow', 'recover'] as const) for (const change of ['frame', 'file', 'node', 'job'] as const) {
  test(route + ' rejection cannot follow a changed ' + change + ' during lookup', async t => {
    const shot = await pendingShot(t);
    shot.reject(async () => {
      if (change === 'frame') return shot.change();
      if (change === 'file') return writeFile(await shot.store.resolveAssetAbsolutePath(shot.ids[0], shot.first.relativePath), makeValidPng(3));
      if (change === 'job') return shot.store.updateNode(...shot.ids, 'shot', { data: { lastJobId: 'new', status: 'running' } });
      const node = await shot.read();
      return shot.store.updateCanvas(...shot.ids, { nodes: [{ ...node, data: {
        label: 'Replacement', nodeType: 'video', status: 'idle', mode: 'image-to-video', inputAssets: [shot.first],
      } }] });
    });
    if (route === 'recover') await shot.recover();
    else await assert.rejects(shot[route], { code: 'input_image_rejected' });
    const node = await shot.read();
    assert.equal(node.data.rejectedImage, undefined);
    assert.equal(node.data.errorCode, undefined);
    if (route === 'workflow' && (change === 'frame' || change === 'file')) assert.notEqual(node.data.status, 'queued');
    if (change === 'job') assert.equal(node.data.status, 'running');
    assert.equal(shot.requests(), 1);
  });
}

test('manual lookup after a restart updates the waiting workflow child without submitting', async t => {
  const shot = await pendingShot(t);
  await assert.rejects(shot.workflow, VideoPendingError);
  shot.restart();
  shot.reject();
  await shot.recover();
  assert.deepEqual((await shot.read()).data.rejectedImage, shot.order.imageInputs);
  assert.equal(shot.requests(), 1);
});

test('legacy receipt without a fingerprint still reports the rejection and preserves prior evidence', async t => {
  const shot = await pendingShot(t);
  await shot.store.addProjectCost(shot.ids[0], 0, { ...shot.order, imageInputs: undefined });
  const prior = { key: 'prior' };
  await shot.store.updateNode(...shot.ids, 'shot', { data: { rejectedImage: prior } });
  shot.reject();
  await shot.recover();
  const { data } = await shot.read();
  assert.equal(data.status, 'error');
  assert.equal(data.errorCode, 'input_image_rejected');
  assert.deepEqual(data.rejectedImage, prior);
  assert.equal(shot.requests(), 1);
});

test('a failed workflow lookup followed by a restart still protects the rejected frame', async t => {
  const shot = await pendingShot(t);
  shot.providers.recoverVideo = async () => { throw new Error('Network interrupted'); };
  await assert.rejects(shot.workflow, /Network interrupted/);
  const interrupted = await shot.read();
  assert.equal(interrupted.data.status, 'error');
  assert.notEqual(interrupted.data.lastJobId, shot.order.jobId);
  shot.restart();
  shot.reject();
  await shot.recover();
  assert.deepEqual((await shot.read()).data.rejectedImage, shot.order.imageInputs);
  await assert.rejects(shot.single, { code: 'input_image_rejected' });
  assert.equal(shot.requests(), 1);
});

test('manual recovery verifies an unchanged frame from another accessible project', async t => {
  const shot = await pendingShot(t, true);
  shot.reject();
  await shot.recover();
  assert.deepEqual((await shot.read()).data.rejectedImage, shot.order.imageInputs);
  assert.equal(shot.requests(), 1);
});

test('a workflow keeps the replacement frame queued while it waits for a video slot', async t => {
  const shot = await pendingShot(t);
  await shot.change();
  shot.reject();
  shot.providers.checksDispatch = true;
  const generate = shot.providers.generateVideo;
  let queued;
  shot.providers.generateVideo = async input => {
    await input.onQueueState?.({ status: 'queued', reason: 'slot_wait' });
    const { data } = await shot.read();
    queued = data.status;
    assert.equal(data.videoOrderCheck, undefined);
    await input.onQueueState?.({ status: 'running', reason: 'accepted' });
    return generate(input);
  };
  await shot.workflow();
  assert.equal(queued, 'queued');
  assert.equal((await shot.read()).data.status, 'completed');
  assert.equal(shot.requests(), 2);
});

test('manual recovery cannot read a reference from a project outside the current scope', async t => {
  const shot = await pendingShot(t, true);
  shot.reject();
  const resolve = t.mock.method(shot.store, 'resolveAssetAbsolutePath');
  await shot.recover(id => id === shot.ids[0]);
  assert.equal(resolve.mock.callCount(), 0);
  assert.equal((await shot.read()).data.rejectedImage, undefined);
  assert.equal(shot.requests(), 1);
});

test('missing non-image media does not invalidate the rejected image', async t => {
  const shot = await pendingShot(t);
  await shot.store.updateNode(...shot.ids, 'shot', { data: {
    mode: 'reference-to-video', inputAssets: [shot.first,
      { ...shot.first, kind: 'video', role: 'reference', relativePath: 'assets/videos/missing.mp4' }],
  } });
  shot.reject();
  await shot.recover();
  assert.deepEqual((await shot.read()).data.rejectedImage, shot.order.imageInputs);
  assert.equal(shot.requests(), 1);
});

test('deleting a canvas does not prevent the provider from settling the order', async t => {
  const shot = await pendingShot(t);
  await shot.store.createCanvas(shot.ids[0], { name: 'Other' });
  await shot.store.deleteCanvas(...shot.ids);
  shot.reject();
  assert.equal((await shot.recover()).status, 'failed');
  assert.equal((await shot.store.getProject(shot.ids[0])).videoOrders![0].status, 'failed');
  assert.equal(shot.requests(), 1);
});

for (const template of ['webp', 'png'] as const) for (const cached of [true, false]) {
  test('template ' + template + ' lookup uses only its local cache, present=' + cached, async t => {
    const fetches = t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(makeValidPng(1))));
    const shot = await pendingShot(t, false, template);
    assert.ok(shot.submittedFrame);
    assert.equal(fetches.mock.callCount(), 1);
    if (!cached) await rm(shot.submittedFrame);
    shot.reject();
    assert.equal((await shot.recover()).status, 'failed');
    assert.equal(fetches.mock.callCount(), 1);
    const { data } = await shot.read();
    assert.deepEqual(data.rejectedImage, cached ? shot.order.imageInputs : undefined);
    assert.equal(data.errorCode, cached ? 'input_image_rejected' : undefined);
    assert.equal(shot.requests(), 1);
  });
}

test('a deleted reference project is a missing frame at lookup', async t => {
  const shot = await pendingShot(t, true);
  await shot.store.deleteProject(shot.first.sourceProjectId!);
  shot.reject();
  assert.equal((await shot.recover()).status, 'failed');
  const { data } = await shot.read();
  assert.equal(data.rejectedImage, undefined);
  assert.equal(data.errorCode, undefined);
  assert.equal(shot.requests(), 1);
});

test('unexpected file access errors still propagate during lookup', async t => {
  const shot = await pendingShot(t, true);
  t.mock.method(shot.store, 'resolveAssetAbsolutePath', async () => {
    throw Object.assign(new Error('Read failed'), { code: 'EIO' });
  });
  shot.reject();
  await assert.rejects(shot.recover(), { code: 'EIO' });
});

test('manual lookup respects a newer job already owning the same frame', async t => {
  const shot = await pendingShot(t);
  await assert.rejects(shot.workflow, VideoPendingError);
  await shot.store.updateNode(...shot.ids, 'shot', { data: { lastJobId: 'new', status: 'queued' } });
  const before = await shot.read();
  shot.reject();
  await shot.recover();
  assert.deepEqual(await shot.read(), before);
  assert.equal(shot.requests(), 1);
});

test('two template frames sharing a placeholder use distinct cached files during lookup', async t => {
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(makeValidPng(++downloads))));
  const shot = await pendingShot(t, false, 'png', true);
  assert.equal(downloads, 2);
  shot.reject();
  await shot.recover();
  assert.equal(downloads, 2);
  assert.deepEqual((await shot.read()).data.rejectedImage, shot.order.imageInputs);
  await assert.rejects(shot.single, { code: 'input_image_rejected' });
  assert.equal(shot.requests(), 1);
});

test('an order superseded during polling cannot mark the frame rejected', async t => {
  const shot = await pendingShot(t);
  shot.reject(() => shot.store.addProjectCost(shot.ids[0], 0, { ...shot.order, supersededBy: 'replacement' }));
  await shot.recover();
  assert.equal((await shot.read()).data.rejectedImage, undefined);
  assert.equal(shot.requests(), 1);
});

for (const stop of ['cancel', 'sibling failure']) for (const route of ['recover', 'single'] as const) {
  test(stop + ' preserves order ownership for later ' + route, async t => {
    const shot = await pendingShot(t);
    if (stop === 'cancel') {
      shot.providers.recoverVideo = async (_order, _update, signal) => {
        assert.ok(shot.executor.cancelJob('workflow'));
        signal!.throwIfAborted();
        return undefined;
      };
      await assert.rejects(shot.executor.runWorkflow(...shot.ids, { all: true, jobId: 'workflow' }), /cancelled/i);
    } else {
      await failBeforeShot(shot);
    }
    const { data } = await shot.read();
    assert.notEqual(data.lastJobId, shot.order.jobId);
    shot.restart();
    shot.reject();
    if (route === 'recover') await shot.recover();
    else await assert.rejects(shot.single, { code: 'input_image_rejected' });
    assert.deepEqual((await shot.read()).data.rejectedImage, shot.order.imageInputs);
    await assert.rejects(shot.single, { code: 'input_image_rejected' });
    assert.equal(shot.requests(), 1);
  });
}

test('a key-only receipt cannot resolve a remote template from another project', async t => {
  const shot = await pendingShot(t, true);
  const asset = { ...shot.first, relativePath: 'remote/still.png', url: 'https://libtv-res.liblib.art/still.png' };
  await shot.store.addNode(...shot.ids, { id: 'source', type: 'image', data: { status: 'completed', outputAssets: [asset] } });
  await shot.store.updateNode(...shot.ids, 'shot', { data: { inputAssets: [] } });
  await shot.store.updateCanvas(...shot.ids, { edges: [{ id: 'e', source: 'source', target: 'shot' }] });
  const imageInputs = imageInputSnapshot(await shot.store.getCanvas(...shot.ids), await shot.read());
  assert.ok(imageInputs);
  await shot.store.addProjectCost(shot.ids[0], 0, { ...shot.order, imageInputs });
  shot.reject();
  await shot.recover();
  assert.equal((await shot.read()).data.rejectedImage, undefined);
});

async function failBeforeShot(shot: Awaited<ReturnType<typeof pendingShot>>) {
  await shot.store.addNode(...shot.ids, { id: 'sibling', type: 'image', data: { prompt: 'Draw' } });
  const canvas = await shot.store.getCanvas(...shot.ids);
  await shot.store.updateCanvas(...shot.ids, { nodes: canvas.nodes.reverse() });
  shot.providers.generateImage = async () => { throw new Error('Sibling failed'); };
  await assert.rejects(shot.executor.runWorkflow(...shot.ids, { all: true, concurrency: 1 }), /Sibling failed/);
}

for (const stop of ['sibling failure', 'preflight cancellation']) {
  test('duration change before ' + stop + ' preserves the original frame for manual recovery', async t => {
    const shot = await pendingShot(t);
    await shot.store.updateNode(...shot.ids, 'shot', { data: { durationSec: 10 } });
    if (stop === 'sibling failure') {
      await failBeforeShot(shot);
    } else {
      shot.providers.validateMediaBindings = async (_nodes, _signal, _contexts, workflowPreflight) => {
        if (!workflowPreflight) assert.ok(shot.executor.cancelJob('workflow'));
      };
      await assert.rejects(shot.executor.runWorkflow(...shot.ids, { all: true, jobId: 'workflow' }), /cancelled/i);
      shot.providers.validateMediaBindings = undefined;
    }
    assert.equal((await shot.read()).data.status, 'idle');
    shot.restart();
    shot.reject();
    await shot.recover();
    assert.deepEqual((await shot.read()).data.rejectedImage, shot.order.imageInputs);
    await assert.rejects(shot.single, { code: 'input_image_rejected' });
    assert.equal(shot.requests(), 1);
  });
}

for (const failure of ['generic', 'legacy', 'image']) for (const route of ['recover', 'workflow'] as const) {
  test(route + ' ignores superseded ' + failure + ' failure during polling', async t => {
    const shot = await pendingShot(t);
    const order = failure === 'legacy' ? { ...shot.order, imageInputs: undefined } : shot.order;
    if (failure === 'legacy') await shot.store.addProjectCost(shot.ids[0], 0, order);
    const before = await shot.read();
    shot.providers.recoverVideo = async (_order, update) => {
      await shot.store.addProjectCost(shot.ids[0], 0, { ...order, supersededBy: 'replacement' });
      await update('failed', 0, undefined, failure === 'generic' ? 'Failed' : 'input_image_rejected');
      return undefined;
    };
    if (route === 'recover') {
      await shot.recover();
      assert.deepEqual(await shot.read(), before);
    } else {
      await assert.rejects(shot.workflow, failure === 'generic' ? /Cloud task/ : { code: 'input_image_rejected' });
      const { data } = await shot.read();
      assert.equal(data.status, 'idle');
      assert.equal(data.errorCode, undefined);
      assert.equal(data.errorMessage, undefined);
      assert.equal(data.rejectedImage, undefined);
    }
    assert.equal(shot.requests(), 1);
  });
}

async function changedDuration(t: TestContext) {
  const shot = await pendingShot(t);
  await shot.store.updateNode(...shot.ids, 'shot', { data: { durationSec: 10 } });
  return shot;
}

for (const route of ['single', 'workflow'] as const) {
  for (const failure of ['image', 'generic']) {
    test(route + ' duration retry stops after superseded ' + failure + ' failure', async t => {
      const shot = await changedDuration(t);
      shot.providers.recoverVideo = async (order, update) => {
        await shot.store.addProjectCost(shot.ids[0], 0, { ...order, supersededBy: 'replacement' });
        await update('failed', 0, undefined, failure === 'image' ? 'input_image_rejected' : 'Failed');
        return undefined;
      };
      const result = await Promise.allSettled([shot[route]()]);
      assert.equal(shot.requests(), 1);
      const { data } = await shot.read();
      assert.equal(data.rejectedImage, undefined);
      assert.equal(data.errorCode, undefined);
      if (route === 'workflow') assert.equal(data.status, 'idle');
      assert.equal(result[0].status, 'rejected');
    });
  }

  for (const change of ['frame', 'bytes']) {
    test(route + ' duration retry submits fresh ' + change + ' after rejection during polling', async t => {
      const shot = await changedDuration(t);
      shot.reject(async () => change === 'frame' ? shot.change() : writeFile(shot.submittedFrame!, makeValidPng(2)));
      const generate = shot.providers.generateVideo;
      shot.providers.generateVideo = async input => {
        assert.deepEqual(await readFile(input.firstFramePath!), makeValidPng(2));
        return generate(input);
      };
      assert.equal((await shot[route]()).job.status, 'completed');
      const { data } = await shot.read();
      assert.equal(data.rejectedImage, undefined);
      assert.equal(data.errorCode, undefined);
      assert.equal(shot.requests(), 2);
    });
  }
}

test('duration retry never emits an intermediate workflow error', async t => {
  const shot = await changedDuration(t);
  const statuses: string[] = [];
  t.after(eventBus.subscribe(event => {
    if (event.canvasId === shot.ids[1] && event.type === 'node:updated' && event.nodeId === 'shot' && event.payload?.node) {
      statuses.push((event.payload.node as CanvasNode).data.status!);
    }
  }));
  shot.providers.recoverVideo = async (_order, update) => {
    await update('failed', 0, undefined, 'Failed');
    return undefined;
  };
  await shot.workflow();
  assert.ok(statuses.includes('completed'));
  assert.ok(!statuses.includes('error'), statuses.join(', '));
  assert.equal(shot.requests(), 2);
});

test('later level binds a video order created during the previous level', async t => {
  const shot = await pendingShot(t);
  await shot.store.addNode(...shot.ids, { id: 'text', type: 'text', data: { model: 'mock', prompt: 'Draft' } });
  await shot.store.addNode(...shot.ids, { id: 'sibling', type: 'image', data: { prompt: 'Draw' } });
  const canvas = await shot.store.getCanvas(...shot.ids);
  await shot.store.updateCanvas(...shot.ids, { nodes: canvas.nodes.reverse(),
    edges: ['sibling', 'shot'].map(target => ({ id: target, source: 'text', target })) });
  shot.providers.generateText = async () => {
    await shot.store.addProjectCost(shot.ids[0], 0, { ...shot.order, supersededBy: 'later' });
    await shot.store.addProjectCost(shot.ids[0], 0, { ...shot.order, id: 'later', jobId: 'later', taskId: 'new-task' });
    return { model: 'mock', text: 'Pan' };
  };
  shot.providers.generateImage = async () => { throw new Error('Sibling failed'); };
  await assert.rejects(shot.executor.runWorkflow(...shot.ids, { all: true, concurrency: 1 }), /Sibling failed/);
  const { data } = await shot.read();
  assert.deepEqual(data.videoOrderCheck, { orderId: 'later', jobId: data.lastJobId });
  shot.reject();
  await shot.executor.recoverVideoOrder(shot.ids[0], 'later');
  assert.deepEqual((await shot.read()).data.rejectedImage, shot.order.imageInputs);
});

for (const relativePath of ['remote\\still.png', '/remote/still.png']) {
  test('key-only lookup rejects normalized placeholder ' + relativePath, async t => {
    const shot = await pendingShot(t);
    const canvas = await shot.store.getCanvas(...shot.ids);
    const project = await shot.store.getProject(shot.ids[0]);
    const node = canvas.nodes[0];
    node.data.inputAssets = [{ ...shot.first, relativePath }];
    const imageInputs = imageInputSnapshot(canvas, node);
    assert.ok(imageInputs?.key.includes('remote/still.png'));
    assert.equal(await matchesOrderImages(shot.store, project, canvas, node, { ...shot.order, imageInputs }), false);
  });
}

for (const route of ['single', 'workflow'] as const) {
  test(route + ' duration retry blocks the rejected frame restored during polling', async t => {
    const shot = await changedDuration(t);
    await shot.change();
    shot.reject(() => shot.store.updateNode(...shot.ids, 'shot', { data: { inputAssets: [shot.first] } }));
    await assert.rejects(shot[route], { code: 'input_image_rejected' });
    assert.equal(shot.requests(), 1);
    assert.deepEqual((await shot.read()).data.rejectedImage, shot.order.imageInputs);
  });
}

test('handoff clears the previous video task before a missing frame breaks workflow retry', async t => {
  const shot = await changedDuration(t);
  await shot.store.updateNode(...shot.ids, 'shot', { data: { batchCount: 2 } });
  shot.reject(() => rm(shot.submittedFrame!));
  await assert.rejects(shot.workflow);
  const { data } = await shot.read();
  const child = shot.executor.listJobs(shot.ids[0]).find(j => j.nodeId === 'shot' && j.workflowJobId);
  assert.ok(child);
  assert.equal(shot.requests(), 1);
  assert.deepEqual([data.videoOrderCheck, data.batchWarning, child.videoTask], [undefined, 0, undefined]);
});
