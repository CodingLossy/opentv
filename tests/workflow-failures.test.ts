import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { imageInputSnapshot } from '../shared/rejected-image.ts';
import { toAssetRef } from '../server/projects/asset-paths.ts';
import { NodeValidationError } from '../shared/node-validation.ts';
import { VideoPendingError } from '../server/providers/errors.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { createOpenDesignTaskFailureError, OpenDesignMediaError, VideoSubmissionUnknownError } from '../server/providers/opendesign.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';
import { canvasFixture, loadUi } from './helpers/agent-context-fixture.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';

async function fixture(t: TestContext, type: 'image' | 'video' | 'audio', batchCount = 1) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'workflow-failures-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Station' });
  const ids = [project.id, canvas.id] as const;
  await store.addNode(...ids, { type, id: 'shot', data: {
    batchCount, prompt: 'Train', mode: type === 'video' ? 'text-to-video' : type === 'image' ? 'text-to-image' : undefined,
  } });
  const unexpected = async () => { throw new Error('Unexpected generation'); };
  const providers: ProviderGatewayLike = {
    generateVideo: unexpected, generateImage: unexpected, generateText: unexpected, generateAudio: unexpected,
  };
  const executor = new WorkflowExecutor(store, providers);
  const run = async () => {
    await assert.rejects(executor.runWorkflow(...ids, { all: true }));
    return executor.listJobs().find(j => j.kind === 'workflow')!;
  };
  return { root, store, ids, providers, run, executor };
}

for (const type of ['image', 'video'] as const) {
  for (const [count, failAt] of [[2, 2], [2, 1], [1, 1]]) {
    test(type + ' batch of ' + count + ' rejected at item ' + failAt, async t => {
      const { root, store, ids, providers, run, executor } = await fixture(t, type, count);
      let calls = 0;
      providers.generateImage = providers.generateVideo = async () => {
        if (++calls === failAt) throw new OpenDesignMediaError(type, 402, 'insufficient_balance');
        const output = type === 'video' ? { buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }
          : { buffer: VALID_PNG_BUFFER, mimeType: 'image/png' };
        return { outputs: [output], model: 'mock' };
      };
      const job = await run();
      assert.equal(calls, failAt);
      const node = (await store.getCanvas(...ids)).nodes[0];
      assert.equal(node.data.status, 'error');
      const assets = await store.listAssets(ids[0]);
      assert.equal(assets.filter(a => a.source === 'generated' && a.nodeId === 'shot').length, failAt - 1);
      const expected = failAt === 2 ? 2 : 0;
      assert.equal(executor.getJob(node.data.lastJobId!)?.batchWarning, expected);
      assert.equal(job.nodeFailures?.[0].batchWarning, expected);
      assert.equal(job.nodeFailures?.[0].reason, 'balance');
      const reopened = new ProjectStore(root);
      const saved = (await reopened.getCanvas(...ids)).nodes[0].data;
      assert.equal(saved.batchWarning ?? 0, expected);
    });
  }
}

for (const outcome of ['failed', 'rejected', 'timeout'] as const) test('video order ' + outcome, async t => {
  const { store, ids, providers, run } = await fixture(t, 'video');
  const frame = toAssetRef(await store.saveAssetBuffer(ids[0], {
    filename: 'frame.png', kind: 'image', role: 'first_frame', buffer: VALID_PNG_BUFFER,
  }));
  await store.updateNode(...ids, 'shot', { data: { mode: 'image-to-video', inputAssets: [frame] } });
  const canvas = await store.getCanvas(...ids);
  const imageInputs = imageInputSnapshot(canvas, canvas.nodes[0]);
  assert.ok(imageInputs);
  await store.addProjectCost(ids[0], 0, { id: 'order', jobId: 'old', taskId: 'task', canvasId: ids[1], nodeId: 'shot',
    accountHash: 'fixture', status: outcome === 'timeout' ? 'failed' : 'pending', waitTimedOut: outcome === 'timeout',
    imageInputs, take: { id: 'take', createdAt: 'now', prompt: 'Train', mode: 'image-to-video' } });
  providers.recoverVideo = async (_order, update) => {
    await update('failed', 0, undefined, outcome === 'rejected' ? 'input_image_rejected' : undefined);
    return undefined;
  };
  const job = await run();
  const node = (await store.getCanvas(...ids)).nodes[0];
  if (outcome === 'rejected') {
    assert.equal(node.data.errorCode, 'input_image_rejected');
    assert.equal(node.data.rejectedImage?.key, imageInputs.key);
  }
  assert.equal(job.nodeFailures?.[0].reason, outcome === 'timeout' ? 'order' : outcome === 'rejected' ? 'policy' : 'other');
  assert.equal(job.nodeFailures?.[0].taskId, 'task');
});

for (const [label, error, reason] of [
  ['timeout', new Error('Network timeout'), 'network'],
  ['unknown charge', new VideoSubmissionUnknownError(), 'order'],
  ['unconfirmed submission', new OpenDesignMediaError('video', 409, 'request_state_unknown'), 'order'],
] as const) {
  test('a saved first video cannot hide a later ' + label, async t => {
    const { store, ids, providers, run } = await fixture(t, 'video', 2);
    let calls = 0;
    providers.generateVideo = async input => {
      if (++calls === 2) throw error;
      await input.onReceipt!({ taskId: 'first', status: 'succeeded', modelId: 'video', accountHash: 'fixture' });
      return { outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }], model: 'video' };
    };
    const job = await run();
    assert.equal(calls, 2);
    assert.equal((await store.getProject(ids[0])).videoOrders?.[0].status, 'saved');
    assert.equal((await store.getCanvas(...ids)).nodes[0].data.takeHistory?.length, 1);
    assert.equal(job.nodeFailures?.[0].reason, reason);
    assert.equal(job.nodeFailures?.[0].batchWarning, 2);
  });
}

test('missing input keeps the original idle status, generic validation is not missing input', async t => {
  const { store, ids, providers, executor } = await fixture(t, 'image');
  await store.addNode(...ids, { id: 'missing', type: 'image', data: { mode: 'image-to-image', prompt: 'No source' } });
  providers.generateImage = async () => { throw new NodeValidationError('Unrecognized option'); };
  const { canvas, job } = await executor.runWorkflow(...ids, { all: true, stopOnError: false });
  assert.equal(canvas.nodes.find(n => n.id === 'missing')!.data.status, 'idle');
  assert.deepEqual(Object.fromEntries(job.nodeFailures!.map(f => [f.nodeId, f.reason])), { missing: 'input', shot: 'other' });
});

test('an ambiguous first dispatch still warns and does not invent a cause', async t => {
  const { run, providers } = await fixture(t, 'image', 4);
  providers.generateImage = async () => { throw new Error('Unexpected response'); };
  const job = await run();
  assert.equal(job.nodeFailures?.[0].reason, 'other');
  assert.equal(job.nodeFailures?.[0].batchWarning, 4);
});

test('a later single-node failure replaces a prior skip without consulting job history', async t => {
  const { ids, store, providers, executor } = await fixture(t, 'image', 2);
  await store.updateNode(...ids, 'shot', { data: { status: 'error', batchWarning: 0 } });
  providers.generateImage = async () => { throw new Error('Network timeout'); };
  await assert.rejects(executor.runNode(...ids, 'shot'), /Network timeout/);
  assert.equal((await store.getCanvas(...ids)).nodes[0].data.batchWarning, 2);
});

for (const status of ['saved', 'failed'] as const) test(status + ' historical timeout does not explain unrelated validation', async t => {
  const { ids, store, run, executor } = await fixture(t, 'video');
  await store.addProjectCost(ids[0], 0, { id: 'old', taskId: 'stale', canvasId: ids[1], nodeId: 'shot',
    accountHash: 'fixture', status, waitTimedOut: true,
    take: { id: 'old', createdAt: 'now', prompt: 'Train', mode: 'image-to-video' } });
  t.mock.method(executor, 'runNode', async () => { throw new NodeValidationError('Node busy'); });
  const job = await run();
  assert.equal(job.nodeFailures?.[0].reason, 'other');
  assert.equal(job.nodeFailures?.[0].taskId, undefined);
});

test('a skipped batch with an earlier job has no charge warning after jobs expire', async t => {
  const { ids, store, providers, executor } = await fixture(t, 'image', 2);
  await store.addNode(...ids, { id: 'next', type: 'image', data: {
    lastJobId: 'older', batchCount: 3, prompt: 'Next', mode: 'image-to-image',
  } });
  await store.updateCanvas(...ids, { edges: [{ id: 'e', source: 'shot', target: 'next' }] });
  providers.generateImage = async () => { throw new Error('Timeout'); };
  const { job } = await executor.runWorkflow(...ids, { all: true, stopOnError: false });
  assert.equal(job.nodeFailures?.find(f => f.nodeId === 'next')?.reason, 'skipped');
  const data = (await store.getCanvas(...ids)).nodes.find(n => n.id === 'next')!.data;
  assert.equal(data.batchWarning, 0);
});

test('local rejection before taking ownership cannot inherit a previous batch warning', async t => {
  const { ids, store, providers, executor } = await fixture(t, 'video', 2);
  const frame = await store.saveAssetBuffer(ids[0], {
    filename: 'frame.png', kind: 'image', role: 'first_frame', buffer: VALID_PNG_BUFFER,
  });
  await store.updateNode(...ids, 'shot', { data: {
    mode: 'image-to-video', inputAssets: [frame], lastJobId: 'older',
    rejectedImage: { key: JSON.stringify([JSON.stringify([null, frame.relativePath])]) },
  } });
  let calls = 0;
  providers.generateVideo = async () => { calls++; throw new Error('Unexpected generation'); };
  await assert.rejects(executor.runNode(...ids, 'shot'), { code: 'input_image_rejected' });
  assert.equal(calls, 0);
  const data = (await store.getCanvas(...ids)).nodes[0].data;
  assert.equal(data.lastJobId, 'older');
  assert.equal(data.batchWarning, 0);
});

test('late running saves retain the server charge decision after the job expires', async t => {
  const { ids, store, providers, executor, run } = await fixture(t, 'image', 2);
  providers.generateImage = async () => { throw new OpenDesignMediaError('image', 402, 'insufficient_balance'); };
  await run();
  const current = await store.getCanvas(...ids);
  const incoming = structuredClone(current.nodes);
  incoming[0].data.status = 'running';
  incoming[0].data.batchWarning = 2;
  const [merged] = executor.mergeClientCanvasNodes(current, incoming);
  assert.equal(merged.data.status, 'error');
  assert.equal(merged.data.batchWarning, 0);
});

for (const [code, reason, cost, warning] of [
  ['input_image_rejected', 'policy', undefined, 0],
  ['insufficient_balance', 'balance', 0, 0],
  ['input_image_rejected', 'policy', 0.1, 2],
  ['internal_error', 'other', undefined, 2],
] as const) test(`poll failure ${code} with actual cost ${cost}`, async t => {
  const { store, ids, providers, run } = await fixture(t, 'video', 2);
  let calls = 0;
  providers.generateVideo = async input => {
    calls++;
    const receipt = { taskId: 'polled', accountHash: 'fixture', modelId: 'video' };
    await input.onReceipt!({ ...receipt, status: 'pending' });
    await input.onReceipt!({ ...receipt, status: 'failed', actualCostUsd: cost });
    throw createOpenDesignTaskFailureError('video', 'failed', { code });
  };
  const job = await run();
  assert.equal(calls, 1);
  assert.equal((await store.getCanvas(...ids)).nodes[0].data.batchWarning, warning);
  assert.equal(job.nodeFailures?.[0].batchWarning, warning);
  assert.equal(job.nodeFailures?.[0].reason, reason);
});

for (const superseded of [false, true]) test('saving a recovered take with superseded = ' + superseded, async t => {
  const { store, ids, providers, executor } = await fixture(t, 'video', 2);
  const videoOrderCheck = { jobId: 'new', orderId: superseded ? 'active' : 'old' };
  await store.updateNode(...ids, 'shot', { data: { status: 'error', lastJobId: 'new', batchWarning: 2, videoOrderCheck } });
  await store.addProjectCost(ids[0], 0, { id: 'old', taskId: 'old', canvasId: ids[1], nodeId: 'shot',
    accountHash: 'fixture', status: 'pending', supersededBy: superseded ? 'new' : undefined,
    take: { id: 'take', createdAt: 'now', prompt: 'Train', mode: 'text-to-video' } });
  providers.recoverVideo = async () => VALID_MP4_BUFFER;
  await executor.recoverVideoOrder(ids[0], 'old');
  const { data } = (await store.getCanvas(...ids)).nodes[0];
  assert.equal(data.takeHistory?.length, 1);
  assert.equal(data.status, superseded ? 'error' : 'completed');
  assert.equal(data.batchWarning, superseded ? 2 : undefined);
  assert.deepEqual(data.videoOrderCheck, superseded ? videoOrderCheck : undefined);
});

test('downstream batch warnings clear while the first level runs', async t => {
  const { store, ids, providers, executor } = await fixture(t, 'image');
  await store.addNode(...ids, { id: 'next', type: 'image', data: { prompt: 'Next', mode: 'image-to-image' } });
  await store.updateNode(...ids, 'next', { data: { status: 'error', errorMessage: 'timeout', batchWarning: 2 } });
  await store.updateCanvas(...ids, { edges: [{ id: 'e', source: 'shot', target: 'next' }] });
  let warning: number | undefined = -1;
  providers.generateImage = async () => {
    warning = (await store.getCanvas(...ids)).nodes.find(n => n.id === 'next')!.data.batchWarning;
    throw new Error('stop');
  };
  await assert.rejects(executor.runWorkflow(...ids, { all: true }));
  assert.equal(warning, undefined);
});

for (const scope of ['node', 'workflow']) test(scope + ' clears the warning optimistically and restores it on validation failure', async t => {
  const { store, api, ApiError } = await loadUi(t);
  const shot = { id: 'shot', type: 'image', position: { x: 0, y: 0 }, data: {
    label: 'Shot', nodeType: 'image', prompt: 'Train', status: 'error', mode: 'text-to-image', batchCount: 2,
    errorMessage: 'Network timeout', batchWarning: 2, model: 'local/minimax-h3-image', providerId: 'local-minimax-h3',
  } };
  store.setState({ activeProjectId: 'p', activeCanvasId: 'a', projects: [{ id: 'p' }], pushToast: () => {},
    canvases: { 'p:a': { ...canvasFixture(), nodes: [shot] } } });
  const data = () => store.getState().canvases['p:a'].nodes[0].data;
  let warning: number | undefined = -1;
  api.saveCanvas = async (_: string, doc: unknown) => doc;
  api.runNode = api.runWorkflow = async () => {
    warning = data().batchWarning;
    throw new ApiError('Missing input', 400, { code: 'node_validation_error' });
  };
  if (scope === 'node') await store.getState().runNode('shot');
  else await store.getState().runWorkflow({ all: true });
  assert.equal(warning, undefined);
  assert.equal(data().batchWarning, 2);
  assert.equal(data().status, 'error');
});

test('upstream skips are localized and ordinary timeout guidance stays intact', () => {
  const skipped = '上游节点未完成，已跳过。请先重试失败的上游节点。';
  assert.equal(formatUserError(skipped, 'zh-CN'), skipped);
  assert.match(formatUserError(skipped, 'en-US'), /upstream node/i);
  assert.match(formatUserError(skipped, 'ja-JP'), /上流/);
  assert.match(formatUserError(skipped, 'ko-KR'), /노드/);
  assert.match(formatUserError('timeout', 'zh-CN'), /请点击重试/);
  assert.match(formatUserError('timeout', 'en-US'), /Please try again/);
});

for (const via of ['check', 'workflow']) test('first video refused after timeout via ' + via, async t => {
  const { store, ids, providers, executor, run } = await fixture(t, 'video', 2);
  let submissions = 0;
  providers.generateVideo = async input => {
    submissions++;
    await input.onReceipt!({ taskId: 'first', modelId: 'video', accountHash: 'fixture', status: 'pending', waitTimedOut: true });
    throw new VideoPendingError('first', true);
  };
  providers.recoverVideo = async (_order, update) => {
    await update('failed', 0, undefined, 'input_image_rejected');
    return undefined;
  };
  await run();
  const [order] = (await store.getProject(ids[0])).videoOrders!;
  if (via === 'check') await executor.recoverVideoOrder(ids[0], order.id);
  else await assert.rejects(executor.runWorkflow(...ids, { all: true }));
  assert.equal(submissions, 1);
  assert.equal((await store.getCanvas(...ids)).nodes[0].data.batchWarning, 0);
});

for (const owner of ['current', 'current without first receipt', 'superseded', 'another job']) test('late failed order after workflow check with ' + owner, async t => {
  const { store, ids, providers, run } = await fixture(t, 'video', 2);
  let submissions = 0, checks = 0;
  providers.generateVideo = async input => {
    const receipt = { taskId: 'video-' + ++submissions, modelId: 'video', accountHash: 'fixture' };
    if (submissions === 1) {
      if (owner !== 'current without first receipt') await input.onReceipt!({ ...receipt, status: 'succeeded', actualCostUsd: 1 });
      return { outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }], model: 'video' };
    }
    await input.onReceipt!({ ...receipt, status: 'pending', waitTimedOut: true });
    throw new VideoPendingError(receipt.taskId, true);
  };
  providers.recoverVideo = async (order, update) => {
    assert.equal(order.taskId, 'video-2');
    if (++checks === 2) await update('failed', 0, undefined, 'input_image_rejected');
    return undefined;
  };
  await run();
  await run();
  const order = (await store.getProject(ids[0])).videoOrders!.at(-1)!;
  const read = async () => (await store.getCanvas(...ids)).nodes[0].data;
  const waiting = await read();
  assert.equal(waiting.status, 'waiting');
  assert.notEqual(waiting.lastJobId, order.jobId);
  if (owner === 'another job') await store.updateNode(...ids, 'shot', { data: { lastJobId: 'newer' } });
  if (owner === 'superseded') await store.addProjectCost(ids[0], 0, { ...order, supersededBy: 'replacement' });
  const before = await read();
  const restarted = new WorkflowExecutor(store, providers);
  assert.equal((await restarted.recoverVideoOrder(ids[0], order.id)).status, 'failed');
  assert.equal(submissions, 2);
  assert.equal(checks, 2);
  const after = await read();
  if (owner === 'superseded' || owner === 'another job') return assert.deepEqual(after, before);
  assert.equal(after.status, 'error');
  assert.equal(after.lastJobId, waiting.lastJobId);
  assert.equal(after.errorCode, 'input_image_rejected');
  assert.equal(after.batchWarning, 2);
  assert.equal(after.takeHistory?.length, 1);
});

for (const count of [1, 2]) test('an order arriving during preflight has ' + (count - 1) + ' earlier paid takes', async t => {
  const { executor, ids, providers, store } = await fixture(t, 'video', 2);
  let submissions = 0, checks = 0;
  providers.generateVideo = async input => {
    const receipt = { taskId: 'task-' + ++submissions, modelId: 'video', accountHash: 'fixture' };
    if (submissions < count) {
      await input.onReceipt!({ ...receipt, status: 'succeeded', actualCostUsd: 1 });
      return { outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }], model: 'video' };
    }
    await input.onReceipt!({ ...receipt, status: 'pending', waitTimedOut: true });
    throw new VideoPendingError(receipt.taskId, true);
  };
  providers.validateMediaBindings = async () => {
    providers.validateMediaBindings = undefined;
    if (count === 1) await store.updateNode(...ids, 'shot', { data: { batchCount: 1 } });
    await assert.rejects(executor.runNode(...ids, 'shot', { jobId: 'other' }), VideoPendingError);
    if (count === 1) await store.updateNode(...ids, 'shot', { data: { batchCount: 2 } });
  };
  providers.recoverVideo = async (order, update) => {
    checks++;
    assert.equal(order.id, 'other');
    await update('failed', 0, undefined, 'input_image_rejected');
    return undefined;
  };
  await assert.rejects(executor.runNode(...ids, 'shot', { jobId: 'check' }), { code: 'input_image_rejected' });
  assert.equal(submissions, count);
  assert.equal(checks, 1);
  const warning = count === 1 ? 0 : 2;
  assert.equal(executor.getJob('check')?.batchWarning, warning);
  assert.equal((await store.getCanvas(...ids)).nodes[0].data.batchWarning, warning);
});

test('image node stopped before parent workflow retains charge warning without videoDispatch', async t => {
  const { executor, ids, providers } = await fixture(t, 'image', 1);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  providers.generateImage = async input => {
    calls++;
    await input.beforeDispatch?.();
    entered.resolve();
    await release.promise;
    throw new Error('aborted');
  };
  let wfId = '';
  const wf = assert.rejects(
    executor.runWorkflow(...ids, { all: true, onWorkflowStarted: id => { wfId = id; } }),
  );
  await entered.promise;
  const child = executor.listJobs(ids[0]).find(j => j.workflowJobId === wfId);
  assert.ok(child);
  assert.equal(child.dispatched, true);
  assert.equal(child.videoDispatch, undefined);
  assert.equal(executor.cancelJob(child.id), true);
  assert.match(executor.getJob(child.id)?.message ?? '', /Charges may still apply/i);

  assert.equal(executor.cancelJob(wfId), true);
  const wfJob = executor.getJob(wfId)!;
  assert.equal(wfJob.dispatched, true);
  assert.equal(wfJob.cancelledSummary?.stoppedDispatched, 1);
  assert.match(wfJob.message ?? '', /Charges may still apply/i);
  release.resolve();
  await wf;
  assert.equal(calls, 1);
});

test('parent workflow stopped directly while image child is dispatched retains charge warning', async t => {
  const { executor, ids, providers } = await fixture(t, 'image', 1);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  providers.generateImage = async input => {
    await input.beforeDispatch?.();
    entered.resolve();
    await release.promise;
    throw new Error('aborted');
  };
  let wfId = '';
  const wf = assert.rejects(
    executor.runWorkflow(...ids, { all: true, onWorkflowStarted: id => { wfId = id; } }),
  );
  await entered.promise;
  assert.equal(executor.cancelJob(wfId), true);
  const wfJob = executor.getJob(wfId)!;
  assert.equal(wfJob.dispatched, true);
  assert.equal(wfJob.cancelledSummary?.stoppedDispatched, 1);
  assert.match(wfJob.message ?? '', /Charges may still apply/i);
  release.resolve();
  await wf;
});

test('audio node stopped after beforeDispatch retains charge warning', async t => {
  const { executor, ids, providers } = await fixture(t, 'audio', 1);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  providers.generateAudio = async input => {
    await input.beforeDispatch?.();
    entered.resolve();
    await release.promise;
    throw new Error('aborted');
  };
  const run = assert.rejects(executor.runNode(...ids, 'shot', { jobId: 'aud-1' }));
  await entered.promise;
  assert.equal(executor.cancelJob('aud-1'), true);
  const job = executor.getJob('aud-1')!;
  assert.equal(job.dispatched, true);
  assert.match(job.message ?? '', /Charges may still apply/i);
  release.resolve();
  await run;
});

test('cancelling an image workflow before dispatch or after onDispatchRejected preserves no-charge message', async t => {
  const { executor, ids, providers } = await fixture(t, 'image', 1);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  providers.generateImage = async input => {
    await input.beforeDispatch?.();
    input.onDispatchRejected?.();
    entered.resolve();
    await release.promise;
    throw new Error('aborted');
  };
  let wfId = '';
  const wf = assert.rejects(
    executor.runWorkflow(...ids, { all: true, onWorkflowStarted: id => { wfId = id; } }),
  );
  await entered.promise;
  assert.equal(executor.cancelJob(wfId), true);
  const wfJob = executor.getJob(wfId)!;
  assert.equal(wfJob.dispatched, undefined);
  assert.equal(wfJob.cancelledSummary?.stoppedDispatched, 0);
  assert.equal(wfJob.message, '已取消');
  release.resolve();
  await wf;
});

test('cancelling a local-only generation keeps job and workflow exempt from charge warnings', async t => {
  const cases: Array<{ model?: string; providerId?: string }> = [
    { model: 'local/minimax-h3-ncnn', providerId: 'local-video' },
    { model: 'local-h3', providerId: 'local-minimax-h3' },
    { model: 'minimax-h3-local', providerId: 'local-minimax-h3' },
    { model: 'LOCAL-H3', providerId: 'local-minimax-h3' },
    { model: undefined, providerId: 'local-minimax-h3' },
  ];
  for (const data of cases) {
    const { executor, ids, providers, store } = await fixture(t, 'video', 1);
    await store.updateNode(...ids, 'shot', { data });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    providers.generateVideo = async input => {
      await input.beforeDispatch?.();
      entered.resolve();
      await release.promise;
      throw new Error('aborted');
    };
    let wfId = '';
    const wf = assert.rejects(
      executor.runWorkflow(...ids, { all: true, onWorkflowStarted: id => { wfId = id; } }),
    );
    await entered.promise;
    const child = executor.listJobs(ids[0]).find(j => j.workflowJobId === wfId);
    assert.ok(child);
    assert.equal(child.dispatched, undefined);
    // Cancel child job first, then cancel its workflow.
    assert.equal(executor.cancelJob(child.id), true);
    assert.equal(executor.getJob(child.id)?.message, '已取消');
    assert.equal(executor.cancelJob(wfId), true);
    const wfJob = executor.getJob(wfId)!;
    assert.equal(wfJob.dispatched, undefined);
    assert.equal(wfJob.cancelledSummary?.stoppedDispatched, 0);
    assert.equal(wfJob.message, '已取消');
    release.resolve();
    await wf;
  }
});

test('isLocalOnlyDispatch rejects remote providers and submitted jobs', async () => {
  const { isLocalOnlyDispatch } = await import('../server/workflows/cancellation.ts');
  assert.equal(isLocalOnlyDispatch('local-h3', 'local-minimax-h3'), true);
  assert.equal(isLocalOnlyDispatch('LOCAL-H3', 'local-minimax-h3'), true);
  assert.equal(isLocalOnlyDispatch(undefined, 'local-minimax-h3'), true);
  assert.equal(isLocalOnlyDispatch('local-h3', undefined), true);
  assert.equal(isLocalOnlyDispatch('local/custom', undefined), true);
  assert.equal(isLocalOnlyDispatch('local-h3', 'atlascloud'), false);
  assert.equal(isLocalOnlyDispatch('local/minimax-h3-fl2va', 'openai-compatible'), false);
  assert.equal(isLocalOnlyDispatch('local-h3', 'local-minimax-h3', true), false);
  // Resolved provider kind takes precedence: custom local-video IDs and stale remote hints
  // that resolve to a local-video provider are local-only, whereas any non-local resolved kind
  // or submitted order stays billable.
  assert.equal(isLocalOnlyDispatch('local/minimax-h3-fl2va', 'studio', false, 'local-video'), true);
  assert.equal(isLocalOnlyDispatch('local/minimax-h3-fl2va', 'atlascloud', false, 'local-video'), true);
  assert.equal(isLocalOnlyDispatch('local/minimax-h3-fl2va', 'opendesign-account', false, 'local-video'), true);
  assert.equal(isLocalOnlyDispatch(undefined, 'studio', false, 'local-video'), true);
  assert.equal(isLocalOnlyDispatch('local/minimax-h3-fl2va', 'local-minimax-h3', false, 'atlascloud'), false);
  assert.equal(isLocalOnlyDispatch('local-h3', 'studio', false, 'openai-compatible'), false);
  assert.equal(isLocalOnlyDispatch('local/minimax-h3-fl2va', 'studio', true, 'local-video'), false);
});

async function startLocalTelaFixture(
  t: TestContext,
  opts: { completeBeforePause?: number } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'workflow-local-tela-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let submissions = 0;
  let paused = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  const completeBeforePause = opts.completeBeforePause ?? 0;

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/tela/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    if (req.method === 'GET' && pathname === '/clip.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.end(VALID_MP4_BUFFER);
      return;
    }
    if (req.method === 'POST' && pathname === '/tela/v1/videos') {
      submissions += 1;
      const id = `tela-job-${submissions}`;
      if (submissions <= completeBeforePause) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, status: 'completed', url: '/clip.mp4' }));
        return;
      }
      paused.resolve();
      void release.promise.then(() => {
        if (!res.writableEnded) {
          res.writeHead(202, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id, status: 'queued' }));
        }
      });
      return;
    }
    if (req.method === 'DELETE' && pathname.startsWith('/tela/v1/videos/')) {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tela/v1`;
  const configPath = path.join(root, 'config.json');
  await writeFile(
    configPath,
    JSON.stringify({
      providers: [
        {
          id: 'studio',
          name: 'Studio Local Tela',
          kind: 'local-video',
          enabled: true,
          baseUrl,
          notes: 'engine=tela',
        },
      ],
    }),
  );
  const service = new ProviderService(configPath);
  const store = new ProjectStore(path.join(root, 'projects'));
  const { project, canvas } = await store.createProject({ name: 'Tela Studio' });
  const ids = [project.id, canvas.id] as const;
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  t.after(async () => {
    executor.close();
    release.resolve();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return {
    store,
    ids,
    service,
    executor,
    get paused() { return paused.promise; },
    release() { release.resolve(); },
    resetPause() {
      paused = Promise.withResolvers<void>();
      release = Promise.withResolvers<void>();
    },
    get submissions() { return submissions; },
  };
}

test('stopping local Tela H3 with custom provider ID or stale remote provider hint reports no charge in both cancel orders', async t => {
  const scenarios: Array<{ label: string; providerId?: string; cancelOrder: 'child-first' | 'workflow-first' }> = [
    { label: 'custom studio ID (child-first)', providerId: 'studio', cancelOrder: 'child-first' },
    { label: 'custom studio ID (workflow-first)', providerId: 'studio', cancelOrder: 'workflow-first' },
    { label: 'stale atlascloud hint (child-first)', providerId: 'atlascloud', cancelOrder: 'child-first' },
    { label: 'stale opendesign hint (workflow-first)', providerId: 'opendesign-account', cancelOrder: 'workflow-first' },
  ];
  for (const scenario of scenarios) {
    const f = await startLocalTelaFixture(t);
    await f.store.addNode(...f.ids, {
      type: 'video',
      id: 'shot',
      data: {
        prompt: 'Harbor dawn',
        mode: 'text-to-video',
        model: 'local/minimax-h3-fl2va',
        providerId: scenario.providerId,
      },
    });
    let wfId = '';
    const wf = assert.rejects(
      f.executor.runWorkflow(...f.ids, { all: true, onWorkflowStarted: id => { wfId = id; } }),
    );
    await f.paused;
    const child = f.executor.listJobs(f.ids[0]).find(j => j.workflowJobId === wfId);
    assert.ok(child, scenario.label);
    assert.equal(child.dispatched, undefined, scenario.label);
    if (scenario.cancelOrder === 'child-first') {
      assert.equal(f.executor.cancelJob(child.id), true, scenario.label);
      assert.equal(f.executor.getJob(child.id)?.message, '已取消', scenario.label);
      assert.equal(f.executor.cancelJob(wfId), true, scenario.label);
    } else {
      assert.equal(f.executor.cancelJob(wfId), true, scenario.label);
    }
    const wfJob = f.executor.getJob(wfId)!;
    assert.equal(wfJob.dispatched, undefined, scenario.label);
    assert.equal(wfJob.cancelledSummary?.stoppedDispatched, 0, scenario.label);
    assert.equal(wfJob.message, '已取消', scenario.label);
    f.release();
    await wf;
  }
});

test('stopping on the fourth video of a custom local Tela batch reports no charge and keeps first three saved takes', async t => {
  const { currentGeneration } = await import('../server/generation-tracking.ts');
  const f = await startLocalTelaFixture(t);
  await f.store.addNode(...f.ids, {
    type: 'video',
    id: 'shot',
    data: {
      batchCount: 4,
      prompt: 'Harbor batch',
      mode: 'text-to-video',
      model: 'local/minimax-h3-fl2va',
      providerId: 'studio',
    },
  });
  const baseAdapter = createWorkflowProviderAdapter(f.service);
  let attempt = 0;
  const adapter: ProviderGatewayLike = {
    ...baseAdapter,
    generateVideo: async input => {
      attempt += 1;
      if (attempt <= 3) {
        currentGeneration()?.resolved('local/minimax-h3-fl2va', 'studio', 'local-video');
        await input.beforeDispatch?.();
        return {
          outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }],
          model: 'local/minimax-h3-fl2va',
          providerId: 'studio',
        };
      }
      return baseAdapter.generateVideo(input);
    },
  };
  const executor = new WorkflowExecutor(f.store, adapter);
  t.after(() => executor.close());
  let wfId = '';
  let earlyError: unknown;
  const wf = executor.runWorkflow(...f.ids, { all: true, onWorkflowStarted: id => { wfId = id; } });
  const wfSettled = wf.then(() => { earlyError = new Error('workflow resolved unexpectedly'); }, err => { earlyError = err; });
  await Promise.race([f.paused, wfSettled]);
  if (earlyError) throw earlyError;
  assert.equal(attempt, 4);
  assert.equal(f.submissions, 1);
  const child = executor.listJobs(f.ids[0]).find(j => j.workflowJobId === wfId);
  assert.ok(child);
  assert.equal(child.dispatched, undefined);
  assert.equal(executor.cancelJob(child.id), true);
  assert.equal(executor.getJob(child.id)?.message, '已取消');
  assert.equal(executor.cancelJob(wfId), true);
  const wfJob = executor.getJob(wfId)!;
  assert.equal(wfJob.dispatched, undefined);
  assert.equal(wfJob.cancelledSummary?.stoppedDispatched, 0);
  assert.equal(wfJob.message, '已取消');
  f.release();
  await assert.rejects(wf);
  const savedNode = (await f.store.getCanvas(...f.ids)).nodes.find(n => n.id === 'shot');
  assert.equal(savedNode?.data.takeHistory?.length, 3);
  const generatedAssets = (await f.store.listAssets(f.ids[0])).filter(a => a.source === 'generated' && a.nodeId === 'shot');
  assert.equal(generatedAssets.length, 3);
});

test('mixed workflow with local Tela video and submitted remote image retains remote charge warning even after remote child record expires', { timeout: 10_000 }, async t => {
  const f = await startLocalTelaFixture(t);
  await f.store.addNode(...f.ids, {
    type: 'video',
    id: 'local-shot',
    data: {
      prompt: 'Harbor local',
      mode: 'text-to-video',
      model: 'local/minimax-h3-fl2va',
      providerId: 'studio',
    },
  });
  await f.store.addNode(...f.ids, {
    type: 'image',
    id: 'remote-shot',
    data: {
      prompt: 'Harbor remote',
      mode: 'text-to-image',
      model: 'remote/img',
      providerId: 'atlascloud',
    },
  });
  const baseAdapter = createWorkflowProviderAdapter(f.service);
  const remoteEntered = Promise.withResolvers<void>();
  const remoteRelease = Promise.withResolvers<void>();
  const adapter: ProviderGatewayLike = {
    ...baseAdapter,
    validateMediaBindings: undefined,
    isAccountImage: undefined,
    generateImage: async input => {
      await input.beforeDispatch?.();
      remoteEntered.resolve();
      await remoteRelease.promise;
      throw new Error('aborted');
    },
  };
  const executor = new WorkflowExecutor(f.store, adapter, { ttlMs: 10 });
  t.after(() => executor.close());
  let wfId = '';
  let earlyError: unknown;
  const wf = executor.runWorkflow(...f.ids, { all: true, onWorkflowStarted: id => { wfId = id; } });
  const wfSettled = wf.then(() => { earlyError = new Error('workflow resolved unexpectedly'); }, err => { earlyError = err; });
  await Promise.race([Promise.all([f.paused, remoteEntered.promise]), wfSettled]);
  if (earlyError) throw earlyError;
  const children = executor.listJobs(f.ids[0]).filter(j => j.workflowJobId === wfId);
  const localChild = children.find(j => j.nodeId === 'local-shot');
  const remoteChild = children.find(j => j.nodeId === 'remote-shot');
  assert.ok(localChild && remoteChild);
  assert.equal(localChild.dispatched, undefined);
  assert.equal(remoteChild.dispatched, true);

  // Retention starts when the cancelled child finishes, which can lag provider release.
  const remoteExpired = Promise.withResolvers<void>();
  executor.onForget = id => {
    if (id === remoteChild.id) remoteExpired.resolve();
  };
  assert.equal(executor.cancelJob(remoteChild.id), true);
  assert.match(executor.getJob(remoteChild.id)?.message ?? '', /Charges may still apply/i);
  remoteRelease.resolve();
  await remoteExpired.promise;
  assert.equal(executor.getJob(remoteChild.id), undefined);

  assert.equal(executor.cancelJob(wfId), true);
  const wfJob = executor.getJob(wfId)!;
  assert.equal(wfJob.dispatched, true);
  assert.equal(wfJob.cancelledSummary?.stoppedDispatched, 1);
  assert.match(wfJob.message ?? '', /Charges may still apply/i);
  f.release();
  await assert.rejects(wf);
});

test('mixed workflow prefers active videoDispatch workspace over generic dispatched image child', async () => {
  const { summarizeWorkflowCancellation } = await import('../server/workflows/cancellation.ts');
  const base = { projectId: 'p', canvasId: 'c', kind: 'node' as const, progress: 0, startedAt: '2026-01-01T00:00:00Z', status: 'running' as const };
  const summary = summarizeWorkflowCancellation([
    { ...base, id: 'img-1', dispatched: true },
    { ...base, id: 'vid-1', dispatched: true, videoDispatch: { status: 'submitting', workspaceId: 'ws-alpha' } },
  ]);
  assert.equal(summary.stoppedDispatched, 2);
  assert.equal(summary.video?.videoDispatch?.workspaceId, 'ws-alpha');
});
