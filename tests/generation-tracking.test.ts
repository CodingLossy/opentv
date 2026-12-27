import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { currentGeneration, GenerationTrace } from '../server/generation-tracking.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { OpenTvTracker, OpenTvTrackingClient } from '../server/tracking.ts';

function fixture(t: TestContext, nodeType: string) {
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  const trace = new GenerationTrace(tracker, { nodeType });
  return { trace, result: () => capture.mock.calls.find(c => c.arguments[0] === 'generation_finished')!.arguments[1]! };
}

test('direct Sculta rendering is timed as generation', async t => {
  const { trace, result } = fixture(t, 'stage3d');
  await delay(15);
  trace.finish({ model: 'sculta-3d', modelProvider: 'sculta', outcome: 'success', estimatedCostUsd: 0 });
  assert.ok(Number(result().t4_ms) > 0);
  assert.equal(result().estimated_cost_usd, 0);
});

for (const explicit of [true, false]) {
  test('platform text inference records direct time and distinguishes zero from unpriced, explicit=' + explicit, async t => {
    const { trace, result } = fixture(t, 'text');
    const service = new ProviderService();
    const modelId = 'opendesign:test-text';
    const providerId = 'opendesign-account';
    t.mock.method(service, 'generateText', async () => {
      currentGeneration()?.resolved(modelId, providerId);
      await delay(15);
      return { modelId, providerId, content: 'test', estimatedCostUsd: 0, usage: explicit ? { costUsd: 0 } : {} };
    });
    const output = await trace.run(() => createWorkflowProviderAdapter(service).generateText({ prompt: 'test' }));
    trace.finish({ outcome: 'success', estimatedCostUsd: output.costUsd });
    assert.equal(result().estimated_cost_usd, explicit ? 0 : 'unknown');
    assert.ok(Number(result().t4_ms) > 0);
    assert.equal(result().billing_route, 'platform');
  });
}

test('compatible text failures report only the response status', async t => {
  const { generateCompatibleText } = await import('../server/providers/compatible.ts');
  const { trace, result } = fixture(t, 'text');
  t.mock.method(globalThis, 'fetch', async () => new Response('PRIVATE_ERROR', { status: 503 }));
  await assert.rejects(trace.run(() => generateCompatibleText({
    model: 'test-model', messages: [], baseUrl: 'https://example.invalid',
  })), /503/);
  trace.finish({ outcome: 'failure' });
  assert.equal(result().http_status, 503);
  assert.doesNotMatch(JSON.stringify(result()), /PRIVATE_ERROR/);
});

for (const stage of ['preflight', 'persistence', 'download']) {
  test('workflow failure retains timing and known costs during ' + stage, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tracking-failure-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const tracker = new OpenTvTracker({ spmA: null });
    const capture = t.mock.method(tracker, 'capture');
    const store = new ProjectStore(dir);
    const { project, canvas } = await store.createProject({ name: 'tracking' });
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [{ id: 'img', type: 'image', position: { x: 0, y: 0 },
        data: { nodeType: 'image', batchCount: stage === 'download' ? 2 : 1, label: 'frame', prompt: 'test', model: 'test-image', status: 'idle' } }],
      edges: [],
    });
    if (stage === 'persistence') {
      t.mock.method(store, 'saveAssetBuffer', async () => { await delay(20); throw new Error('persistence'); });
    }
    let batch = 0;
    const unexpected = async (): Promise<never> => { throw new Error('unexpected provider'); };
    const executor = new WorkflowExecutor(store, {
      validateMediaBindings: async () => {
        await delay(20);
        if (stage === 'preflight') throw new Error('preflight');
      },
      generateText: unexpected, generateVideo: unexpected, generateAudio: unexpected,
      generateImage: async () => {
        if (stage === 'download') {
          currentGeneration()?.recordCharge(batch === 0 ? 0.3 : 0.2);
          if (++batch === 2) throw new Error('download');
        }
        return { model: 'test-image', costUsd: 0.3, outputs: [{ buffer: Buffer.from('img'), mimeType: 'image/png' }] };
      },
    }, {}, tracker);
    await assert.rejects(executor.runNode(project.id, canvas.id, 'img'), new RegExp(stage));
    const events = capture.mock.calls.filter(c => c.arguments[0].startsWith('generation_'));
    assert.deepEqual(events.map(e => e.arguments[0]), ['generation_started', 'generation_finished']);
    const result = events[1].arguments[1]!;
    assert.equal(result.outcome, 'failure');
    assert.equal(result.estimated_cost_usd, stage === 'preflight' ? 'unknown' : stage === 'download' ? 0.5 : 0.3);
    assert.ok(Number(result.t1_ms) >= 10);
    if (stage === 'persistence') assert.ok(Number(result.t5_ms) >= 10);
  });
}

test('reported BYOK text charges override placeholder estimates only in telemetry', async t => {
  const { trace, result } = fixture(t, 'text');
  const service = new ProviderService();
  t.mock.method(service, 'generateText', async () => {
    currentGeneration()?.resolved('test-model', 'custom-compat');
    return { modelId: 'test-model', providerId: 'custom-compat', content: 'test', estimatedCostUsd: 0, usage: { costUsd: 0.14 } };
  });
  const output = await trace.run(() => createWorkflowProviderAdapter(service).generateText({ prompt: 'test' }));
  assert.equal(output.costUsd, 0);
  trace.finish({ outcome: 'success', estimatedCostUsd: output.costUsd });
  assert.equal(result().estimated_cost_usd, 0.14);
});

test('agent export fails if the stitched asset could not be registered', async t => {
  const { AgentRuntime } = await import('../server/agents/runtime.ts');
  const { ffmpegMedia } = await import('../server/media/ffmpeg.ts');
  const { VALID_PNG_BUFFER } = await import('./fixtures/media.ts');
  const dir = await mkdtemp(path.join(tmpdir(), 'tracking-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'export' });
  const clip = await store.saveAssetBuffer(project.id, { filename: 'frame.png', buffer: VALID_PNG_BUFFER, kind: 'image' });
  const runtime = new AgentRuntime({ projectStore: store, tracker });
  const session = await runtime.createSession(project.id, { canvasId: canvas.id, mode: 'auto' });
  t.mock.method(ffmpegMedia, 'stitchClips', async ({ outputPath }: { outputPath: string }) => ({ outputPath }));
  t.mock.method(store, 'registerExistingAsset', async () => { throw new Error('registration failed'); });
  await assert.rejects(runtime.executeNativeTool(session, 'stitch_video', { clipPaths: [clip.relativePath] }), /registration failed/);
  const events = capture.mock.calls.filter(c => c.arguments[0].startsWith('export_'));
  assert.deepEqual(events.map(c => c.arguments[0]), ['export_started', 'export_finished']);
  assert.equal(events[0].arguments[1]?.export_id, events[1].arguments[1]?.export_id);
  assert.equal(events[1].arguments[1]?.outcome, 'failure');
});

test('a custom local video provider ID still resolves to local billing and free generation', async t => {
  const { trace, result } = fixture(t, 'video');
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(init.method + ' ' + new URL(url).pathname);
    return Response.json({ MiniMaxH3Loader: {}, MiniMaxH3Sampler: {}, SaveVideo: {} });
  });
  const service = new ProviderService();
  t.mock.method(service, 'resolveModel', async () => ({
    provider: { id: 'studio', kind: 'local-video', enabled: true, name: 'Studio' },
    model: { id: 'local-model', modality: 'video' },
  }));
  await assert.rejects(trace.run(() => service.generateVideo({
    prompt: 'frame', beforeDispatch: async () => { throw new Error('stop before local execution'); },
  })), /stop before local execution/);
  assert.deepEqual(calls, ['GET /object_info']);
  trace.finish({ outcome: 'success', estimatedCostUsd: 0 });
  assert.equal(result().billing_route, 'local');
  assert.equal(result().model_provider, 'local-minimax-h3');
  assert.equal(result().model, 'custom_model');
  assert.equal(result().estimated_cost_usd, 0);
});

test('catalog resolution before dispatch is preparation even when the lookup fails', async t => {
  const { trace, result } = fixture(t, 'image');
  const service = new ProviderService();
  t.mock.method(service, 'resolveModel', async () => {
    await delay(30);
    throw new Error('catalog lookup');
  });
  trace.move('generate');
  await assert.rejects(trace.run(() => service.generateImage({ model: 'test', prompt: 'test' })), /catalog lookup/);
  trace.finish({ outcome: 'failure' });
  assert.ok(Number(result().t1_ms) >= 20);
  assert.ok(Number(result().t4_ms) < Number(result().t1_ms));
});

test('local previous-frame extraction ignores the unused cloud binding', t => {
  const { trace, result } = fixture(t, 'image');
  trace.finish({ model: 'local:previous-frame', modelProvider: 'opendesign-account', estimatedCostUsd: 0, outcome: 'success' });
  assert.equal(result().billing_route, 'local');
  assert.equal(result().estimated_cost_usd, 0);
  assert.equal(result().model_provider, 'unknown');
  assert.equal(result().model_provider_unknown_reason, 'no_model_required');
});

test('a successful video receipt retains its estimate if the download fails', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tracking-receipt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'receipt' });
  const model = 'opendesign:magi-2';
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [{ id: 'clip', type: 'video', position: { x: 0, y: 0 },
      data: { nodeType: 'video', label: 'clip', prompt: 'test', mode: 'text-to-video', model, status: 'idle' } }],
    edges: [],
  });
  const unexpected = async (): Promise<never> => { throw new Error('unexpected provider'); };
  const executor = new WorkflowExecutor(store, {
    generateText: unexpected, generateImage: unexpected, generateAudio: unexpected,
    generateVideo: async input => {
      await input.onReceipt?.({ modelId: model, status: 'succeeded', estimatedCostUsd: 0.18, taskId: 'task-1', accountHash: 'test' });
      throw new Error('download failed');
    },
  }, {}, tracker);
  await assert.rejects(executor.runNode(project.id, canvas.id, 'clip'), /download failed/);
  const event = capture.mock.calls.find(c => c.arguments[0] === 'generation_finished')!;
  assert.equal(event.arguments[1]?.estimated_cost_usd, 0.18);
});

for (const type of ['script', 'director', 'editor'] as const) {
  test('workflow tracks ' + type + ' post-processing failures after generation', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tracking-output-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const tracker = new OpenTvTracker({ spmA: null });
    const capture = t.mock.method(tracker, 'capture');
    const store = new ProjectStore(dir);
    const { project, canvas } = await store.createProject({ name: 'post-processing' });
    const { VALID_PNG_BUFFER } = await import('./fixtures/media.ts');
    const clip = await store.saveAssetBuffer(project.id, { filename: 'frame.png', buffer: VALID_PNG_BUFFER, kind: 'image' });
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [
        { id: 'input', type: 'image', position: { x: 0, y: 0 },
          data: { nodeType: 'image', label: 'frame', status: 'completed', outputAssets: [clip] } },
        { id: 'out', type, position: { x: 300, y: 0 },
          data: { nodeType: type, label: type, prompt: 'test', status: 'idle' } },
      ],
      edges: type === 'editor' ? [{ id: 'edge', source: 'input', target: 'out' }] : [],
    });
    const { ffmpegMedia } = await import('../server/media/ffmpeg.ts');
    t.mock.method(ffmpegMedia, 'stitchClips', async ({ outputPath }: { outputPath: string }) => ({ outputPath }));
    t.mock.method(store, 'registerExistingAsset', async () => { await delay(20); throw new Error('asset save failed'); });
    const unexpected = async (): Promise<never> => { throw new Error('unexpected provider'); };
    const executor = new WorkflowExecutor(store, {
      generateVideo: unexpected, generateImage: unexpected, generateAudio: unexpected,
      generateText: async () => ({ text: '{"shots":[]}', model: 'test', costUsd: 0.08 }),
    }, {}, tracker);
    await assert.rejects(executor.runNode(project.id, canvas.id, 'out'), type === 'editor' ? /asset save failed/ : /No shots/);
    const event = capture.mock.calls.find(c => c.arguments[0] === 'generation_finished')!;
    assert.equal(event.arguments[1]?.outcome, 'failure');
    if (type === 'editor') assert.ok(Number(event.arguments[1]?.t5_ms) >= 10);
    else assert.equal(event.arguments[1]?.estimated_cost_usd, 0.08);
  });
}

test('an optional text review cannot overwrite the video task HTTP status', async t => {
  const { generateCompatibleText } = await import('../server/providers/compatible.ts');
  const { trace, result } = fixture(t, 'video');
  trace.response(200);
  t.mock.method(globalThis, 'fetch', async () => new Response('review failed', { status: 503 }));
  await assert.rejects(trace.run(() => generateCompatibleText({
    model: 'test-model', messages: [], baseUrl: 'https://example.invalid',
  })), /503/);
  trace.finish({ outcome: 'success' });
  assert.equal(result().http_status, 200);
});

test('cancelling image recovery retains the last submission HTTP status', async t => {
  const { submitImageWithRecovery } = await import('../server/providers/media-recovery.ts');
  const { trace, result } = fixture(t, 'image');
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: 'service_unavailable', message: 'membership entitlement is temporarily unavailable',
  }, { status: 503 }));
  await assert.rejects(trace.run(() => submitImageWithRecovery(
    'https://example.invalid', { 'Idempotency-Key': 'test' }, '{}',
    async () => {}, controller.signal, () => controller.abort(),
  )), { name: 'AbortError' });
  trace.finish({ outcome: 'cancelled' });
  assert.equal(result().http_status, 503);
});

test('local coding agent text keeps its explicit zero cost without exposing agent names', t => {
  const { trace, result } = fixture(t, 'text');
  trace.finish({ model: 'local-agent/private-name', modelProvider: 'local-agent', outcome: 'success', estimatedCostUsd: 0 });
  assert.equal(result().billing_route, 'local');
  assert.equal(result().estimated_cost_usd, 0);
  assert.equal(result().model_provider, 'local-agent');
  assert.equal(result().model, 'local-agent');
  assert.doesNotMatch(JSON.stringify(result()), /private-name/);
});

for (const status of [200, 503]) {
  test('AtlasCloud text records HTTP ' + status, async t => {
    const { generateAtlasText } = await import('../server/providers/atlascloud.ts');
    const { trace, result } = fixture(t, 'text');
    t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [] }, { status }));
    const call = trace.run(() => generateAtlasText({
      apiKey: 'fixture', model: 'test', messages: [], baseUrl: 'https://example.invalid',
    }));
    if (status === 200) await call;
    else await assert.rejects(call, /503/);
    trace.finish({ outcome: status === 200 ? 'success' : 'failure' });
    assert.equal(result().http_status, status);
  });
}

test('mixed batches keep six-decimal charges, estimates and a failed download charge', t => {
  const { trace, result } = fixture(t, 'image');
  trace.recordCharge(0.000004);
  trace.batchCompleted(0);
  trace.batchCompleted(0.12);
  trace.recordCharge(0.000007);
  trace.batchCompleted(0.12001);
  trace.recordCharge(0.2);
  trace.finish({ outcome: 'failure', estimatedCostUsd: 0.12001 });
  assert.equal(result().estimated_cost_usd, 0.320011);
});

test('a failed local coding agent keeps the provider inferred at dispatch', async t => {
  const { setLocalAgentTextRunnerForTests } = await import('../server/providers/local-agent-text.ts');
  const { trace, result } = fixture(t, 'text');
  const dir = await mkdtemp(path.join(tmpdir(), 'tracking-local-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => setLocalAgentTextRunnerForTests(null));
  setLocalAgentTextRunnerForTests(async () => { throw new Error('CLI unavailable'); });
  const service = new ProviderService(path.join(dir, 'config.json'));
  await assert.rejects(trace.run(() => service.generateText({ model: 'local-agent/codex', messages: [] })), /CLI unavailable/);
  trace.finish({ model: 'local-agent/codex', outcome: 'failure' });
  assert.equal(result().model_provider, 'local-agent');
  assert.equal(result().billing_route, 'local');
});

test('a successful video estimate cannot be counted again when the workflow sees the same receipt', t => {
  const { trace, result } = fixture(t, 'video');
  const receipt = { status: 'succeeded', estimatedCostUsd: 0.18 };
  trace.videoReceipt(receipt);
  trace.videoReceipt(receipt);
  trace.batchCompleted(0.18);
  trace.recordCharge(0.09);
  trace.videoReceipt({ ...receipt, actualCostUsd: 0.09 });
  trace.finish({ outcome: 'failure' });
  assert.equal(result().estimated_cost_usd, 0.27);
});

for (const [kind, provider, route] of [
  ['opendesign-account', 'opendesign-account', 'platform'],
  ['openai-compatible', 'openai-compatible', 'byok'],
  ['unrecognized', 'custom_byok', 'byok'],
]) {
  test('custom provider IDs use the resolved kind without disclosing model names: ' + kind, t => {
    const { trace, result } = fixture(t, 'text');
    trace.resolved('private-model', 'private-provider', kind);
    trace.finish({ outcome: 'success' });
    assert.equal(result().model_provider, provider);
    assert.equal(result().billing_route, route);
    assert.equal(result().model, 'custom_model');
  });
}

for (const type of ['generation', 'export']) {
  test(type + ' records only the first outcome even when later cleanup fails', t => {
    const tracker = new OpenTvTracker({ spmA: null });
    const capture = t.mock.method(tracker, 'capture');
    const trace = new GenerationTrace(tracker);
    if (type === 'generation') trace.start({ nodeType: 'video' });
    const finish = type === 'generation' ? trace.finish.bind(trace) : tracker.startExport({ exportKind: 'video_stitch' });
    finish({ outcome: 'success' });
    finish({ outcome: 'failure', error: new Error('cleanup failed') });
    const calls = capture.mock.calls;
    assert.deepEqual(calls.map(c => c.arguments[0]), [type + '_started', type + '_finished']);
    const id = type + '_id';
    assert.ok(calls[0].arguments[1]?.[id]);
    assert.equal(calls[1].arguments[1]?.[id], calls[0].arguments[1]?.[id]);
    assert.equal(calls[1].arguments[1]?.outcome, 'success');
  });
}

test('generation and export starts sample bursts separately without dropping terminal facts', t => {
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(OpenTvTrackingClient.prototype, 'capture', () => {});
  const active = t.mock.method(tracker, 'isActive', () => false);
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const start = () => new GenerationTrace(tracker, { nodeType: 'video' });
  start();
  active.mock.mockImplementation(() => true);
  new GenerationTrace(tracker, { nodeType: 'video', ctx: { dnt: true } });
  assert.equal(capture.mock.callCount(), 0);
  for (let i = 0; i < 60; i++) start();
  assert.equal(capture.mock.callCount(), 60);
  start().finish({ outcome: 'failure' });
  assert.equal(capture.mock.callCount(), 61);
  assert.equal(capture.mock.calls.at(-1)?.arguments[0], 'generation_finished');
  for (let i = 62; i <= 70; i++) start();
  assert.equal(capture.mock.callCount(), 62);
  for (let i = 0; i < 700; i++) tracker.startExport({ exportKind: 'project_zip' });
  assert.equal(capture.mock.calls.filter(c => c.arguments[0] === 'export_started').length, 120);
  tracker.startExport({ exportKind: 'project_zip' })({ outcome: 'success' });
  assert.equal(capture.mock.calls.at(-1)?.arguments[0], 'export_finished');
  now += 60_000;
  start();
  tracker.startExport({ exportKind: 'project_zip' });
  assert.deepEqual(capture.mock.calls.slice(-2).map(c => c.arguments[0]), ['generation_started', 'export_started']);
});

for (const stage of ['build', 'render', 'save'] as const) {
  test('Sculta failures identify ' + stage + ' without leaking diagnostics', t => {
    const tracker = new OpenTvTracker({ spmA: null });
    const capture = t.mock.method(tracker, 'capture');
    for (const outcome of ['failure', 'success', 'cancelled'] as const) {
      const trace = new GenerationTrace(tracker, { nodeType: 'stage3d', scultaAction: stage === 'build' ? 'build' : 'render' });
      if (stage === 'save') trace.move('save');
      const error = Object.assign(new Error('private stderr'), { code: stage === 'save' ? 'ENOSPC' : 'LOCAL_OUTPUT_INVALID' });
      trace.finish({ model: 'sculta-3d', modelProvider: 'sculta', outcome, error });
      const props = capture.mock.calls.at(-1)!.arguments[1]!;
      assert.equal(props.failure_stage, outcome === 'failure' ? stage : undefined);
      assert.equal(props.failure_reason, outcome === 'failure' ? stage === 'save' ? 'disk_full' : 'invalid_output' : undefined);
      assert.doesNotMatch(JSON.stringify(props), /private/);
    }
  });
}

test('workflow diagnostics reject unrecognized data and omit cancelled failures', t => {
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  for (const outcome of ['failure', 'cancelled'] as const) {
    tracker.trackWorkflowRunFinished({
      totalNodes: 2, durationMs: 0, outcome, failedNodeType: 'private label', failedGenerationId: 'private job',
      failureStage: 'private phase' as never, error: Object.assign(new Error('private detail'), { code: 'private code' }),
    });
    const props = capture.mock.calls.at(-1)!.arguments[1]!;
    assert.equal(props.failure_stage, outcome === 'failure' ? 'workflow' : undefined);
    assert.equal(props.failure_reason, outcome === 'failure' ? 'other' : undefined);
    assert.doesNotMatch(JSON.stringify(props), /private/);
  }
});
