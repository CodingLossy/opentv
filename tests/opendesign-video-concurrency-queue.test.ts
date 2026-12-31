import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { computeStructuralCanvasRevision, TurnGuard } from '../server/agents/turn-guard.ts';
import { GenerationTrace } from '../server/generation-tracking.ts';
import { generateOpenDesignImage, generateOpenDesignAudio, OpenDesignMediaError } from '../server/providers/opendesign.ts';
import { VideoPendingError } from '../server/providers/errors.ts';
import { getOpenDesignVideoQueue } from '../server/providers/opendesign-video-queue.ts';
import { CanvasRevisionConflictError } from '../server/projects/store.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { eventBus } from '../server/events.ts';
import type { AppEvent, CanvasNode, VideoOrder, WorkflowJob } from '../shared/types.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';
const ORIGINAL_PATH = (Reflect.get(globalThis.process, 'env') as NodeJS.ProcessEnv).PATH;

for (const status of [401, 402, 429] as const) {
  test(`download HTTP ${status} preserves settled receipts and requires manual confirmation`, async t => {
    const { studio, state, createVideoNode } = await createQuotaFixture(t, { downloadFailureStatus: status });
    const { project, canvas } = await studio.store.createProject({ name: `Download ${status}` });
    const node = createVideoNode('clip', 'Clip', `download-${status}`);
    await studio.store.updateCanvas(project.id, canvas.id, { nodes: [node] });
    let rejected = 0;
    await assert.rejects(studio.executor.runNode(project.id, canvas.id, node.id, {
      guarded: true,
      onRejected: () => { rejected += 1; },
    }), /HTTP|Insufficient|Too many/);
    await assert.rejects(
      studio.executor.runNode(project.id, canvas.id, node.id, { guarded: true }),
      /result is unknown/i,
    );
    const projectAfter = await studio.store.getProject(project.id);
    const order = projectAfter.videoOrders?.[0];
    assert.ok(order, `expected settled video order, got ${JSON.stringify(projectAfter.videoOrders)}`);
    assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, node.id).pendingJob(), order.jobId);
    assert.equal(rejected, 0);
    const nodeAfter = (await studio.store.getCanvas(project.id, canvas.id)).nodes[0];
    assert.equal(nodeAfter.data.status, 'error');
    assert.notEqual(nodeAfter.data.errorCode, 'insufficient_balance');
    if (status === 401) assert.equal(nodeAfter.data.errorCode, 'auth_expired');
    if (status === 429) assert.equal(nodeAfter.data.errorCode, 'rate_limited');
    assert.doesNotMatch(nodeAfter.data.errorMessage ?? '', /未扣费|No charge/i);
    assert.equal(state.videoAttempts.length, 1);
  });
}

test('download failure fixtures restore PATH', () => {
  assert.equal((Reflect.get(globalThis.process, 'env') as NodeJS.ProcessEnv).PATH, ORIGINAL_PATH);
});

for (const code of ['video_concurrency_limit_exceeded', 'tier_limit_exceeded'] as const) {
  test(`download HTTP 429 ${code} keeps rate-limit classification after settlement`, async t => {
    const { studio, createVideoNode } = await createQuotaFixture(t, {
      downloadFailureStatus: 429,
      downloadFailureCode: code,
    });
    const { project, canvas } = await studio.store.createProject({ name: `Download 429 ${code}` });
    const node = createVideoNode('clip', 'Clip', `download-${code}`);
    await studio.store.updateCanvas(project.id, canvas.id, { nodes: [node] });
    await assert.rejects(studio.executor.runNode(project.id, canvas.id, node.id, { guarded: true }), /HTTP|Too many/);
    const nodeAfter = (await studio.store.getCanvas(project.id, canvas.id)).nodes[0];
    assert.equal(nodeAfter.data.errorCode, 'rate_limited');
    assert.doesNotMatch(nodeAfter.data.errorMessage ?? '', /未扣费|No charge/i);
  });
}

test('download 402 does not cancel queued workflow siblings', async (t) => {
  const { studio, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1, downloadFailureStatus: 402 });
  const { project, canvas } = await studio.store.createProject({ name: 'Download sibling isolation' });
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [createVideoNode('a', 'A', 'a'), createVideoNode('b', 'B', 'b')] });
  const result = await studio.executor.runWorkflow(project.id, canvas.id, { all: true, concurrency: 1, stopOnError: false });
  assert.equal(result.job.status, 'error');
  const after = await studio.store.getCanvas(project.id, canvas.id);
  assert.equal(after.nodes.filter((node) => node.data.status === 'error').length, 2);
});

async function runWorkspaceFatalQueueCase(
  t: Parameters<typeof createQuotaFixture>[0],
  failure: 'ordinary-402' | 'undefined' | 'submit-402' | 'download-402',
) {
  const { studio, createVideoNode } = await createQuotaFixture(t);
  const { project, canvas } = await studio.store.createProject({ name: `Workspace fatal ${failure}` });
  await studio.store.updateCanvas(project.id, canvas.id, {
    nodes: [createVideoNode('a', 'A', 'a'), createVideoNode('b', 'B', 'b')],
  });
  const generateVideo = studio.providers.generateVideo.bind(studio.providers);
  t.mock.method(studio.providers, 'generateVideo', async (input: Parameters<typeof generateVideo>[0]) => {
    await input.beforeDispatch?.();
    if (input.prompt === 'a') {
      const error = failure === 'ordinary-402'
        ? Object.assign(new Error('ordinary provider failure'), { status: 402 })
        : failure === 'submit-402'
          ? new OpenDesignMediaError('video', 402, 'insufficient balance', undefined, undefined, 'submit')
          : failure === 'download-402'
            ? new OpenDesignMediaError('video', 402, 'download failed', undefined, undefined, 'download')
            : undefined;
      input.onTerminalError?.(error);
      throw error;
    }
    return {
      outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }],
      model: input.model ?? 'mock-video',
      providerId: input.providerId,
      costUsd: 0,
    };
  });
  return { studio, project, canvas };
}

test('ordinary status 402 does not cancel queued workflow siblings', async (t) => {
  const { studio, project, canvas } = await runWorkspaceFatalQueueCase(t, 'ordinary-402');
  const result = await studio.executor.runWorkflow(project.id, canvas.id, { all: true, concurrency: 1, stopOnError: false });
  assert.equal(result.job.status, 'error');
  const after = await studio.store.getCanvas(project.id, canvas.id);
  assert.equal(after.nodes.find((node) => node.id === 'a')?.data.status, 'error');
  assert.equal(after.nodes.find((node) => node.id === 'b')?.data.status, 'completed');
});

test('undefined node rejection does not crash workflow sibling execution', async (t) => {
  const { studio, project, canvas } = await runWorkspaceFatalQueueCase(t, 'undefined');
  const result = await studio.executor.runWorkflow(project.id, canvas.id, { all: true, concurrency: 1, stopOnError: false });
  assert.equal(result.job.status, 'error');
  const after = await studio.store.getCanvas(project.id, canvas.id);
  assert.equal(after.nodes.find((node) => node.id === 'a')?.data.status, 'error');
  assert.equal(after.nodes.find((node) => node.id === 'b')?.data.status, 'completed');
});

test('OpenDesign submit 402 still cancels queued workflow siblings', async (t) => {
  const { studio, project, canvas } = await runWorkspaceFatalQueueCase(t, 'submit-402');
  await assert.rejects(
    studio.executor.runWorkflow(project.id, canvas.id, { all: true, concurrency: 1, stopOnError: false }),
    OpenDesignMediaError,
  );
  const after = await studio.store.getCanvas(project.id, canvas.id);
  assert.equal(after.nodes.find((node) => node.id === 'a')?.data.status, 'error');
  assert.equal(after.nodes.find((node) => node.id === 'b')?.data.status, 'idle');
  assert.equal(studio.executor.listJobs(project.id).find((job) => job.nodeId === 'b')?.status, 'cancelled');
});

test('OpenDesign download 402 does not cancel queued workflow siblings from terminal callback', async (t) => {
  const { studio, project, canvas } = await runWorkspaceFatalQueueCase(t, 'download-402');
  const result = await studio.executor.runWorkflow(project.id, canvas.id, { all: true, concurrency: 1, stopOnError: false });
  assert.equal(result.job.status, 'error');
  const after = await studio.store.getCanvas(project.id, canvas.id);
  assert.equal(after.nodes.find((node) => node.id === 'a')?.data.status, 'error');
  assert.equal(after.nodes.find((node) => node.id === 'b')?.data.status, 'completed');
});

test('OPEND-7395: 6-node batch on quota=1 clears stale errors upfront, queues cleanly, reuses uploads, rotates key on 429, and never double-bills', async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });

  const { project, canvas } = await studio.store.createProject({
    name: 'Batch 6 Shots',
    aspectRatio: '9:16',
  });
  const savedFrame = await studio.store.saveAssetBuffer(project.id, {
    buffer: VALID_PNG_BUFFER,
    filename: 'frame.png',
    kind: 'image',
    category: 'image',
    role: 'first_frame',
    mimeType: 'image/png',
    canvasId: canvas.id,
    source: 'uploaded',
  });
  const frameRef = {
    id: savedFrame.id,
    relativePath: savedFrame.relativePath,
    kind: savedFrame.kind,
    role: savedFrame.role,
    mimeType: savedFrame.mimeType,
    name: savedFrame.name,
    createdAt: savedFrame.createdAt,
  };

  const nodes = Array.from({ length: 6 }, (_, idx) =>
    createVideoNode(`vid-${idx + 1}`, `镜${idx + 1}`, `Shot ${idx + 1} cinematic motion`, {
      mode: 'image-to-video',
      inputAssets: [frameRef],
      ...(idx >= 3
        ? {
            status: 'error',
            errorMessage: 'OpenDesign video submit HTTP 429: {"error":"video_concurrency_limit_exceeded"}',
            errorCode: 'video_concurrency_limit_exceeded',
          }
        : {}),
    }),
  );
  await studio.store.updateCanvas(project.id, canvas.id, { nodes });

  const holdFirst = Promise.withResolvers<void>();
  state.holdVideoCompletion = holdFirst.promise;
  const firstAccepted = Promise.withResolvers<void>();
  let acceptedCount = 0;
  state.onVideoAccepted = () => {
    acceptedCount += 1;
    if (acceptedCount === 1) firstAccepted.resolve();
  };

  const nodeEvents: Array<{ nodeId: string; status: string; errorCode?: string }> = [];
  const jobEvents: WorkflowJob[] = [];
  const unsub = eventBus.subscribe((evt: AppEvent) => {
    if (evt.type === 'node:updated' && evt.nodeId && evt.payload?.node) {
      const n = evt.payload.node as CanvasNode;
      nodeEvents.push({ nodeId: evt.nodeId, status: n.data.status, errorCode: n.data.errorCode });
    }
    if (evt.type === 'job:progress' && evt.payload?.job) {
      jobEvents.push(evt.payload.job as WorkflowJob);
    }
  });

  try {
    const wfPromise = studio.executor.runWorkflow(project.id, canvas.id, {
      all: true,
      concurrency: 3,
      idempotencyKey: 'wf-batch-6',
    });

    await firstAccepted.promise;
    // Allow 429 probes on lanes 2 & 3 to settle back into the queue with live queueAhead.
    await t.waitFor(async () => {
      const jobs = studio.executor.listJobs(project.id).filter((j) => j.kind === 'node');
      const queuedJobs = jobs.filter((j) => j.status === 'queued');
      const runningJobs = jobs.filter((j) => j.status === 'running');
      assert.equal(runningJobs.length, 1);
      assert.equal(queuedJobs.length, 5);
      assert.equal(
        queuedJobs.every((j) => (j.queueAhead ?? 0) >= 1),
        true,
        'waiting for 429 probes to settle back into waiter queue',
      );
    }, { timeout: 10_000 });

    // 1. Stale red errors on vid-4..6 are cleared immediately; all 5 waiting nodes are 'queued'.
    const midCanvas = await studio.store.getCanvas(project.id, canvas.id);
    for (const n of midCanvas.nodes) {
      assert.equal(n.data.errorMessage, undefined);
      assert.equal(n.data.errorCode, undefined);
      assert.ok(n.data.status === 'running' || n.data.status === 'queued', `unexpected ${n.id}: ${n.data.status}`);
      assert.equal(studio.executor.isNodeRunning(project.id, canvas.id, n.id), true);
    }
    assert.equal(midCanvas.nodes.filter((n) => n.data.status === 'running').length, 1);
    assert.equal(midCanvas.nodes.filter((n) => n.data.status === 'queued').length, 5);

    // 2. Every queued node has a cancellable WorkflowJob with live queueAhead and zero videoDispatch.
    const queuedChildJobs = studio.executor
      .listJobs(project.id)
      .filter((j) => j.kind === 'node' && j.status === 'queued');
    for (const qj of queuedChildJobs) {
      assert.equal(qj.cancellable, true);
      assert.equal(qj.videoDispatch, undefined);
      assert.equal(qj.queueReason, 'video_slot');
      assert.ok((qj.queueAhead ?? 0) >= 1, `expected queueAhead >= 1 for ${qj.nodeId}`);
    }

    // 3. Reconcile & mergeClientCanvasNodes preserve queued nodes.
    const reconciled = await studio.executor.reconcileCanvasExecutionState(midCanvas);
    assert.equal(reconciled.nodes.filter((n) => n.data.status === 'queued').length, 5);
    const merged = studio.executor.mergeClientCanvasNodes(midCanvas, midCanvas.nodes);
    assert.equal(merged.filter((n) => n.data.status === 'queued').length, 5);

    // 4. Double-clicking a queued video node rejects without placing a duplicate order.
    const queuedNode = midCanvas.nodes.find((n) => n.data.status === 'queued')!;
    await assert.rejects(
      studio.executor.runNode(project.id, canvas.id, queuedNode.id),
      /Video already running\. No new order placed/,
    );

    // Release gate so all 6 videos finish cleanly.
    state.holdVideoCompletion = undefined;
    holdFirst.resolve();

    const { canvas: finalCanvas, job: wfJob } = await wfPromise;
    assert.equal(wfJob.status, 'completed');
    for (const n of finalCanvas.nodes) {
      assert.equal(n.data.status, 'completed');
      assert.equal(n.data.errorMessage, undefined);
      assert.equal(n.data.takeHistory?.length, 1);
    }

    // 5. Zero error transitions occurred for any node during the entire run!
    assert.equal(nodeEvents.filter((e) => e.status === 'error').length, 0);

    // 6. Zero 'running -> queued' visual flicker on any node!
    const transitionsByNode = new Map<string, string[]>();
    for (const e of nodeEvents) {
      const list = transitionsByNode.get(e.nodeId) ?? [];
      list.push(e.status);
      transitionsByNode.set(e.nodeId, list);
    }
    for (const [nid, statuses] of transitionsByNode) {
      for (let i = 1; i < statuses.length; i++) {
        assert.notEqual(
          `${statuses[i - 1]}->${statuses[i]}`,
          'running->queued',
          `node ${nid} flickered running->queued: ${statuses.join('->')}`,
        );
      }
    }

    // 7. Exact 6 VideoOrders billed, exact 6 uploads (reused on 429 retries — zero re-uploads!).
    const finalProject = await studio.store.getProject(project.id);
    assert.equal(finalProject.videoOrders?.length, 6);
    assert.equal(finalProject.videoOrders?.every((o) => o.status === 'saved'), true);
    assert.equal(state.uploadInits.length, 6, 'reference frame should upload once per node, never re-upload on 429');

    // 8. Verified 429 attempts occurred on initial probe and retried with rotated `:q1` key + identical asset_id.
    const rejected429 = state.videoAttempts.filter((a) => a.status === 429);
    assert.ok(rejected429.length >= 1, 'expected initial concurrency probe to hit 429');
    for (const rej of rejected429) {
      const acceptedRetry = state.videoAttempts.find((a) => a.status === 200 && a.prompt === rej.prompt);
      assert.ok(acceptedRetry, `expected retry success for ${rej.prompt}`);
      assert.equal(acceptedRetry.idempotencyKey, `${rej.idempotencyKey}:q1`);
      assert.deepEqual(acceptedRetry.images, rej.images, 'uploaded asset_id must be reused across 429 retry');
    }

    // 9. WorkflowJob seq is strictly monotonic.
    for (let i = 1; i < jobEvents.length; i++) {
      assert.ok((jobEvents[i].seq ?? 0) > (jobEvents[i - 1].seq ?? 0));
    }
  } finally {
    unsub();
  }
});

test('OPEND-7395: multi-level workflow clears downstream stale red errors upfront while earlier level runs', async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'Multi-Level Clear' });

  const img1: CanvasNode = {
    id: 'img-1',
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      label: '首帧 1',
      nodeType: 'image',
      status: 'idle',
      mode: 'text-to-image',
      model: 'opendesign:nano-banana-3',
      providerId: 'opendesign-account',
      prompt: 'hero frame',
      aspectRatio: '9:16',
    },
  };
  const vidWithOutput = createVideoNode('vid-1', '镜1', 'motion 1', {
    status: 'error',
    errorMessage: 'old failure',
    errorCode: 'video_concurrency_limit_exceeded',
    outputAssets: [
      {
        id: 'old-clip',
        relativePath: 'assets/videos/old.mp4',
        kind: 'video',
        name: 'old.mp4',
        createdAt: new Date().toISOString(),
      },
    ],
  });
  const vidNoOutput = createVideoNode('vid-2', '镜2', 'motion 2', {
    status: 'error',
    errorMessage: 'old failure 2',
    errorCode: 'video_concurrency_limit_exceeded',
  });
  await studio.store.updateCanvas(project.id, canvas.id, {
    nodes: [img1, vidWithOutput, vidNoOutput],
    edges: [
      { id: 'e1', source: 'img-1', target: 'vid-1' },
      { id: 'e2', source: 'img-1', target: 'vid-2' },
    ],
  });

  const holdImg = Promise.withResolvers<void>();
  const imgSubmitted = Promise.withResolvers<void>();
  state.holdImageCompletion = holdImg.promise;
  state.onImageSubmitted = () => imgSubmitted.resolve();

  const wfPromise = studio.executor.runWorkflow(project.id, canvas.id, { all: true });
  await imgSubmitted.promise;

  // While Level 0 image is still running, Level 1 video stale errors are ALREADY cleared!
  const mid = await studio.store.getCanvas(project.id, canvas.id);
  const v1Mid = mid.nodes.find((n) => n.id === 'vid-1')!;
  const v2Mid = mid.nodes.find((n) => n.id === 'vid-2')!;
  assert.equal(v1Mid.data.errorMessage, undefined);
  assert.equal(v1Mid.data.errorCode, undefined);
  assert.equal(v1Mid.data.status, 'completed');
  assert.equal(v2Mid.data.errorMessage, undefined);
  assert.equal(v2Mid.data.errorCode, undefined);
  assert.equal(v2Mid.data.status, 'idle');

  state.holdImageCompletion = undefined;
  holdImg.resolve();
  const res = await wfPromise;
  assert.equal(res.job.status, 'completed');
});

test('OPEND-7395 QA Comment #2: concurrent Agent TurnGuard runWorkflow + manual UI runNode share queue with zero 409 conflict, while real user edit still throws 409', async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'Concurrent Agent + Manual' });

  const nodes = [
    createVideoNode('v1', '镜1', 'agent shot 1'),
    createVideoNode('v2', '镜2', 'agent shot 2'),
    createVideoNode('v3', '镜3', 'manual shot 3'),
  ];
  const saved = await studio.store.updateCanvas(project.id, canvas.id, { nodes });

  const guard = new TurnGuard(
    {
      projectId: project.id,
      canvasId: canvas.id,
      revision: saved.revision!,
      structuralRevision: computeStructuralCanvasRevision(saved),
      mode: 'auto',
      selectedNodeIds: ['v1', 'v2'],
      initialNodeIds: ['v1', 'v2', 'v3'],
      requiredProviderIds: { video: 'opendesign-account' },
    },
    'run shots 1 and 2',
  );

  const holdFirst = Promise.withResolvers<void>();
  const firstAccepted = Promise.withResolvers<string>();
  let resolvedFirst = false;
  state.holdVideoCompletion = holdFirst.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (!resolvedFirst) {
      resolvedFirst = true;
      firstAccepted.resolve(prompt);
    }
  };

  // Start Agent guarded runWorkflow on [v1, v2]
  const agentPromise = guard.invoke(studio.store, 'run_workflow', { nodeIds: ['v1', 'v2'] }, () =>
    studio.executor.runWorkflow(project.id, canvas.id, {
      ...guard.executionOptions(),
      nodeIds: ['v1', 'v2'],
    }),
  );

  await firstAccepted.promise;
  await t.waitFor(async () => {
    const cur = await studio.store.getCanvas(project.id, canvas.id);
    const agentNodes = cur.nodes.filter((n) => n.id === 'v1' || n.id === 'v2');
    assert.equal(agentNodes.filter((n) => n.data.status === 'running').length, 1);
    assert.equal(agentNodes.filter((n) => n.data.status === 'queued').length, 1);
  });

  // While Agent workflow is actively running 1 shot (and the other is queued), user manually clicks Generate on v3!
  const canvasBeforeManual = await studio.store.getCanvas(project.id, canvas.id);
  const manualPromise = studio.executor.runNode(project.id, canvas.id, 'v3', {
    expectedRevision: canvasBeforeManual.revision,
  });

  // v3 smoothly enters 'queued' behind the same workspace limiter (zero 429 error, zero 409 conflict).
  await t.waitFor(async () => {
    const cur = await studio.store.getCanvas(project.id, canvas.id);
    assert.equal(cur.nodes.find((n) => n.id === 'v3')?.data.status, 'queued');
  });

  // Release cloud gate: all 3 videos complete without CanvasRevisionConflictError!
  state.holdVideoCompletion = undefined;
  holdFirst.resolve();

  const [agentRes, manualRes] = await Promise.all([agentPromise, manualPromise]);
  assert.equal(agentRes.job.status, 'completed');
  assert.equal(manualRes.job.status, 'completed');
  const afterAll = await studio.store.getCanvas(project.id, canvas.id);
  for (const id of ['v1', 'v2', 'v3']) {
    assert.equal(afterAll.nodes.find((n) => n.id === id)?.data.status, 'completed');
  }
  assert.equal((await studio.store.getProject(project.id)).videoOrders?.length, 3);

  // Negative check: a genuine external user edit to a queued node's prompt MUST still throw CanvasRevisionConflictError BEFORE POST!
  const holdNeg = Promise.withResolvers<void>();
  const negFirstAccepted = Promise.withResolvers<string>();
  let negResolved = false;
  state.holdVideoCompletion = holdNeg.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (!negResolved) {
      negResolved = true;
      negFirstAccepted.resolve(prompt);
    }
  };
  const submissionsBeforeNeg = state.videoAttempts.length;
  const negWf = studio.executor.runWorkflow(project.id, canvas.id, {
    guarded: true,
    nodeIds: ['v1', 'v2'],
    expectedRevision: afterAll.revision,
  });
  await negFirstAccepted.promise;
  let queuedId = '';
  await t.waitFor(async () => {
    const cur = await studio.store.getCanvas(project.id, canvas.id);
    const pair = cur.nodes.filter((n) => n.id === 'v1' || n.id === 'v2');
    assert.equal(pair.filter((n) => n.data.status === 'running').length, 1);
    const q = pair.find((n) => n.data.status === 'queued');
    assert.ok(q);
    queuedId = q.id;
  });
  // External user edits the queued node's prompt mid-queue!
  const queuedOrigPrompt = queuedId === 'v1' ? 'agent shot 1' : 'agent shot 2';
  await studio.store.updateNode(project.id, canvas.id, queuedId, { data: { prompt: 'user edited prompt' } });
  state.holdVideoCompletion = undefined;
  holdNeg.resolve();
  await assert.rejects(negWf, CanvasRevisionConflictError);
  // Queued node MUST NOT have submitted any accepted POST after the external edit!
  const newAttempts = state.videoAttempts.slice(submissionsBeforeNeg);
  assert.equal(
    newAttempts.some((a) => (a.prompt === queuedOrigPrompt || a.prompt === 'user edited prompt') && a.status === 200),
    false,
  );
});

test('OPEND-7395: single queued child cancel restores completed take, releases receipt, preserves siblings; workflow cancel populates cancelledSummary', async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'Cancel Queued' });

  const priorAsset = (id: string) => ({
    id: `prev-${id}`,
    relativePath: `assets/videos/prev-${id}.mp4`,
    kind: 'video' as const,
    name: `prev-${id}.mp4`,
    createdAt: new Date().toISOString(),
  });
  const nodes = [
    createVideoNode('v1', '镜1', 'shot 1'),
    createVideoNode('v2', '镜2', 'shot 2'),
    createVideoNode('v3', '镜3', 'shot 3', { status: 'completed', outputAssets: [priorAsset('v3')] }),
    createVideoNode('v4', '镜4', 'shot 4', { status: 'completed', outputAssets: [priorAsset('v4')] }),
  ];
  await studio.store.updateCanvas(project.id, canvas.id, { nodes });

  const hold = Promise.withResolvers<void>();
  const firstAccepted = Promise.withResolvers<string>();
  let acceptedOne = false;
  state.holdVideoCompletion = hold.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (!acceptedOne) {
      acceptedOne = true;
      firstAccepted.resolve(prompt);
    }
  };

  const wfPromise = studio.executor.runWorkflow(project.id, canvas.id, {
    guarded: true,
    nodeIds: ['v1', 'v2', 'v3', 'v4'],
  });
  await firstAccepted.promise;
  // Wait for the initial probe to converge (1 running + 3 genuinely queued with no in-flight videoDispatch).
  let cancelTargetJob: WorkflowJob | undefined;
  await t.waitFor(() => {
    const jobs = studio.executor.listJobs(project.id).filter((j) => j.kind === 'node');
    assert.equal(jobs.filter((j) => j.status === 'running').length, 1);
    assert.equal(jobs.filter((j) => j.status === 'queued' && !j.videoDispatch).length, 3);
    cancelTargetJob = jobs.find(
      (j) => (j.nodeId === 'v3' || j.nodeId === 'v4') && j.status === 'queued' && !j.videoDispatch && (j.queueAhead ?? 0) >= 1,
    );
    assert.ok(cancelTargetJob);
  });

  // Cancel ONLY the queued node that already has a prior completed output
  const targetId = cancelTargetJob!.nodeId!;
  const targetPrompt = targetId === 'v3' ? 'shot 3' : 'shot 4';
  assert.equal(studio.executor.cancelJob(cancelTargetJob!.id), true);
  const cancelledJob = studio.executor.getJob(cancelTargetJob!.id)!;
  assert.equal(cancelledJob.status, 'cancelled');
  assert.equal(cancelledJob.videoDispatch, undefined);
  assert.equal(cancelledJob.videoTask, undefined);
  assert.equal(cancelledJob.message, '已取消');

  // Cancelled node restores to 'completed' (NOT 'idle' and NOT 'error'), and .pending receipt is released!
  await t.waitFor(async () => {
    const cur = await studio.store.getCanvas(project.id, canvas.id);
    assert.equal(cur.nodes.find((n) => n.id === targetId)?.data.status, 'completed');
    assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, targetId).pendingJob(), undefined);
  });

  // Release gate: the other 3 shots all succeed without being aborted by the individual cancel!
  state.holdVideoCompletion = undefined;
  hold.resolve();
  const wfRes = await wfPromise;
  assert.equal(wfRes.job.status, 'completed');
  const afterSingleCancel = await studio.store.getCanvas(project.id, canvas.id);
  for (const id of ['v1', 'v2', 'v3', 'v4']) {
    const n = afterSingleCancel.nodes.find((item) => item.id === id)!;
    assert.equal(n.data.status, 'completed');
    if (id !== targetId) {
      assert.equal(n.data.takeHistory?.length, 1);
    }
  }
  assert.equal(state.videoAttempts.some((a) => a.prompt === targetPrompt && a.status === 200), false);

  // Now test whole-workflow cancel: 1 dispatched + 2 queued -> accurate cancelledSummary!
  const hold2 = Promise.withResolvers<void>();
  const accepted2 = Promise.withResolvers<string>();
  let accepted2Done = false;
  state.holdVideoCompletion = hold2.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (!accepted2Done) {
      accepted2Done = true;
      accepted2.resolve(prompt);
    }
  };
  let wf2Id = '';
  const wf2Promise = assert.rejects(
    studio.executor.runWorkflow(project.id, canvas.id, {
      guarded: true,
      nodeIds: ['v1', 'v2', 'v3'],
      onWorkflowStarted: (id) => { wf2Id = id; },
    }),
  );
  await accepted2.promise;
  let queuedIds: string[] = [];
  await t.waitFor(() => {
    const children = studio.executor.listJobs(project.id).filter((j) => j.workflowJobId === wf2Id);
    assert.equal(children.filter((j) => j.status === 'running' && j.videoTask).length, 1);
    const q = children.filter((j) => j.status === 'queued' && !j.dispatched && !j.videoDispatch && (j.queueAhead ?? 0) >= 1);
    assert.equal(q.length, 2);
    queuedIds = q.map((j) => j.nodeId!).filter(Boolean);
  });
  assert.equal(studio.executor.cancelJob(wf2Id), true);
  const cancelledWf = studio.executor.getJob(wf2Id)!;
  assert.deepEqual(cancelledWf.cancelledSummary, { cancelledQueued: 2, stoppedDispatched: 1 });
  state.holdVideoCompletion = undefined;
  hold2.resolve();
  await wf2Promise;
  // Queued children released their guarded .pending receipts!
  for (const qid of queuedIds) {
    assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, qid).pendingJob(), undefined);
  }
});

test('stopping a dispatched child before its parent workflow retains the charge warning', async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'Cancel Child Then Workflow' });
  const nodes = [
    createVideoNode('v1', '镜1', 'shot 1'),
    createVideoNode('v2', '镜2', 'shot 2'),
  ];
  await studio.store.updateCanvas(project.id, canvas.id, { nodes });

  const hold = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<string>();
  let acceptedOne = false;
  state.holdVideoCompletion = hold.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (!acceptedOne) {
      acceptedOne = true;
      accepted.resolve(prompt);
    }
  };

  let wfId = '';
  const wfPromise = assert.rejects(
    studio.executor.runWorkflow(project.id, canvas.id, {
      guarded: true,
      nodeIds: ['v1', 'v2'],
      onWorkflowStarted: (id) => { wfId = id; },
    }),
  );
  await accepted.promise;

  let dispatchedChild: WorkflowJob | undefined;
  let queuedChild: WorkflowJob | undefined;
  await t.waitFor(() => {
    const children = studio.executor.listJobs(project.id).filter((j) => j.workflowJobId === wfId);
    dispatchedChild = children.find((j) => j.status === 'running' && Boolean(j.videoTask));
    queuedChild = children.find(
      (j) => j.status === 'queued' && !j.dispatched && !j.videoDispatch && (j.queueAhead ?? 0) >= 1,
    );
    assert.ok(dispatchedChild);
    assert.ok(queuedChild);
  });

  // Cancel the dispatched child first -> retains charge warning on child job.
  assert.equal(studio.executor.cancelJob(dispatchedChild!.id), true);
  const cancelledChild = studio.executor.getJob(dispatchedChild!.id)!;
  assert.equal(cancelledChild.status, 'cancelled');
  assert.match(cancelledChild.message ?? '', /Charges may still apply/i);

  // Cancel parent workflow before the queued sibling acquires the released slot.
  const attemptsAtParentCancel = state.videoAttempts.length;
  assert.equal(studio.executor.cancelJob(wfId), true);
  const cancelledWf = studio.executor.getJob(wfId)!;
  assert.deepEqual(cancelledWf.cancelledSummary, { cancelledQueued: 1, stoppedDispatched: 1 });
  assert.match(cancelledWf.message ?? '', /Charges may still apply/i);

  state.holdVideoCompletion = undefined;
  hold.resolve();
  await wfPromise;

  // Dispatched child is never resubmitted and retains its guarded receipt; queued sibling stays unsubmitted & uncharged.
  const acceptedAttempts = state.videoAttempts.filter((a) => a.status === 200);
  assert.equal(acceptedAttempts.length, 1);
  assert.equal(state.videoAttempts.length, attemptsAtParentCancel, 'no new POST may occur after cancelling parent workflow');
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, dispatchedChild!.nodeId!).pendingJob(), dispatchedChild!.id);
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, queuedChild!.nodeId!).pendingJob(), undefined);
});

test('stopping a dispatched child lets an eligible queued sibling start before parent workflow stops and counts both dispatched', async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'Cancel Child Sibling Starts Then Workflow' });
  const nodes = [
    createVideoNode('v1', '镜1', 'shot 1'),
    createVideoNode('v2', '镜2', 'shot 2'),
  ];
  await studio.store.updateCanvas(project.id, canvas.id, { nodes });

  const hold = Promise.withResolvers<void>();
  const acceptedPrompts: string[] = [];
  state.holdVideoCompletion = hold.promise;
  state.onVideoAccepted = (_id, prompt) => { acceptedPrompts.push(prompt); };

  let wfId = '';
  const wfPromise = assert.rejects(
    studio.executor.runWorkflow(project.id, canvas.id, {
      guarded: true,
      nodeIds: ['v1', 'v2'],
      onWorkflowStarted: (id) => { wfId = id; },
    }),
  );

  let firstChild: WorkflowJob | undefined;
  let queuedSibling: WorkflowJob | undefined;
  await t.waitFor(() => {
    const children = studio.executor.listJobs(project.id).filter((j) => j.workflowJobId === wfId);
    firstChild = children.find((j) => j.status === 'running' && Boolean(j.videoTask));
    queuedSibling = children.find(
      (j) => j.status === 'queued' && !j.dispatched && !j.videoDispatch && (j.queueAhead ?? 0) >= 1,
    );
    assert.ok(firstChild);
    assert.ok(queuedSibling);
  });

  // Cancel first child only -> retains charge warning and releases local slot so eligible sibling can run.
  assert.equal(studio.executor.cancelJob(firstChild!.id), true);
  assert.match(studio.executor.getJob(firstChild!.id)?.message ?? '', /Charges may still apply/i);

  // Release first task's upstream slot so the waiting sibling is accepted before parent workflow stops.
  state.activeVideoTasks.delete(firstChild!.videoTask!.taskId);
  await t.waitFor(() => {
    const sibling = studio.executor.getJob(queuedSibling!.id);
    assert.equal(sibling?.status, 'running');
    assert.ok(sibling?.videoTask);
  });

  // Now stop the parent workflow -> both previously-cancelled and newly-dispatched children are counted.
  assert.equal(studio.executor.cancelJob(wfId), true);
  const cancelledWf = studio.executor.getJob(wfId)!;
  assert.deepEqual(cancelledWf.cancelledSummary, { cancelledQueued: 0, stoppedDispatched: 2 });
  assert.match(cancelledWf.message ?? '', /Charges may still apply/i);

  state.holdVideoCompletion = undefined;
  hold.resolve();
  await wfPromise;

  assert.equal(acceptedPrompts.length, 2, 'each sibling must be accepted at most once with zero resubmissions');
  assert.equal(new Set(acceptedPrompts).size, 2);
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, firstChild!.nodeId!).pendingJob(), firstChild!.id);
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, queuedSibling!.nodeId!).pendingJob(), queuedSibling!.id);
});

test('OPEND-7395: cloud-lag grace retries once after local slot release, while cold-start 429 and non-429 errors fail fast with zero retries', async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'Grace & Fail-Fast' });
  const captured = t.mock.method(studio.tracker, 'capture');

  const nodes = [
    createVideoNode('v1', '镜1', 'grace-1'),
    createVideoNode('v2', '镜2', 'grace-2'),
    createVideoNode('v3', '镜3', 'cold-429'),
    createVideoNode('v4', '镜4', 'err-500'),
    createVideoNode('v5', '镜5', 'err-409-unknown'),
    createVideoNode('v6', '镜6', 'err-tier-429'),
  ];
  await studio.store.updateCanvas(project.id, canvas.id, { nodes });

  // 1. Cold-start external 429 (0 local active videos) -> fail fast in 1 POST (0 retries!).
  state.faultHandler = ({ prompt }) => {
    if (prompt === 'cold-429') return { status: 429, body: { error: 'video_concurrency_limit_exceeded' } };
    if (prompt === 'err-500') return { status: 500, body: { error: 'internal_error' } };
    if (prompt === 'err-409-unknown') return { status: 409, body: { code: 'request_state_unknown' } };
    if (prompt === 'err-tier-429') return { status: 429, body: { error: 'tier_limit_exceeded' } };
    return undefined;
  };
  await assert.rejects(
    studio.executor.runNode(project.id, canvas.id, 'v3'),
    (err: unknown) => err instanceof OpenDesignMediaError && err.status === 429 && err.limitCode === 'video_concurrency_limit_exceeded',
  );
  assert.equal(state.videoAttempts.filter((a) => a.prompt === 'cold-429').length, 1);

  // Strict non-retry allowlist: 500, 409 unknown, 429 tier_limit_exceeded -> strictly 1 POST each!
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'v4'));
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'v5'), /unknown/i);
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'v6'));
  assert.equal(state.videoAttempts.filter((a) => a.prompt === 'err-500').length, 1);
  assert.equal(state.videoAttempts.filter((a) => a.prompt === 'err-409-unknown').length, 1);
  assert.equal(state.videoAttempts.filter((a) => a.prompt === 'err-tier-429').length, 1);

  // 2. Cloud-lag grace: whichever shot waits behind the first gets 1 transient 429 with activeCount === 0, retries with Retry-After: 0 and succeeds!
  let firstGracePrompt = '';
  let zeroActive429Count = 0;
  state.faultHandler = ({ prompt, activeCount }) => {
    if (
      firstGracePrompt &&
      prompt !== firstGracePrompt &&
      (prompt === 'grace-1' || prompt === 'grace-2') &&
      activeCount === 0 &&
      zeroActive429Count === 0
    ) {
      zeroActive429Count += 1;
      return {
        status: 429,
        body: { error: 'video_concurrency_limit_exceeded' },
        headers: { 'Retry-After': '0' },
      };
    }
    return undefined;
  };
  const hold = Promise.withResolvers<void>();
  const accepted1 = Promise.withResolvers<void>();
  state.holdVideoCompletion = hold.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (!firstGracePrompt && (prompt === 'grace-1' || prompt === 'grace-2')) {
      firstGracePrompt = prompt;
      accepted1.resolve();
    }
  };
  const wf = studio.executor.runWorkflow(project.id, canvas.id, { nodeIds: ['v1', 'v2'], concurrency: 2 });
  await accepted1.promise;
  await t.waitFor(() => {
    const waitingJob = studio.executor
      .listJobs(project.id)
      .find((j) => (j.nodeId === 'v1' || j.nodeId === 'v2') && j.status === 'queued');
    assert.ok(waitingJob);
  });
  state.holdVideoCompletion = undefined;
  hold.resolve();
  const wfRes = await wf;
  assert.equal(wfRes.job.status, 'completed');
  assert.equal(zeroActive429Count, 1);
  const events = captured.mock.calls.filter(c => c.arguments[0] === 'generation_finished').map(c => c.arguments[1]!);
  assert.equal(events.length, 6);
  assert.equal(events[0].http_status, 429);
  assert.equal(events[0].requeue_429_count, 0);
  const completed = events.slice(4);
  assert.ok(completed.some(e => Number(e.requeue_429_count) > 0));
  for (const event of completed) {
    const accepted = state.videoAttempts.find(a => a.taskId === event.task_id);
    assert.ok(accepted);
    assert.equal(event.http_status, 200);
    assert.equal(event.requeue_429_count, state.videoAttempts.filter(a => a.prompt === accepted.prompt && a.status === 429).length);
    assert.ok(Number(event.t4_ms) > 0);
  }
  assert.ok(completed.some(e => Number(e.t2_ms) > 0));
  const secondGracePrompt = firstGracePrompt === 'grace-1' ? 'grace-2' : 'grace-1';
  assert.equal(state.videoAttempts.filter((a) => a.prompt === secondGracePrompt && a.status === 200).length, 1);
});

test('OPEND-7395: wake-up re-checks logout before POST, stopOnError aborts queued siblings while active settles, and HttpJobs accepts >8 queued nodes', async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 2 });
  const { project, canvas } = await studio.store.createProject({ name: 'Wakeup & StopOnError & HttpJobs' });

  const nodes = Array.from({ length: 10 }, (_, idx) =>
    createVideoNode(`n-${idx + 1}`, `镜${idx + 1}`, `prompt-${idx + 1}`),
  );
  await studio.store.updateCanvas(project.id, canvas.id, { nodes });

  // 1. stopOnError = true on quota=2: n-1 fails with 402 AFTER n-2 is already dispatched; n-2 MUST settle to 'completed', n-3 & n-4 are queued and MUST abort with 0 POSTs!
  const holdN2 = Promise.withResolvers<void>();
  const n2Accepted = Promise.withResolvers<void>();
  state.holdVideoCompletion = holdN2.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (prompt === 'prompt-2') n2Accepted.resolve();
  };
  state.faultHandler = async ({ prompt }) => {
    if (prompt === 'prompt-1') {
      await n2Accepted.promise;
      return { status: 402, body: { error: 'insufficient_balance' } };
    }
    return undefined;
  };
  // Prime learnedLimit = 2? Default initialLimit = 3; concurrency = 2 caps active to 2 so n-3 & n-4 stay queued!
  const stopWf = studio.executor.runWorkflow(project.id, canvas.id, {
    nodeIds: ['n-1', 'n-2', 'n-3', 'n-4'],
    concurrency: 2,
    stopOnError: true,
  });
  await n2Accepted.promise;
  state.holdVideoCompletion = undefined;
  holdN2.resolve();
  await assert.rejects(stopWf, (err: unknown) => err instanceof OpenDesignMediaError && err.status === 402);
  const afterStop = await studio.store.getCanvas(project.id, canvas.id);
  assert.equal(afterStop.nodes.find((n) => n.id === 'n-1')?.data.status, 'error');
  assert.equal(afterStop.nodes.find((n) => n.id === 'n-2')?.data.status, 'completed');
  assert.equal(afterStop.nodes.find((n) => n.id === 'n-3')?.data.status, 'idle');
  assert.equal(afterStop.nodes.find((n) => n.id === 'n-4')?.data.status, 'idle');
  assert.equal(state.videoAttempts.some((a) => a.prompt === 'prompt-3' || a.prompt === 'prompt-4'), false);

  // 2. HttpJobs default capacity accepts 10 queued manual node runs + concurrent export without 429 "Job capacity reached".
  state.faultHandler = undefined;
  state.videoQuota = 1;
  getOpenDesignVideoQueue().reset();
  const holdHttp = Promise.withResolvers<void>();
  state.holdVideoCompletion = holdHttp.promise;
  const submittedJobIds: string[] = [];
  for (let i = 1; i <= 10; i++) {
    const res = await studio.app.request(`/api/projects/${project.id}/canvases/${canvas.id}/nodes/n-${i}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 202, `expected 202 for manual node n-${i}, got ${res.status}`);
    const data = (await res.json()) as { jobId: string };
    submittedJobIds.push(data.jobId);
  }
  const exportRes = await studio.app.request(`/api/projects/${project.id}/export`, { method: 'POST' });
  assert.equal(exportRes.status, 202, 'non-node export must still have capacity while 10 video nodes are queued');
  for (const jid of submittedJobIds) studio.executor.cancelJob(jid);
  state.holdVideoCompletion = undefined;
  holdHttp.resolve();
  await t.waitFor(() => {
    for (let i = 1; i <= 10; i++) {
      assert.equal(studio.executor.isNodeRunning(project.id, canvas.id, `n-${i}`), false);
    }
  });

  // 3. Logout while queued aborts before POST with 0 charges for the waiting node!
  state.videoQuota = 1;
  const holdLogout = Promise.withResolvers<void>();
  const n5Accepted = Promise.withResolvers<void>();
  state.holdVideoCompletion = holdLogout.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (prompt === 'prompt-5') n5Accepted.resolve();
  };
  const attemptsBeforeLogout = state.videoAttempts.length;
  const wfLogout = studio.executor.runWorkflow(project.id, canvas.id, {
    nodeIds: ['n-5', 'n-6'],
    concurrency: 1,
    stopOnError: true,
  });
  await n5Accepted.promise;
  await t.waitFor(() => {
    assert.ok(studio.executor.listJobs(project.id).find((j) => j.nodeId === 'n-6' && j.status === 'queued'));
  });
  await state.logout();
  state.holdVideoCompletion = undefined;
  holdLogout.resolve();
  await assert.rejects(wfLogout);
  const attemptsAfterLogout = state.videoAttempts.slice(attemptsBeforeLogout);
  assert.equal(attemptsAfterLogout.some((a) => a.prompt === 'prompt-6'), false, 'logged-out queued node must never POST');
});

test('OPEND-7395: cancelling a queued child and manually re-running it alongside active workflow, plus reconcileCanvasExecutionState during active runs, never triggers 409', async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'Cancel Re-run & Reconcile Revision Safety' });

  // Part 2a: workflow runs [shot-1, shot-2, shot-3] plus a downstream editor connected to shot-3
  // to verify that cancelling queued shot-3 drops BOTH shot-3 and its skipped downstream target
  // from workflowTargetSet/workflowProtectedSet so manually re-running shot-3 never 409s siblings!
  const shot1 = createVideoNode('shot-1', '镜1', 's1-prompt');
  const shot2 = createVideoNode('shot-2', '镜2', 's2-prompt');
  const shot3 = createVideoNode('shot-3', '镜3', 's3-prompt');
  const editorNode: CanvasNode = {
    id: 'ed-after-s3',
    type: 'editor',
    position: { x: 600, y: 0 },
    data: {
      label: '成片',
      nodeType: 'editor',
      status: 'idle',
    },
  };
  const saved = await studio.store.updateCanvas(project.id, canvas.id, {
    nodes: [shot1, shot2, shot3, editorNode],
    edges: [{ id: 'e-s3-ed', source: 'shot-3', target: 'ed-after-s3' }],
  });

  const holdTasks = Promise.withResolvers<void>();
  state.holdVideoCompletion = holdTasks.promise;
  const wfPromise = studio.executor.runWorkflow(project.id, canvas.id, {
    all: true,
    concurrency: 3,
    expectedRevision: saved.revision,
  });

  await t.waitFor(() => {
    const jobs = studio.executor.listJobs(project.id).filter((j) => j.kind === 'node');
    assert.ok(jobs.find((j) => j.nodeId === 'shot-1' && j.status === 'running'));
    assert.ok(jobs.find((j) => j.nodeId === 'shot-3' && j.status === 'queued' && (j.queueAhead ?? 0) >= 1));
  }, { timeout: 10_000 });

  // Cancel queued shot-3 via single-child cancel, then immediately re-run shot-3 manually!
  const s3Job = studio.executor.listJobs(project.id).find((j) => j.nodeId === 'shot-3' && j.status === 'queued')!;
  assert.equal(studio.executor.cancelJob(s3Job.id), true);
  await t.waitFor(() => {
    assert.equal(studio.executor.isNodeRunning(project.id, canvas.id, 'shot-3'), false);
  });

  const afterCancel = await studio.store.getCanvas(project.id, canvas.id);
  const manualPromise = studio.executor.runNode(project.id, canvas.id, 'shot-3', {
    expectedRevision: afterCancel.revision,
  });
  await t.waitFor(() => {
    const activeS3 = studio.executor.listJobs(project.id).find((j) => j.nodeId === 'shot-3' && j.status === 'queued');
    assert.ok(activeS3);
  });

  state.holdVideoCompletion = undefined;
  holdTasks.resolve();

  const [wfRes, manRes] = await Promise.all([wfPromise, manualPromise]);
  assert.equal(wfRes.job.status, 'completed');
  assert.equal(manRes.job.status, 'completed');
  const after2a = await studio.store.getCanvas(project.id, canvas.id);
  assert.equal(after2a.nodes.find((n) => n.id === 'shot-1')?.data.status, 'completed');
  assert.equal(after2a.nodes.find((n) => n.id === 'shot-2')?.data.status, 'completed');
  assert.equal(after2a.nodes.find((n) => n.id === 'shot-3')?.data.status, 'completed');

  // Part 2b: reconcileCanvasExecutionState mutating an inactive stuck node during an active
  // expectedRevision-guarded runNode must record a 'reconcile' transition and never trigger 409.
  const hold2b = Promise.withResolvers<void>();
  const s1Accepted2b = Promise.withResolvers<void>();
  state.holdVideoCompletion = hold2b.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (prompt === 's1-prompt') s1Accepted2b.resolve();
  };

  // Seed shot-2 with a stuck 'running' status (no activeNodeJobs lock) on disk.
  const seededStuck = await studio.store.updateCanvas(project.id, canvas.id, {
    nodes: after2a.nodes.map((n) =>
      n.id === 'shot-2' ? { ...n, data: { ...n.data, status: 'running' as const } } : n,
    ),
  });
  const activeRun = studio.executor.runNode(project.id, canvas.id, 'shot-1', {
    expectedRevision: seededStuck.revision,
  });
  await s1Accepted2b.promise;

  // Trigger GET-equivalent reconcile while shot-1 is actively running!
  const beforeReconcile = await studio.store.getCanvas(project.id, canvas.id);
  const reconciled = await studio.executor.reconcileCanvasExecutionState(beforeReconcile);
  assert.notEqual(reconciled.revision, beforeReconcile.revision, 'reconcile should repair stuck shot-2');
  assert.equal(reconciled.nodes.find((n) => n.id === 'shot-2')?.data.status, 'completed', 'reconcile preserves prior completed take');

  state.holdVideoCompletion = undefined;
  hold2b.resolve();
  const activeRes = await activeRun;
  assert.equal(activeRes.job.status, 'completed');
});

test('OPEND-7395 review: batchCount > 1 clears videoTask/runningStartedAt when queueing take 2 and releases guarded receipt if cancelled before dispatch', async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'Batch Queue Receipt' });

  const batchNode = {
    ...createVideoNode('v-batch', '批量镜头', 'batch-shot'),
    data: { ...createVideoNode('v-batch', '批量镜头', 'batch-shot').data, batchCount: 2 },
  };
  const siblingNode = createVideoNode('v-sibling', '并发占用镜头', 'sibling-shot');
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [batchNode, siblingNode] });

  // Run batchNode under guard; release take 1 quickly, then hold the sibling task on quota=1
  // so take 2 of batchNode is forced to wait in the shared queue before dispatch.
  const holdTake1 = Promise.withResolvers<void>();
  const holdTake2QueueBlocker = Promise.withResolvers<void>();
  const take1Started = Promise.withResolvers<void>();
  const take2QueuedObserved = Promise.withResolvers<WorkflowJob>();
  let take1Completed = false;
  let siblingAccepted = false;

  state.holdVideoCompletion = holdTake1.promise;
  state.onVideoAccepted = (_id, prompt) => {
    if (prompt === 'batch-shot' && !take1Completed) {
      take1Started.resolve();
    } else if (prompt === 'sibling-shot') {
      siblingAccepted = true;
      state.holdVideoCompletion = holdTake2QueueBlocker.promise;
    }
  };

  const batchJobId = 'job-' + randomUUID();
  const batchPromise = studio.executor.runNode(project.id, canvas.id, 'v-batch', {
    guarded: true,
    idempotencyKey: 'batch-guarded-1',
    jobId: batchJobId,
  });

  await take1Started.promise;
  await t.waitFor(() => {
    const take1RunningJob = studio.executor.getJob(batchJobId)!;
    assert.ok(take1RunningJob.videoTask?.taskId, 'take 1 should attach videoTask while running');
    assert.ok(take1RunningJob.runningStartedAt, 'take 1 should have runningStartedAt');
  }, { timeout: 10_000 });

  // Start sibling so it probes 429 against take 1 and queues behind the quota=1 slot.
  const siblingPromise = studio.executor.runNode(project.id, canvas.id, 'v-sibling');
  await t.waitFor(() => {
    const siblingJob = studio.executor.listJobs(project.id).find((j) => j.nodeId === 'v-sibling');
    assert.equal(siblingJob?.status, 'queued');
  }, { timeout: 10_000 });

  const unsub = eventBus.subscribe((ev) => {
    if (ev.type !== 'job:progress') return;
    const job = ev.payload?.job as WorkflowJob | undefined;
    if (job && job.id === batchJobId && take1Completed && job.status === 'queued') {
      take2QueuedObserved.resolve(job);
    }
  });
  t.after(unsub);

  take1Completed = true;
  state.holdVideoCompletion = undefined;
  holdTake1.resolve();

  // Wait until sibling holds the single cloud slot and take 2 of v-batch re-enters queued.
  await t.waitFor(() => {
    assert.equal(siblingAccepted, true);
  }, { timeout: 10_000 });
  const take2QueuedJob = await take2QueuedObserved.promise;
  assert.equal(take2QueuedJob.status, 'queued');
  assert.equal(take2QueuedJob.videoTask, undefined, 'take 2 queued state must clear prior take videoTask');
  assert.equal(take2QueuedJob.runningStartedAt, undefined, 'take 2 queued state must reset runningStartedAt');

  // Cancel batchNode while take 2 is queued before dispatch.
  assert.equal(studio.executor.cancelJob(batchJobId), true);
  await assert.rejects(batchPromise, /cancelled|取消/i);

  const cancelled = studio.executor.getJob(batchJobId)!;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.videoTask, undefined, 'queued take 2 cancel must stay zero-charge with no videoTask');
  assert.equal(cancelled.message, '已取消');

  // Guarded .pending receipt must be released because take 1 already saved its VideoOrder and take 2 never dispatched!
  assert.equal(
    await new ExecutionReceipt(project.rootDir, canvas.id, 'v-batch', 'batch-guarded-1').pendingJob(),
    undefined,
  );
  // Take 1's committed output remains preserved in takeHistory.
  const afterCancelCanvas = await studio.store.getCanvas(project.id, canvas.id);
  assert.equal(afterCancelCanvas.nodes.find((n) => n.id === 'v-batch')?.data.takeHistory?.length, 1);

  // Release sibling and verify a follow-up guarded run on v-batch succeeds without "result is unknown".
  state.holdVideoCompletion = undefined;
  holdTake2QueueBlocker.resolve();
  await siblingPromise;

  const followUp = await studio.executor.runNode(project.id, canvas.id, 'v-batch', {
    guarded: true,
    idempotencyKey: 'batch-guarded-2',
  });
  assert.equal(followUp.job.status, 'completed');
});

test('paid image and audio tasks retain charges when assets are missing', async t => {
  const { studio } = await createQuotaFixture(t, { missingAssets: true });
  const capture = t.mock.method(studio.tracker, 'capture');
  for (const nodeType of ['image', 'audio']) {
    const trace = new GenerationTrace(studio.tracker, { nodeType });
    const model = nodeType === 'image' ? 'nano-banana-3' : 'elevenlabs-sound-v3';
    const generate = nodeType === 'image' ? generateOpenDesignImage : generateOpenDesignAudio;
    await assert.rejects(trace.run(() => generate({ model, prompt: 'rain' })), /succeeded without assets/);
    trace.finish({ model, outcome: 'failure' });
  }
  const costs = capture.mock.calls.filter(c => c.arguments[0] === 'generation_finished').map(c => c.arguments[1]?.estimated_cost_usd);
  assert.deepEqual(costs, [0.02, 0.03]);
});

for (const modality of ['image', 'audio'] as const) {
  test('a failed platform download preserves the ' + modality + ' estimate without a settlement', async t => {
    const { studio } = await createQuotaFixture(t, { unpricedDownloadFailure: true });
    const capture = t.mock.method(studio.tracker, 'capture');
    const trace = new GenerationTrace(studio.tracker, { nodeType: modality });
    const resolved = await studio.providers.resolveModel('opendesign:nano-banana-3', 'image');
    const id = modality === 'image' ? 'opendesign:nano-banana-3' : 'opendesign:elevenlabs-sound-v3';
    t.mock.method(studio.providers, 'resolveModel', async () => ({
      provider: resolved.provider,
      model: { ...resolved.model, id, modality, priceUnit: 'request', priceUsd: 0.08 },
    }));
    await assert.rejects(trace.run(() => modality === 'image'
      ? studio.providers.generateImage({ model: id, prompt: 'rain' })
      : studio.providers.generateAudio({ model: id, prompt: 'rain' })), /404/);
    trace.finish({ outcome: 'failure' });
    const finished = capture.mock.calls.find(c => c.arguments[0] === 'generation_finished');
    assert.equal(finished?.arguments[1]?.estimated_cost_usd, 0.08);
  });
}

test('video downloads without a workflow receipt handler retain the settled estimate', async t => {
  const { studio } = await createQuotaFixture(t, { unpricedDownloadFailure: true });
  const capture = t.mock.method(studio.tracker, 'capture');
  const trace = new GenerationTrace(studio.tracker, { nodeType: 'video' });
  const model = 'opendesign:magi-2';
  const resolved = await studio.providers.resolveModel(model, 'video');
  t.mock.method(studio.providers, 'resolveModel', async () => ({
    provider: resolved.provider,
    model: { ...resolved.model, priceUnit: 'request', priceUsd: 0.18 },
  }));
  await assert.rejects(trace.run(() => studio.providers.generateVideo({
    model, mode: 'text-to-video', prompt: 'rain', duration: 5,
  })), /404/);
  trace.finish({ outcome: 'failure' });
  const finished = capture.mock.calls.find(c => c.arguments[0] === 'generation_finished');
  assert.equal(finished?.arguments[1]?.estimated_cost_usd, 0.18);
});

test('OPEND-7565: needs_reconciliation releases the video slot, keeps the original order, and recovers it later without a new order', { timeout: 60_000 }, async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 4 });
  const { project, canvas } = await studio.store.createProject({ name: 'Needs Reconciliation' });
  await studio.store.updateCanvas(project.id, canvas.id, {
    nodes: [createVideoNode('r1', '镜1', 'recon-1'), createVideoNode('r2', '镜2', 'queued-2')],
  });
  const reconTaskId = 'vwt_recon_1';
  let reconciling = true;
  let reconPolls = 0;
  state.faultHandler = ({ prompt }) => prompt === 'recon-1'
    ? { status: 409, body: { code: 'request_state_unknown', task_id: reconTaskId } }
    : undefined;
  state.pollHandler = (taskId) => {
    if (taskId !== reconTaskId) return undefined;
    reconPolls += 1;
    return reconciling
      ? { task_id: taskId, status: 'running', phase: 'needs_reconciliation' }
      : { task_id: taskId, status: 'succeeded', actual_cost_usd: 0.24 };
  };
  const reconAttempts = () => state.videoAttempts.filter((a) => a.prompt === 'recon-1').length;

  // One local video slot: shot 2 waits behind the unconfirmed shot 1.
  const first = studio.executor.runNode(project.id, canvas.id, 'r1', { queueMaxConcurrency: 1 });
  await t.waitFor(() => assert.equal(reconAttempts(), 1));
  const second = studio.executor.runNode(project.id, canvas.id, 'r2', { queueMaxConcurrency: 1 });
  await t.waitFor(() => {
    assert.ok(studio.executor.listJobs(project.id).find((j) => j.nodeId === 'r2' && j.status === 'queued'));
  });

  await assert.rejects(first, (err: unknown) =>
    err instanceof VideoPendingError && err.taskId === reconTaskId && err.timedOut === 'needs_reconciliation');
  const secondResult = await second;
  assert.equal(secondResult.node.data.status, 'completed', 'queued shot gets the released slot');
  assert.ok(reconPolls >= 1 && reconPolls <= 4, `short confirmation only, got ${reconPolls} polls`);

  let saved = await studio.store.getProject(project.id);
  const order = saved.videoOrders?.find((o) => o.taskId === reconTaskId);
  assert.ok(order, 'original task id is kept for recovery');
  assert.equal(order.status, 'pending');
  assert.equal(order.waitTimedOut, 'needs_reconciliation');
  let nodeAfter = (await studio.store.getCanvas(project.id, canvas.id)).nodes.find((n) => n.id === 'r1');
  assert.notEqual(nodeAfter?.data.status, 'error', 'unconfirmed is not a failure');

  const projectRes = await studio.app.request(`/api/projects/${project.id}`);
  const clientOrder = ((await projectRes.json()) as { project: { videoOrders?: Array<Record<string, unknown>> } })
    .project.videoOrders?.find((o) => o.taskId === reconTaskId);
  assert.equal(clientOrder?.waitTimedOut, 'needs_reconciliation');
  assert.equal(clientOrder?.taskUrl, undefined);

  // Repeated recovery and re-running the shot only query the original task.
  for (let i = 0; i < 2; i++) {
    const res = await studio.app.request(`/api/projects/${project.id}/video-orders/${order.id}/recover`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'pending', waitTimedOut: 'needs_reconciliation' });
  }
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'r1'),
    (err: unknown) => err instanceof VideoPendingError && err.timedOut === 'needs_reconciliation');
  assert.equal(reconAttempts(), 1, 'no new video order while the result is unconfirmed');

  // AMR later reconciles the task as succeeded: recovery fetches the original video.
  reconciling = false;
  const recovered = await studio.app.request(`/api/projects/${project.id}/video-orders/${order.id}/recover`, { method: 'POST' });
  assert.equal(recovered.status, 200);
  assert.equal(((await recovered.json()) as { status: string }).status, 'saved');
  nodeAfter = (await studio.store.getCanvas(project.id, canvas.id)).nodes.find((n) => n.id === 'r1');
  assert.equal(nodeAfter?.data.status, 'completed');
  assert.equal(nodeAfter?.data.outputAssets?.length, 1);
  saved = await studio.store.getProject(project.id);
  const done = saved.videoOrders?.find((o) => o.taskId === reconTaskId);
  assert.equal(done?.status, 'saved');
  assert.equal(reconAttempts(), 1, 'recovery never re-submits the generation');
});

test('OPEND-7565: callers without a recoverable order keep polling through needs_reconciliation', { timeout: 60_000 }, async (t) => {
  const { studio, state } = await createQuotaFixture(t, { videoQuota: 4 });
  let polls = 0;
  state.pollHandler = (taskId) => ++polls <= 4
    ? { task_id: taskId, status: 'running', phase: 'needs_reconciliation' }
    : { task_id: taskId, status: 'succeeded', actual_cost_usd: 0.24 };
  const result = await studio.providers.generateVideo({
    requiredProviderId: 'opendesign-account', providerId: 'opendesign-account', model: 'opendesign:magi-2',
    prompt: 'no-receipt', duration: 5, resolution: '720p', aspectRatio: '9:16',
  });
  assert.equal(result.outputs.length, 1);
  assert.equal(polls, 5);
  assert.equal(state.videoAttempts.filter((a) => a.prompt === 'no-receipt').length, 1);
});

test('OPEND-7565: a late pending write never rolls back a succeeded video order', async (t) => {
  const { studio } = await createQuotaFixture(t, { videoQuota: 1 });
  const { project, canvas } = await studio.store.createProject({ name: 'Order rollback' });
  const order = {
    id: 'order-1', taskId: 'vwt_late', accountHash: 'acct', workspaceId: 'ws_team', canvasId: canvas.id, nodeId: 'v1',
    status: 'pending', take: { id: 'take-1', createdAt: new Date().toISOString(), costUsd: 0.24 },
  } as VideoOrder;
  await studio.store.addProjectCost(project.id, 0, order);
  await studio.store.addProjectCost(project.id, 0.24, { ...order, status: 'succeeded', actualCostUsd: 0.24 });
  await studio.store.addProjectCost(project.id, 0, { ...order, waitTimedOut: 'needs_reconciliation' });
  const saved = await studio.store.getProject(project.id);
  assert.equal(saved.videoOrders?.[0].status, 'succeeded');
  assert.equal(saved.totalCostUsd, 0.24);
});

test('OPEND-7565: a workflow keeps running its other shots while some submissions are unconfirmed', { timeout: 90_000 }, async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 6 });
  const { project, canvas } = await studio.store.createProject({ name: 'Unconfirmed workflow' });
  const editor: CanvasNode = {
    id: 'ed-after-1', type: 'editor', position: { x: 600, y: 0 },
    data: { label: '成片', nodeType: 'editor', status: 'idle' },
  };
  const saved = await studio.store.updateCanvas(project.id, canvas.id, {
    nodes: [1, 2, 3, 4, 5, 6].map((i) => createVideoNode(`n${i}`, `镜${i}`, `wf-${i}`)).concat(editor),
    edges: [{ id: 'e-n1-ed', source: 'n1', target: 'ed-after-1' }],
  });
  const unconfirmedPrompts = new Set(['wf-1', 'wf-3', 'wf-4', 'wf-5']);
  const promptByTask = new Map<string, string>();
  state.onVideoAccepted = (taskId, prompt) => { promptByTask.set(taskId, prompt); };
  state.pollHandler = (taskId) => unconfirmedPrompts.has(promptByTask.get(taskId) ?? '')
    ? { task_id: taskId, status: 'running', phase: 'needs_reconciliation' }
    : undefined;
  const hold = Promise.withResolvers<void>();
  state.holdVideoCompletion = hold.promise;

  const run = studio.executor.runWorkflow(project.id, canvas.id, {
    all: true, concurrency: 4, stopOnError: false, expectedRevision: saved.revision,
  });
  await t.waitFor(() => {
    assert.ok(studio.executor.listJobs(project.id).find((j) => j.nodeId === 'n6' && j.status === 'queued'));
  }, { timeout: 30_000 });
  state.holdVideoCompletion = undefined;
  hold.resolve();

  await assert.rejects(run, (err: unknown) => err instanceof VideoPendingError && err.timedOut === 'needs_reconciliation');
  const after = await studio.store.getCanvas(project.id, canvas.id);
  const status = (id: string) => after.nodes.find((n) => n.id === id)?.data.status;
  assert.equal(status('n2'), 'completed');
  assert.equal(status('n6'), 'completed', 'the queued shot gets a released slot and completes');
  assert.notEqual(status('ed-after-1'), 'completed', 'downstream of an unconfirmed shot is skipped');
  for (const prompt of ['wf-1', 'wf-2', 'wf-3', 'wf-4', 'wf-5', 'wf-6']) {
    assert.equal(state.videoAttempts.filter((a) => a.prompt === prompt).length, 1, `${prompt} is ordered exactly once`);
  }
  const orders = (await studio.store.getProject(project.id)).videoOrders ?? [];
  assert.equal(orders.filter((o) => o.waitTimedOut === 'needs_reconciliation' && o.status === 'pending').length, 4);
});

test('OPEND-7565: an adaptation run stops its queue before the unconfirmed shot releases the slot', { timeout: 60_000 }, async (t) => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 4 });
  const { project, canvas } = await studio.store.createProject({
    name: 'Unconfirmed adaptation', tags: ['adaptation'],
  });
  const saved = await studio.store.updateCanvas(project.id, canvas.id, {
    nodes: [createVideoNode('a1', '镜1', 'ad-1'), createVideoNode('a2', '镜2', 'ad-2'), createVideoNode('a3', '镜3', 'ad-3')],
  });
  state.pollHandler = (taskId) => ({ task_id: taskId, status: 'running', phase: 'needs_reconciliation' });
  await assert.rejects(studio.executor.runWorkflow(project.id, canvas.id, {
    all: true, concurrency: 1, stopOnError: false, expectedRevision: saved.revision,
  }));
  assert.deepEqual(state.videoAttempts.map((a) => a.prompt), ['ad-1'], 'no queued shot is submitted after the stop');
});

test('external MCP retains the receipt after image poll 401', async t => {
  const { studio, state } = await createQuotaFixture(t, {});
  state.imagePollUnauthorized = true;
  const { project, canvas } = await studio.store.createProject({ name: 'Image polling' });
  await studio.store.addNode(project.id, canvas.id, {
    id: 'img', type: 'image', data: { model: 'opendesign:nano-banana-3', providerId: 'opendesign-account', prompt: 'blue' },
  });
  const run = (idempotencyKey: string) => studio.executor.runNode(project.id, canvas.id, 'img', {
    guarded: true, externalMcp: true, idempotencyKey,
  });
  await assert.rejects(run('first'), (e: unknown) => e instanceof OpenDesignMediaError && e.status === 401);
  await assert.rejects(run('fresh'), /result is unknown/);
  assert.equal(state.imageTasks, 1);
});

test('external MCP retains saved video protection after a later failed order', async t => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { videoQuota: 4 });
  const { project, canvas } = await studio.store.createProject({ name: 'Video batch' });
  const node = createVideoNode('clip', 'Clip', 'blue');
  node.data.batchCount = 2;
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  state.pollHandler = () => state.videoAttempts.length > 1 ? { status: 'failed' } : undefined;
  const run = (idempotencyKey: string) => studio.executor.runNode(project.id, canvas.id, node.id, {
    guarded: true, externalMcp: true, idempotencyKey,
  });
  await assert.rejects(run('first'));
  const orders = (await studio.store.getProject(project.id)).videoOrders!;
  assert.deepEqual(orders.map(o => o.status), ['saved', 'failed']);
  const receipt = new ExecutionReceipt(project.rootDir, canvas.id, node.id);
  assert.equal(await receipt.pendingJob(), orders[0].jobId);
  await studio.executor.recoverVideoOrder(project.id, orders[1].id);
  await assert.rejects(run('fresh'), /result is unknown/);
  assert.equal(state.videoAttempts.length, 2);
});
