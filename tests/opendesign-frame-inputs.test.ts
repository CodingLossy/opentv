import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { normalize } from 'node:path';
import { test } from 'node:test';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { singleProjectInputs } from '../server/projects/source-access.ts';
import { formatMediaInputDiagnostics, formatWorkflowValidationIssue } from '../shared/node-validation.ts';
import { makeValidPng, VALID_PNG_BUFFER } from './fixtures/media.ts';
import { createTv104Fixture, PLUS_MEDIA_MODELS } from './helpers/opendesign-workspace-fixture.ts';

for (const [source, batchCount, atlas] of [
  ['in', 4, 'implicit'], ['in', 4, 'keyless'], ['in', 2, 'keyless'], ['in', 4, 'configured'],
  ['omitted', 3], ['omitted', 2], ['saved', 1], ['in', 4], ['in', 2], ['first_frame', 4], ['first_frame', 1], ['locked', 4], ['locked', 1], ['wired', 1],
] as const) {
  const legacy = source === 'in';
  const omitted = source === 'omitted';
  const pair = legacy || source === 'first_frame';
  const modelId = atlas === 'configured' ? 'kwaivgi/kling-v3.0-pro/image-to-video' : 'frame-pair';
  const input = atlas === 'implicit' ? 'default HappyWan' : omitted ? 'omitted mode' : legacy ? `bare ${modelId} model with legacy in` : source;
  const route = atlas ? `${atlas} AtlasCloud` : 'OpenDesign';
  test(`${route} checks ${input} batch of ${batchCount} before generation`, async t => {
    const { studio, state } = await createTv104Fixture(t);
    const { store, providers, executor } = studio;
    state.plusModels = PLUS_MEDIA_MODELS.map(model => model.model === 'magi-2'
      ? { ...model, model: modelId, display_name: 'Frame Pair' } : model);
    if (atlas === 'implicit') state.plusModels = PLUS_MEDIA_MODELS.map(model => model.model === 'happywan'
      ? { ...model, capabilities: { ...model.capabilities, max_input_images: 4 } } : model);
    await providers.setActiveOpenDesignWorkspace('ws_plus');
    if (atlas === 'configured') await providers.upsertProvider({ id: 'atlascloud', apiKey: 'fixture-key', enabled: true });
    const { project, canvas } = await store.createProject({ name: 'Frame inputs' });
    const providerId = 'opendesign-account';
    await store.addNode(project.id, canvas.id, {
      id: 'video', type: 'video',
      data: { label: 'Video', status: 'idle',
        model: atlas === 'implicit' ? undefined : legacy ? modelId : 'opendesign:frame-pair',
        providerId: atlas ? 'atlascloud' : legacy ? undefined : providerId,
        mode: omitted ? undefined : pair ? 'first-last-frame' : 'image-to-video', prompt: 'waves' },
    });
    if (!pair && !omitted) {
      const saved = source === 'saved' ? await store.saveAssetBuffer(project.id, {
        filename: 'hero.png', kind: 'image', buffer: VALID_PNG_BUFFER,
      }) : undefined;
      await store.updateProject(project.id, { entities: [{ id: 'hero', name: 'Hero', kind: 'character',
        description: '', visualPrompt: '', refNodeId: source, refAssetPath: saved?.relativePath }] });
      await store.updateCanvas(project.id, canvas.id, { consistencyLock: { locked: true, characterIds: ['hero'] } });
    }
    for (const id of legacy || omitted ? [source] : [pair ? 'last_frame' : 'first_frame', source]) {
      await store.addNode(project.id, canvas.id, {
        id, type: 'image',
        data: { label: id, status: 'idle', providerId, model: 'opendesign:nano-banana-3',
          mode: 'text-to-image', prompt: id, batchCount: id === source ? batchCount : 1 },
      });
      if (id === 'locked') continue;
      const targetHandle = omitted ? 'in' : id === 'wired' || id === 'saved' ? 'ref_image' : id;
      await store.connectNodes(project.id, canvas.id, { source: id, target: 'video', targetHandle });
    }
    const deps = createDefaultMcpDeps({ projectsRoot: store.projectsRoot, configPath: providers.configPath });
    const result = await callOpenTvMcpTool('opentv_validate_canvas', { projectId: project.id, canvasId: canvas.id },
      { ...deps, providers, executor, skipToolCallTracking: true });
    const report = result.structuredContent as { valid: boolean; issues: Array<{ nodeId: string; code: string }> };
    const image = t.mock.method(providers, 'generateImage', async () => ({
      providerId, modelId: 'opendesign:nano-banana-3', outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }],
    }));
    const video = t.mock.method(providers, 'generateVideo');
    const run = executor.runWorkflow(project.id, canvas.id, { all: true });
    if (source === 'saved' || (batchCount > 2 && atlas !== 'configured')) {
      await assert.rejects(run, { code: 'video_frame_reference_conflict' });
      assert.equal(image.mock.callCount(), 0);
      assert.equal(video.mock.callCount(), 0);
      assert.equal(report.valid, false);
      assert.equal(report.issues[0].nodeId, 'video');
      assert.equal(report.issues[0].code, 'video_frame_reference_conflict');
      return;
    }
    await run;
    assert.equal(report.valid, true, JSON.stringify(report.issues));
    assert.equal(image.mock.callCount(), legacy ? batchCount : 2);
    const { nodes } = await store.getCanvas(project.id, canvas.id);
    const frame = (id: string, index = 0) => normalize(nodes.find(n => n.id === id)!.data.outputAssets![index].relativePath);
    assert.equal(video.mock.callCount(), 1);
    const [request] = video.mock.calls[0].arguments;
    assert.ok(String(request.image).endsWith(frame(legacy || omitted ? source : 'first_frame')));
    if (legacy) assert.ok(String(request.lastImage).endsWith(frame(source, 1)));
    else if (pair) assert.ok(String(request.lastImage).endsWith(frame('last_frame')));
    else if (omitted) {
      assert.equal(request.lastImage, undefined);
      assert.equal(request.referenceImages?.length, 2);
      for (const index of [0, 1]) assert.ok(String(request.referenceImages?.[index]).endsWith(frame(source, index)));
    } else {
      assert.equal(request.lastImage, undefined);
      assert.equal(request.referenceImages?.filter(path => String(path).endsWith(frame(source))).length, 1);
    }
    assert.equal(state.videoSubmissions.length, atlas === 'configured' ? 0 : 1);
    assert.equal(state.atlasSubmissions, atlas === 'configured' ? 1 : 0);
  });
}

type SavedWiring = 'explicit' | 'local' | 'legacy' | 'ref_image';
type MediaReason = 'corrupt' | 'missing' | 'empty' | 'unreadable' | 'cross_project';

interface CatalogPreflightCase {
  locked?: boolean;
  name: string;
  model: 'catalog' | 'automatic';
  savedFrame: 'first_frame' | 'last_frame';
  wiring: SavedWiring;
  reason: MediaReason;
  seeded?: boolean;
  shared?: boolean;
  batchCount?: number;
}

const catalogPreflightCases: CatalogPreflightCase[] = [
  { name: 'missing first frame skips locked batch', model: 'catalog', savedFrame: 'first_frame', wiring: 'explicit', reason: 'missing', locked: true },
  { name: 'rejected last frame skips locked batch', model: 'automatic', savedFrame: 'last_frame', wiring: 'legacy', reason: 'cross_project', locked: true },
  { name: 'catalog corrupt first_frame skips 4-image last_frame batch', model: 'catalog', savedFrame: 'first_frame', wiring: 'explicit', reason: 'corrupt' },
  { name: 'catalog missing first_frame skips 4-image last_frame batch', model: 'catalog', savedFrame: 'first_frame', wiring: 'explicit', reason: 'missing' },
  { name: 'catalog empty last_frame skips 4-image first_frame batch', model: 'catalog', savedFrame: 'last_frame', wiring: 'explicit', reason: 'empty' },
  { name: 'catalog unreadable last_frame skips 4-image first_frame batch', model: 'catalog', savedFrame: 'last_frame', wiring: 'explicit', reason: 'unreadable' },
  { name: 'catalog rejected first_frame skips 4-image last_frame batch', model: 'catalog', savedFrame: 'first_frame', wiring: 'explicit', reason: 'cross_project' },
  { name: 'catalog missing local first_frame skips seeded 4-image batch', model: 'catalog', savedFrame: 'first_frame', wiring: 'local', reason: 'missing', seeded: true },
  { name: 'catalog corrupt local last_frame skips seeded 4-image batch', model: 'catalog', savedFrame: 'last_frame', wiring: 'local', reason: 'corrupt', seeded: true },
  { name: 'catalog missing legacy in frame skips seeded 4-image batch', model: 'catalog', savedFrame: 'first_frame', wiring: 'legacy', reason: 'missing', seeded: true },
  { name: 'catalog corrupt ref_image skips 4-image first_frame batch', model: 'catalog', savedFrame: 'last_frame', wiring: 'ref_image', reason: 'corrupt' },
  { name: 'automatic HappyWan missing local first_frame skips seeded 4-image batch', model: 'automatic', savedFrame: 'first_frame', wiring: 'local', reason: 'missing', seeded: true },
  { name: 'automatic HappyWan rejected legacy last_frame skips seeded 4-image batch', model: 'automatic', savedFrame: 'last_frame', wiring: 'legacy', reason: 'cross_project', seeded: true },
  { name: 'automatic HappyWan corrupt ref_image skips single-image first_frame', model: 'automatic', savedFrame: 'last_frame', wiring: 'ref_image', reason: 'corrupt', batchCount: 1 },
  { name: 'catalog corrupt first_frame keeps ordered shared batch and upstream seed', model: 'catalog', savedFrame: 'first_frame', wiring: 'explicit', reason: 'corrupt', seeded: true, shared: true },
  { name: 'automatic HappyWan missing local first_frame keeps ordered shared batch', model: 'automatic', savedFrame: 'first_frame', wiring: 'local', reason: 'missing', shared: true },
  { name: 'catalog corrupt first_frame allows single-frame last_frame recovery', model: 'catalog', savedFrame: 'first_frame', wiring: 'explicit', reason: 'corrupt', batchCount: 1 },
];

for (const item of catalogPreflightCases) {
  test(`OpenDesign frame limit preflight: ${item.name}`, async t => {
    const { studio, state } = await createTv104Fixture(t);
    const { store, providers, executor } = studio;
    state.plusModels = PLUS_MEDIA_MODELS.map(model => model.model === 'magi-2'
      ? { ...model, model: 'frame-pair', display_name: 'Frame Pair', capabilities: { ...model.capabilities, max_input_images: 2 } }
      : model.model === 'happywan'
        ? { ...model, capabilities: { ...model.capabilities, max_input_images: 2 } }
        : model.model === 'nano-banana-3'
          ? { ...model, capabilities: { edits: true, max_input_images: 4 } }
          : model);
    state.plusModels.push({
      ...PLUS_MEDIA_MODELS.find(m => m.model === 'magi-2')!,
      model: 'shared-shot',
      display_name: 'Shared Shot',
      capabilities: { ...PLUS_MEDIA_MODELS.find(m => m.model === 'magi-2')!.capabilities, max_input_images: 4 },
    });
    await providers.setActiveOpenDesignWorkspace('ws_plus');

    const { project, canvas } = await store.createProject({ name: 'Catalog frame preflight' });
    const ids = [project.id, canvas.id] as const;
    const providerId = 'opendesign-account';
    const role = item.wiring === 'ref_image' ? 'reference' : item.savedFrame === 'first_frame' ? 'first_frame' : 'end_frame';
    const saved = await store.saveAssetBuffer(project.id, {
      filename: 'saved.png', kind: 'image', role, buffer: VALID_PNG_BUFFER,
    });
    const absPath = await store.resolveAssetAbsolutePath(project.id, saved.relativePath);
    if (item.reason === 'missing') await rm(absPath);
    else if (item.reason === 'unreadable') { await rm(absPath); await mkdir(absPath); }
    else if (item.reason === 'cross_project') saved.sourceProjectId = (await store.createProject({ name: 'Other' })).project.id;
    else await writeFile(absPath, item.reason === 'empty' ? Buffer.alloc(0) : Buffer.from('corrupt image'));

    const expected = formatMediaInputDiagnostics([{
      name: saved.name, relativePath: saved.relativePath, kind: 'image', reason: item.reason,
    }], 'zh-CN');

    const batchCount = item.batchCount ?? 4;
    if (item.seeded) {
      await store.addNode(...ids, { id: 'seed', type: 'image', data: {
        providerId, model: 'opendesign:nano-banana-3', prompt: 'Seed', batchCount: 1,
      } });
    }
    await store.addNode(...ids, { id: 'batch', type: 'image', data: {
      providerId, model: 'opendesign:nano-banana-3', prompt: 'Batch', batchCount,
      mode: item.seeded ? 'image-to-image' : 'text-to-image',
    } });
    if (item.seeded) {
      await store.connectNodes(...ids, { source: 'seed', target: 'batch' });
    }

    if (item.locked) {
      await store.updateProject(project.id, { entities: [{ id: 'hero', name: 'Hero', kind: 'character',
        description: '', visualPrompt: '', refNodeId: 'batch' }] });
      await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['hero'] } });
    }
    const mode = item.wiring === 'ref_image' ? 'image-to-video' : 'first-last-frame';
    const { node: shot } = await store.addNode(...ids, { id: 'shot', type: 'video', data: {
      providerId,
      model: item.model === 'automatic' ? '' : 'opendesign:frame-pair',
      mode,
      prompt: 'Ocean',
      ...(item.wiring === 'local' ? { inputAssets: [saved] } : {}),
    } });

    if (item.wiring !== 'local') {
      await store.addNode(...ids, { id: 'saved', type: 'image', data: { status: 'completed', outputAssets: [saved] } });
      const savedHandle = item.wiring === 'legacy' ? 'in' : item.wiring === 'ref_image' ? 'ref_image' : item.savedFrame;
      await store.connectNodes(...ids, { source: 'saved', target: 'shot', targetHandle: savedHandle });
    }
    const batchHandle = item.wiring === 'ref_image' ? 'first_frame'
      : item.savedFrame === 'first_frame' ? 'last_frame' : 'first_frame';
    await store.connectNodes(...ids, { source: 'batch', target: 'shot', targetHandle: batchHandle });

    if (item.shared) {
      await store.addNode(...ids, { id: 'other', type: 'video', data: {
        providerId, model: 'opendesign:shared-shot', mode: 'image-to-video', prompt: 'Shared',
      } });
      await store.connectNodes(...ids, { source: 'batch', target: 'other', targetHandle: 'first_frame' });
    }

    const recover = item.wiring !== 'ref_image' && batchCount === 1;
    let seq = 0;
    const image = t.mock.method(providers, 'generateImage', async () => {
      if (recover) await writeFile(absPath, VALID_PNG_BUFFER);
      return { providerId, modelId: 'opendesign:nano-banana-3', outputs: [{ buffer: makeValidPng(++seq), mimeType: 'image/png' }] };
    });
    const video = t.mock.method(providers, 'generateVideo');
    const options = { all: true, canAccessProject: singleProjectInputs(project.id) };
    const totalExecutable = (item.seeded ? 1 : 0) + 1 + 1 + (item.shared ? 1 : 0);
    const failFast = formatWorkflowValidationIssue({ ...expected, nodeId: shot.id, nodeType: shot.type }, shot, totalExecutable);
    await assert.rejects(executor.runWorkflow(...ids, options), { code: expected.code, message: failFast.message });
    assert.equal(image.mock.callCount(), 0);
    assert.equal(video.mock.callCount(), 0);

    const { job, canvas: result } = await executor.runWorkflow(...ids, { ...options, stopOnError: false });
    const data = (id: string) => result.nodes.find(node => node.id === id)!.data;
    const expectedImageCalls = item.shared ? batchCount + (item.seeded ? 1 : 0) : recover ? 1 : 0;
    assert.equal(image.mock.callCount(), expectedImageCalls);
    assert.equal(data('batch').outputAssets?.length ?? 0, item.shared ? batchCount : recover ? 1 : 0);
    if (item.seeded) assert.equal(data('seed').outputAssets?.length ?? 0, item.shared ? 1 : 0);
    assert.equal(video.mock.callCount(), item.shared || recover ? 1 : 0);
    if (recover) {
      assert.equal(job.status, 'completed', job.error);
      assert.equal(state.videoSubmissions[0].model, 'frame-pair');
    } else {
      assert.equal(job.status, 'error');
      assert.equal(data('shot').errorMessage, expected.message);
      if (item.shared) {
        assert.equal(data('other').status, 'completed');
        const [request] = video.mock.calls[0].arguments;
        const paths = await Promise.all(data('batch').outputAssets!.map(asset =>
          store.resolveAssetAbsolutePath(project.id, asset.relativePath)));
        assert.deepEqual(request.referenceImages, paths);
      }
    }
  });
}
