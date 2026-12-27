import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { localDiagnostics } from '../server/providers/local-diagnostics.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';
import { classifyTrackingError } from '../shared/tracking-config.ts';

const opts = { baseUrl: 'http://127.0.0.1:8188', model: 'local/minimax-h3-fl2va', prompt: 'Rain' };
const free = (models: string[]) => ({ FreeVideoGenerate: { input: { required: { model: [models] } } }, SaveVideo: {} });

for (const [engine, info, name, kind] of [
  ['comfyui', { KSampler: {} }, 'MiniMaxH3Loader', 'node'],
  ['comfyui', { MiniMaxH3Loader: {} }, 'MiniMaxH3Sampler', 'node'],
  ['freevideo', { FreeVideoGenerate: {} }, 'VHS_VideoCombine', 'node'],
  ['freevideo', free(['MiniMax-H3-Ref2VA']), 'FL2VA', 'model'],
  ['comfyui', { MiniMaxH3Loader: { input: { required: { model_name: [[]] } } }, MiniMaxH3Sampler: {}, SaveVideo: {} }, 'FL2VA', 'model'],
  ['sglang', { data: [{ id: 'MiniMax-H3-Ref2VA' }] }, 'FL2VA', 'model'],
  ['tela', { data: [{ id: 'MiniMax-H3-Image' }] }, 'FL2VA', 'model'],
] as const) {
  test(engine + ' stops before POST for missing ' + name, async t => {
    const posts: string[] = [];
    const sequence: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      sequence.push(init.method ?? 'GET');
      if (init.method === 'POST') posts.push(url);
      return Response.json(info);
    });
    await assert.rejects(generateLocalVideo({ ...opts, notes: 'engine=' + engine, beforeDispatch: async () => { sequence.push('guard'); } }), error => {
      assert.deepEqual(posts, []);
      assert.deepEqual(sequence, ['GET']);
      assert.deepEqual(localDiagnostics(engine, error, true), {
        local_engine: engine, local_failure_source: kind === 'node' ? 'endpoint_unsupported' : 'engine_not_ready', local_missing_resource: kind,
      });
      assert.match(formatUserError(error, 'zh-CN'), new RegExp(name));
      assert.match(formatUserError(error, 'en-US'), /install|load/i);
      return true;
    });
  });
}

for (const engine of ['sglang', 'freevideo'] as const) {
  test(engine + ' uses the advertised ID only for a clear match and preserves optional discovery', async t => {
    let info: unknown;
    let submitted = '';
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      if (init.method !== 'POST') return Response.json(info);
      const body = JSON.parse(String(init.body));
      submitted = body.model ?? body.prompt['1'].inputs.model ?? body.prompt['1'].inputs.model_name;
      return new Response('private-path', { status: 400 });
    });
    const id = 'MiniMax-H3-FL2VA';
    for (info of [engine === 'sglang' ? { data: [{ id }] } : free([id]), { error: 'unsupported' }, null]) {
      await assert.rejects(generateLocalVideo({ ...opts, notes: 'engine=' + engine }), error => {
        assert.equal(submitted, info && !('error' in Object(info)) ? id : engine === 'sglang' ? opts.model : 'minimax-h3-fl2va');
        assert.equal(classifyTrackingError(error), 'validation');
        assert.match(formatUserError(error, 'zh-CN'), /拒绝/);
        assert.doesNotMatch(String(error), /private-path/);
        return true;
      });
    }
  });
}

test('a missing LoadImage blocks uploads, an upload refusal is an input failure', async t => {
  const calls: string[] = [];
  const catalog: Record<string, unknown> = free([opts.model]);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const path = new URL(url).pathname;
    calls.push(path);
    return path === '/object_info' ? Response.json(catalog) : new Response('private', { status: 403 });
  });
  const run = () => generateLocalVideo({ ...opts, image: Buffer.from('frame') });
  await assert.rejects(run(), /LoadImage/);
  assert.deepEqual(calls.splice(0), ['/object_info']);
  catalog.LoadImage = {};
  await assert.rejects(run(), error => {
    assert.deepEqual(localDiagnostics('freevideo', error, true), {
      local_engine: 'freevideo', local_failure_source: 'input', http_status: 403,
    });
    assert.doesNotMatch(formatUserError(error, 'zh-CN'), /无法连接|private/);
    return true;
  });
  assert.deepEqual(calls, ['/object_info', '/upload/image']);
});

test('custom workflows do not depend on the built-in graph', async t => {
  const env = t.mock.property(process, 'env');
  env.env = { ...env.env, OPENTV_LOCAL_H3_WORKFLOW: '{"1":{"class_type":"Custom","inputs":{"text":"{{PROMPT}}"}}}' };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(new URL(url).pathname);
    assert.equal(JSON.parse(String(init.body)).prompt['1'].inputs.text, opts.prompt);
    return Response.json({ error: 'private' });
  });
  await assert.rejects(generateLocalVideo(opts), { code: 'local_video_invalid_request' });
  assert.deepEqual(calls, ['/prompt']);
});

for (const engine of ['comfyui', 'sglang', 'tela']) {
  test(engine + ' cancelling discovery never starts a job', async t => {
    const controller = new AbortController();
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      calls.push(new URL(url).pathname);
      controller.abort();
      throw controller.signal.reason;
    });
    await assert.rejects(generateLocalVideo({
      ...opts, notes: 'engine=' + engine, signal: controller.signal,
      beforeDispatch: async () => { calls.push('guard'); },
    }), { name: 'AbortError' });
    assert.deepEqual(calls, engine === 'comfyui' ? ['/object_info'] : ['/v1/models']);
  });
}

for (const [status, source, category] of [
  [0, 'connection_failed', 'network'], [503, 'engine_not_ready', 'server_error'],
  [405, 'endpoint_unsupported', 'validation'], [422, 'invalid_request', 'validation'],
  [401, 'backend_response', 'auth'], [403, 'backend_response', 'auth'], [402, 'backend_response', 'runtime'],
  [429, 'backend_response', 'rate_limit'], [500, 'backend_response', 'server_error'],
] as const) {
  test('unsupported discovery still submits and classifies response ' + status, async t => {
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      calls.push(new URL(url).pathname);
      if (url.endsWith('/models')) return new Response(null, { status: 404 });
      if (!status) throw new TypeError('private');
      return new Response('private', { status });
    });
    await assert.rejects(generateLocalVideo({ ...opts, notes: 'engine=tela' }), error => {
      assert.equal(classifyTrackingError(error), category);
      assert.deepEqual(localDiagnostics('tela', error, true), {
        local_engine: 'tela', local_failure_source: source, ...(status ? { http_status: status } : {}),
        ...(status === 405 ? { local_missing_resource: 'endpoint' } : {}),
      });
      assert.doesNotMatch(String(error), /private/);
      return true;
    });
    assert.deepEqual(calls, ['/v1/models', '/v1/videos']);
  });
}

test('saved HTTP refusals never become a disconnected service warning', () => {
  for (const engine of ['ComfyUI', 'FreeVideo', 'SGLang', 'Tela']) {
    const message = engine + ' failed (HTTP 400): Model not found';
    assert.doesNotMatch(formatUserError(message, 'en-US'), /connect/i);
    assert.doesNotMatch(formatUserError(message, 'zh-CN'), /无法连接/);
  }
});

test('an explicit SGLang model keeps its ID and actual rejection status without discovery', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(new URL(url).pathname);
    assert.equal(JSON.parse(String(init.body)).model, 'custom-video');
    return new Response('private', { status: 400 });
  });
  await assert.rejects(generateLocalVideo({ ...opts, model: 'custom-video', notes: 'engine=sglang' }), error => {
    assert.match(String(error), /HTTP 400/);
    assert.match(formatUserError(error, 'zh-CN'), /拒绝/);
    assert.doesNotMatch(String(error), /private/);
    return true;
  });
  assert.deepEqual(calls, ['/v1/videos']);
});

const comfy = (models: string[]) => ({
  MiniMaxH3Loader: { input: { required: { model_name: [models] } } }, MiniMaxH3Sampler: {}, SaveVideo: {},
});
const ref = 'minimax_h3_ref2va_pruned_int8_convrot.safetensors';
const windows = 'MiniMax-H3-FL2VA\\model.safetensors';
const unix = 'MiniMax-H3-FL2VA/model.safetensors';
const textModel = 'minimax_h3_t2va_int8.safetensors';
for (const [engine, scenario, info, expected] of [
  ['comfyui', 'Windows folder', comfy([windows]), windows],
  ['freevideo', 'Unix folder', free([unix]), unix],
  ['comfyui', 'T2VA alias', comfy([textModel]), textModel],
  ['freevideo', 'unknown alias', free([ref, 'minimax-h3.safetensors']), opts.model],
  ['comfyui', 'unknown checkpoint', comfy(['custom']), 'minimax-h3-fl2va'],
  ['tela', 'Ref2VA only', { data: [{ id: ref }] }, ref],
  ['tela', 'mixed Ref2VA', { data: [{ id: 'flux-dev' }, { id: ref }] }, ref],
  ['comfyui', 'empty discovery', {}, 'minimax-h3-fl2va'],
] as const) {
  test(engine + ' still submits once for ' + scenario, async t => {
    const submitted: string[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      if (init.method !== 'POST') return Response.json(info);
      const body = JSON.parse(String(init.body));
      submitted.push(body.model ?? body.prompt['1'].inputs.model ?? body.prompt['1'].inputs.model_name);
      return new Response(null, { status: 422 });
    });
    await assert.rejects(generateLocalVideo({ ...opts, notes: 'engine=' + engine }), { code: 'local_video_invalid_request' });
    assert.deepEqual(submitted, [expected]);
  });
}

for (const status of [401, 403, 404]) {
  test('H3 connection test preserves endpoint guidance for HTTP ' + status, () => {
    for (const engine of ['comfyui', 'SGLang', 'Tela', 'FreeVideo']) {
      for (const locale of ['zh-CN', 'en-US'] as const) {
        const message = 'endpoint returned HTTP ' + status + ' (localhost)';
        assert.equal(formatUserError(engine + ' ' + message, locale), formatUserError(message, locale));
      }
    }
  });
}

test('explicit error codes take priority over local engine names and status numbers', () => {
  const opts = { errorCode: 'insufficient_balance' } as const;
  assert.equal(formatUserError('ComfyUI failed (HTTP 400)', 'en-US', opts), formatUserError('', 'en-US', opts));
});

test('a local engine label does not override a download failure', () => {
  const message = 'OpenDesign video download failed (HTTP 403)';
  assert.equal(formatUserError('ComfyUI: ' + message, 'en-US'), formatUserError(message, 'en-US'));
  assert.equal(formatUserError('Failed to download Tela video (401)', 'en-US'), 'Failed to download Tela video (401)');
});

test('workflow credit counts and billing errors are not local HTTP failures', () => {
  for (const message of ['Required credits: 450', 'HTTP 402', 'HTTP 429']) {
    assert.equal(formatUserError('ComfyUI: ' + message, 'en-US', { context: 'agent' }),
      formatUserError(message, 'en-US', { context: 'agent' }));
  }
});

test('upload and poll refusals are neither submission nor connection failures', () => {
  for (const message of ['ComfyUI /upload/image failed (HTTP 403)', 'SGLang video poll failed (HTTP 401)']) {
    assert.doesNotMatch(formatUserError(message, 'en-US'), /connect|engine logs/i);
  }
});
