import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { UserJobCancellation } from '../server/job-cancellation.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { generateFalMedia } from '../server/providers/fal.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { generateWaveSpeedMedia } from '../server/providers/wavespeed.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';

const baseUrl = 'https://queue.example.invalid';
const task = baseUrl + '/studio/requests/job-1';
const receipt = { request_id: 'job-1', status_url: task + '/status', response_url: task, cancel_url: task + '/cancel' };
const opts = { apiKey: 'fixture', model: 'fal:studio', baseUrl, modality: 'video' as const, prompt: 'Snow' };

function queue(t: TestContext, reply: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const delay = timers.setTimeout;
  t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: object) =>
    delay(ms === 2500 ? 0 : ms, value, options));
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push((init.method ?? 'GET') + ' ' + url);
    return reply(url, init);
  });
  return calls;
}

const submit = 'POST ' + baseUrl + '/studio';
const poll = 'GET ' + receipt.status_url;
const cancel = 'PUT ' + receipt.cancel_url;

for (const [modality, status, code] of [
  ['image', 'IN_QUEUE', 200], ['video', 'IN_PROGRESS', 202], ['audio', 'IN_PROGRESS', 400],
  ['video', 'IN_QUEUE', 404], ['image', 'IN_QUEUE', 500],
] as const) {
  test(`fal ${modality} stops locally after ${status} even when cancel returns ${code}`, async t => {
    const controller = new AbortController();
    const reason = new UserJobCancellation('stop');
    let cleanup: RequestInit | undefined;
    const calls = queue(t, (url, init) => {
      if (init.method === 'POST') return Response.json(receipt);
      if (url === receipt.status_url) {
        controller.abort(reason);
        return Response.json({ status });
      }
      cleanup = init;
      return new Response(null, { status: code });
    });
    await assert.rejects(generateFalMedia({ ...opts, modality, signal: controller.signal }), error => error === reason);
    assert.deepEqual(calls, [submit, poll, cancel]);
    assert.equal(cleanup?.signal?.aborted, false);
    assert.equal(cleanup?.redirect, 'error');
    assert.equal(new Headers(cleanup?.headers).get('authorization'), 'Key fixture');
  });
}

test('fal cleanup has an independent two-second budget and preserves the interrupted poll error', async t => {
  const user = new AbortController();
  const cleanup = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 2000 ? cleanup.signal : timeout(ms));
  const reason = new UserJobCancellation('stop');
  let cleanupSignal: AbortSignal | null | undefined;
  const calls = queue(t, (_url, init) => {
    if (init.method === 'POST') return Response.json(receipt);
    if (init.method === 'PUT') {
      cleanupSignal = init.signal;
      cleanup.abort(new DOMException('expired', 'TimeoutError'));
    } else user.abort(reason);
    init.signal?.throwIfAborted();
    throw new Error('request still active');
  });
  await assert.rejects(generateFalMedia({ ...opts, signal: user.signal }), error => error === reason);
  assert.deepEqual(calls, [submit, poll, cancel]);
  assert.equal(cleanupSignal, cleanup.signal);
});

test('fal never sends credentials to an invalid, foreign or unrelated cancel URL', async t => {
  let cancelUrl: string | undefined;
  let controller: AbortController;
  const calls = queue(t, () => {
    controller.abort(new UserJobCancellation('stop'));
    return Response.json({ ...receipt, cancel_url: cancelUrl });
  });
  for (cancelUrl of [undefined, 'bad URL', 'https://other.invalid/studio/requests/job-1/cancel',
    baseUrl + '/studio/requests/job-2/cancel', baseUrl + '/admin', receipt.cancel_url.replace('https://', 'https://user@')]) {
    controller = new AbortController();
    await assert.rejects(generateFalMedia({ ...opts, signal: controller.signal }), UserJobCancellation);
    assert.deepEqual(calls.splice(0), [submit]);
  }
});

test('fal cannot cancel before submit and does not cancel on the polling deadline', async t => {
  const calls = queue(t, (_url, init) => {
    if (init.method === 'POST') return Response.json(receipt);
    throw new Error('unexpected poll');
  });
  await assert.rejects(generateFalMedia({ ...opts, signal: AbortSignal.abort(new UserJobCancellation('stop')) }));
  assert.deepEqual(calls, []);
  await assert.rejects(generateFalMedia({ ...opts, timeoutMs: 0 }), /generation timed out/);
  assert.deepEqual(calls, [submit]);
});

test('a stop during submission cannot guess a cancellation endpoint', async t => {
  const user = new AbortController();
  const calls = queue(t, (_url, init) => {
    user.abort(new UserJobCancellation('stop'));
    init.signal?.throwIfAborted();
    throw new Error('submission still active');
  });
  await assert.rejects(generateFalMedia({ ...opts, signal: user.signal }), UserJobCancellation);
  assert.deepEqual(calls, [submit]);
});

test('a completed status racing a user stop prevents both cleanup and result retrieval', async t => {
  const user = new AbortController();
  const calls = queue(t, (_url, init) => {
    if (init.method === 'POST') return Response.json(receipt);
    user.abort(new UserJobCancellation('stop'));
    return Response.json({ status: 'COMPLETED' });
  });
  await assert.rejects(generateFalMedia({ ...opts, signal: user.signal }), UserJobCancellation);
  assert.deepEqual(calls, [submit, poll]);
});

test('fal preserves successful polling and never cancels after returning the output', async t => {
  const user = new AbortController();
  const url = 'https://media.example.invalid/video.mp4';
  const states = ['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED'];
  const calls = queue(t, (target, init) => {
    if (init.method === 'POST') return Response.json(receipt);
    if (target === receipt.status_url) return Response.json({ status: states.shift() });
    return Response.json({ video: { url } });
  });
  const result = await generateFalMedia({ ...opts, signal: user.signal });
  user.abort(new UserJobCancellation('stop'));
  assert.deepEqual(result, { urls: [url], requestId: receipt.request_id });
  assert.deepEqual(calls, [submit, poll, poll, poll, 'GET ' + task]);
});

test('a user stop for WaveSpeed does not trigger fal cleanup', async t => {
  const user = new AbortController();
  const calls = queue(t, () => {
    user.abort(new UserJobCancellation('stop'));
    return Response.json({ data: { id: 'wave', status: 'processing', cancel_url: receipt.cancel_url } });
  });
  await assert.rejects(generateWaveSpeedMedia({ ...opts, model: 'wavespeed:studio', signal: user.signal }), UserJobCancellation);
  assert.deepEqual(calls, ['POST ' + baseUrl + '/api/v3/studio']);
});

for (const stage of ['submit', 'poll', 'result'] as const) {
  test(`fal keeps the ${stage} request deadline with a live external signal`, async t => {
    const parent = new AbortController();
    const deadlines: number[] = [];
    const reason = new DOMException('expired', 'TimeoutError');
    let timer: AbortController;
    t.mock.method(AbortSignal, 'timeout', (ms: number) => {
      deadlines.push(ms);
      timer = new AbortController();
      return timer.signal;
    });
    const calls = queue(t, (url, init) => {
      if (stage !== 'submit' && init.method === 'POST') return Response.json(receipt);
      if (stage === 'result' && url === receipt.status_url) return Response.json({ status: 'COMPLETED' });
      timer.abort(reason);
      init.signal?.throwIfAborted();
      throw new Error('missing deadline');
    });
    await assert.rejects(generateFalMedia({ ...opts, signal: parent.signal }), error => error === reason);
    assert.equal(parent.signal.aborted, false);
    const count = stage === 'submit' ? 1 : stage === 'poll' ? 2 : 3;
    assert.deepEqual(calls, [submit, poll, 'GET ' + task].slice(0, count));
    assert.deepEqual(deadlines, [90_000, 30_000, 30_000].slice(0, count));
  });
}

test('fal never cancels a completed generation when fetching its result is interrupted', async t => {
  const user = new AbortController();
  const calls = queue(t, (url, init) => {
    if (init.method === 'POST') return Response.json(receipt);
    if (url === receipt.status_url) return Response.json({ status: 'COMPLETED' });
    user.abort(new UserJobCancellation('stop'));
    init.signal?.throwIfAborted();
    throw new Error('result still active');
  });
  await assert.rejects(generateFalMedia({ ...opts, signal: user.signal }), UserJobCancellation);
  assert.deepEqual(calls, [submit, poll, 'GET ' + task]);
});

test('fal does not infer cancellation intent from an error message or an ordinary abort', async t => {
  let controller: AbortController;
  const calls = queue(t, (_url, init) => {
    if (init.method === 'POST') return Response.json(receipt);
    controller.abort(reason);
    init.signal?.throwIfAborted();
    throw new Error('poll still active');
  });
  let reason: Error | undefined;
  for (reason of [undefined, new Error('Job cancelled by user'), new Error('sibling failed')]) {
    controller = new AbortController();
    await assert.rejects(generateFalMedia({ ...opts, signal: controller.signal }), error => error === controller.signal.reason);
    assert.deepEqual(calls.splice(0), [submit, poll]);
  }
});

for (const action of ['node', 'workflow', 'shutdown'] as const) {
  test(`fal handles ${action} cancellation through the executor after receiving the task ID`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'opentv-fal-stop-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(path.join(root, 'projects'));
    const service = new ProviderService(path.join(root, 'config.json'));
    const provider = { id: 'fal', kind: 'fal', enabled: true, hasApiKey: true, apiKey: 'fixture', baseUrl };
    t.mock.method(service, 'listProviders', async () => [provider]);
    t.mock.method(service, 'resolveModel', async () => ({
      provider, model: { id: opts.model, providerId: provider.id, providerKind: provider.kind, modality: 'video' },
    }));
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    t.after(() => { executor.close(); });
    const { project, canvas } = await store.createProject({ name: 'Cancel' });
    const { node } = await store.addNode(project.id, canvas.id, {
      type: 'video', data: { providerId: 'fal', model: opts.model, prompt: opts.prompt, mode: 'text-to-video' },
    });
    const stops: boolean[] = [];
    const calls = queue(t, (url, init) => {
      if (init.method === 'POST') return Response.json(receipt);
      if (url === receipt.status_url) {
        if (action === 'shutdown') executor.close();
        else stops.push(executor.cancelJob('run'), executor.cancelJob('run'));
        init.signal?.throwIfAborted();
        throw new Error('poll still active');
      }
      return new Response(null, { status: 202 });
    });
    const run = action === 'workflow'
      ? executor.runWorkflow(project.id, canvas.id, { jobId: 'run', nodeIds: [node.id] })
      : executor.runNode(project.id, canvas.id, node.id, { jobId: 'run' });
    await assert.rejects(run);
    assert.deepEqual(calls, action === 'shutdown' ? [submit, poll] : [submit, poll, cancel]);
    if (action === 'shutdown') return;
    assert.deepEqual(stops, [true, false]);
    const job = executor.getJob('run');
    assert.equal(job?.status, 'cancelled');
    assert.match(job?.message ?? '', /Charges may still apply/);
    if (action === 'workflow') {
      assert.equal(job?.dispatched, true);
      assert.deepEqual(job?.cancelledSummary, { cancelledQueued: 0, stoppedDispatched: 1 });
    }
  });
}

for (const order of ['workflow-first', 'node-then-workflow'] as const) {
  for (const cancelStatus of [202, 400] as const) {
    test(`fal retains charge warning and never resubmits on ${order} stop with HTTP ${cancelStatus}`, async t => {
      const root = await mkdtemp(path.join(tmpdir(), 'opentv-fal-order-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const store = new ProjectStore(path.join(root, 'projects'));
      const service = new ProviderService(path.join(root, 'config.json'));
      const provider = { id: 'fal', kind: 'fal', enabled: true, hasApiKey: true, apiKey: 'fixture', baseUrl };
      t.mock.method(service, 'listProviders', async () => [provider]);
      t.mock.method(service, 'resolveModel', async () => ({
        provider, model: { id: opts.model, providerId: provider.id, providerKind: provider.kind, modality: 'video' },
      }));
      const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
      t.after(() => { executor.close(); });
      const { project, canvas } = await store.createProject({ name: 'StopOrder' });
      const { node: first } = await store.addNode(project.id, canvas.id, {
        type: 'video', data: { providerId: 'fal', model: opts.model, prompt: opts.prompt, mode: 'text-to-video' },
      });
      const { node: downstream } = await store.addNode(project.id, canvas.id, {
        type: 'video', data: { providerId: 'fal', model: opts.model, prompt: 'Next shot', mode: 'text-to-video' },
      });
      await store.updateCanvas(project.id, canvas.id, {
        edges: [{ id: 'edge-1', source: first.id, target: downstream.id }],
      });
      let childId = '';
      const calls = queue(t, (url, init) => {
        if (init.method === 'POST') return Response.json(receipt);
        if (url === receipt.status_url) {
          const child = executor.listJobs(project.id).find(j => j.workflowJobId === 'run' && j.nodeId === first.id);
          assert.ok(child);
          childId = child.id;
          if (order === 'node-then-workflow') {
            assert.equal(executor.cancelJob(child.id), true);
            assert.equal(executor.cancelJob('run'), true);
          } else {
            assert.equal(executor.cancelJob('run'), true);
          }
          init.signal?.throwIfAborted();
          throw new Error('poll still active');
        }
        return new Response(null, { status: cancelStatus });
      });
      await assert.rejects(executor.runWorkflow(project.id, canvas.id, { jobId: 'run', all: true }));
      assert.deepEqual(calls, [submit, poll, cancel]);
      const wfJob = executor.getJob('run');
      assert.equal(wfJob?.status, 'cancelled');
      assert.equal(wfJob?.dispatched, true);
      assert.match(wfJob?.message ?? '', /Charges may still apply/);
      assert.deepEqual(wfJob?.cancelledSummary, { cancelledQueued: 0, stoppedDispatched: 1 });
      const childJob = executor.getJob(childId);
      assert.equal(childJob?.status, 'cancelled');
      assert.equal(childJob?.dispatched, true);
      assert.match(childJob?.message ?? '', /Charges may still apply/);
    });
  }
}
