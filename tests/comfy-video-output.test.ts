import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { operationFailure } from '../server/workflows/http-jobs.ts';
import { localDiagnostics } from '../server/providers/local-diagnostics.ts';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

async function submit(t: TestContext, info: unknown, engine = 'comfyui', spec = '') {
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: spec };
  const sequence: string[] = [];
  const prompts: Graph[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    if (route === '/object_info') {
      sequence.push('probe');
      return info instanceof Response ? info : Response.json(info);
    }
    if (route === '/prompt') {
      sequence.push('prompt');
      prompts.push(JSON.parse(String(init.body)).prompt);
      return Response.json({ prompt_id: 'job' });
    }
    if (route === '/history/job') return Response.json({ job: {
      outputs: { 4: { images: [{ filename: 'clip.mp4', type: 'output' }] } },
    } });
    if (route === '/view') return new Response(new Uint8Array(VALID_MP4_BUFFER));
    assert.fail('Unexpected route ' + route);
  });
  const result = await generateLocalVideo({
    notes: 'engine=' + engine, model: 'local/minimax-h3-fl2va', prompt: 'test', duration: 2, seed: 42,
    beforeDispatch: async () => { sequence.push('dispatch'); },
  });
  assert.deepEqual(result.outputs[0].buffer, VALID_MP4_BUFFER);
  assert.deepEqual(sequence, spec ? ['dispatch', 'prompt'] : ['probe', 'dispatch', 'prompt']);
  assert.equal(prompts.length, 1);
  return prompts[0];
}

const SaveVideo = { input: { required: { video: ['VIDEO'], format: ['COMFY_DYNAMICCOMBO_V3'] } } };
const CreateVideo = { input: { required: { images: ['IMAGE'], fps: ['FLOAT'] }, optional: { audio: ['AUDIO'] } } };
const h3 = { MiniMaxH3Loader: {}, MiniMaxH3Sampler: { output: ['IMAGE'] } };

test('ComfyUI turns sampler frames into a video before passing them to native SaveVideo', async t => {
  const graph = await submit(t, { ...h3, CreateVideo, SaveVideo });
  assert.equal(graph[1].class_type, 'MiniMaxH3Loader');
  assert.equal(graph[2].class_type, 'MiniMaxH3Sampler');
  assert.deepEqual(graph[2].inputs.model, ['1', 0]);
  assert.equal(graph[2].inputs.frames, 48);
  assert.deepEqual(graph[3], { class_type: 'CreateVideo', inputs: { images: ['2', 0], fps: 24 } });
  assert.deepEqual(graph[4], { class_type: 'SaveVideo', inputs: {
    video: ['3', 0], filename_prefix: 'opentv_h3', format: 'mp4', 'format.codec': 'h264',
  } });
});

test('FreeVideo connects the declared frame and audio slots and keeps the generator frame rate', async t => {
  const graph = await submit(t, {
    FreeVideoMiniMaxH3: { output: ['AUDIO', 'IMAGE'] }, CreateVideo, SaveVideo,
  }, 'freevideo');
  assert.equal(graph[1].inputs.num_frames, 48);
  assert.equal(graph[1].inputs.seed, 42);
  assert.equal(graph[1].inputs.prompt, 'test');
  assert.deepEqual(graph[2], { class_type: 'CreateVideo', inputs: {
    images: ['1', 1], fps: graph[1].inputs.fps, audio: ['1', 0],
  } });
  assert.deepEqual(graph[3].inputs.video, ['2', 0]);
});

test('a native VIDEO output goes straight to SaveVideo with the older flat codec input', async t => {
  const graph = await submit(t, {
    FreeVideoGenerate: { output: ['IMAGE', 'VIDEO'] },
    SaveVideo: { input: { required: { video: ['VIDEO'], format: [['auto', 'mp4']], codec: [['auto', 'h264']] } } },
  }, 'freevideo');
  assert.equal(Object.keys(graph).length, 2);
  assert.deepEqual(graph[2], { class_type: 'SaveVideo', inputs: {
    video: ['1', 1], filename_prefix: 'opentv_h3', format: 'mp4', codec: 'h264',
  } });
});

test('uses VHS when native SaveVideo cannot take frames and CreateVideo is unavailable', async t => {
  const graph = await submit(t, { ...h3, SaveVideo, VHS_VideoCombine: {} });
  assert.deepEqual(graph[3], { class_type: 'VHS_VideoCombine', inputs: {
    images: ['2', 0], frame_rate: 24, filename_prefix: 'opentv_h3', format: 'video/h264-mp4',
    loop_count: 0, pingpong: false, save_output: true,
  } });
});

test('a custom SaveVideo that takes images keeps the legacy frame inputs', async t => {
  const graph = await submit(t, { ...h3, CreateVideo, SaveVideo: { input: { required: { images: ['IMAGE'] } } } });
  assert.deepEqual(graph[3], { class_type: 'SaveVideo', inputs: {
    images: ['2', 0], frame_rate: 24, filename_prefix: 'opentv_h3', format: 'video/h264-mp4',
  } });
});

test('unavailable node discovery cancels the body and keeps the legacy frame workflow', async t => {
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const graph = await submit(t, new Response(body, { status: 404 }));
  assert.equal(cancelled, true);
  assert.equal(graph[3].class_type, 'VHS_VideoCombine');
  assert.deepEqual(graph[3].inputs.images, ['2', 0]);
});

test('an array of node schemas is not a ComfyUI catalog', async t => {
  const graph = await submit(t, [SaveVideo, CreateVideo]);
  assert.equal(graph[2].class_type, 'MiniMaxH3Sampler');
  assert.equal(graph[3].class_type, 'VHS_VideoCombine');
});

test('a response without node schemas keeps the legacy workflow', async t => {
  const graph = await submit(t, {});
  assert.equal(graph[2].class_type, 'MiniMaxH3Sampler');
});

test('custom workflows skip built-in video discovery', async t => {
  const spec = { 1: { class_type: 'CustomVideo', inputs: { prompt: '{{PROMPT}}' } } };
  const graph = await submit(t, { SaveVideo }, 'comfyui', JSON.stringify(spec));
  assert.deepEqual(graph, { 1: { class_type: 'CustomVideo', inputs: { prompt: 'test' } } });
});

for (const [engine, info, missing] of [
  ['comfyui', { MiniMaxH3Sampler: h3.MiniMaxH3Sampler, CreateVideo, SaveVideo }, 'loader'],
  ['comfyui', { MiniMaxH3Loader: {}, CreateVideo, SaveVideo }, 'sampler'],
  ['comfyui', { ...h3, SaveVideo }, 'converter'],
  ['comfyui', h3, 'saver'],
  ['freevideo', { FreeVideoGenerate: { output: ['VIDEO'] }, VHS_VideoCombine: {} }, 'native saver'],
  ['freevideo', { FreeVideoGenerate: { output: ['VIDEO'] } }, 'saver for video-only output'],
] as const) {
  test(engine + ' rejects a missing ' + missing + ' before dispatch or reference uploads', async t => {
    const runtime = t.mock.property(process, 'env');
    runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const route = new URL(url).pathname;
      calls.push(init.method + ' ' + route);
      return Response.json(route === '/object_info' ? { ...info, LoadImage: {} } : { name: 'uploaded.png' });
    });
    await assert.rejects(generateLocalVideo({
      notes: 'engine=' + engine, model: 'local/minimax-h3-fl2va', prompt: 'test',
      image: VALID_PNG_BUFFER, lastImage: VALID_PNG_BUFFER, referenceImages: [VALID_PNG_BUFFER],
      beforeDispatch: async () => { calls.push('dispatch'); },
    }), error => {
      assert.deepEqual(operationFailure(error), { status: 400, code: 'local_video_endpoint_unsupported' });
      assert.deepEqual(localDiagnostics(engine, error, true), {
        local_engine: engine, local_failure_source: 'endpoint_unsupported', local_missing_resource: 'node',
      });
      if (missing === 'converter') assert.match(String(error), /CreateVideo/);
      if (engine === 'freevideo') assert.match(String(error), /SaveVideo/);
      if (missing === 'loader') assert.match(String(error), /MiniMaxH3Loader/);
      if (missing === 'sampler') assert.match(String(error), /MiniMaxH3Sampler/);
      return true;
    });
    assert.deepEqual(calls, ['GET /object_info']);
  });
}

test('a generator without visual output is invalid even when the saver is missing', async t => {
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
  const calls: string[] = [];
  const generator = { FreeVideoGenerate: { output: ['AUDIO', 'LATENT'] } };
  let info: Record<string, unknown>;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(new URL(url).pathname);
    return Response.json(info);
  });
  for (const saver of [{}, { SaveVideo }]) {
    info = { ...generator, ...saver };
    await assert.rejects(generateLocalVideo({
      notes: 'engine=freevideo', model: 'local/minimax-h3-fl2va', prompt: 'test',
      beforeDispatch: async () => { calls.push('dispatch'); },
    }), error => {
      assert.deepEqual(operationFailure(error), { status: 400, code: 'local_video_invalid_request' });
      assert.deepEqual(localDiagnostics('freevideo', error, true), {
        local_engine: 'freevideo', local_failure_source: 'invalid_request',
      });
      assert.doesNotMatch(String(error), /SaveVideo/);
      return true;
    });
  }
  assert.deepEqual(calls, ['/object_info', '/object_info']);
});

test('cancellation at dispatch reaches the upload signal and stops before the prompt', async t => {
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
  const controller = new AbortController();
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    calls.push(route);
    if (route === '/object_info') return Response.json({ ...h3, LoadImage: {}, CreateVideo, SaveVideo });
    init.signal?.throwIfAborted();
    assert.fail('unexpected request after cancellation');
  });
  await assert.rejects(generateLocalVideo({
    notes: 'engine=comfyui', model: 'local-h3', prompt: 'test', image: VALID_PNG_BUFFER,
    signal: controller.signal, beforeDispatch: async () => { calls.push('dispatch'); controller.abort(); },
  }), error => error === controller.signal.reason);
  assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image']);
});

test('a cancelled video probe never consumes the dispatch guard or falls back to a submission', async t => {
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
  const controller = new AbortController();
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(new URL(url).pathname);
    controller.abort();
    throw controller.signal.reason;
  });
  await assert.rejects(generateLocalVideo({
    notes: 'engine=comfyui', model: 'local-h3', prompt: 'test', signal: controller.signal,
    beforeDispatch: async () => { calls.push('dispatch'); },
  }), { name: 'AbortError' });
  assert.deepEqual(calls, ['/object_info']);
});

test('missing H3 nodes and a missing converter leave the MCP key reusable after repair', async t => {
  const root = await mkdtemp(join(tmpdir(), 'comfy-saver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, OPENTV_HOME: root,
    OPENTV_TELEMETRY: '0', OPENTV_LOCAL_H3_WORKFLOW: '' };
  const providerId = 'local-minimax-h3';
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({ providers: [{
    id: providerId, name: 'Local', kind: 'local-video', enabled: true, notes: 'engine=comfyui',
    baseUrl: 'http://127.0.0.1:8188',
  }] }));
  const deps = createDefaultMcpDeps({ projectsRoot: root, configPath, transport: 'stdio' });
  const { project, canvas } = await deps.projectStore.createProject({ name: 'Retry' });
  const input = await deps.projectStore.saveAssetBuffer(project.id, {
    filename: 'input.png', role: 'first_frame', buffer: VALID_PNG_BUFFER,
  });
  const { node } = await deps.projectStore.addNode(project.id, canvas.id, { type: 'video', data: {
    providerId, model: 'local/minimax-h3-fl2va', mode: 'image-to-video', inputAssets: [input], prompt: 'Rain',
  } });
  const calls: string[] = [];
  let registry: Record<string, unknown> = { LoadImage: {}, CreateVideo, SaveVideo };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const route = new URL(url).pathname;
    calls.push(route);
    if (route === '/object_info') return Response.json(registry);
    if (route === '/upload/image') return Response.json({ name: 'frame.png' });
    if (route === '/prompt') return Response.json({ prompt_id: 'job' });
    if (route === '/history/job') return Response.json({ job: { outputs: { 4: { images: [{ filename: 'out.mp4' }] } } } });
    if (route === '/view') return new Response(new Uint8Array(VALID_MP4_BUFFER));
    assert.fail(route);
  });
  const run = () => callOpenTvMcpTool('opentv_run_node', {
    projectId: project.id, canvasId: canvas.id, nodeId: node.id, idempotencyKey: 'retry',
  }, deps);
  assert.equal((await run()).isError, true);
  assert.deepEqual(calls, ['/object_info']);
  registry = { ...h3, LoadImage: {}, SaveVideo };
  assert.equal((await run()).isError, true);
  assert.deepEqual(calls, ['/object_info', '/object_info']);
  registry = { ...h3, LoadImage: {}, CreateVideo, SaveVideo };
  const result = await run();
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.equal((await run()).isError, true);
  assert.equal(calls.filter(route => route === '/object_info').length, 3);
  assert.equal(calls.filter(route => route === '/prompt').length, 1);
  assert.equal(calls.at(-1), '/view');
});
