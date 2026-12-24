import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { isolateLocalWorkflows } from './helpers/local-workflows.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { GenerationTrace } from '../server/generation-tracking.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { operationFailure } from '../server/workflows/http-jobs.ts';
import type { CanvasNode } from '../shared/types.ts';
import errors from '../shared/local-image-errors.json' with { type: 'json' };
import { formatUserError } from '../web/src/utils/errorDisplay.ts';
import { canvasFixture, loadUi } from './helpers/agent-context-fixture.ts';

const providerId = 'local-minimax-h3';
const model = 'local/minimax-h3-image';

function image(id: string, selected?: string): CanvasNode {
  return { id, type: 'image', position: { x: 0, y: 0 },
    data: { label: id, nodeType: 'image', prompt: 'Rain', status: 'idle', model: selected, providerId } };
}

async function fixture(t: TestContext, overrides: { id?: string; enabled?: boolean; notes?: string; baseUrl?: string } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'tela-workflow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = path.join(root, 'config.json');
  await writeFile(config, JSON.stringify({ providers: [
    { id: providerId, name: 'Tela', kind: 'local-video', enabled: true, notes: 'engine=tela', defaultImageModel: model, ...overrides },
    { id: 'opendesign-account', kind: 'opendesign-account', enabled: false },
  ] }));
  const service = new ProviderService(config);
  return { service, env: isolateLocalWorkflows(t), validate: createWorkflowProviderAdapter(service).validateMediaBindings };
}

test('ComfyUI without an edit workflow rejects one or more direct images with the same model conflict', async t => {
  const { service } = await fixture(t, { notes: 'engine=comfyui' });
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected request'));
  for (const count of [1, 2]) {
    await assert.rejects(service.generateImage({
      providerId, model, prompt: 'Rain', referenceImages: Array(count).fill('unread.png'),
    }), { code: 'image_reference_model_conflict' });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('Tela without a base URL uses its own default for workflow probes and generation', async t => {
  const { service, validate } = await fixture(t);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    return Response.json({ data: init.method === 'POST' ? [{ b64_json: 'AQID' }] : [] });
  });
  await validate([image('shot', model)], undefined, undefined, true);
  assert.deepEqual(calls.splice(0), ['http://127.0.0.1:8765/health', 'http://127.0.0.1:8765/v1/images/generations']);
  await service.generateImage({ providerId, model, prompt: 'Rain' });
  assert.equal(calls.at(-1), 'http://127.0.0.1:8765/v1/images/generations');
  assert.ok(calls.every(url => new URL(url).port === '8765'));
});

test('Tela whitespace URL probes and submits to the same default address', async t => {
  const { service, validate } = await fixture(t, { baseUrl: '   ' });
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    urls.push(url);
    return Response.json({ data: init.method === 'POST' ? [{ b64_json: 'AQID' }] : [] });
  });
  await validate([image('shot', model)], undefined, undefined, true);
  await service.generateImage({ providerId, model, prompt: 'Rain' });
  assert.equal(urls.filter(url => url.endsWith('/health')).length, 2);
  assert.equal(urls.filter(url => url.endsWith('/images/generations')).length, 3);
  assert.deepEqual([...new Set(urls.map(url => new URL(url).origin))], ['http://127.0.0.1:8765']);
});

for (const requireProvider of [false, true]) {
  for (const [id, engine, enabled, selected] of [
    [providerId, 'h3c', true, ''], ['studio-h3', 'h3-ncnn', true, ''],
    ['studio-h3', 'tela', false, 'local/h3-image'], ['studio-h3', 'tela', false, 'local-h3-image'],
    [providerId, 'tela', false, ''],
  ] as const) {
    test(`local image binding ${engine} enabled=${enabled} model=${selected} required=${requireProvider}`, async t => {
      const { service, validate } = await fixture(t, { id, notes: 'engine=' + engine, enabled });
      const source = enabled ? 'endpoint_unsupported' : 'engine_not_ready';
      const code = 'local_image_' + source;
      const node = image('shot', selected);
      node.data.providerId = id;
      const requests = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected request'); });
      const beforeDispatch = t.mock.fn(async () => {});
      const tracker = new OpenTvTracker({ spmA: null });
      const capture = t.mock.method(tracker, 'capture');
      const trace = new GenerationTrace(tracker, { nodeType: 'image' });
      await assert.rejects(trace.run(() => service.generateImage({
        providerId: id, requiredProviderId: requireProvider ? id : undefined, model: selected, prompt: 'Rain', beforeDispatch,
      })), error => {
        assert.deepEqual(operationFailure(error), { status: 400, code });
        assert.ok(error instanceof Error);
        assert.equal(error.message, errors[source]['en-US']);
        trace.finish({ outcome: 'failure', error });
        return true;
      });
      const props = capture.mock.calls.find(c => c.arguments[0] === 'generation_finished')!.arguments[1];
      assert.partialDeepStrictEqual(props, {
        billing_route: 'local', local_failure_source: source, error_category: 'validation',
        ...(enabled ? { local_engine: engine } : {}),
      });
      assert.doesNotMatch(JSON.stringify(props), /nano-banana|google\//);
      await assert.rejects(validate([node], undefined, new Map([['shot', { requireProvider }]]), true), { code });
      assert.equal(requests.mock.callCount(), 0);
      assert.equal(beforeDispatch.mock.callCount(), 0);
    });
  }
}

for (const engine of ['comfyui', 'freevideo']) {
  test(engine + ' checks readiness without requiring the built-in image node for custom graphs', async t => {
    const { validate, service, env } = await fixture(t, { notes: 'engine=' + engine });
    env.OPENTV_LOCAL_H3_IMAGE_WORKFLOW = JSON.stringify({
      1: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}' } },
    });
    const paths: string[] = [];
    let ready = true;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const path = new URL(url).pathname;
      paths.push(path);
      return Response.json(path === '/system_stats' ? { ready } : {});
    });
    const beforeDispatch = t.mock.fn(async () => { throw new Error('dispatch reached'); });
    const run = () => service.generateImage({ providerId, model, prompt: 'Rain', beforeDispatch });
    await assert.rejects(run(), /dispatch reached/);
    const batch = () => validate([image('first', model), image('second', model)], undefined, new Map(), true);
    await batch();
    assert.deepEqual(paths, ['/system_stats', '/system_stats']);
    ready = false;
    await assert.rejects(run(), { code: 'local_image_engine_not_ready' });
    await assert.rejects(batch(), { code: 'local_image_engine_not_ready' });
    assert.equal(beforeDispatch.mock.callCount(), 1);
    ready = true;
    env.OPENTV_LOCAL_H3_IMAGE_WORKFLOW = '';
    await assert.rejects(batch(), { code: 'local_image_endpoint_unsupported' });
    assert.equal(paths.at(-1), '/object_info/MiniMaxH3ImageGenerate');
  });
}

test('optional character references cannot hide missing or gapped edit slots', async t => {
  const { validate, env } = await fixture(t, { notes: 'engine=comfyui' });
  const locked = { hasReferenceImages: false, imagePaths: [], consistencyImagePaths: ['a.png', 'b.png', 'c.png'] };
  const probe = t.mock.method(globalThis, 'fetch', async () => Response.json({ ready: true, MiniMaxH3ImageGenerate: {} }));
  for (const slots of [[], [2], [1, 3]]) {
    env.OPENTV_LOCAL_H3_IMAGE_EDIT_WORKFLOW = JSON.stringify({
      1: { class_type: 'Edit', inputs: { text: '{{PROMPT}}', images: slots.map(n => '{{REF_IMAGE_' + n + '}}') } },
    });
    await assert.rejects(validate([image('locked', model)], undefined, new Map([['locked', locked]]), true), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /OPENTV_LOCAL_H3_IMAGE_EDIT_WORKFLOW.*REF_IMAGE_1/);
      assert.deepEqual(operationFailure(error), { status: 400, code: 'node_validation_error' });
      return true;
    });
  }
  assert.equal(probe.mock.callCount(), 0);
});

test('batch preflight validates the slot count for each edit before running upstream nodes', async t => {
  const { validate, env } = await fixture(t, { notes: 'engine=comfyui' });
  env.OPENTV_LOCAL_H3_IMAGE_EDIT_WORKFLOW = JSON.stringify({
    1: { class_type: 'Edit', inputs: { text: '{{PROMPT}}', image: '{{REF_IMAGE_1}}' } },
  });
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    paths.push(new URL(url).pathname);
    return Response.json({ ready: true, MiniMaxH3ImageGenerate: {} });
  });
  const locked = { hasReferenceImages: false, imagePaths: [], consistencyImagePaths: ['a.png', 'b.png'] };
  const one = { hasReferenceImages: true, imagePaths: ['__planned_image__:source'] };
  const two = { ...one, imagePaths: [...one.imagePaths, 'second.png'] };
  await assert.rejects(validate([image('locked', model), image('one', model), image('two', model)],
    undefined, new Map([['locked', locked], ['one', one], ['two', two]]), true), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Expected 2, found 1/);
    assert.deepEqual(operationFailure(error), { status: 400, code: 'node_validation_error' });
    return true;
  });
  assert.deepEqual(paths, ['/system_stats', '/object_info/MiniMaxH3ImageGenerate', '/system_stats']);
});

test('Tela probes edits for consistency images even after caching a plain generation', async t => {
  const { validate } = await fixture(t);
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'OPTIONS') paths.push(new URL(url).pathname);
    return new Response(null, { headers: { Allow: url.endsWith('/edits') ? 'GET' : 'POST' } });
  });
  const plain = { hasReferenceImages: false, imagePaths: [] };
  const locked = { ...plain, consistencyImagePaths: ['character.png'] };
  await assert.rejects(validate([image('plain', model), image('again', model), image('locked', model)],
    undefined, new Map([['plain', plain], ['again', plain], ['locked', locked]]), true),
  { code: 'local_image_endpoint_unsupported' });
  assert.deepEqual(paths, ['/v1/images/generations', '/v1/images/edits']);
});

for (const requireProvider of [false, true]) {
  test('workflow probes the bound local default image model, required=' + requireProvider, async t => {
    const { validate, service } = await fixture(t);
    t.mock.method(globalThis, 'fetch', async () => Response.json({ ready: false }));
    await assert.rejects(validate([image('shot')], undefined, new Map([['shot', { requireProvider }]]), true),
      { code: 'local_image_engine_not_ready' });
    await assert.rejects(service.generateImage({ prompt: 'Rain', providerId, requiredProviderId: requireProvider ? providerId : undefined }),
      { code: 'local_image_engine_not_ready' });
  });
}

test('localizing a workflow failure keeps counts and the failed node label', () => {
  const summary = '2 个节点失败，跳过 3 个依赖节点。请重试 Shot A · ';
  const copy = errors.engine_not_ready;
  assert.equal(formatUserError(summary + copy['en-US'], 'zh-CN'), summary + copy['zh-CN']);
  assert.equal(formatUserError(summary + copy['en-US'], 'en-US'),
    '2 nodes failed. 3 dependent nodes skipped. Retry Shot A · ' + copy['en-US']);
});

test('workflow failure counts follow the UI language and preserve the entire node label', () => {
  const label = 'Shot A · Take 2 · ';
  const input = '1 个节点失败，跳过 1 个依赖节点。请重试 ' + label + errors.connection_failed['en-US'];
  for (const [locale, prefix] of [
    ['en-US', '1 node failed. 1 dependent node skipped. Retry '],
    ['zh-CN', '1 个节点失败，跳过 1 个依赖节点。请重试 '],
    ['ja-JP', '1 個のノードが失敗し、依存する 1 個のノードをスキップしました。再試行してください：'],
    ['ko-KR', '노드 1개가 실패하여 종속 노드 1개를 건너뛰었습니다. 다시 시도하세요: '],
  ] as const) {
    assert.equal(formatUserError(input, locale), prefix + label + errors.connection_failed[locale]);
  }
  assert.equal(formatUserError('1 个节点失败，跳过 0 个依赖节点。请重试 Shot B · Check the settings.', 'en-US'),
    '1 node failed. 0 dependent nodes skipped. Retry Shot B · Check the settings.');
});

test('a rejected H3 workflow preflight restores the optimistically cleared node error', async t => {
  const { store, api, ApiError } = await loadUi(t);
  const shot = image('shot', model);
  Object.assign(shot.data, { status: 'error', errorMessage: 'Earlier error', errorCode: 'rate_limited' });
  const canvas = { ...canvasFixture(), nodes: [shot] };
  store.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas },
    projects: [{ id: 'p' }], pushToast: () => {} });
  const data = () => store.getState().canvases['p:a'].nodes[0].data;
  let cleared = false;
  api.saveCanvas = async (_: string, doc: unknown) => doc;
  api.runWorkflow = async () => {
    cleared = data().status === 'idle' && !data().errorMessage && !data().errorCode;
    throw new ApiError(errors.engine_not_ready['en-US'], 400, { code: 'local_image_engine_not_ready' });
  };
  await store.getState().runWorkflow({ all: true });
  assert.ok(cleared);
  assert.deepEqual(data(), shot.data);

  const newer = { ...shot.data, errorMessage: 'New failure' };
  api.runWorkflow = async () => {
    store.setState({ canvases: { 'p:a': { ...canvas, nodes: [{ ...shot, data: newer }] } } });
    throw new ApiError(errors.invalid_request['en-US'], 400, { code: 'local_image_invalid_request' });
  };
  await store.getState().runWorkflow({ all: true });
  assert.deepEqual(data(), newer);
});
