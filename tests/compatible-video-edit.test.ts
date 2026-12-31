import assert from 'node:assert/strict';
import fs from 'node:fs';
import { evaluateCanvasNodeAvailability } from '../web/src/components/canvas/nodeModelAvailability.ts';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { compatibleEditRequest, generateOpenAIVideo, validateCompatibleEdit } from '../server/providers/compatible-video.ts';
import { resolveCanvasVideoMode, collectConsumedNodeMediaRefs, validateCanvasNodeInputs, mediaHealthKey, NodeValidationError, validateCanvasNodeMediaHealth } from '../shared/node-validation.ts';
import { buildMediaEstimateRequest } from '../shared/media-estimate.ts';
import { videoOrderInputKey } from '../shared/video-order-inputs.ts';
import type { CanvasNode, ModelDescriptor } from '../shared/types.ts';
import { captureRunInputs } from '../server/workflows/run-review.ts';
import { reviewModel, reviewRow, videoChoices } from '../shared/run-review.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { compatibleCatalog, readCompatibleCatalog } from '../shared/compatible-capabilities.ts';
import { modelMatchesMediaMode } from '../shared/model-capabilities.ts';
import { makeValidPng, VALID_MP4_BUFFER as video, VALID_WAV_BUFFER as audio } from './fixtures/media.ts';

const providerId = 'edit-studio';
const baseUrl = 'https://edit.example.invalid/v1';
const model = 'studio-v1';
const request = { providerId, model, mode: 'video-to-video', prompt: 'Make it snow', video };
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const styles = [makeValidPng(1, 2, 3), makeValidPng(4, 5, 6)];
const capabilities = { supported_modes: ['video-to-video'], edit_reference_images: true, max_input_images: 2 };
const row = { id: model, type: 'video', capabilities };

async function setup(t: TestContext, uncertain = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-video-edit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: providerId, kind: 'openai-compatible', baseUrl, apiKey: 'fixture' });
  const calls: string[] = [];
  const posts: FormData[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === baseUrl + '/models') return Response.json({ data: [
      { id: 'image-generator', type: 'image' },
      { id: 'limit/video-to-video', type: 'video', capabilities: { max_input_videos: 1 } },
      { ...row, id: 'many-styles', capabilities: { ...capabilities, max_input_images: 4 } },
      { ...row, id: 'studio/video-to-video' }, { ...row, id: 'disabled-edit', available: false },
      { ...row, id: 'mixed-paused', available: false, capabilities: { supported_modes: ['video-to-video', 'text-to-video'] } },
      ...['toggle', 'always-on'].map(audio_control => ({ ...row, id: 'audio-' + audio_control, capabilities: { ...capabilities, audio_control } })),
      { ...row, id: 'mixed', capabilities: { ...capabilities, supported_modes: ['video-to-video', 'image-to-video'] } },
      row, { ...row, id: 'studio/video-extend' }, { id: 'plain', type: 'video-to-video' }, { id: 'generate', type: 'video' },
      { id: 'no-styles', type: 'video', capabilities: { ...capabilities, edit_reference_images: false, reference_images: true } },
    ] });
    calls.push(url);
    if (init.method === 'POST') {
      if (uncertain) throw new Error('timeout');
      assert.ok(init.body instanceof FormData);
      posts.push(init.body);
      const id = posts.length === 1 ? 'take/one' : 'take/' + posts.length;
      return Response.json({ id, status: posts.length === 1 && init.body.has('reference_images') ? 'queued' : 'completed' });
    }
    return url.endsWith('/content') ? new Response(video) : Response.json({ id: 'take/one', status: 'completed' });
  });
  return { service, calls, posts, root };
}

test('edits require a declared mode and a sender, never imply extension or frame generation', () => {
  const [edit, limitOnly, disabled, conflict, unknown, denied] = compatibleCatalog({ providerId, baseUrl }, readCompatibleCatalog([
    row, { id: 'limit', type: 'video', capabilities: { max_input_videos: 1 } },
    { ...row, id: 'disabled', capabilities: { ...capabilities, max_input_videos: 0 } },
    { ...row, id: 'conflict', protocol: 'ark-video' }, { ...row, id: 'unknown', protocol: 'other-video' },
    { ...row, id: 'denied', capabilities: { ...capabilities, video_edits: false } },
  ]));
  assert.deepEqual(edit.supportedModes, ['video-to-video']);
  assert.equal(edit.capabilities?.maxInputVideos, 1);
  assert.equal(modelMatchesMediaMode(edit, 'video', 'video-extend'), false);
  assert.equal(modelMatchesMediaMode(edit, 'video', 'first-last-frame'), false);
  assert.equal(modelMatchesMediaMode(edit, 'video', 'reference-to-video'), false);
  for (const other of [limitOnly, disabled, conflict, unknown, denied]) {
    assert.equal(modelMatchesMediaMode(other, 'video', 'video-to-video'), false);
  }
  const [manual] = compatibleCatalog({ providerId, baseUrl, customModels: [{
    ...edit, compatible: undefined, capabilities: { maxInputImages: 4 },
  }] }, readCompatibleCatalog([row]));
  assert.equal(manual.capabilities?.maxInputImages, 2);
  assert.deepEqual(manual.supportedModes, ['video-to-video']);
  for (const [url, id] of [['https://ark.cn-beijing.volces.com/api/v3', 'doubao-seedance-2-5-flash-261115'],
    ['https://api.agnes-ai.cn/v1', 'agnes-video-2.5']]) {
    const [native] = compatibleCatalog({ providerId, baseUrl: url }, readCompatibleCatalog([{ ...row, id }]));
    assert.equal(native.available, false);
  }
});

test('workflow posts the actual source MP4 and ordered styles once, then uses the normal job route', async t => {
  const { service, calls, posts, root } = await setup(t);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Snow' });
  const source = await store.saveAssetBuffer(project.id, { kind: 'video', category: 'video', buffer: video, filename: 'private.mp4' });
  const images = await Promise.all(styles.map((buffer, i) => store.saveAssetBuffer(project.id, {
    kind: 'image', category: 'image', buffer, filename: 'style-' + i + '.png',
  })));
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const run = async (inputAssets: typeof source[], selected = model) => {
    const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
      model: selected, providerId, prompt: request.prompt, mode: request.mode, inputAssets,
    } });
    await executor.runNode(project.id, canvas.id, node.id, { requiredProviderId: providerId });
  };
  await assert.rejects(run([source, { ...source, id: 'other' }]), /one source video/);
  await assert.rejects(run([source, { ...source, kind: 'audio', relativePath: 'assets/missing.wav' }]), /audio track/);
  await assert.rejects(run([source, ...images], 'studio/video-extend'), /Conflicting video edit mode/);
  await run([source, ...images]);
  assert.deepEqual(calls, ['/videos/edits', '/videos/take%2Fone', '/videos/take%2Fone/content'].map(route => baseUrl + route));
  const [form] = posts;
  assert.deepEqual([...form.keys()], ['model', 'prompt', 'video', 'reference_images', 'reference_images']);
  assert.equal(form.get('model'), model);
  assert.equal(form.get('prompt'), request.prompt);
  const file = form.get('video') as File;
  assert.equal(file.name, 'source.mp4');
  assert.equal(file.type, 'video/mp4');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), video);
  for (const [index, style] of form.getAll('reference_images').entries()) {
    assert.deepEqual(Buffer.from(await (style as File).arrayBuffer()), styles[index]);
  }
});

for (const selected of [model, 'mixed']) {
  for (const stopOnError of [true, false]) {
    test(`saved implicit edit sends one MP4 and both styles (${selected}, stopOnError=${stopOnError})`, async t => {
      const { service, root, calls, posts } = await setup(t);
      const store = new ProjectStore(root);
      const { project, canvas } = await store.createProject({ name: 'Saved edit' });
      const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
      const images = await Promise.all(styles.map((buffer, i) => store.saveAssetBuffer(project.id, {
        kind: 'image', buffer, filename: `style-${i}.png`,
      })));
      const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
        model: selected, providerId, prompt: request.prompt, inputAssets: [source, ...images],
      } });
      delete node.data.mode;
      await store.updateCanvas(project.id, canvas.id, { nodes: [node] });
      // A scheduled image enables branch preflight when continuing after errors.
      await store.addNode(project.id, canvas.id, { type: 'image', data: {
        providerId, model: 'image-generator', prompt: 'Landscape',
      } });
      const gateway = createWorkflowProviderAdapter(service);
      const image = t.mock.method(gateway, 'generateImage', async () => ({
        model: 'image-generator', outputs: [{ buffer: styles[0], mimeType: 'image/png' }],
      }));
      const executor = new WorkflowExecutor(store, gateway);
      const { job } = await executor.runWorkflow(project.id, canvas.id, { all: true, stopOnError });
      assert.equal(job.status, 'completed', job.error);
      assert.equal(image.mock.callCount(), 1);
      assert.equal(calls[0], baseUrl + '/videos/edits');
      assert.equal(posts.length, 1);
      assert.equal(posts[0].get('model'), selected);
      assert.deepEqual(Buffer.from(await (posts[0].get('video') as File).arrayBuffer()), video);
      const refs = posts[0].getAll('reference_images') as File[];
      assert.deepEqual(await Promise.all(refs.map(async file => Buffer.from(await file.arrayBuffer()))), styles);
    });
  }
}

test('plain edits use only model, prompt and video, and a replay never posts again', async t => {
  const { service, posts } = await setup(t);
  const edit = { ...request, model: 'plain', generateAudio: true, idempotencyKey: 'one' };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await service.generateVideo(edit)).predictionId, 'take/one');
  }
  assert.equal(posts.length, 1);
  assert.deepEqual([...posts[0].keys()], ['model', 'prompt', 'video']);
});

test('unsupported combinations, bad inputs and conflicting modes never dispatch', async t => {
  const { service, calls } = await setup(t);
  for (const patch of [
    { video: undefined }, { video: Buffer.from('broken') }, { video: 'https://example.invalid/source.mp4' },
    { model: 'generate' }, { mode: 'video-extend' }, { nodeMode: 'extend' }, { mode: 'text-to-video' },
    { image: styles[0] }, { lastImage: styles[0] }, { audio },
    { model: 'no-styles', referenceImages: styles }, { referenceImages: [...styles, styles[0]] },
    { referenceImages: [Buffer.from('broken')] }, { extraParams: { omni_reference_task_type: 'extend' } },
  ]) await assert.rejects(service.generateVideo({ ...request, ...patch }));
  assert.deepEqual(calls, []);
});

test('uncertain edit acceptance never falls back or creates a second job', async t => {
  const { service, calls } = await setup(t, true);
  const edit = { ...request, idempotencyKey: 'unknown', referenceImages: styles };
  await assert.rejects(service.generateVideo(edit), /timeout/);
  await assert.rejects(service.generateVideo(edit), /outcome unknown/);
  assert.deepEqual(calls, [baseUrl + '/videos/edits']);
});

test('workflow rejects a conflicting raw edit mode before generating any paid upstream clip', async t => {
  const { service, calls, root } = await setup(t);
  const store = new ProjectStore(root);
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  for (const mode of ['image-to-video', 'extend']) {
    const { project, canvas } = await store.createProject({ name: mode });
    const ids = [project.id, canvas.id] as const;
    const { node: upstream } = await store.addNode(...ids, { type: 'video', data: {
      model: 'generate', providerId, mode: 'text-to-video', prompt: 'Ocean',
    } });
    const { node: edit } = await store.addNode(...ids, { type: 'video', data: {
      model: 'studio/video-to-video', providerId, mode, prompt: request.prompt,
    } });
    await store.connectNodes(...ids, { source: upstream.id, target: edit.id });
    await assert.rejects(executor.runWorkflow(...ids, { all: true, concurrency: 1 }), /Conflicting video edit mode/);
    assert.deepEqual(calls, []);
  }
});

test('edits get a longer POST timeout and fingerprint the original bytes without rereading files', async t => {
  const { service, posts } = await setup(t);
  const deadlines = t.mock.method(AbortSignal, 'timeout');
  const reads = t.mock.method(File.prototype, 'arrayBuffer');
  const edit = { ...request, idempotencyKey: 'large-source' };
  await service.generateVideo(edit);
  assert.equal(posts.length, 1);
  assert.equal(reads.mock.callCount(), 0);
  assert.ok(deadlines.mock.calls.some(call => call.arguments[0] === 300_000));
  const changed = Buffer.from(video);
  changed[15] ^= 1; // Change only the MP4 minor version, keeping all streams intact.
  await assert.rejects(service.generateVideo({ ...edit, video: changed }), /different request/);
  assert.equal(posts.length, 1);
});

test('a corrupt source MP4 is identified as an input failure before submission', async t => {
  const { service, calls } = await setup(t);
  const { model: descriptor } = await service.resolveModel(model, 'video', providerId);
  await assert.rejects(generateOpenAIVideo({ ...request, baseUrl, descriptor, video: video.subarray(0, 28) }),
    { name: 'NodeValidationError', message: /source MP4/i });
  assert.deepEqual(calls, []);
});

test('consistency images do not occupy style slots, reorder direct inputs or block a plain edit', async t => {
  const { service, root, posts } = await setup(t);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Style' });
  const ids = [project.id, canvas.id] as const;
  const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
  const [locked, ...direct] = await Promise.all([makeValidPng(9), ...styles].map((buffer, i) =>
    store.saveAssetBuffer(project.id, { kind: 'image', buffer, filename: i + '.png' })));
  const actor = { id: 'actor', name: 'Actor', kind: 'character' as const, description: '', visualPrompt: 'blue scarf' };
  await store.updateProject(project.id, { entities: [{ ...actor, refAssetPath: locked.relativePath }] });
  await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['actor'] } });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const run = async (id: string, images: typeof direct) => {
    const { node } = await store.addNode(...ids, { type: 'video', data: {
      model: id, providerId, mode: request.mode, prompt: request.prompt, inputAssets: [source, ...images],
    } });
    const current = await store.getCanvas(...ids);
    const { model: descriptor } = await service.resolveModel(id, 'video', providerId);
    const entities = (await store.getProject(project.id)).entities;
    const refs = collectConsumedNodeMediaRefs(current, node, { entities, model: descriptor });
    assert.equal(validateCanvasNodeMediaHealth(current, node, {
      models: [descriptor], entities,
      mediaHealth: { [mediaHealthKey('image', locked.relativePath)]: {
        kind: 'image', relativePath: locked.relativePath, reason: 'missing',
      } },
    }), null);
    assert.deepEqual(refs.filter(ref => ref.kind === 'image').map(ref => ref.relativePath), images.map(img => img.relativePath));
    await executor.runNode(...ids, node.id, { requiredProviderId: providerId });
  };
  await run('plain', []);
  assert.equal(posts[0].has('reference_images'), false);
  await run(model, direct);
  const files = posts[1].getAll('reference_images') as File[];
  assert.deepEqual(await Promise.all(files.map(async file => Buffer.from(await file.arrayBuffer()))), styles);
  await store.updateProject(project.id, { entities: [{ ...actor, refAssetPath: 'assets/images/missing.png' }] });
  await run('plain', []);
  assert.equal(posts[2].has('reference_images'), false);
});

test('generation-only specifications do not block workflow edits or enter the multipart request', async t => {
  const { service, root, posts } = await setup(t);
  const { model: descriptor } = await service.resolveModel(model, 'video', providerId);
  const custom = { ...descriptor, capabilities: { ...descriptor.capabilities, durations: [5], resolutions: ['720p'] } };
  await service.upsertProvider({ id: providerId, customModels: [custom] });
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Source dimensions' });
  const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
    providerId, model, mode: request.mode, prompt: request.prompt, inputAssets: [source], durationSec: 3.5, resolution: '1080p',
  } });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  await executor.runNode(project.id, canvas.id, node.id, { requiredProviderId: providerId });
  const availability = evaluateCanvasNodeAvailability({
    node, models: [custom], providers: await service.listProviders(), accountStatus: null,
    modelsLoaded: true, modelWarnings: [], forExecution: true, isZh: false,
  });
  assert.ok(availability.ready);
  assert.equal(availability.videoSpec, undefined);
  assert.deepEqual(videoChoices(node.data, custom), []);
  assert.ok(videoChoices({ ...node.data, mode: 'text-to-video' }, custom).length);
  assert.deepEqual([...posts[0].keys()], ['model', 'prompt', 'video']);
});

test('the edit sender accepts fractional source timing, while creation still requires whole seconds', async t => {
  const { service, posts } = await setup(t);
  await service.generateVideo({ ...request, duration: 3.5 });
  assert.equal(posts[0].has('seconds'), false);
  await assert.rejects(service.generateVideo({ ...request, video: undefined, model: 'generate', mode: 'text-to-video', duration: 3.5 }), /whole number/);
});

test('account and Atlas video edits retain locked character files in the request and run fingerprint', async t => {
  const { service, root } = await setup(t);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Character continuity' });
  const ids = [project.id, canvas.id] as const;
  const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
  const locked = await store.saveAssetBuffer(project.id, { kind: 'image', buffer: styles[0], filename: 'actor.png' });
  const actor = { id: 'actor', name: 'Actor', kind: 'character' as const, description: '', visualPrompt: 'blue scarf', refAssetPath: locked.relativePath };
  await store.updateProject(project.id, { entities: [actor] });
  await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['actor'] } });
  const channels = [['opendesign-account', 'opendesign:happywan'], ['atlascloud', 'studio/video-to-video']] as const;
  const providers = channels.map(([id]) => ({ id, kind: id, name: id, enabled: true }));
  t.mock.method(service, 'resolveModel', async (id: string, modality: string, channel: string) => {
    const provider = providers.find(item => item.id === channel)!;
    return { provider, model: { id, modality, providerId: channel, providerKind: provider.kind } };
  });
  const executor = new WorkflowExecutor(store, {
    ...createWorkflowProviderAdapter(service),
    async generateVideo(input) {
      assert.equal(input.referenceImagePaths?.length, 1);
      assert.equal(input.referenceImagePaths[0], path.join(project.rootDir, locked.relativePath));
      return { model: input.model!, providerId: input.providerId, outputs: [{ buffer: video, mimeType: 'video/mp4' }] };
    },
  });
  for (const [channel, id] of channels) {
    const { node } = await store.addNode(...ids, { type: 'video', data: {
      providerId: channel, model: id, mode: request.mode, prompt: request.prompt, inputAssets: [source],
    } });
    const current = await store.getCanvas(...ids);
    const refs = collectConsumedNodeMediaRefs(current, node, { entities: [actor] });
    assert.deepEqual(refs.map(ref => ref.relativePath), [source.relativePath, locked.relativePath]);
    const { model: descriptor } = await service.resolveModel(id, 'video', channel);
    assert.equal(validateCanvasNodeMediaHealth(current, node, {
      models: [descriptor], entities: [actor],
      mediaHealth: { [mediaHealthKey('image', locked.relativePath)]: {
        kind: 'image', relativePath: locked.relativePath, reason: 'missing',
      } },
    })?.code, 'media_input_missing');
    const snapshot = await captureRunInputs(store, await store.getProject(project.id), current, node, undefined, undefined, descriptor);
    assert.equal(snapshot.files.length, 2);
    await executor.runNode(...ids, node.id);
  }
});

test('local MP4 edits validate the original file with an upload-sized deadline and stream identical bytes', async t => {
  const { root, service, posts } = await setup(t);
  const { model: descriptor } = await service.resolveModel(model, 'video', providerId);
  const file = path.join(root, 'source clip.mp4');
  await writeFile(file, video);
  const spawn = t.mock.method(childProcess, 'spawn');
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const timers = t.mock.method(AbortSignal, 'timeout');
  const edit = { ...request, video: file, idempotencyKey: 'from-disk', baseUrl, descriptor };
  const tasks = new Map();
  await generateOpenAIVideo(edit, tasks);
  assert.ok(spawn.mock.calls.some(call => {
    const args = call.arguments[1] as string[];
    return args.includes('-abort_on') && args.includes(file) && args.includes('-protocol_whitelist') && args.includes('-format_whitelist');
  }));
  assert.equal(timers.mock.calls.filter(call => call.arguments[0] === 300_000).length, 2);
  assert.deepEqual(Buffer.from(await (posts[0].get('video') as File).arrayBuffer()), video);
  await generateOpenAIVideo({ ...edit, video }, tasks);
  assert.equal(posts.length, 1);
  await writeFile(file, video.subarray(0, 28));
  await assert.rejects(generateOpenAIVideo(edit), /source MP4/i);
  assert.equal(posts.length, 1);
});

test('locked edits resolve only at provider boundaries and always preserve the pinned channel', async t => {
  const { service, root, posts } = await setup(t);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Pinned edit' });
  const ids = [project.id, canvas.id] as const;
  const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
  const locked = await store.saveAssetBuffer(project.id, { kind: 'image', buffer: styles[0], filename: 'locked.png' });
  await store.updateProject(project.id, { entities: [{
    id: 'actor', name: 'Actor', kind: 'character', description: '', visualPrompt: 'silver', refAssetPath: locked.relativePath,
  }] });
  await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['actor'] } });
  const { node } = await store.addNode(...ids, { type: 'video', data: {
    model: 'plain', providerId: 'atlascloud', mode: request.mode, prompt: request.prompt, inputAssets: [source],
  } });
  const adapter = createWorkflowProviderAdapter(service);
  const resolve = t.mock.method(service, 'resolveModel');
  const executor = new WorkflowExecutor(store, {
    ...adapter,
    async generateVideo(input) {
      assert.deepEqual(input.referenceImagePaths, [path.join(project.rootDir, locked.relativePath)]);
      return adapter.generateVideo(input);
    },
  });
  await executor.runNode(...ids, node.id, { requiredProviderId: providerId });
  assert.equal(resolve.mock.callCount(), 2);
  for (const { arguments: args } of resolve.mock.calls) {
    assert.equal(args[2], providerId);
    assert.ok(typeof args[4] === 'object' && args[4]?.requireProvider);
  }
  assert.equal(posts[0].has('reference_images'), false);
  assert.match(String(posts[0].get('prompt')), /silver/);
});

for (const control of ['always-on', 'toggle']) {
  test(control + ' audio models edit without creation controls in dispatch or multipart', async t => {
    const { service, posts } = await setup(t);
    const seen: unknown[] = [];
    await service.generateVideo({
      ...request, model: 'audio-' + control, duration: 3.5, resolution: 'invalid', generateAudio: true,
      beforeDispatch: async (_, spec) => { seen.push(spec); },
    });
    assert.deepEqual(seen, [undefined]);
    assert.deepEqual([...posts[0].keys()], ['model', 'prompt', 'video']);
  });
}

for (const selection of ['default', 'prefix', 'alias']) {
  test('run review resolves compatible video ' + selection + ' within its provider', async t => {
    const { service, root } = await setup(t);
    const { model: descriptor } = await service.resolveModel(model, 'video', providerId);
    await service.upsertProvider({ id: providerId, defaultVideoModel: model, customModels: [{
      ...descriptor, aliases: ['SnowCut'], capabilities: { ...descriptor.capabilities, durations: [5], resolutions: ['720p'] },
    }] });
    const models = await service.listModels({ providerId, modality: 'video' });
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: selection });
    const selected = selection === 'default' ? undefined : selection === 'prefix' ? providerId + '/' + model : 'sNoWcUt';
    const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
      providerId, model: selected, mode: request.mode, prompt: request.prompt, durationSec: 3.5,
    } });
    const data = { ...node.data, model: selected };
    const found = reviewModel({ ...node, data }, models);
    assert.equal(found?.id, model);
    assert.equal(found?.providerId, providerId);
    assert.equal((await service.resolveModel(selected, 'video', providerId)).model.id, found.id);
    assert.equal(reviewModel({ ...node, data: { ...data, providerId: 'elsewhere' } }, models), undefined);
    assert.equal(reviewRow(canvas, { ...node, data }, models, new Set([node.id])).state, 'run');
  });
}

test('a missing pinned channel never triggers an unpinned lookup during input collection', async t => {
  const { service, root, calls } = await setup(t);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Unavailable channel' });
  const ids = [project.id, canvas.id] as const;
  const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
  await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['actor'] } });
  const { node } = await store.addNode(...ids, { type: 'video', data: {
    providerId, model, mode: request.mode, prompt: request.prompt, inputAssets: [source],
  } });
  const resolve = t.mock.method(service, 'resolveModel');
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  await assert.rejects(executor.runNode(...ids, node.id, { requiredProviderId: 'removed' }), /Required provider/);
  assert.equal(resolve.mock.callCount(), 1);
  const args = resolve.mock.calls[0].arguments;
  assert.equal(args[2], 'removed');
  assert.ok(typeof args[4] === 'object' && args[4]?.requireProvider);
  assert.deepEqual(calls, []);
});

test('opening a source that disappeared after stat never reveals its path', async t => {
  const { root, service, calls } = await setup(t);
  const file = path.join(root, 'private clip.mp4');
  await writeFile(file, video);
  const { model: descriptor } = await service.resolveModel(model, 'video', providerId);
  const open = t.mock.method(fs, 'openAsBlob', async () => {
    throw new Error('ENOENT: no such file or directory, stat ' + file);
  });
  syncBuiltinESMExports();
  t.after(() => { open.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(generateOpenAIVideo({ ...request, baseUrl, descriptor, video: file }),
    { message: 'Cannot read source video.' });
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual(calls, []);
});

test('a source header read error does not expose the file path', async t => {
  const { root, service, calls } = await setup(t);
  const file = path.join(root, 'private clip.mp4');
  await writeFile(file, video);
  const { model: descriptor } = await service.resolveModel(model, 'video', providerId);
  const read = t.mock.method(Blob.prototype, 'arrayBuffer', async () => { throw new Error('Cannot read ' + file); });
  await assert.rejects(generateOpenAIVideo({ ...request, baseUrl, descriptor, video: file }),
    { message: 'Cannot read source video.' });
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(calls, []);
});

for (const denial of [{ video_edits: false }, { protocol: 'ark-video' }, { edit_reference_images: false }]) {
  test('duplicate catalog rows respect ' + JSON.stringify(denial), () => {
    const duplicate = { id: model, type: 'video', capabilities: denial };
    const [entry] = compatibleCatalog({ providerId, baseUrl }, readCompatibleCatalog([row, duplicate]));
    if ('edit_reference_images' in denial) {
      assert.ok(entry.supportedModes?.includes('video-to-video'));
      assert.equal(entry.compatible?.declared.supportsVideoEditImages, false);
      assert.ok(!entry.supportsReferenceImages);
    } else {
      assert.ok(!entry.supportedModes?.includes('video-to-video'));
    }
  });
}

test('mixed models still create videos from an implicit first frame', async t => {
  const { calls, posts } = await setup(t);
  const [descriptor] = compatibleCatalog({ providerId, baseUrl }, readCompatibleCatalog([
    { ...row, capabilities: { supported_modes: ['image-to-video', 'video-to-video'] } },
  ]));
  await generateOpenAIVideo({ model, baseUrl, descriptor, prompt: request.prompt, image: styles[0] });
  assert.equal(calls[0], baseUrl + '/videos');
  assert.ok(posts[0].has('input_reference'));
  assert.ok(!posts[0].has('video'));
});

function implicitEdit(model: string, providerId?: string): CanvasNode {
  return { id: 'edit', type: 'video', position: { x: 0, y: 0 }, data: {
    label: 'Snow', nodeType: 'video', status: 'idle', model, providerId, prompt: 'Snow', durationSec: 5, resolution: '720p',
  } };
}

for (const [providerKind, id] of [
  ['opendesign-account', 'opendesign:snow/video-to-video'], ['fal', 'fal:snow/video-to-video'],
  ['wavespeed', 'wavespeed:snow/video-to-video'], ['local-video', 'local/snow/video-to-video'],
  ['atlascloud', 'snow/video-to-video'], ['openai-compatible', 'studio/video-to-video'],
] as const) {
  test(providerKind + ' keeps implicit edit inputs, price and order identity without a catalog', async t => {
    const node = implicitEdit(id);
    const { service, root } = await setup(t);
    const descriptor: ModelDescriptor = providerKind === 'openai-compatible'
      ? (await service.resolveModel(id, 'video', providerId)).model
      : { id, name: id, displayName: id, providerId: providerKind, providerKind, modality: 'video',
          categories: ['VIDEO-TO-VIDEO'], supportedModes: ['video-to-video'], costTier: 'standard' };
    assert.equal(resolveCanvasVideoMode(undefined, node), 'video-to-video');
    assert.equal(validateCanvasNodeInputs(undefined, node, { models: [descriptor], completeCatalog: true })?.code, 'video_v2v_missing_video');
    assert.equal(buildMediaEstimateRequest(node, descriptor), undefined);
    const project = { aspectRatio: '9:16' as const, entities: [] };
    const empty = videoOrderInputKey(project, undefined, node);
    const source = { id: 'clip', kind: 'video' as const, relativePath: 'assets/clip.mp4', name: 'Clip', createdAt: '', durationSec: 3.2 };
    node.data.inputAssets = [source];
    assert.deepEqual(collectConsumedNodeMediaRefs(undefined, node).map(ref => ref.relativePath), [source.relativePath]);
    assert.notEqual(videoOrderInputKey(project, undefined, node), empty);
    assert.equal(buildMediaEstimateRequest(node, descriptor)?.inputVideoSeconds, 4);
    const mediaHealth = { [mediaHealthKey('video', source.relativePath)]: {
      kind: source.kind, relativePath: source.relativePath, reason: 'missing' as const,
    } };
    assert.equal(validateCanvasNodeMediaHealth(undefined, node, {
      models: [descriptor], completeCatalog: true, mediaHealth,
    })?.code, 'media_input_missing');

    const store = new ProjectStore(root);
    const { project: work, canvas } = await store.createProject({ name: 'Source retention' });
    const clip = await store.saveAssetBuffer(work.id, { kind: 'video', filename: 'clip.mp4', buffer: video });
    node.data.inputAssets = [clip];
    await store.updateCanvas(work.id, canvas.id, { nodes: [node] });
    const received: string[] = [];
    const executor = new WorkflowExecutor(store, {
      generateImage: () => assert.fail(), generateAudio: () => assert.fail(), generateText: () => assert.fail(),
      async generateVideo(input) {
        assert.equal(input.mode, 'video-to-video');
        assert.ok(input.videoPath);
        received.push(path.basename(input.videoPath));
        return { model: id, outputs: [{ buffer: video, mimeType: 'video/mp4', filename: 'output.mp4' }] };
      },
    });
    await executor.runNode(work.id, canvas.id, node.id);
    assert.deepEqual(received, [path.basename(clip.relativePath)]);
  });
}

test('only a known compatible channel with a complete catalog can rule out an implicit edit', async t => {
  const { service } = await setup(t);
  const models = await service.listModels({ providerId });
  for (const pin of [undefined, providerId]) {
    const node = implicitEdit(providerId + '/removed-video-to-video', pin);
    assert.equal(resolveCanvasVideoMode(undefined, node), 'video-to-video');
    assert.equal(validateCanvasNodeInputs(undefined, node, { models: [] })?.code, 'video_v2v_missing_video');
    assert.equal(validateCanvasNodeInputs(undefined, node, { models })?.code, 'video_v2v_missing_video');
    assert.equal(validateCanvasNodeInputs(undefined, node, { models, completeCatalog: true }), null);
    assert.equal(resolveCanvasVideoMode(undefined, node, true, undefined, false, models), 'image-to-video');
    node.data.mode = 'video-to-video';
    assert.equal(validateCanvasNodeInputs(undefined, node, { models, completeCatalog: true })?.code, 'video_v2v_missing_video');
  }
});

test('a video input, edit-like name and alias cannot authorize editing or silently submit creation', async t => {
  const { service, calls, root } = await setup(t);
  const id = 'limit/video-to-video';
  const { model: descriptor } = await service.resolveModel(id, 'video', providerId);
  await service.upsertProvider({ id: providerId, customModels: [{ ...descriptor, aliases: ['video-to-video'] }] });
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'No edit declaration' });
  const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  for (const selected of [id, 'video-to-video']) {
    const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
      model: selected, providerId, prompt: request.prompt, inputAssets: [source],
    } });
    delete node.data.mode;
    await store.updateCanvas(project.id, canvas.id, { nodes: [node] });
    await assert.rejects(executor.runNode(project.id, canvas.id, node.id), NodeValidationError);
    await assert.rejects(service.generateVideo({ ...request, model: selected, mode: undefined }), NodeValidationError);
  }
  assert.deepEqual(calls, []);
});

test('an omitted mode uses a declared edit through a model ID, alias or default', async t => {
  const { service, root, calls } = await setup(t);
  const id = 'studio/video-to-video';
  const { model: descriptor } = await service.resolveModel(id, 'video', providerId);
  await service.upsertProvider({ id: providerId, defaultVideoModel: id, customModels: [{ ...descriptor, aliases: ['SnowCut'] }] });
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Inferred edits' });
  const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  for (const selected of [id, 'SnowCut', undefined]) {
    const node = { id: 'edit', type: 'video' as const, position: { x: 0, y: 0 }, data: {
      nodeType: 'video' as const, status: 'idle' as const, label: 'Edit', providerId,
      model: selected, prompt: request.prompt, inputAssets: [source],
    } };
    await store.updateCanvas(project.id, canvas.id, { nodes: [node] });
    const models = await service.listModels({ providerId });
    const resolved = reviewModel(node, models);
    assert.equal(resolved?.id, id);
    assert.equal(validateCanvasNodeInputs(canvas, { ...node, data: { ...node.data, inputAssets: [] } },
      { models })?.code, 'video_v2v_missing_video');
    assert.equal(validateCanvasNodeMediaHealth(canvas, node, { models, mediaHealth: {
      [mediaHealthKey('video', source.relativePath)]: { kind: 'video', relativePath: source.relativePath, reason: 'missing' },
    } })?.code, 'media_input_missing');
    assert.deepEqual(collectConsumedNodeMediaRefs(canvas, node, { model: resolved }).map(ref => ref.relativePath), [source.relativePath]);
    assert.equal((await captureRunInputs(store, project, canvas, node, undefined, undefined, resolved)).files.length, 1);
    await executor.runNode(project.id, canvas.id, node.id);
    await service.generateVideo({ ...request, model: selected, mode: undefined });
    assert.equal(calls.filter(url => url.endsWith('/videos/edits')).length, 2);
    calls.length = 0;
  }
});

for (const scope of ['node', 'workflow']) {
  test(scope + ' HTTP edit preflight returns 400 without recording failed generations or workflows', async t => {
    const { root, calls } = await setup(t);
    const { createServer } = await import('./fixtures/server.ts');
    const studio = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
      tracking: { spmA: null }, prismCatalog: { env: 'off' },
    });
    t.after(() => studio.close());
    const generation = t.mock.method(studio.tracker, 'trackGenerationFinished', () => {});
    const workflow = t.mock.method(studio.tracker, 'trackWorkflowRunFinished', () => {});
    const { store } = studio;
    const { model: saved } = await studio.providers.resolveModel(model, 'video', providerId);
    await studio.providers.upsertProvider({ id: providerId, customModels: [
      { ...saved, id: 'disabled-edit', aliases: ['OfflineCut'], available: false },
      { ...saved, id: 'disabled-video-extend', aliases: ['OfflineUpscaler'], available: false },
    ] });
    const { project, canvas } = await store.createProject({ name: 'Preflight' });
    const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
    const style = await store.saveAssetBuffer(project.id, { kind: 'image', buffer: styles[0], filename: 'style.png' });
    const extraStyles = await Promise.all(['blue', 'gold'].map(filename =>
      store.saveAssetBuffer(project.id, { kind: 'image', buffer: styles[1], filename: filename + '.png' })));
    const sound = await store.saveAssetBuffer(project.id, { kind: 'audio', buffer: audio, filename: 'sound.wav' });
    const unsupported = await store.saveAssetBuffer(project.id, { kind: 'image', buffer: gif, filename: 'style.gif' });
    const base = '/api/projects/' + project.id + '/canvases/' + canvas.id;
    for (const patch of [
      { model: 'no-styles', inputAssets: [source, style] }, { model: 'generate' },
      { inputAssets: [source, { ...source, id: 'other' }] }, { inputAssets: [source, sound] },
      { model: 'disabled-edit' }, { model: 'disabled-edit', mode: '' }, { mode: '', seed: 5 },
      { inputAssets: [source, style, ...extraStyles] },
      { model: 'disabled-edit', providerId: undefined }, { model: 'oFfLiNeCuT', providerId: undefined },
      { model: 'disabled-video-extend', providerId: undefined }, { model: 'oFfLiNeUpScAlEr', providerId: undefined },
      { inputAssets: [source, unsupported] },
      { seed: 3 }, { negativePrompt: 'rain' }, { model: 'studio/video-to-video', mode: 'image-to-video' },
    ]) {
      const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
        model, providerId, mode: request.mode, prompt: request.prompt, inputAssets: [source], ...patch,
      } });
      const url = base + (scope === 'node' ? '/nodes/' + node.id : '') + '/run?wait=1';
      const response = await studio.app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(scope === 'node' ? {} : { nodeIds: [node.id] }) });
      const body = await response.json() as { code?: string; error?: string };
      assert.deepEqual([response.status, body.code, generation.mock.callCount(), workflow.mock.callCount()],
        [400, 'node_validation_error', 0, 0], body.error);
      assert.deepEqual(calls, []);
    }
  });
}

function monitorDecodes(t: TestContext, file: string) {
  const spawn = t.mock.method(childProcess, 'spawn');
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  return () => spawn.mock.calls.filter(call => {
    const args = call.arguments[1] as string[];
    return args.includes(file) && args.includes('-xerror');
  }).length;
}

for (const scope of ['service', 'workflow', 'unqualified workflow']) {
  test(scope + ' decodes the local edit source only once', async t => {
    const { root, service, posts } = await setup(t);
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Decode' });
    const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
    const file = path.join(project.rootDir, source.relativePath);
    const decodes = monitorDecodes(t, file);
    if (scope === 'service') await service.generateVideo({ ...request, video: file });
    else {
      await store.addNode(project.id, canvas.id, { type: 'video', data: {
        model, providerId: scope === 'workflow' ? providerId : undefined, mode: request.mode, inputAssets: [source], prompt: request.prompt,
      } });
      await new WorkflowExecutor(store, createWorkflowProviderAdapter(service)).runWorkflow(project.id, canvas.id, { all: true });
    }
    assert.equal(posts.length, 1);
    assert.equal(decodes(), 1);
  });
}

test('an oversized source is rejected before any source decode', async t => {
  const { root, service, calls } = await setup(t);
  const file = path.join(root, 'large.mp4');
  await writeFile(file, video);
  await fs.promises.truncate(file, 256 * 1024 * 1024 + 1);
  const decodes = monitorDecodes(t, file);
  await assert.rejects(service.generateVideo({ ...request, video: file }), NodeValidationError);
  assert.equal(decodes(), 0);
  assert.deepEqual(calls, []);
});

test('a source changed between decoding and hashing is a sanitized validation error', async t => {
  const { root, service, calls } = await setup(t);
  const file = path.join(root, 'private.mp4');
  await writeFile(file, video);
  const stream = Blob.prototype.stream;
  const read = t.mock.method(Blob.prototype, 'stream', function(this: Blob) {
    if (this.size === video.length) fs.appendFileSync(file, 'changed');
    return stream.call(this);
  });
  await assert.rejects(service.generateVideo({ ...request, video: file }),
    { name: 'NodeValidationError', message: 'Cannot read source video.' });
  assert.ok(read.mock.callCount() > 0);
  assert.deepEqual(calls, []);
});

test('the edit sender rejects bad style data, formats and unreadable files as validation errors', async t => {
  const { root, service, calls } = await setup(t);
  const { model: descriptor } = await service.resolveModel(model, 'video', providerId);
  for (const style of [gif, Buffer.from('broken'), path.join(root, 'private.png')]) {
    await assert.rejects(generateOpenAIVideo({ ...request, descriptor, baseUrl, referenceImages: [style] }),
      error => error instanceof NodeValidationError && !error.message.includes(root));
  }
  assert.deepEqual(calls, []);
});

const mov = Buffer.from(video);
mov.write('qt  ', 8, 'latin1');
// A one-frame, 16x16 VP8 clip.
const webm = Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHLTbuMU6uEElTDZ1OsggEY7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmpSrXsYMPQkBNgIxMYXZmNjMuMS4xMDJXQYxMYXZmNjMuMS4xMDIWVK5ryK4BAAAAAAAAP9eBAXPFiHk55kM7DaAPnIEAIrWcg3VuZIiBAIaFVl9WUDiDgQEj44OEO5rKAOCQsIEQuoEQmoECVbCEVbmBARJUw2fWc3OfY8CAZ8iZRaOHRU5DT0RFUkSHjExhdmY2My4xLjEwMnNzsWPAi2PFiHk55kM7DaAPZ8igRaOHRU5DT0RFUkSHk0xhdmM2My4xLjEwMiBsaWJ2cHgfQ7Z1wueBAKO9gQAAgPACAJ0BKhAAEAAARwiFhYiZhIgCAgJ1qgP4A/oCDU3uAP79bvP/5G/j50b/yOP//Eqe44nj//xGgA==', 'base64');

for (const [name, bytes] of [['clip.webm', webm], ['clip.mov', mov], ['large.mp4', video], ['style.gif', gif]] as const) {
  test('preflight rejects ' + name + ' before a paid upstream generation', async t => {
    const { service, root, calls } = await setup(t);
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name });
    const ids = [project.id, canvas.id] as const;
    const style = name === 'style.gif';
    const asset = await store.saveAssetBuffer(project.id, { kind: style ? 'image' : 'video', buffer: bytes, filename: name });
    const file = path.join(project.rootDir, asset.relativePath);
    if (name === 'large.mp4') await fs.promises.truncate(file, 256 * 1024 * 1024 + 1);
    const { node: upstream } = await store.addNode(...ids, { type: style ? 'video' : 'image', data: {
      providerId, model: style ? 'generate' : 'image-generator', mode: style ? 'text-to-video' : 'text-to-image', prompt: 'Ocean',
    } });
    const { node: edit } = await store.addNode(...ids, { type: 'video', data: {
      model, providerId, mode: request.mode, prompt: request.prompt, inputAssets: [asset],
    } });
    await store.connectNodes(...ids, { source: upstream.id, target: edit.id });
    const adapter = createWorkflowProviderAdapter(service);
    const paid = t.mock.fn(async () => { throw new Error('Paid upstream ran'); });
    const executor = new WorkflowExecutor(store, { ...adapter, generateVideo: paid, generateImage: paid });
    const decodes = monitorDecodes(t, file);
    await assert.rejects(executor.runWorkflow(...ids, { all: true, concurrency: 1 }),
      error => error instanceof NodeValidationError && (style ? /JPEG/ : /MP4/).test(error.message));
    assert.equal(paid.mock.callCount(), 0);
    if (!style) assert.equal(decodes(), 0);
    assert.deepEqual(calls, []);
  });
}

test('edit preflight rejects remote sources and enforces individual and combined style sizes', async t => {
  const { root, service, calls } = await setup(t);
  const adapter = createWorkflowProviderAdapter(service);
  const source = path.join(root, 'clip.mp4');
  await writeFile(source, video);
  const files = await Promise.all([31, 22, 22, 22].map(async (size, i) => {
    const file = path.join(root, i + '.png');
    await writeFile(file, styles[0]);
    await fs.promises.truncate(file, size * 1024 * 1024);
    return file;
  }));
  const node = { id: 'edit', type: 'video' as const, position: { x: 0, y: 0 }, data: {
    nodeType: 'video' as const, status: 'idle' as const, label: 'Edit', providerId, mode: request.mode,
    model: 'many-styles', prompt: request.prompt,
  } };
  const check = (input: string, images: string[]) => adapter.validateMediaBindings([node], undefined, new Map([[node.id, {
    mode: request.mode, videoInputs: { video: input, referenceImages: images },
    videoEditInputs: { styles: images, videos: 1, missingStyle: false, audio: false },
  }]]));
  await check('__planned_video__:source', ['__planned_image__:style']);
  await assert.rejects(check(source, files.slice(0, 1)), { name: 'NodeValidationError', message: /30 MB/ });
  await assert.rejects(check(source, files.slice(1)), { name: 'NodeValidationError', message: /64 MiB/ });
  await assert.rejects(check('https://example.invalid/clip.mp4', []), { name: 'NodeValidationError', message: /local MP4/ });
  assert.deepEqual(calls, []);
});

test('a planned edit source still requires FFmpeg before paid upstream video generation', async t => {
  const { service, calls, root } = await setup(t);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Missing decoder' });
  const ids = [project.id, canvas.id] as const;
  const { node: upstream } = await store.addNode(...ids, { type: 'video', data: {
    model: 'generate', providerId, mode: 'text-to-video', prompt: 'Ocean',
  } });
  const { node: edit } = await store.addNode(...ids, { type: 'video', data: {
    model, providerId, mode: request.mode, prompt: request.prompt,
  } });
  await store.connectNodes(...ids, { source: upstream.id, target: edit.id });
  t.mock.property(process, 'env', { FFMPEG_PATH: path.join(root, 'ffmpeg'), PATH: root });
  const stat = fs.promises.stat;
  const lookup = t.mock.method(fs.promises, 'stat', async (file: string) => {
    if (/^ffmpeg(?:\.exe)?$/i.test(path.basename(String(file)))) throw new Error('No decoder');
    return stat(file);
  });
  syncBuiltinESMExports();
  t.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });
  assert.equal((await resolveMediaBinaries()).ffmpeg, undefined);
  const paid = t.mock.fn(async () => { throw new Error('Paid upstream ran'); });
  const executor = new WorkflowExecutor(store, { ...createWorkflowProviderAdapter(service), generateVideo: paid });
  await assert.rejects(executor.runWorkflow(...ids, { all: true }),
    { name: 'NodeValidationError', message: /Install FFmpeg/ });
  assert.equal(paid.mock.callCount(), 0);
  assert.deepEqual(calls, []);
});

test('a cancelled planned edit stops before probing or dispatching', async t => {
  const { service } = await setup(t);
  const { model: descriptor } = await service.resolveModel(model, 'video', providerId);
  const edit = compatibleEditRequest(descriptor, { ...request, video: '__planned_video__:shot' });
  assert.ok(edit);
  const signal = AbortSignal.abort();
  await assert.rejects(validateCompatibleEdit(edit, signal), error => error === signal.reason);
});

test('an audio-only MP4 with attached cover art never uploads as an edit source', async t => {
  const { service, root, calls } = await setup(t);
  const file = path.join(root, 'cover.mp4');
  const artwork = path.join(root, 'art.png');
  const sound = path.join(root, 'sound.wav');
  await writeFile(artwork, styles[0]);
  await writeFile(sound, audio);
  const { ffmpeg } = await resolveMediaBinaries();
  assert.ok(ffmpeg);
  childProcess.execFileSync(ffmpeg, ['-v', 'error', '-i', sound, '-i', artwork, '-map', '0:a', '-map', '1:v',
    '-c:a', 'aac', '-c:v', 'copy', '-disposition:v:0', 'attached_pic', file]);
  await assert.rejects(service.generateVideo({ ...request, video: file }),
    { name: 'NodeValidationError', message: /decode the input video/ });
  assert.deepEqual(calls, []);
});

for (const name of ['disabled-video-extend', 'disabled-upscaler']) {
  test('an explicit edit of unpinned ' + name + ' is a validation failure', async t => {
    const { service, root, calls } = await setup(t);
    const { model: saved } = await service.resolveModel(model, 'video', providerId);
    await service.upsertProvider({ id: providerId, customModels: [{ ...saved, id: name, available: false }] });
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name });
    const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
    const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
      model: name, mode: request.mode, prompt: request.prompt, inputAssets: [source],
    } });
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    await assert.rejects(executor.runNode(project.id, canvas.id, node.id),
      error => error instanceof NodeValidationError && error.message.includes(name));
    assert.deepEqual(calls, []);
  });
}

for (const [channel, id] of [['opendesign-account', 'opendesign:happywan'], ['atlascloud', 'studio/video-to-video']]) {
  test(channel + ' reports invalid edit media with the node label before checking workflow bindings', async t => {
    const { service, root, calls } = await setup(t);
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: channel });
    const ids = [project.id, canvas.id] as const;
    const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'broken.mp4' });
    await writeFile(path.join(project.rootDir, source.relativePath), video.subarray(0, 24));
    await store.addNode(...ids, { type: 'video', data: {
      model: 'generate', providerId, mode: 'text-to-video', prompt: 'Ocean',
    } });
    await store.addNode(...ids, { type: 'video', data: {
      model: id, providerId: channel, label: 'Cut', mode: request.mode, prompt: request.prompt, inputAssets: [source],
    } });
    const adapter = createWorkflowProviderAdapter(service);
    const bindings = t.mock.method(adapter, 'validateMediaBindings', async () => { throw new Error('Binding checked first'); });
    const executor = new WorkflowExecutor(store, adapter);
    await assert.rejects(executor.runWorkflow(...ids, { all: true }),
      { name: 'NodeValidationError', message: /^节点「Cut」：/ });
    assert.equal(bindings.mock.callCount(), 0);
    assert.deepEqual(calls, []);
  });
}

for (const mixed of [false, true]) {
  test('unavailable implicit ' + (mixed ? 'mixed' : 'edit-only') + ' model reports the same validation error on both paths', async t => {
    const { service, root, calls } = await setup(t);
    const id = mixed ? 'mixed-paused' : 'disabled-edit';
    const descriptor = (await service.listModels({ providerId })).find(m => m.id === id);
    assert.equal(descriptor?.available, false);
    assert.ok(descriptor?.supportedModes?.includes('video-to-video'));
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Paused' });
    const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
    const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
      model: id, providerId, prompt: request.prompt, inputAssets: [source],
    } });
    delete node.data.mode;
    await store.updateCanvas(project.id, canvas.id, { nodes: [node] });
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    const errors: string[][] = [];
    for (const run of [
      () => executor.runNode(project.id, canvas.id, node.id),
      () => service.generateVideo({ ...request, model: id, mode: undefined }),
      () => service.generateVideo({ ...request, model: id, mode: 'text-to-video', nodeMode: '' }),
      () => service.generateVideo({ ...request, model: id, mode: 'text-to-video',
        videoEditInputs: { videos: 1, audio: false, styles: [], missingStyle: false } }),
    ]) {
      await assert.rejects(run(), (e: Error) => { errors.push([e.name, e.message.split('.')[0]]); return true; });
    }
    assert.deepEqual(errors, Array(4).fill(['NodeValidationError', 'Model "' + id + '" is currently unavailable']));
    assert.deepEqual(calls, []);
  });
}

for (const mode of ['video-to-video', undefined]) for (const stopOnError of [true, false]) {
  test(`an edit counts its planned style batch before generation (mode ${mode}, stopOnError ${stopOnError})`, async t => {
    const { service, posts, root } = await setup(t);
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Planned styles' });
    const ids = [project.id, canvas.id] as const;
    const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
    await store.updateProject(project.id, { entities: [{ id: 'hero', name: 'Hero', kind: 'character', description: '', visualPrompt: 'blue scarf', refNodeId: 'hero' }] });
    await store.addNode(...ids, { id: 'hero', type: 'image', data: { prompt: 'Hero', outputAssets: [
      await store.saveAssetBuffer(project.id, { kind: 'image', buffer: styles[1], filename: 'hero.png' })] } });
    await store.addNode(...ids, { id: 'styles', type: 'image', data: { providerId, model: 'image-generator', prompt: 'Snow', batchCount: 3 } });
    await store.addNode(...ids, { id: 'edit', type: 'video', data: { providerId, model, mode, prompt: request.prompt, inputAssets: [source] } });
    await store.connectNodes(...ids, { source: 'styles', target: 'edit' });
    await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['hero'] } });
    const gateway = createWorkflowProviderAdapter(service);
    const image = t.mock.method(gateway, 'generateImage', async () => ({
      providerId, model: 'image-generator', outputs: [{ buffer: styles[0], mimeType: 'image/png' }],
    }));
    const options = { nodeIds: ['styles', 'edit'], stopOnError };
    const executor = new WorkflowExecutor(store, gateway);
    const run = executor.runWorkflow(...ids, options);
    if (stopOnError) await assert.rejects(run, { name: 'NodeValidationError', message: /style images/ });
    else assert.match((await run).job.error ?? '', /style images/);
    assert.equal(image.mock.callCount(), 0);
    assert.equal(posts.length, 0);

    // Two styles fit. The locked character adds its description without taking a slot.
    await store.updateNode(...ids, 'styles', { data: { batchCount: 2 } });
    assert.equal((await executor.runWorkflow(...ids, options)).job.status, 'completed');
    assert.equal(image.mock.callCount(), 2);
    assert.equal(posts[0].getAll('reference_images').length, 2);
    assert.match(String(posts[0].get('prompt')), /blue scarf/);
  });
}

for (const concurrency of [1, 2, 3]) {
  test(`a compatible edit consumes no locked styles beside a blocked edit (workers=${concurrency})`, async t => {
    const { service, posts, root } = await setup(t);
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Locked styles' });
    const ids = [project.id, canvas.id] as const;
    const source = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
    await store.updateProject(project.id, { entities: [{ id: 'hero', name: 'Hero', kind: 'character', description: '', visualPrompt: 'blue scarf', refNodeId: 'sheet' }] });
    await store.addNode(...ids, { id: 'sheet', type: 'image', data: { providerId, model: 'image-generator', prompt: 'Hero', batchCount: 4 } });
    for (const id of ['blocked', 'edit']) {
      await store.addNode(...ids, { id, type: 'video', data: { providerId, model, mode: request.mode, prompt: id, inputAssets: [source] } });
    }
    await store.connectNodes(...ids, { source: 'sheet', target: 'blocked' });
    await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['hero'] } });
    const gateway = createWorkflowProviderAdapter(service);
    const image = t.mock.method(gateway, 'generateImage', async () => ({
      providerId, model: 'image-generator', outputs: [{ buffer: styles[0], mimeType: 'image/png' }],
    }));
    const { job } = await new WorkflowExecutor(store, gateway).runWorkflow(...ids, { all: true, stopOnError: false, concurrency });
    assert.match(job.error ?? '', /style images/);
    assert.equal(image.mock.callCount(), 0);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].has('reference_images'), false);
    assert.match(String(posts[0].get('prompt')), /edit.*blue scarf/s);
  });
}
