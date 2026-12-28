import { captureRunInputs, reviewRun } from '../server/workflows/run-review.ts';
import { compatibleImageCount } from '../shared/compatible-image-inputs.ts';
import { PNG } from 'pngjs';
import { maskDestination } from '../shared/image-mask.ts';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { OPENTV_MCP_TOOL_MAP } from '../server/mcp/tools.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { loadGraphModels } from '../server/projects/account-models.ts';
import { evaluateCanvasNodeAvailability } from '../web/src/components/canvas/nodeModelAvailability.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { generateCompatibleImage } from '../server/providers/compatible.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { collectCanvasMediaRefs, collectConsumedNodeMediaRefs, validateCanvasNodeInputs } from '../shared/node-validation.ts';
import { compatibleImageSpec } from '../shared/ark-image.ts';
import type { CanvasNode, ModelDescriptor } from '../shared/types.ts';
import { makeValidJpeg, makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';

const model = 'gpt-image-2';
const providerId = 'relay';
const prompt = 'soft light';
const baseUrl = 'https://relay.invalid/v1';
const request = { model, providerId, prompt, baseUrl };
const png = makeValidPng();
const jpeg = makeValidJpeg(2);
const result = { data: [{ b64_json: png.toString('base64') }] };
const alias: ModelDescriptor = {
  id: 'my-image', name: 'Custom', displayName: 'Custom', modality: 'image', providerId, providerKind: 'openai-compatible',
  categories: ['TEXT-TO-IMAGE'], costTier: 'standard', aliases: ['studio'],
};
const jsonModel: ModelDescriptor = {
  ...alias, compatible: { source: 'manual', protocol: 'openai-images-edit-json',
    declared: { protocol: 'openai-images-edit-json', maxInputImages: 2 } },
};

async function setup(t: TestContext, customModels: ModelDescriptor[] = [], catalog = [{ id: model }]) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-image-edit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  const endpoint = baseUrl + '/' + path.basename(root);
  await service.upsertProvider({ id: providerId, baseUrl: endpoint, apiKey: 'fixture', customModels });
  const calls: Request[] = [];
  const events: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === endpoint + '/models') {
      assert.equal(init.redirect, 'error');
      return Response.json({ data: catalog });
    }
    calls.push(new Request(url, init));
    events.push('post');
    return Response.json(result);
  });
  const beforeDispatch = async () => { events.push('dispatch'); };
  const store = new ProjectStore(root);
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  return { service, root, calls, events, beforeDispatch, store, executor, endpoint };
}

test('bare GPT Image supports editing without a paid probe and keeps zero references on generations', async t => {
  const { service, calls, events, beforeDispatch, endpoint, root } = await setup(t);
  const [entry] = await service.listModels({ providerId, modality: 'image' });
  assert.equal(entry.supportsReferenceImages, true);
  assert.ok(entry.supportedModes?.includes('image-to-image'));
  assert.equal(entry.capabilities?.maxInputImages, 16);
  assert.equal(compatibleImageSpec(providerId, endpoint, entry, { mode: 'edit' }).error, undefined);
  assert.deepEqual(events, []);
  await service.generateImage({ ...request, beforeDispatch });
  assert.equal(calls[0].url, endpoint + '/images/generations');
  assert.equal(calls[0].redirect, 'error');
  assert.deepEqual(await calls[0].json(), { model, prompt });
  const file = path.join(root, 'private-name.png');
  await writeFile(file, png);
  const response = await service.generateImage({ ...request, beforeDispatch, referenceImages: [file] });
  assert.equal(response.imageEdited, true);
  assert.equal(calls[1].url, endpoint + '/images/edits');
  assert.equal(calls[1].redirect, 'error');
  assert.ok(calls[1].headers.has('authorization'));
  const form = await calls[1].formData();
  assert.deepEqual([...form.keys()], ['model', 'prompt', 'image']);
  assert.equal(form.get('model'), model);
  assert.equal(form.get('prompt'), prompt);
  const image = form.get('image') as File;
  assert.equal(image.type, 'image/png');
  assert.doesNotMatch(image.name, /private/);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  assert.deepEqual(events, ['dispatch', 'post', 'dispatch', 'post']);
});

test('manual protocol is required for an unknown alias, JSON edits use image_url only', async t => {
  const { service, calls, endpoint } = await setup(t, [jsonModel]);
  const url = 'https://assets.invalid/source.png';
  await service.generateImage({ ...request, model: 'studio', referenceImages: [jpeg, url] });
  assert.equal(calls[0].url, endpoint + '/images/edits');
  assert.deepEqual(await calls[0].json(), { model: alias.id, prompt, images: [
    { image_url: 'data:image/jpeg;base64,' + jpeg.toString('base64') }, { image_url: url },
  ] });
  await assert.rejects(service.generateImage({ ...request, model: 'studio', referenceImages: [png, jpeg, png] }), /at most 2/);
  await service.upsertProvider({ id: providerId, customModels: [{ ...alias, supportsReferenceImages: true }] });
  await assert.rejects(service.generateImage({ ...request, model: 'studio', referenceImages: [png] }), /does not support/);
  assert.equal(calls.length, 1);
});

test('explicit negatives and channel scope override names and protocol, with no inferred upscale', () => {
  const known = { ...jsonModel, id: model };
  for (const descriptor of [
    { ...known, available: false }, { ...known, providerId: 'another' }, { ...known, supportsReferenceImages: false },
    { ...known, capabilities: { maxInputImages: 0 } }, { ...known, capabilities: { supportsImageEdits: false } },
    { ...alias, id: 'my-gpt-image-2' }, { ...alias, id: 'gpt-image-2.6-custom' },
  ]) assert.ok(compatibleImageSpec(providerId, baseUrl, descriptor, {}, 1).error);
  assert.ok(compatibleImageSpec('ark', baseUrl, model, {}, 1).error);
  assert.ok(compatibleImageSpec(providerId, baseUrl, model, { mode: 'upscale' }, 1).error);
  const emptyEdit = compatibleImageSpec(providerId, baseUrl, model, { mode: 'edit' }, 0);
  assert.equal(emptyEdit.error, undefined);
  assert.match(emptyEdit.inputError!, /requires a source image/);
  assert.equal(compatibleImageSpec(providerId, baseUrl, model, { mode: 'edit' }).inputError, undefined);
  assert.ok(compatibleImageSpec(providerId, baseUrl, model, {}, 17).error);
  assert.equal(compatibleImageSpec(providerId, baseUrl, model, {}, 16).edit, 'multipart');
});

test('invalid or missing inputs, oversize batches, cancellation and failed authorization consume no POST', async t => {
  const { service, calls, events, beforeDispatch, root } = await setup(t);
  const invalid = [Buffer.from('not an image'), png.subarray(0, 25), 'data:image/jpeg;base64,' + png.toString('base64'),
    'https://example.invalid/image.png', 'data:text/plain;base64,AAAA', path.join(root, 'gone'), Buffer.alloc(30 * 1024 * 1024 + 1)];
  for (const input of invalid) {
    await assert.rejects(service.generateImage({ ...request, beforeDispatch, referenceImages: [input] }));
  }
  await assert.rejects(service.generateImage({ ...request, beforeDispatch, mode: 'edit' }), /source image/);
  await assert.rejects(service.generateImage({ ...request, beforeDispatch, referenceImages: Array(17).fill(png) }), /16/);
  await assert.rejects(service.generateImage({ ...request, beforeDispatch, referenceImages: [png], signal: AbortSignal.abort() }));
  await assert.rejects(service.generateImage({ ...request, referenceImages: [png], beforeDispatch: async () => { throw new Error('stopped'); } }), /stopped/);
  assert.deepEqual(calls, []);
  assert.deepEqual(events, []);
});

for (const [type, mode, refAssetPath] of [['image', 'upscale', false], ['video', 'text-to-video', 0]] as const) {
  test(mode + ' ignores unused malformed locked paths', async t => {
    const { store } = await setup(t);
    const { project, canvas } = await store.createProject({ name: mode });
    const ids = [project.id, canvas.id] as const;
    const source = await store.saveAssetBuffer(project.id, { buffer: png, filename: 'source.png', kind: 'image' });
    const { node } = await store.addNode(...ids, { type, data: { mode, prompt, model: type === 'image' ? 'atlascloud/image-upscaler' : 'clip',
      inputAssets: type === 'image' ? [source] : [] } });
    await store.updateProject(project.id, { entities: [{ id: 'actor', kind: 'character', name: 'Actor',
      description: '', visualPrompt: '', refAssetPath: refAssetPath as unknown as string }] });
    await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['actor'] } });
    const calls: (string[] | undefined)[] = [];
    const executor = new WorkflowExecutor(store, {
      async generateImage({ imagePaths }) {
        calls.push(imagePaths);
        return { outputs: [{ buffer: png, mimeType: 'image/png' }], model: 'atlascloud/image-upscaler' };
      },
      async generateVideo({ referenceImagePaths }) {
        calls.push(referenceImagePaths);
        return { outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }], model: 'clip' };
      },
    } satisfies Pick<ProviderGatewayLike, 'generateImage' | 'generateVideo'> as ProviderGatewayLike);
    await executor.runNode(...ids, node.id);
    assert.deepEqual(calls, [type === 'image' ? [await store.resolveAssetAbsolutePath(project.id, source.relativePath)] : []]);
  });
}

test('malformed locked paths cannot crash image counting or dispatch an edit', async t => {
  const { store, executor, calls } = await setup(t);
  const { project, canvas } = await store.createProject({ name: 'Invalid reference' });
  const ids = [project.id, canvas.id] as const;
  const source = await store.saveAssetBuffer(project.id, { buffer: png, filename: 'source.png', kind: 'image' });
  const { node } = await store.addNode(...ids, { type: 'image', data: { model, providerId, prompt, mode: 'image-to-image', inputAssets: [source] } });
  const locked = await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['actor'] } });
  for (const refAssetPath of [42, false, 0, {}]) {
    const entities = [{ id: 'actor', kind: 'character' as const, name: 'Actor', description: '', visualPrompt: '',
      refAssetPath: refAssetPath as unknown as string }];
    assert.equal(compatibleImageCount(node, locked, undefined, entities), 1);
    assert.deepEqual(collectCanvasMediaRefs(locked, entities).map(ref => ref.relativePath), [source.relativePath]);
    assert.deepEqual(collectConsumedNodeMediaRefs(locked, node, { entities }).map(ref => ref.relativePath), [source.relativePath]);
    await store.updateProject(project.id, { entities });
    await assert.rejects(executor.runNode(...ids, node.id), { code: 'media_input_corrupt' });
  }
  assert.equal(calls.length, 0);
});

for (const space of ['\u3000', '\u00a0']) {
  test('locked edits prefer exact filenames ending in U+' + space.codePointAt(0)?.toString(16), async t => {
    const { store, executor, calls, service } = await setup(t);
    const { project, canvas } = await store.createProject({ name: 'Imported character' });
    const ids = [project.id, canvas.id] as const;
    const direct = await store.saveAssetBuffer(project.id, { buffer: png, filename: 'direct.png', kind: 'image' });
    const actor = await store.saveAssetBuffer(project.id, { buffer: makeValidPng(50), filename: 'actor.png', kind: 'image' });
    const refAssetPath = actor.relativePath + space;
    const exact = path.join(project.rootDir, refAssetPath);
    const original = await store.resolveAssetAbsolutePath(project.id, actor.relativePath);
    const entities = [{ id: 'actor', name: 'Actor', kind: 'character' as const, description: '', visualPrompt: '', refAssetPath }];
    await store.updateProject(project.id, { entities });
    await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['actor'] } });
    const run = async (source: typeof direct, expected: Buffer[]) => {
      const { node } = await store.addNode(...ids, { type: 'image', data: { model, providerId, prompt, mode: 'image-to-image', inputAssets: [source] } });
      if (!expected.length) {
        await assert.rejects(executor.runNode(...ids, node.id), /at most 1/);
        assert.equal(calls.length, 0);
        return;
      }
      await executor.runNode(...ids, node.id);
      const form = await calls.shift()!.formData();
      const files = [...form.values()].filter(value => typeof value !== 'string');
      assert.deepEqual(await Promise.all(files.map(async file => Buffer.from(await file.arrayBuffer()))), expected);
    };
    await writeFile(exact, makeValidPng(90));
    await rm(original);
    await run(direct, [png, makeValidPng(90)]);
    await writeFile(original, makeValidPng(50));
    await run(actor, [makeValidPng(50), makeValidPng(90)]);
    await service.upsertProvider({ id: providerId, customModels: [{ ...alias, id: model, capabilities: { maxInputImages: 1 } }] });
    await run(actor, []);
    const same = { ...actor, relativePath: refAssetPath };
    const locked = await store.getCanvas(...ids);
    assert.equal(compatibleImageCount({ id: 'same', type: 'image', data: {
      label: 'Edit', nodeType: 'image', status: 'idle', mode: 'image-to-image', inputAssets: [same],
    } }, locked, undefined, entities), 1);
    await rm(exact);
    await run(actor, [makeValidPng(50)]);
  });
}

test('MCP edits send direct then locked images, workflow preflight also counts planned inputs', async t => {
  const { service, store, executor, calls } = await setup(t);
  const { project, canvas } = await store.createProject({ name: 'Edit', aspectRatio: '9:16' });
  const ids = [project.id, canvas.id] as const;
  const refs = await Promise.all([png, jpeg, makeValidPng(50)].map((buffer, i) =>
    store.saveAssetBuffer(project.id, { buffer, filename: i === 1 ? 'b.jpg' : 'a.png', kind: 'image' })));
  const { node } = await store.addNode(...ids, { type: 'image', data: { model, providerId, prompt, mode: 'image-to-image', inputAssets: [refs[0], refs[1]] } });
  await store.updateProject(project.id, { entities: [{ id: 'actor', name: 'Actor', kind: 'character', description: '', visualPrompt: '', refAssetPath: `  ${refs[2].relativePath}  ` }] });
  await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['actor'] } });
  const tool = OPENTV_MCP_TOOL_MAP.get('opentv_run_node')!;
  await tool.handler({ projectId: project.id, nodeId: node.id }, { projectStore: store, executor, providers: service });
  const form = await calls[0].formData();
  assert.deepEqual([...form.keys()], ['model', 'prompt', 'size', 'image[]', 'image[]', 'image[]']);
  assert.equal(form.get('size'), '720x1280');
  const files = form.getAll('image[]') as File[];
  assert.deepEqual(await Promise.all(files.map(async f => Buffer.from(await f.arrayBuffer()))), [png, jpeg, makeValidPng(50)]);
  await service.upsertProvider({ id: providerId, customModels: [{ ...alias, id: model, capabilities: { maxInputImages: 3 } }] });
  const { node: source } = await store.addNode(...ids, { type: 'image', data: { model, providerId, prompt } });
  await store.connectNodes(...ids, { source: source.id, target: node.id, targetHandle: 'ref_image' });
  await assert.rejects(executor.runWorkflow(...ids, { all: true, concurrency: 1 }), /at most 3/);
  assert.equal(calls.length, 1);
});

test('failed edits and invalid results never retry or fall back', async t => {
  const edit = { ...request, referenceImages: [png] };
  const cases = [
    ...[403, 404, 405, 500].map(status => () => new Response(null, { status })),
    () => { throw new DOMException('timeout', 'TimeoutError'); },
    () => Response.json({ data: [] }), () => Response.json({ data: [{}] }),
    () => Response.json({ data: [{ b64_json: 'cG5n' }] }),
    () => Response.json({ data: [{ b64_json: png.subarray(0, 35).toString('base64') }] }),
    ...['file:///local.png', '/tmp/out.png', 'https://user@remote.invalid/a', 'https://127.0.0.1/x'].map(url => () => Response.json({ data: [{ url }] })),
  ];
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => { calls.push(url); return cases[calls.length - 1](); });
  for (const _ of cases) await assert.rejects(generateCompatibleImage(edit));
  assert.deepEqual(calls, cases.map(() => baseUrl + '/images/edits'));
});

test('URL outputs are downloaded without provider credentials and validated alongside base64', async t => {
  const url = 'https://cdn.invalid/generated';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (target: string, init: RequestInit) => {
    calls.push(target);
    if (target.endsWith('/edits')) return Response.json({ data: [...result.data, { url }] });
    assert.equal(new Headers(init.headers).has('authorization'), false);
    assert.equal(init.redirect, 'error');
    return new Response(new Uint8Array(jpeg));
  });
  const outputs = await generateCompatibleImage({ ...request, referenceImages: [png], apiKey: 'fixture' });
  assert.deepEqual(outputs, [{ buffer: png, mimeType: 'image/png' }, { buffer: jpeg, mimeType: 'image/jpeg' }]);
  assert.deepEqual(calls, [baseUrl + '/images/edits', url]);
});

test('canvas and project preflight distinguish unknown, zero, planned and excessive counts on the pinned channel', async t => {
  const { store, service, calls } = await setup(t, [{ ...alias, id: model, capabilities: { maxInputImages: 1 } }]);
  const { project, canvas } = await store.createProject({ name: 'Preflight' });
  const ids = [project.id, canvas.id] as const;
  const { node } = await store.addNode(...ids, { type: 'image', data: { model, providerId, mode: 'image-to-image' } });
  const { node: source } = await store.addNode(...ids, { type: 'image', data: { model, providerId, prompt } });
  const routing = await loadGraphModels(service, [{ ...node.data, type: 'image' }]);
  assert.ok(routing);
  const models = await service.listModels({ providerId, modality: 'image' });
  const providers = await service.listProviders();
  const check = (graph: typeof canvas | undefined, ready: boolean) => {
    assert.equal(!routing.report([node], graph).blockedNodes?.length, ready);
    assert.equal(evaluateCanvasNodeAvailability({
      canvas: graph, plannedNodeIds: new Set([source.id]), node, models, providers, accountStatus: null,
      modelsLoaded: true, modelWarnings: [], isZh: false, forExecution: true,
    }).ready, ready);
  };
  check(undefined, true);
  const graph = { ...canvas, nodes: [source, node] };
  check(graph, true);
  assert.equal(validateCanvasNodeInputs(graph, node)?.code, 'image_i2i_missing_source');
  graph.edges.push({ id: 'ref', source: source.id, target: node.id });
  check(graph, true);
  assert.equal(validateCanvasNodeInputs(graph, node, { plannedUpstreamNodeIds: new Set([source.id]) }), null);
  const locked = { ...graph, consistencyLock: { locked: true, characterIds: ['actor'] } };
  const actor = { id: 'actor', kind: 'character' as const, name: 'Actor', description: '', visualPrompt: '' };
  const ready = (ref: { refNodeId?: string; refAssetPath?: string }) => evaluateCanvasNodeAvailability({
    canvas: locked, plannedNodeIds: new Set([source.id]), node, models, providers, accountStatus: null,
    modelsLoaded: true, modelWarnings: [], isZh: false, forExecution: true, entities: [{ ...actor, ...ref }],
  }).ready;
  assert.equal(ready({ refNodeId: source.id }), true);
  assert.equal(ready({ refAssetPath: '   ' }), true);
  assert.equal(ready({ refAssetPath: 'assets/actor.png' }), false);
  node.data.mode = 'text-to-image';
  node.data.inputAssets = [await store.saveAssetBuffer(project.id, { filename: 'photo.png', buffer: png, kind: 'image' })];
  check(graph, false);
  assert.deepEqual(calls, []);
});

test('an unconnected edit can be added via MCP but cannot run without a source', async t => {
  const { store, service, executor, calls } = await setup(t);
  const { project, canvas } = await store.createProject({ name: 'Unconnected edit' });
  const result = await OPENTV_MCP_TOOL_MAP.get('opentv_add_node')!.handler({
    projectId: project.id, canvasId: canvas.id, id: 'edit', type: 'image', model, providerId, mode: 'image-to-image',
  }, { projectStore: store, executor, providers: service });
  assert.equal(result.blockedNodes, undefined);
  await assert.rejects(executor.runNode(project.id, canvas.id, 'edit'), { code: 'image_i2i_missing_source' });
  assert.deepEqual(calls, []);
});

test('blank base64 fields fall back to a trimmed URL without another edit request', async t => {
  const url = 'https://cdn.invalid/result.png';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (target: string, init: RequestInit) => {
    calls.push(target);
    if (target.endsWith('/edits')) return Response.json({ data: ['', '  '].map(b64_json => ({ b64_json, url: ' ' + url + ' ' })) });
    assert.equal(new Headers(init.headers).has('authorization'), false);
    return new Response(new Uint8Array(png));
  });
  const outputs = await generateCompatibleImage({ ...request, apiKey: 'fixture', referenceImages: [jpeg] });
  assert.deepEqual(outputs, [png, png].map(buffer => ({ buffer, mimeType: 'image/png' })));
  assert.deepEqual(calls, [baseUrl + '/images/edits', url, url]);
});

test('MCP readiness, canvas and execution use project framing for omitted image ratios', async t => {
  const { store, service, executor, calls } = await setup(t, [{ ...alias, id: model, capabilities: {
    imageProfiles: [{ aspectRatio: '16:9', resolution: '2K' }, { aspectRatio: '9:16', resolution: '1K' }],
  } }]);
  const { project, canvas } = await store.createProject({ name: 'Landscape', aspectRatio: '16:9' });
  const deps = { projectStore: store, executor, providers: service };
  const input = { type: 'image', model, providerId, prompt, resolution: '1K' };
  const ids = { projectId: project.id, canvasId: canvas.id };
  type Report = { blockedNodes?: { reason: string }[] };
  const { node, blockedNodes } = await OPENTV_MCP_TOOL_MAP.get('opentv_add_node')!.handler({ ...ids, ...input }, deps) as Report & { node: CanvasNode };
  assert.equal(node.data.aspectRatio, undefined);
  const models = await service.listModels({ providerId, modality: 'image' });
  const providers = await service.listProviders();
  const ready = (projectAspectRatio?: typeof project.aspectRatio) => evaluateCanvasNodeAvailability({
    node, canvas, models, providers, accountStatus: null, modelsLoaded: true, modelWarnings: [], isZh: false,
    forExecution: true, projectAspectRatio,
  }).ready;
  assert.equal(ready(), true);
  assert.equal(ready('auto'), true);
  assert.equal(ready(project.aspectRatio), false);
  assert.match(blockedNodes?.[0].reason ?? '', /16:9 1K/);
  const graph = await OPENTV_MCP_TOOL_MAP.get('opentv_batch_build_workflow')!.handler({ ...ids, nodes: [input] }, deps) as Report;
  assert.match(graph.blockedNodes?.[0].reason ?? '', /16:9 1K/);
  await assert.rejects(executor.runNode(project.id, canvas.id, node.id), /16:9 1K/);
  assert.deepEqual(calls, []);
});

test('Auto records no unsent resolution on any GPT Image take and keeps the editable node tier', async t => {
  const { store, executor, calls } = await setup(t);
  const { project, canvas } = await store.createProject({ name: 'Auto batch' });
  const ids = [project.id, canvas.id] as const;
  for (const aspectRatio of ['auto', '16:9'] as const) {
    const { node } = await store.addNode(...ids, { type: 'image', data: {
      model, providerId, prompt, aspectRatio, resolution: '1K', batchCount: 2,
    } });
    await executor.runNode(...ids, node.id);
    const saved = (await store.getCanvas(...ids)).nodes.find(item => item.id === node.id)!.data;
    assert.equal(saved.resolution, '1K');
    assert.equal(saved.takeHistory?.length, 2);
    assert.equal(calls.length, 2);
    for (const call of calls.splice(0)) {
      assert.equal((await call.json()).size, aspectRatio === 'auto' ? undefined : '1280x720');
    }
    for (const take of saved.takeHistory!) {
      assert.equal(take.aspectRatio, aspectRatio);
      assert.equal(take.resolution, aspectRatio === 'auto' ? undefined : '1K');
    }
  }
});

function maskPng(width = 1) {
  const mask = new PNG({ width, height: 1 });
  mask.data.fill(0);
  return PNG.sync.write(mask);
}

async function maskFixture(t: TestContext, json = false) {
  const ctx = await setup(t, json ? [jsonModel] : [{ ...alias, id: model, capabilities: { maxInputImages: 2 } }]);
  const { store, service } = ctx;
  const { project, canvas } = await store.createProject({ name: 'Masked edit' });
  const ids = [project.id, canvas.id] as const;
  const [source, reference, mask] = await Promise.all([png, jpeg, maskPng()].map((buffer, i) =>
    store.saveAssetBuffer(project.id, { buffer, filename: i === 1 ? 'b.jpg' : 'a.png', kind: 'image' })));
  const selected = json ? alias.id : model;
  const entry = (await service.listModels({ providerId, modality: 'image' })).find(m => m.id === selected)!;
  const provider = (await service.listProviders()).find(p => p.id === providerId)!;
  const { route } = maskDestination(provider, entry)!;
  const imageMask = { relativePath: mask.relativePath, source: source.relativePath, imageCount: 2, route };
  const { node } = await store.addNode(...ids, { type: 'image', data: { model: selected, providerId, prompt,
    mode: 'image-to-image', inputAssets: [source, reference], imageMask } });
  const resolvedMask = { path: await store.resolveAssetAbsolutePath(project.id, mask.relativePath), route };
  return { ...ctx, entry, provider, resolvedMask, ids, node, imageMask, source, reference };
}

test('locked suffix falls back during input capture and run review', async t => {
  const { store, ids, source, node, service, entry } = await maskFixture(t);
  const canvas = await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['actor'] } });
  for (const suffix of ['\u3000', '\u00a0', ' ', '\t', ' \t\u3000']) {
    const project = await store.updateProject(ids[0], { entities: [{ id: 'actor', kind: 'character', name: 'Actor',
      description: '', visualPrompt: '', refAssetPath: source.relativePath + suffix }] });
    await reviewRun(store, ...ids, { all: true }, canvas.revision!, [entry], () => true, service);
    const snapshot = await captureRunInputs(store, project, canvas, node, undefined);
    assert.equal(snapshot.files.length, 3);
  }
});

for (const distinct of [false, true]) test('locked suffix keeps the saved mask bound after reload, distinct=' + distinct, async t => {
  const { store, ids, source, node, imageMask, executor, calls } = await maskFixture(t);
  const entities = [{ id: 'actor', kind: 'character' as const, name: 'Actor', description: '', visualPrompt: '',
    refAssetPath: source.relativePath + '\u3000' }];
  await store.updateProject(ids[0], { entities });
  const canvas = await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['actor'] } });
  const draft = { ...node, data: { ...node.data, inputAssets: [source] } };
  if (distinct) await writeFile(await store.resolveAssetAbsolutePath(ids[0], entities[0].refAssetPath), makeValidPng(90));
  const lockedImageAssets = await store.listAssets(ids[0]);
  const images = collectConsumedNodeMediaRefs(canvas, draft, { entities, editImagesOnly: true, lockedImageAssets });
  await store.updateNode(...ids, node.id, { data: { inputAssets: [source], imageMask: { ...imageMask, imageCount: images.length } } });
  const saved = (await store.getCanvas(...ids)).nodes[0];
  await executor.runNode(...ids, saved.id);
  assert.equal(saved.data.imageMask?.imageCount, distinct ? 2 : 1);
  const form = await calls[0].formData();
  assert.ok(form.has('mask'));
  const files = [...form.values()].filter(f => typeof f !== 'string');
  assert.deepEqual(await Promise.all(files.map(async file => Buffer.from(await file.arrayBuffer()))),
    distinct ? [png, makeValidPng(90), maskPng()] : [png, maskPng()]);
});

test('masked canvas edit binds first image and preserves prompt and references at the model limit', async t => {
  const { executor, calls, ids, node, endpoint, entry } = await maskFixture(t);
  assert.equal(entry.capabilities?.maxInputImages, 2);
  await executor.runNode(...ids, node.id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, endpoint + '/images/edits');
  assert.equal(calls[0].redirect, 'error');
  const form = await calls[0].formData();
  assert.equal(form.get('prompt'), prompt);
  assert.equal(form.get('size'), '1280x720');
  assert.deepEqual([...form.keys()], ['model', 'prompt', 'size', 'image[]', 'image[]', 'mask']);
  const files = [...form.getAll('image[]'), form.get('mask')] as File[];
  assert.deepEqual(await Promise.all(files.map(async file => Buffer.from(await file.arrayBuffer()))), [png, jpeg, maskPng()]);
  assert.equal(files[2].type, 'image/png');
  assert.equal(files[2].name, 'mask.png');
});

test('JSON protocol uses a separate inline mask without an upload or extra reference', async t => {
  const { executor, calls, ids, node } = await maskFixture(t, true);
  await executor.runNode(...ids, node.id);
  assert.equal(calls.length, 1);
  assert.deepEqual(await calls[0].json(), { model: alias.id, prompt,
    images: [{ image_url: 'data:image/png;base64,' + png.toString('base64') },
      { image_url: 'data:image/jpeg;base64,' + jpeg.toString('base64') }],
    mask: { image_url: 'data:image/png;base64,' + maskPng().toString('base64') } });
});

test('missing, opaque, malformed, oversized, non-PNG and wrong-size masks stop before billing', async t => {
  const { service, resolvedMask, events, beforeDispatch } = await maskFixture(t);
  const edit = { ...request, resolvedMask, referenceImages: [png], mode: 'image-to-image', beforeDispatch };
  await assert.rejects(service.generateImage({ ...edit, referenceImages: [] }));
  for (const bytes of [png, jpeg, maskPng(2), maskPng().subarray(0, 40), Buffer.alloc(4 * 1024 * 1024)]) {
    await writeFile(resolvedMask.path, bytes);
    await assert.rejects(service.generateImage(edit));
  }
  await rm(resolvedMask.path);
  await assert.rejects(service.generateImage(edit));
  assert.deepEqual(events, []);
});

test('stale source, count, destination and disabled edit capability never send the mask or fall back', async t => {
  const { executor, ids, node, imageMask, reference, source, calls, service, provider, entry, resolvedMask, beforeDispatch, events } = await maskFixture(t);
  assert.equal(maskDestination(provider, { ...entry, capabilities: { supportsImageEdits: false } }), undefined);
  for (const overrides of [{ inputAssets: [reference, source] }, { inputAssets: [source] }, { mode: 'text-to-image' },
    { imageMask: { ...imageMask, relativePath: '../mask.png' } }, { imageMask: { ...imageMask, route: 'stale' } }]) {
    await assert.rejects(executor.runNode(...ids, node.id, { overrides }));
  }
  await service.upsertProvider({ id: providerId, name: 'Other' });
  await assert.rejects(service.generateImage({ ...request, beforeDispatch, referenceImages: [png], resolvedMask }), /destination/);
  await assert.rejects(executor.runWorkflow(...ids, { all: true }), /destination/);
  assert.deepEqual(calls, []);
  assert.deepEqual(events, []);
});

test('each masked edit checks dispatch once and stops on redirects, 404, 5xx or timeout', async t => {
  const { service, events, beforeDispatch, endpoint, resolvedMask } = await maskFixture(t);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: model }] });
    assert.equal(url, endpoint + '/images/edits');
    assert.equal(init.redirect, 'error');
    assert.ok(init.body instanceof FormData && init.body.has('mask'));
    events.push('post');
    if (events.length === 8) throw new DOMException('timeout', 'TimeoutError');
    return new Response('sensitive material', { status: [307, 404, 503][events.length / 2 - 1] });
  });
  for (let i = 1; i <= 4; i++) {
    await assert.rejects(service.generateImage({ ...request, beforeDispatch, referenceImages: [png], resolvedMask }),
      error => {
        assert.doesNotMatch(String(error), /sensitive material/);
        return true;
      });
    assert.deepEqual(events, Array(i).fill(['dispatch', 'post']).flat());
  }
});

test('lightweight archives preserve the PNG without exporting the private channel binding', async t => {
  const { store, ids, imageMask } = await maskFixture(t);
  const { exportProjectZip } = await import('../server/projects/archive.ts');
  const { default: JSZip } = await import('jszip');
  const { buffer } = await exportProjectZip(store, ids[0], { mode: 'lightweight' });
  const zip = await JSZip.loadAsync(buffer);
  const file = Object.values(zip.files).find(entry => entry.name.endsWith(imageMask.relativePath));
  assert.deepEqual(await file?.async('nodebuffer'), maskPng());
  const canvas = await zip.file(/\.canvas\.json$/)[0].async('string');
  assert.equal(JSON.parse(canvas).nodes[0].data.imageMask.route, '');
  assert.doesNotMatch(canvas, /relay\.invalid/);
});

test('mask preview follows canvas input order, deduplicates and keeps locked images last', async t => {
  const { node, store, ids, source, reference, imageMask } = await maskFixture(t);
  const canvas = await store.getCanvas(...ids);
  const upstream = [source, reference].map((asset, i) => ({
    ...node, id: 'up' + i, position: { x: 0, y: 200 - i * 100 }, data: { ...node.data, outputAssets: [asset] },
  }));
  const graph = { ...canvas, nodes: [...upstream, node], edges: upstream.map(n => ({ id: n.id, source: n.id, target: node.id })).reverse(),
    consistencyLock: { locked: true, characterIds: ['actor'] } };
  const entities = [{ id: 'actor', kind: 'character' as const, name: 'Star', description: '', visualPrompt: '', refAssetPath: 'assets/star.png' }];
  const images = collectConsumedNodeMediaRefs(graph, node, { editImagesOnly: true, entities });
  assert.deepEqual(images.map(i => i.relativePath), [source.relativePath, reference.relativePath, entities[0].refAssetPath]);
  assert.equal(collectConsumedNodeMediaRefs(graph, node, { entities }).at(-1)?.relativePath, imageMask.relativePath);
});

test('environment-only image channels retain their mask binding across discovery and execution', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'env-mask-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = t.mock.property(process, 'env');
  env.env = { HOME: root, USERPROFILE: root, PATH: env.env.PATH, NODE_TEST_CONTEXT: env.env.NODE_TEST_CONTEXT,
    TEMP: root, TMP: root, TMPDIR: root,
    OPENTV_HOME: root, OPENAI_API_KEY: 'fixture', OPENROUTER_API_KEY: 'fixture',
    OPENAI_COMPATIBLE_BASE_URL: baseUrl, OPENAI_COMPATIBLE_API_KEY: 'fixture' };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const service = new ProviderService(path.join(root, 'config.json'));
  const selected = 'openai-compatible';
  const posts: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: model }] });
    posts.push(new Request(url, init));
    return Response.json(result);
  });
  const [entry] = await service.listModels({ providerId: selected, modality: 'image' });
  const providers = await service.listProviders();
  const route = maskDestination(providers.find(p => p.id === selected), entry)!.route;
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'From environment' });
  const [source, mask] = await Promise.all([png, maskPng()].map(buffer =>
    store.saveAssetBuffer(project.id, { buffer, kind: 'image', filename: 'image.png' })));
  const { node } = await store.addNode(project.id, canvas.id, { type: 'image', data: {
    model, prompt, providerId: selected, mode: 'image-to-image', inputAssets: [source],
    imageMask: { relativePath: mask.relativePath, source: source.relativePath, imageCount: 1, route },
  } });
  t.mock.timers.tick(1000);
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  await executor.runWorkflow(project.id, canvas.id, { all: true });
  assert.deepEqual(posts.map(p => p.url), [baseUrl + '/images/edits']);
  assert.ok((await posts[0].formData()).has('mask'));
  const refreshed = await service.listProviders();
  for (const id of [node.data.providerId, 'openai', 'openrouter']) {
    assert.equal(refreshed.find(p => p.id === id)?.updatedAt, providers.find(p => p.id === id)?.updatedAt);
  }
});

test('mask binding distinguishes same-host prefixes even at an identical revision', async t => {
  const { entry, provider, resolvedMask } = await maskFixture(t);
  const { checkMaskDestination } = await import('../server/providers/image-references.ts');
  checkMaskDestination({ ...provider, baseUrl: provider.baseUrl + '///' }, entry, resolvedMask);
  assert.throws(() => checkMaskDestination({ ...provider, baseUrl: baseUrl + '/different' }, entry, resolvedMask), /destination/);
});

test('a locked character alone does not enable a mask picker or replace the direct source', async t => {
  const { node, store, ids, source } = await maskFixture(t);
  const canvas = { ...await store.getCanvas(...ids), consistencyLock: { locked: true, characterIds: ['actor'] } };
  const entities = [{ id: 'actor', kind: 'character' as const, name: 'Star', description: '', visualPrompt: '', refAssetPath: source.relativePath }];
  const edit = { ...node, data: { ...node.data, inputAssets: [], imageMask: undefined } };
  assert.equal(collectConsumedNodeMediaRefs(canvas, edit, { entities }).length, 1);
  assert.deepEqual(collectConsumedNodeMediaRefs(canvas, edit, { entities, editImagesOnly: true }), []);
});

for (const concurrency of [1, 3]) test('planned locked images block the entire masked run at concurrency ' + concurrency, async t => {
  const { node, store, ids, source, reference, executor, calls } = await maskFixture(t);
  const { node: actor } = await store.addNode(...ids, { type: 'image', data: {
    model, providerId, prompt, outputAssets: [reference],
  } });
  await store.updateProject(ids[0], { entities: [{ id: 'actor', kind: 'character', name: 'Star', description: '',
    visualPrompt: '', refNodeId: actor.id }] });
  await store.updateNode(...ids, node.id, { data: { inputAssets: [source] } });
  const canvas = await store.getCanvas(...ids);
  await store.updateCanvas(...ids, { nodes: canvas.nodes.reverse(), consistencyLock: { locked: true, characterIds: ['actor'] } });
  await assert.rejects(executor.runWorkflow(...ids, { all: true, concurrency }), /mask/i);
  assert.equal(calls.length, 0);
  await executor.runWorkflow(...ids, { nodeIds: [node.id] });
  assert.equal(calls.length, 1);
});

test('archive remaps the mask source to the packaged cross-project image', async t => {
  const { store, ids, node, imageMask, reference } = await maskFixture(t);
  const { project } = await store.createProject({ name: 'Source' });
  const asset = await store.saveAssetBuffer(project.id, { buffer: png, kind: 'image', filename: 'source.png' });
  const sourceProjectId = project.id;
  await store.updateNode(...ids, node.id, { data: { inputAssets: [{ ...asset, sourceProjectId }, reference],
    imageMask: { ...imageMask, sourceProjectId, source: asset.relativePath } } });
  const { exportProjectZip } = await import('../server/projects/archive.ts');
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync((await exportProjectZip(store, ids[0])).buffer);
  const { data } = JSON.parse(await zip.file(/\.canvas\.json$/)[0].async('string')).nodes[0];
  assert.equal(data.imageMask.sourceProjectId, undefined);
  assert.equal(data.imageMask.source, data.inputAssets[0].relativePath);
});

test('import discards a mask route injected into a project archive', async t => {
  const { store, ids, imageMask } = await maskFixture(t);
  const { exportProjectZip, importProjectZip } = await import('../server/projects/archive.ts');
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync((await exportProjectZip(store, ids[0])).buffer);
  const file = zip.file(/\.canvas\.json$/)[0];
  const canvas = JSON.parse(await file.async('string'));
  canvas.nodes[0].data.imageMask = imageMask;
  zip.file(file.name, JSON.stringify(canvas));
  const imported = await importProjectZip(store, await zip.generateAsync({ type: 'nodebuffer' }));
  assert.equal(imported.canvas.nodes[0].data.imageMask?.route, '');
});

test('canvas ZIP import keeps the PNG but discards injected mask bindings before persistence', async t => {
  const { store, ids, imageMask } = await maskFixture(t);
  const { exportProjectZip, importCanvasFromZip } = await import('../server/projects/archive.ts');
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync((await exportProjectZip(store, ids[0])).buffer);
  const file = zip.file(/\.canvas\.json$/)[0];
  const canvas = JSON.parse(await file.async('string'));
  canvas.nodes[0].data.imageMask = { ...imageMask, sourceProjectId: ids[0] };
  zip.file(file.name, JSON.stringify(canvas));
  const { project } = await store.createProject({ name: 'Bundle target' });
  const imported = await importCanvasFromZip(store, project.id, await zip.generateAsync({ type: 'nodebuffer' }));
  const saved = await store.getCanvas(project.id, imported.id);
  assert.deepEqual(saved.nodes[0].data.imageMask, { ...imageMask, route: '' });
  assert.deepEqual(await readFile(await store.resolveAssetAbsolutePath(project.id, imageMask.relativePath)), maskPng());
});

test('saving a custom template omits the project mask without mutating its source node', async t => {
  const { root, node, imageMask } = await maskFixture(t);
  const { TemplateStore } = await import('../server/projects/templates.ts');
  const templates = new TemplateStore(path.join(root, 'templates.json'), { env: 'off' });
  const saved = await templates.saveTemplate({ name: 'Reusable edit', nodes: [node], edges: [] });
  const [stored] = JSON.parse(await readFile(templates.templatesPath, 'utf8'));
  assert.equal('imageMask' in stored.nodes[0].data, false);
  assert.equal('imageMask' in saved.nodes[0].data, false);
  assert.equal(saved.nodes[0].data.prompt, prompt);
  assert.deepEqual(node.data.imageMask, imageMask);
});

test('cloning a legacy custom template into another project drops its mask', async t => {
  const { root, store, node } = await maskFixture(t);
  const { TemplateStore } = await import('../server/projects/templates.ts');
  const templates = new TemplateStore(path.join(root, 'templates.json'), { env: 'off' });
  const legacy = await templates.saveTemplate({ name: 'Legacy edit', nodes: [node], edges: [] });
  await writeFile(templates.templatesPath, JSON.stringify([{ ...legacy, nodes: [node] }]));
  const { project } = await store.createProject({ name: 'Template target' });
  const { canvas } = await templates.instantiateCanvas(store, project.id, legacy.id);
  const saved = await store.getCanvas(project.id, canvas.id);
  assert.equal(saved.nodes[0].data.imageMask, undefined);
  assert.equal(saved.nodes[0].data.prompt, prompt);
  assert.notEqual(saved.nodes[0].id, node.id);
});

test('a planned direct source stops a masked workflow even with stopOnError disabled', async t => {
  const { node, store, ids, source, reference, executor, calls } = await maskFixture(t);
  const { node: upstream } = await store.addNode(...ids, { type: 'image', data: {
    model, providerId, prompt, outputAssets: [source],
  } });
  await store.updateNode(...ids, node.id, { data: { inputAssets: [reference] } });
  await store.connectNodes(...ids, { source: upstream.id, target: node.id, targetHandle: 'ref_image' });
  await assert.rejects(executor.runWorkflow(...ids, { all: true, stopOnError: false }), /mask/i);
  assert.equal(calls.length, 0);
});

test('the desktop ESM split bundle can decode and attach a valid PNG mask', async t => {
  const { build } = await import('esbuild');
  const { pathToFileURL } = await import('node:url');
  const { root, resolvedMask } = await maskFixture(t);
  await build({
    entryPoints: ['server/providers/compatible-image.ts'], outdir: root, outExtension: { '.js': '.mjs' },
    platform: 'node', target: 'node22', bundle: true, format: 'esm', splitting: true,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  });
  const bundled = await import(pathToFileURL(path.join(root, 'compatible-image.mjs')).href);
  const inputs = await bundled.editInputs([png], false, undefined, resolvedMask.path);
  assert.deepEqual(inputs.mask, maskPng());
});
