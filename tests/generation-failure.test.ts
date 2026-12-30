import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startMockCollector } from './helpers/tracking-collector.ts';
import { ProviderService } from '../server/providers/store.ts';
import { GenerationTrace, generationStep } from '../server/generation-tracking.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { knownFailure, MissingProviderCredentialsError, ModelUnavailableError, VideoPendingError } from '../server/providers/errors.ts';
import { createOpenDesignTaskFailureError, generateOpenDesignVideo, OpenDesignMediaError, VideoSubmissionUnknownError } from '../server/providers/opendesign.ts';
import { localResponseError } from '../server/providers/local-diagnostics.ts';
import { failureSite, platformTaskCode } from '../server/failure-diagnostics.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';
import { createTv104Fixture } from './helpers/opendesign-workspace-fixture.ts';

function recording(t: TestContext) {
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  return { tracker, events: () => capture.mock.calls.map(call => call.arguments) };
}

for (const scope of ['single_node', 'workflow', 'resolved']) {
  test('video preflight reports exactly once for ' + scope, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'video-failure-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new ProjectStore(dir);
    const { project, canvas } = await store.createProject({ name: 'preflight' });
    const model = 'private-model';
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [{ id: 'clip', type: 'video', position: { x: 0, y: 0 }, data: {
        nodeType: 'video', label: 'clip', prompt: 'private-prompt', status: 'idle', model,
        ...(scope === 'resolved' ? { mode: 'text-to-video' } : {}),
      } }], edges: [],
    });
    const { tracker, events } = recording(t);
    const unavailable = async (): Promise<never> => { throw new ModelUnavailableError(model, 'unavailable'); };
    const unexpected = async (): Promise<never> => assert.fail('unexpected generation');
    const executor = new WorkflowExecutor(store, {
      implicitVideoModel: unavailable, validateMediaBindings: unavailable,
      generateText: unexpected, generateImage: unexpected, generateVideo: unexpected, generateAudio: unexpected,
    }, {}, tracker);
    const workflow = scope === 'workflow';
    await assert.rejects(workflow ? executor.runWorkflow(project.id, canvas.id, { all: true }) :
      executor.runNode(project.id, canvas.id, 'clip'), ModelUnavailableError);
    const terminal = events().filter(([name]) => name.endsWith('_finished'));
    assert.deepEqual(terminal.map(([name]) => name), [workflow ? 'workflow_run_finished' : 'generation_finished']);
    const props = terminal[0][1]!;
    assert.equal(props.outcome, 'failure');
    assert.equal(props.failure_stage, workflow ? 'preflight' : 'prepare');
    if (workflow) assert.equal(props.executed_nodes, 0);
    else assert.equal(props.attempt_no, 1);
    for (const key of ['has_first_frame', 'has_last_frame']) {
      if (scope === 'resolved') assert.equal(props[key], false);
      else assert.equal(key in props, false);
    }
  });
}

const secret = 'https://private.example.com/image /users/private/file.png private-prompt';
for (const scenario of ['first', 'both', 'reference', 'style', 'none', 'read', 'upload', 'submit', 'download']) {
  test('platform video telemetry follows the wire request and failure in ' + scenario, async t => {
    const style = scenario === 'style';
    const { state, home } = await createTv104Fixture(t, style ? await resolveMediaBinaries() : undefined);
    const collector = await startMockCollector();
    t.after(() => collector.close());
    const tracker = new OpenTvTracker({
      configDir: home, env: {}, endpoint: collector.url, environment: 'test', forceAllowInTests: true,
      initialTelemetryEnabled: true, readMachineId: () => null,
    });
    t.after(() => tracker.shutdown());
    const trace = new GenerationTrace(tracker, { nodeType: 'video', runScope: 'single_node' });
    const model = 'opendesign:magi-2';
    trace.resolved(model, 'opendesign-account');
    const first = ['first', 'both', 'read', 'upload'].includes(scenario);
    const last = scenario === 'both';
    const code = scenario === 'first' ? 'plan_required' : secret;
    if (['first', 'both', 'none', 'style'].includes(scenario)) {
      state.terminalStatus = 'failed';
      state.taskError = style ? 'content_policy_violation' : { code, message: secret };
    }
    if (scenario === 'upload') state.rejectUpload = true;
    if (scenario === 'submit') state.rejectSubmit = true;
    state.videoErrorBody = { code: scenario === 'submit' ? 'insufficient_balance' : 'invalid_token', message: secret };
    if (scenario === 'download') state.contentStatus = 402;
    const result = trace.run(() => generateOpenDesignVideo({
      model, prompt: secret, workspaceId: 'ws_plus',
      image: scenario === 'read' ? path.join(home, 'missing.png') : first || style ? VALID_PNG_BUFFER : undefined,
      video: style ? VALID_MP4_BUFFER : undefined,
      lastImage: last ? VALID_PNG_BUFFER : undefined,
      referenceImages: scenario === 'reference' ? [VALID_PNG_BUFFER] : undefined,
    }));
    if (scenario === 'reference') {
      await result;
      trace.finish({ outcome: 'success' });
    } else {
      await assert.rejects(result, error => {
        trace.finish({ outcome: 'failure', error, attemptNo: 1 });
        return true;
      });
    }
    await tracker.flush();
    const terminal = collector.events.filter(e => e.event === 'generation_finished');
    assert.equal(terminal.length, 1);
    const props = terminal[0].properties!;
    assert.doesNotMatch(JSON.stringify(collector.batches), /private|file\.png|missing\.png|https?:\/\//);
    if (scenario === 'both' || scenario === 'download') assert.equal(props.error_category, 'runtime');
    if (scenario === 'submit') assert.equal(props.error_category, 'server_error');
    const roles = (state.videoSubmissions[0]?.body.images as { role: string }[] | undefined)?.map(i => i.role) ?? [];
    if (state.videoSubmissions.length) {
      assert.equal(roles.includes('first_frame'), first);
      assert.equal(roles.includes('last_frame'), last);
    }
    if (style) assert.deepEqual(roles, ['reference']);
    const expectedCode = style ? 'content_policy_violation' : scenario === 'first' ? code : 'other';
    const stage = state.terminalStatus ? 'poll' : scenario === 'reference' ? undefined : scenario;
    assert.deepEqual([props.has_first_frame, props.has_last_frame, props.failure_stage, props.upstream_error_code],
      [first, last, stage, state.terminalStatus ? expectedCode : undefined]);
  });
}

test('platform image reference validation reports read before dispatch', async t => {
  const { studio } = await createQuotaFixture(t);
  const resolved = await studio.providers.resolveModel('opendesign:nano-banana-3', 'image');
  t.mock.method(studio.providers, 'resolveModel', async () => ({
    ...resolved, model: { ...resolved.model, supportsReferenceImages: true },
  }));
  const { tracker, events } = recording(t);
  const trace = new GenerationTrace(tracker, { nodeType: 'image' });
  await assert.rejects(trace.run(() => studio.providers.generateImage({
    model: 'opendesign:nano-banana-3', prompt: 'rain', referenceImages: [path.join(tmpdir(), 'private-missing.png')],
  })), error => {
    assert.equal((error as { code?: string }).code, 'media_input_missing');
    trace.finish({ outcome: 'failure', error });
    return true;
  });
  assert.equal(events().at(-1)![1]!.failure_stage, 'read');
  assert.doesNotMatch(JSON.stringify(events()), /private-missing/);
});

for (const nodeType of ['image', 'audio'] as const) {
  test('platform ' + nodeType + ' reports download when the generated asset returns 404', async t => {
    const { studio } = await createQuotaFixture(t, { unpricedDownloadFailure: true });
    const { tracker, events } = recording(t);
    const trace = new GenerationTrace(tracker, { nodeType });
    const { providers } = studio;
    const model = nodeType === 'image' ? 'opendesign:nano-banana-3' : 'opendesign:elevenlabs-sound-v3';
    if (nodeType === 'audio') {
      const resolved = await providers.resolveModel('opendesign:nano-banana-3', 'image');
      t.mock.method(providers, 'resolveModel', async () => ({
        provider: resolved.provider, model: { ...resolved.model, id: model, modality: nodeType },
      }));
    }
    const request = { model, prompt: 'rain' };
    await assert.rejects(trace.run(() => nodeType === 'image'
      ? providers.generateImage(request) : providers.generateAudio(request)), error => {
      assert.match(String(error), /404/);
      trace.finish({ outcome: 'failure', error });
      return true;
    });
    const terminal = events().filter(([name]) => name === 'generation_finished');
    assert.deepEqual(terminal.map(([, props]) => props?.failure_stage), ['download']);
    assert.equal(terminal[0][1]?.upstream_error_code, undefined);
    assert.equal(trace.failureDetails(nodeType).failureStage, 'save');
  });
}

test('quote failures stay with the failed operation and never overwrite another failure', async t => {
  const service = new ProviderService();
  const failure = new Error('private pricing context');
  t.mock.method(service, 'getOpenDesignScopeOptions', async () => { throw failure; });
  for (const fatal of [true, false]) {
    const { tracker, events } = recording(t);
    const trace = new GenerationTrace(tracker, { nodeType: 'video' });
    await trace.run(async () => {
      await assert.rejects(service.estimateMediaCostUsd({}), error => error === failure);
      trace.finish({ outcome: 'failure', error: fatal ? failure : new Error('different error') });
    });
    const props = events().at(-1)![1]!;
    assert.equal(props.failure_stage, fatal ? 'quote' : 'prepare');
    assert.equal(props.error_category, 'runtime');
    assert.doesNotMatch(JSON.stringify(props), /private/);
  }
});

test('concurrent media failures preserve the rejecting step and workflow timing stage', async t => {
  const { tracker, events } = recording(t);
  const trace = new GenerationTrace(tracker, { nodeType: 'video' });
  await trace.run(async () => {
    const results = await Promise.allSettled((['read', 'upload'] as const).map(step =>
      generationStep(step, async () => { throw new Error('private media'); })));
    assert.equal(results[0].status, 'rejected');
    trace.finish({ outcome: 'failure', error: results[0].reason });
  });
  assert.equal(events().at(-1)![1]!.failure_stage, 'read');
  assert.equal(trace.failureDetails('video').failureStage, 'prepare');
});

for (const kind of ['compatible-edit', 'compatible-generation', 'runway'] as const) {
  for (const input of ['missing', 'corrupt'] as const) {
    test(`${kind} ${input} reference reports read without leaking input`, async t => {
      const { generateCompatibleImage } = await import('../server/providers/compatible.ts');
      const { upscale } = await import('../server/providers/runway.ts');
      const { runwayUrl } = await import('../shared/runway.ts');
      const { writeFile } = await import('node:fs/promises');
      const dir = await mkdtemp(path.join(tmpdir(), 'private-reference-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const file = path.join(dir, 'private-input.png');
      if (input === 'corrupt') await writeFile(file, 'private-corrupt-content');
      const { tracker, events } = recording(t);
      const trace = new GenerationTrace(tracker, { nodeType: 'image' });
      trace.resolved('model', 'provider');
      const promise = trace.run(() => kind === 'runway'
        ? upscale({ model: 'model', prompt: 'private-prompt', mode: 'upscale', referenceImages: [file],
          upscaleReview: { order: 'a'.repeat(64) } as never },
          { id: 'runway', kind: 'runway', enabled: true, name: 'runway', baseUrl: runwayUrl, apiKey: 'private-key' }, dir)
        : generateCompatibleImage({ model: kind === 'compatible-edit' ? 'gpt-image-2' : 'doubao-seedream-4-0',
          providerId: kind === 'compatible-edit' ? 'relay' : 'ark', baseUrl: 'https://example.invalid/v1',
          prompt: 'private-prompt', referenceImages: [file] }));
      await assert.rejects(promise, error => { trace.finish({ outcome: 'failure', error }); return true; });
      assert.equal(events().at(-1)![1]!.failure_stage, 'read');
      assert.doesNotMatch(JSON.stringify(events()), /private|example\.invalid/);
    });
  }
}

test('failure_reason separates runtime failures without changing their category', t => {
  const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
  const socket = Object.assign(new TypeError('terminated'), { cause: Object.assign(new Error('closed'), { code: 'UND_ERR_SOCKET' }) });
  const cases: [unknown, string, string?][] = [
    [createOpenDesignTaskFailureError('video', 'failed', { code: 'provider_error', message: 'private: HTTP 400' }), 'upstream_task_failed'],
    [createOpenDesignTaskFailureError('video', 'expired', undefined), 'upstream_task_failed'],
    ...['unauthorized', 'rate_limited', 'insufficient_balance', 'plan_required'].map((code): [unknown, string, string] => [
      createOpenDesignTaskFailureError('video', 'failed', { code }), 'upstream_task_failed',
      ({ unauthorized: 'auth_expired', rate_limited: 'rate_limit', insufficient_balance: 'insufficient_balance' } as Record<string, string>)[code] ?? 'tier_limit_exceeded',
    ]),
    [knownFailure(new Error('Compatible video failed. private HTTP 400'), 'upstream_task_failed'), 'upstream_task_failed'],
    [new Error('Compatible video failed (HTTP 503) private HTTP 400'), 'other', 'server_error'],
    [new OpenDesignMediaError('video', 409, '{"error":{"code":"conflict"}}'), 'upstream_rejected'],
    [new OpenDesignMediaError('video', 400, 'private'), 'upstream_rejected'],
    [new Error('WaveSpeed submit error (422): private generation failed'), 'upstream_rejected'],
    [new OpenDesignMediaError('video', 409, '{"error":{"code":"request_state_unknown"}}'), 'order_unconfirmed'],
    [new VideoSubmissionUnknownError(), 'order_unconfirmed'],
    [new Error('ImagineArt submission outcome unknown. Check the provider before starting a new order.'), 'order_unconfirmed'],
    [new Error('ImagineArt submission result is unknown: private'), 'order_unconfirmed'],
    [new Error('Submission unconfirmed. Check Runway before starting a new task.'), 'order_unconfirmed'],
    [new OpenDesignMediaError('video', 402, 'private'), 'upstream_rejected', 'insufficient_balance'],
    [new OpenDesignMediaError('video', 429, 'private'), 'upstream_rejected', 'rate_limit'],
    [localResponseError(400, 'ComfyUI upload failed (HTTP 400)'), 'other'],
    [new Error('ImagineArt generation private completed without a usable https output URL.'), 'invalid_output'],
    [new VideoPendingError('private-task', false), 'order_unconfirmed'],
    [new Error('OpenDesign image task succeeded without assets'), 'invalid_output'],
    [new Error('OpenDesign did not return task_id'), 'invalid_output'],
    [new Error('h3.c exited with code 1: private stderr'), 'process'],
    [new ModelUnavailableError('private-model', 'private'), 'model_unavailable'],
    [new MissingProviderCredentialsError('OpenDesign account is not signed in'), 'provider_unavailable'],
    [new TypeError('private is undefined'), 'internal_error'],
    [socket, 'connection_failed'],
    [refused, 'connection_failed', 'network'],
    // Neither a failed download nor text quoted from a provider proves that the task failed.
    [new Error('OpenDesign video download failed after generation'), 'other'],
    [new Error('private detail: generation failed (400)'), 'other'],
    [undefined, 'other'],
  ];
  const { tracker, events } = recording(t);
  for (const [error, reason, category = 'runtime'] of cases) {
    for (const outcome of ['failure', 'cancelled'] as const) {
      new GenerationTrace(tracker, { nodeType: 'video' }).finish({ outcome, error });
      tracker.trackWorkflowRunFinished({ totalNodes: 1, durationMs: 0, outcome, error });
      for (const [, props] of events().slice(-2)) {
        assert.equal(props!.failure_reason, outcome === 'failure' ? reason : undefined, String(error));
        if (error) assert.equal(props!.error_category, category, String(error));
        assert.doesNotMatch(JSON.stringify(props), /private/);
      }
    }
  }
});

test('platform task codes keep known values and hide the rest', () => {
  for (const code of ['provider_error', ' Server_Busy ', 'upstream_timeout', 'expired', 'invalid_request']) {
    assert.equal(platformTaskCode(code), code.trim().toLowerCase());
  }
  for (const code of ['private_code', 'failed', undefined, {}]) assert.equal(platformTaskCode(code), 'other');
});

test('failure_site names our own code and never quotes the message or a user path', t => {
  const at = (stack: string, message = 'private') => {
    const error = new Error(message);
    error.stack = 'Error: ' + message + '\n' + stack;
    return failureSite({ outcome: 'failure', error }).failure_site;
  };
  const home = '/Users/private name (x)/app';
  assert.equal(at(`    at new MediaError (file://${home}/chunks/store-AB12.mjs:3:9)\n    at async ProviderService.resolve (file://${home}/chunks/store-AB12.mjs:12:3456)`),
    'ProviderService.resolve@store-AB12.mjs:12:3456');
  assert.equal(at('    at C:\\Users\\private\\server\\providers\\link.ts:8:2'), 'link.ts:8:2');
  assert.equal(at(`    at parse (${home}/node_modules/server/dist/x.mjs:1:1)\n    at fetch (node:internal/deps/undici:1:1)\n    at read (${home}/server/index.ts:5:6)`), 'read@index.ts:5:6');
  assert.equal(at(`    at run (${home}/plugins/private.mjs:1:1)`), undefined);
  // A message can contain text that looks like a frame.
  assert.equal(at('    at real (/app/server/index.ts:5:6)', 'x\n    at private (/a/server/private.ts:1:1)'), 'real@index.ts:5:6');
  for (const message of ['changed', 'failed', 'to', '']) {
    const rewritten = new Error('failed to load\n    at private (/a/server/private.ts:1:1)');
    void rewritten.stack;
    rewritten.message = message;
    assert.deepEqual(failureSite({ outcome: 'failure', error: rewritten }), {}, message);
  }
  const coded = (stack: string, message: string) => failureSite({ outcome: 'failure', error: Object.assign(new Error(message), { stack }) }).failure_site;
  assert.equal(coded('Error\n    at read (/app/server/a.ts:3:4)', ''), 'read@a.ts:3:4');
  assert.equal(coded('TypeError [ERR_X]: bad\n    at read (/app/server/a.ts:3:4)', 'bad'), 'read@a.ts:3:4');
  assert.equal(coded('Error: bad\r\n    at read (/app/server/a.ts:3:4)\r\n    at caller (/app/server/b.ts:1:2)', 'bad'), 'read@a.ts:3:4');
  const unreadable = Object.defineProperty(new Error('x'), 'stack', { get() { throw new TypeError('no stack'); } });
  assert.deepEqual(failureSite({ outcome: 'failure', error: unreadable }), {});

  const { tracker, events } = recording(t);
  const error = createOpenDesignTaskFailureError('video', 'failed', { code: 'provider_error', message: 'private' });
  for (const outcome of ['failure', 'cancelled'] as const) {
    new GenerationTrace(tracker, { nodeType: 'video' }).finish({ outcome, error });
    tracker.trackWorkflowRunFinished({ totalNodes: 1, durationMs: 0, outcome, error });
    tracker.trackTurnFinished({ turnId: 'turn', durationMs: 0, outcome, error });
    tracker.trackExportFinished({ exportKind: 'project_zip', durationMs: 0, outcome, error });
    for (const [name, props] of events().slice(-4)) {
      if (outcome === 'failure') assert.match(String(props!.failure_site), /^createOpenDesignTaskFailureError@opendesign\.ts:\d+:\d+$/, name);
      else assert.equal('failure_site' in props!, false, name);
    }
  }
});
