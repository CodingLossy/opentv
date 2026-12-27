import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { withReferenceDependencies, workflowLevels } from '../shared/canvas-inputs.ts';
import { compatibleImageCount } from '../shared/compatible-image-inputs.ts';
import { hasPlannedMaskInput } from '../shared/image-mask.ts';
import { collectConsumedNodeMediaRefs } from '../shared/node-validation.ts';
import type { CanvasDocument, ModelDescriptor, ProviderConfig, StoryEntity } from '../shared/types.ts';
import { validateCanvasWorkflow } from '../server/mcp/canvas-validate.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

test('withReferenceDependencies schedules locked character refNodeId before unwired image and i2v consumers', async (t) => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-lock-dag-'));
  t.after(() => rm(tmpRoot, { recursive: true, force: true }));

  const store = new ProjectStore(tmpRoot);
  const { project, canvas } = await store.createProject({ name: 'DAG Order', kind: 'short-drama', aspectRatio: '16:9' });
  const entities: StoryEntity[] = [
    {
      id: 'ent-hero',
      name: 'LinYe',
      kind: 'character',
      description: 'Detective in dark coat',
      visualPrompt: 'East Asian male detective, dark trench coat',
      refNodeId: 'char-hero',
    },
  ];
  await store.updateProject(project.id, { entities });
  const updated = await store.updateCanvas(project.id, canvas.id, {
    consistencyLock: { locked: true, characterIds: ['ent-hero'] },
    nodes: [
      {
        id: 'char-hero',
        type: 'image',
        position: { x: 0, y: 0 },
        data: { label: 'Hero Ref', nodeType: 'image', status: 'idle', mode: 'text-to-image', prompt: 'Hero turnaround' },
      },
      {
        id: 'shot-img',
        type: 'image',
        position: { x: 400, y: 0 },
        data: { label: 'Shot 1 Image', nodeType: 'image', status: 'idle', mode: 'text-to-image', prompt: 'Rainy street wide shot' },
      },
      {
        id: 'shot-upscale',
        type: 'image',
        position: { x: 400, y: 300 },
        data: { label: 'Shot Upscale', nodeType: 'image', status: 'idle', mode: 'upscale', prompt: '' },
      },
    ],
    edges: [],
  });

  const deps = withReferenceDependencies(updated, entities);
  assert.deepEqual(
    deps.edges.map((e) => `${e.source}->${e.target}`),
    ['char-hero->shot-img'],
  );
  const levels = workflowLevels(deps, deps.nodes);
  assert.ok(levels);
  assert.equal(levels[0].some((n) => n.id === 'char-hero'), true);
  assert.equal(levels[1].some((n) => n.id === 'shot-img'), true);

  const calls: Array<{ prompt: string; consistencyImagePaths?: string[] }> = [];
  const providers = {
    async listAvailableModels() {
      return [];
    },
    async generateImage(req: { prompt: string; consistencyImagePaths?: string[] }) {
      calls.push({ prompt: req.prompt, consistencyImagePaths: req.consistencyImagePaths });
      return { outputs: [{ buffer: TINY_PNG, mimeType: 'image/png' }], model: 'mock-img', providerId: 'mock', costUsd: 0 };
    },
  } as unknown as ProviderGatewayLike;

  const executor = new WorkflowExecutor(store, providers);
  await executor.runWorkflow(project.id, canvas.id, { nodeIds: ['char-hero', 'shot-img'], concurrency: 2 });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].consistencyImagePaths, []);
  assert.equal(calls[1].consistencyImagePaths?.length, 1);
  assert.match(calls[1].consistencyImagePaths?.[0] ?? '', /char-hero-1(?:-[0-9a-f]+)?\.png$/);
});

test('regenerating a locked character refNodeId keeps global stylePrompt but skips self and unrelated character locks', async (t) => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-lock-source-'));
  t.after(() => rm(tmpRoot, { recursive: true, force: true }));

  const store = new ProjectStore(tmpRoot);
  const { project, canvas } = await store.createProject({ name: 'No Bleed', kind: 'short-drama', aspectRatio: '16:9' });
  const refA = await store.saveAssetBuffer(project.id, {
    buffer: TINY_PNG,
    filename: 'charA.png',
    kind: 'image',
    category: 'character',
    mimeType: 'image/png',
    source: 'generated',
  });
  const refB = await store.saveAssetBuffer(project.id, {
    buffer: TINY_PNG,
    filename: 'charB.png',
    kind: 'image',
    category: 'character',
    mimeType: 'image/png',
    source: 'generated',
  });
  const entities: StoryEntity[] = [
    {
      id: 'ent-a',
      name: 'CharA',
      kind: 'character',
      description: 'Heroine in red',
      visualPrompt: 'Red dress heroine',
      refAssetPath: refA.relativePath,
      refNodeId: 'node-char-a',
    },
    {
      id: 'ent-b',
      name: 'CharB',
      kind: 'character',
      description: 'Villain in armor',
      visualPrompt: 'Silver armor villain',
      refAssetPath: refB.relativePath,
      refNodeId: 'node-char-b',
    },
  ];
  await store.updateProject(project.id, { entities });
  const updated = await store.updateCanvas(project.id, canvas.id, {
    consistencyLock: {
      locked: true,
      characterIds: ['ent-a', 'ent-b'],
      stylePrompt: '35mm anamorphic noir lighting',
    },
    nodes: [
      {
        id: 'node-char-a',
        type: 'image',
        position: { x: 0, y: 0 },
        data: { label: 'CharA Sheet', nodeType: 'image', status: 'idle', mode: 'text-to-image', prompt: 'Redraw CharA portrait' },
      },
      {
        id: 'shot-1',
        type: 'image',
        position: { x: 400, y: 0 },
        data: { label: 'Shot 1', nodeType: 'image', status: 'idle', mode: 'text-to-image', prompt: 'Rooftop standoff' },
      },
    ],
    edges: [],
  });

  const charNode = updated.nodes[0];
  const shotNode = updated.nodes[1];
  assert.deepEqual(collectConsumedNodeMediaRefs(updated, charNode, { entities }), []);
  assert.equal(compatibleImageCount(charNode, updated, undefined, entities), 0);
  assert.equal(collectConsumedNodeMediaRefs(updated, shotNode, { entities }).length, 2);
  assert.equal(compatibleImageCount(shotNode, updated, new Set(), entities), 2);
  assert.equal(compatibleImageCount(shotNode, updated, undefined, entities), 3);

  const calls: Array<{ prompt: string; consistencyImagePaths?: string[] }> = [];
  const executor = new WorkflowExecutor(store, {
    async listAvailableModels() {
      return [];
    },
    async generateImage(req: { prompt: string; consistencyImagePaths?: string[] }) {
      calls.push({ prompt: req.prompt, consistencyImagePaths: req.consistencyImagePaths });
      return { outputs: [{ buffer: TINY_PNG, mimeType: 'image/png' }], model: 'mock-img', providerId: 'mock', costUsd: 0 };
    },
  } as unknown as ProviderGatewayLike);

  await executor.runNode(project.id, canvas.id, 'node-char-a');
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /35mm anamorphic noir lighting/);
  assert.doesNotMatch(calls[0].prompt, /Silver armor villain/);
  assert.doesNotMatch(calls[0].prompt, /Red dress heroine/);
  assert.deepEqual(calls[0].consistencyImagePaths, []);
});

test('withReferenceDependencies prevents 4-node indirect cycles via ancestor exclusion', () => {
  const entities: StoryEntity[] = [
    { id: 'ent-a', name: 'A', kind: 'character', description: '', visualPrompt: '', refNodeId: 'char-a' },
    { id: 'ent-b', name: 'B', kind: 'character', description: '', visualPrompt: '', refNodeId: 'char-b' },
  ];
  const canvas: CanvasDocument = {
    id: 'c1',
    projectId: 'p1',
    name: 'Ancestors',
    createdAt: '',
    updatedAt: '',
    consistencyLock: { locked: true, characterIds: ['ent-a', 'ent-b'] },
    nodes: [
      { id: 'sketch-a', type: 'image', position: { x: 0, y: 0 }, data: { label: 'Sketch A', nodeType: 'image', status: 'idle', prompt: 'A' } },
      { id: 'sketch-b', type: 'image', position: { x: 0, y: 200 }, data: { label: 'Sketch B', nodeType: 'image', status: 'idle', prompt: 'B' } },
      { id: 'char-a', type: 'image', position: { x: 300, y: 0 }, data: { label: 'Char A', nodeType: 'image', status: 'idle', prompt: 'Char A' } },
      { id: 'char-b', type: 'image', position: { x: 300, y: 200 }, data: { label: 'Char B', nodeType: 'image', status: 'idle', prompt: 'Char B' } },
      { id: 'shot-1', type: 'image', position: { x: 600, y: 100 }, data: { label: 'Shot 1', nodeType: 'image', status: 'idle', prompt: 'Shot 1' } },
    ],
    edges: [
      { id: 'e1', source: 'sketch-a', target: 'char-b' },
      { id: 'e2', source: 'sketch-b', target: 'char-a' },
    ],
  };

  const deps = withReferenceDependencies(canvas, entities);
  const levels = workflowLevels(deps, deps.nodes);
  assert.ok(levels, 'graph with explicit character ancestors must stay acyclic');
  const lockEdges = deps.edges.filter((e) => e.id.startsWith('lock:')).map((e) => `${e.source}->${e.target}`).sort();
  assert.deepEqual(lockEdges, ['char-a->shot-1', 'char-b->shot-1']);
});

test('withReferenceDependencies classifies undefined video modes accurately', () => {
  const entities: StoryEntity[] = [
    { id: 'hero', name: 'Hero', kind: 'character', description: '', visualPrompt: '', refNodeId: 'char-hero' },
  ];
  const canvas: CanvasDocument = {
    id: 'c1',
    projectId: 'p1',
    name: 'Video Modes',
    createdAt: '',
    updatedAt: '',
    consistencyLock: { locked: true, characterIds: ['hero'] },
    nodes: [
      { id: 'char-hero', type: 'image', position: { x: 0, y: 0 }, data: { label: 'Hero', nodeType: 'image', status: 'idle', prompt: 'Hero' } },
      { id: 'frame-1', type: 'image', position: { x: 0, y: 200 }, data: { label: 'Frame', nodeType: 'image', status: 'idle', prompt: 'Frame' } },
      { id: 'vid-t2v', type: 'video', position: { x: 300, y: 0 }, data: { label: 'Default T2V', nodeType: 'video', status: 'idle', prompt: 'Rain' } },
      { id: 'vid-i2v', type: 'video', position: { x: 300, y: 200 }, data: { label: 'Wired I2V', nodeType: 'video', status: 'idle', prompt: 'Walk' } },
      { id: 'vid-h3', type: 'video', position: { x: 300, y: 400 }, data: { label: 'Model R2V', nodeType: 'video', status: 'idle', model: 'local/minimax-h3-ref2va', prompt: 'Act' } },
      { id: 'vid-flf', type: 'video', position: { x: 300, y: 600 }, data: { label: 'FLF', nodeType: 'video', status: 'idle', mode: 'first-last-frame', prompt: 'Transition' } },
    ],
    edges: [{ id: 'wire-i2v', source: 'frame-1', target: 'vid-i2v' }],
  };

  const deps = withReferenceDependencies(canvas, entities);
  const lockTargets = deps.edges.filter((e) => e.id.startsWith('lock:')).map((e) => e.target).sort();
  assert.deepEqual(lockTargets, ['frame-1', 'vid-h3', 'vid-i2v']);
});

test('hasPlannedMaskInput does not self-block a masked locked character refNodeId', () => {
  const entities: StoryEntity[] = [
    { id: 'hero', name: 'Hero', kind: 'character', description: '', visualPrompt: '', refNodeId: 'char-hero' },
  ];
  const mask = { relativePath: 'assets/mask.png', source: 'assets/base.png', imageCount: 1, route: 'r' };
  const charNode = {
    id: 'char-hero',
    type: 'image' as const,
    position: { x: 0, y: 0 },
    data: { label: 'Hero', nodeType: 'image' as const, status: 'idle' as const, prompt: 'Hero', imageMask: mask },
  };
  const shotNode = {
    id: 'shot-masked',
    type: 'image' as const,
    position: { x: 300, y: 0 },
    data: { label: 'Shot', nodeType: 'image' as const, status: 'idle' as const, prompt: 'Shot', imageMask: mask },
  };
  const canvas: CanvasDocument = {
    id: 'c1',
    projectId: 'p1',
    name: 'Mask Check',
    createdAt: '',
    updatedAt: '',
    consistencyLock: { locked: true, characterIds: ['hero'] },
    nodes: [charNode, shotNode],
    edges: [],
  };

  assert.equal(hasPlannedMaskInput(canvas, [charNode], entities), false);
  assert.equal(hasPlannedMaskInput(canvas, [charNode, shotNode], entities), true);
});

test('validateCanvasWorkflow emits non-blocking warnings for ignored or truncated consistency references', async () => {
  const entities: StoryEntity[] = [
    { id: 'ent-a', name: 'A', kind: 'character', description: '', visualPrompt: 'A', refAssetPath: 'assets/a.png', refNodeId: 'char-a' },
    { id: 'ent-b', name: 'B', kind: 'character', description: '', visualPrompt: 'B', refAssetPath: 'assets/b.png' },
  ];
  const models: ModelDescriptor[] = [
    {
      id: 'od-t2i',
      name: 'OD T2I',
      displayName: 'OD T2I',
      providerId: 'opendesign-account',
      providerKind: 'opendesign-account',
      modality: 'image',
      supportedModes: ['text-to-image'],
      categories: ['TEXT-TO-IMAGE'],
      costTier: 'standard',
      available: true,
    },
    {
      id: 'fal-edit',
      name: 'Fal Edit',
      displayName: 'Fal Edit',
      providerId: 'fal',
      providerKind: 'fal',
      modality: 'image',
      supportedModes: ['text-to-image', 'image-to-image'],
      categories: ['IMAGE-TO-IMAGE'],
      costTier: 'standard',
      available: true,
    },
  ];
  const providers: ProviderConfig[] = [
    { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true, hasApiKey: true },
    { id: 'fal', kind: 'fal', name: 'fal', enabled: true, hasApiKey: true },
  ];
  const canvas: CanvasDocument = {
    id: 'c1',
    projectId: 'p1',
    name: 'Warnings',
    createdAt: '',
    updatedAt: '',
    consistencyLock: { locked: true, characterIds: ['ent-a', 'ent-b'] },
    nodes: [
      {
        id: 'char-a',
        type: 'image',
        position: { x: 0, y: 0 },
        data: { label: 'Char A', nodeType: 'image', status: 'idle', model: 'od-t2i', providerId: 'opendesign-account', prompt: 'A' },
      },
      {
        id: 'shot-t2i',
        type: 'image',
        position: { x: 300, y: 0 },
        data: { label: 'Shot T2I', nodeType: 'image', status: 'idle', model: 'od-t2i', providerId: 'opendesign-account', prompt: 'City' },
      },
      {
        id: 'shot-fal',
        type: 'image',
        position: { x: 300, y: 200 },
        data: { label: 'Shot Fal', nodeType: 'image', status: 'idle', model: 'fal-edit', providerId: 'fal', prompt: 'Rooftop' },
      },
    ],
    edges: [],
  };

  const report = await validateCanvasWorkflow({
    canvas,
    entities,
    models,
    providers,
    checkModels: true,
  });

  assert.equal(report.valid, true);
  assert.equal(report.warnings.some((w) => w.nodeId === 'char-a'), false);
  assert.equal(
    report.warnings.some((w) => w.nodeId === 'shot-t2i' && w.code === 'consistency_images_ignored_by_model'),
    true,
  );
  assert.equal(
    report.warnings.some((w) => w.nodeId === 'shot-fal' && w.code === 'consistency_images_truncated_by_provider'),
    true,
  );
});

const hero: StoryEntity = { id: 'hero', name: 'Hero', kind: 'character', description: '', visualPrompt: 'red coat', refNodeId: 'sheet' };
const lock = { locked: true, characterIds: [hero.id] };
const sheet = { id: 'sheet', type: 'image', position: { x: 0, y: 0 },
  data: { nodeType: 'image', label: 'Sheet', status: 'idle', prompt: 'portrait' } } as const;
const photo = { id: 'photo', name: 'photo', kind: 'image', relativePath: 'assets/photo.png', createdAt: '' } as const;

for (const fail of [false, true]) test(`locked workflow preserves imports and respects dependency failures (failure=${fail})`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lock-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Selection' });
  const ids = [project.id, canvas.id] as const;
  const asset = await store.saveAssetBuffer(project.id, { buffer: TINY_PNG, filename: 'photo.png', kind: 'image' });
  await store.updateProject(project.id, { entities: [hero] });
  const graph = await store.updateCanvas(...ids, { consistencyLock: lock, edges: [], nodes: [sheet,
    { ...sheet, id: 'import', data: { label: 'Photo', nodeType: 'image', status: 'completed', outputAssets: [asset] } },
    { ...sheet, id: 'shot', data: { ...sheet.data, prompt: 'street', outputAssets: [asset] } },
    { ...sheet, id: 'independent', type: 'text', data: { nodeType: 'text', label: 'Notes', status: 'idle', prompt: 'notes' } },
  ] });
  const report = await validateCanvasWorkflow({ canvas: graph, entities: [hero] });
  assert.equal(report.summary.sourceNodes, 1);
  const calls: string[] = [];
  const executor = new WorkflowExecutor(store, {
    async generateImage({ prompt }: { prompt: string }) {
      calls.push(prompt.split('\n')[0]);
      if (fail && prompt === 'portrait') throw new Error('Sheet failed');
      return { outputs: [{ buffer: TINY_PNG, mimeType: 'image/png' }], model: 'mock' };
    },
    async generateText() { return { text: 'notes', model: 'mock' }; },
  } as unknown as ProviderGatewayLike);
  const result = await executor.runWorkflow(...ids, { all: true, stopOnError: false });
  assert.deepEqual(calls, fail ? ['portrait'] : ['portrait', 'street']);
  const output = (id: string) => result.canvas.nodes.find(n => n.id === id)!.data;
  assert.equal(output('import').outputAssets?.[0].id, asset.id);
  assert.equal(output('independent').status, 'completed');
  assert.deepEqual(result.canvas.edges, []);
  if (fail) {
    assert.ok(result.job.nodeFailures?.some(f => f.nodeId === 'shot' && f.reason === 'skipped'));
    assert.equal(output('shot').outputAssets?.[0].id, asset.id);
  } else {
    calls.length = 0;
    await executor.runWorkflow(...ids, { nodeIds: ['shot'] });
    assert.deepEqual(calls, ['street']);
  }
});

for (const kind of ['fal', 'wavespeed'] as const) test(`${kind}: planned and wired references count once; multiple video images block`, async () => {
  const provider = { id: kind, kind, enabled: true, name: kind, hasApiKey: true };
  const model = { id: 'qa', name: 'qa', displayName: 'qa', providerId: kind, providerKind: kind, available: true, costTier: 'standard' } as const;
  const graph: CanvasDocument = { id: 'c', projectId: 'p', name: 'test', createdAt: '', updatedAt: '', consistencyLock: lock,
    nodes: [{ ...sheet, data: { ...sheet.data, outputAssets: [photo] } },
      { ...sheet, id: 'shot', data: { ...sheet.data, model: 'qa', providerId: kind, mode: 'image-to-image' } }],
    edges: [{ id: 'wire', source: 'sheet', target: 'shot' }] };
  const opts = { canvas: graph, entities: [hero], providers: [provider] };
  const image = await validateCanvasWorkflow({ ...opts, models: [{ ...model, modality: 'image', categories: ['IMAGE-TO-IMAGE'], supportedModes: ['image-to-image'] }] });
  assert.deepEqual(image.warnings, []);
  graph.nodes[1] = { ...graph.nodes[1], type: 'video', data: { ...graph.nodes[1].data, nodeType: 'video', mode: 'reference-to-video', inputAssets: [photo] } };
  graph.edges = [];
  const models: ModelDescriptor[] = [{ ...model, modality: 'video', categories: ['REFERENCE-TO-VIDEO'], supportedModes: ['reference-to-video'] }];
  const video = await validateCanvasWorkflow({ ...opts, models });
  assert.equal(video.valid, false);
  assert.deepEqual(video.issues.map(i => i.code), ['video_ref_single_image']);
  assert.deepEqual(video.warnings, []);
  const partial = await validateCanvasWorkflow({ ...opts, models, nodeIds: ['shot'] });
  assert.equal(partial.valid, true);
  assert.deepEqual(partial.executionLevels, [['shot']]);
  const invalid = await validateCanvasWorkflow({ ...opts, models, nodeIds: ['shot'],
    entities: [{ ...hero, refAssetPath: `./${photo.relativePath}` }] });
  assert.deepEqual(invalid.issues.map(i => i.code), ['media_input_corrupt']);
  graph.nodes[0] = sheet;
  assert.deepEqual((await validateCanvasWorkflow({ ...opts, models })).issues.map(i => i.code), ['video_ref_single_image']);
  graph.edges = [{ id: 'wire', source: 'sheet', target: 'shot' }];
  graph.nodes[1].data.inputAssets = [];
  assert.equal((await validateCanvasWorkflow({ ...opts, models })).valid, true);
});

test('multi-character scheduling excludes compatible video-to-video edits and runs locked sheets in parallel', () => {
  const entities: StoryEntity[] = [
    { id: 'ent-a', name: 'A', kind: 'character', description: '', visualPrompt: 'A', refNodeId: 'char-a' },
    { id: 'ent-b', name: 'B', kind: 'character', description: '', visualPrompt: 'B', refNodeId: 'char-b' },
  ];
  const canvas: CanvasDocument = {
    id: 'c-multi',
    projectId: 'p-multi',
    name: 'Multi',
    createdAt: '',
    updatedAt: '',
    consistencyLock: { locked: true, characterIds: ['ent-a', 'ent-b'] },
    nodes: [
      { id: 'char-a', type: 'image', position: { x: 0, y: 0 }, data: { label: 'Char A', nodeType: 'image', status: 'idle', prompt: 'A' } },
      { id: 'char-b', type: 'image', position: { x: 0, y: 200 }, data: { label: 'Char B', nodeType: 'image', status: 'idle', prompt: 'B' } },
      { id: 'shot-img', type: 'image', position: { x: 300, y: 100 }, data: { label: 'Shot', nodeType: 'image', status: 'idle', prompt: 'Scene' } },
      { id: 'vid-edit', type: 'video', position: { x: 300, y: 300 }, data: { label: 'Edit', nodeType: 'video', status: 'idle', mode: 'video-to-video', model: 'studio-edit', providerId: 'studio', prompt: 'Restyle' } },
    ],
    edges: [],
  };

  const deps = withReferenceDependencies(canvas, entities, [], [{ id: 'studio', name: 'Studio', enabled: true, kind: 'openai-compatible' }]);
  const lockEdges = deps.edges.filter((e) => e.id.startsWith('lock:')).map((e) => `${e.source}->${e.target}`).sort();
  assert.deepEqual(lockEdges, ['char-a->shot-img', 'char-b->shot-img']);
  const levels = workflowLevels(deps, deps.nodes);
  assert.ok(levels);
  assert.deepEqual(levels[0].map((n) => n.id).sort(), ['char-a', 'char-b', 'vid-edit']);
  assert.deepEqual(levels[1].map((n) => n.id), ['shot-img']);
});

test('cross-project completed locked refNodeId wired explicitly deduplicates to 1 without false fal truncation', async () => {
  const crossRef = { id: 'cross-1', name: 'hero.png', kind: 'image' as const, relativePath: 'assets/hero.png', sourceProjectId: 'proj-origin', createdAt: '' };
  const entities: StoryEntity[] = [
    { id: 'ent-cross', name: 'Hero', kind: 'character', description: '', visualPrompt: 'Hero', refNodeId: 'char-cross' },
  ];
  const models: ModelDescriptor[] = [
    {
      id: 'fal-edit',
      name: 'Fal Edit',
      displayName: 'Fal Edit',
      providerId: 'fal',
      providerKind: 'fal',
      modality: 'image',
      supportedModes: ['image-to-image'],
      categories: ['IMAGE-TO-IMAGE'],
      costTier: 'standard',
      available: true,
    },
  ];
  const providers: ProviderConfig[] = [{ id: 'fal', kind: 'fal', name: 'fal', enabled: true, hasApiKey: true }];
  const canvas: CanvasDocument = {
    id: 'c-cross',
    projectId: 'p-target',
    name: 'Cross',
    createdAt: '',
    updatedAt: '',
    consistencyLock: { locked: true, characterIds: ['ent-cross'] },
    nodes: [
      { id: 'char-cross', type: 'image', position: { x: 0, y: 0 }, data: { label: 'Imported Hero', nodeType: 'image', status: 'completed', outputAssets: [crossRef] } },
      { id: 'shot-fal', type: 'image', position: { x: 300, y: 0 }, data: { label: 'Shot', nodeType: 'image', status: 'idle', mode: 'image-to-image', model: 'fal-edit', providerId: 'fal', prompt: 'Act' } },
    ],
    edges: [{ id: 'e-cross', source: 'char-cross', target: 'shot-fal' }],
  };

  const report = await validateCanvasWorkflow({ canvas, entities, models, providers, checkModels: true });
  assert.equal(report.valid, true);
  assert.deepEqual(report.warnings, []);
});

test('locked character ancestor sketches skip locked refs across mask preflight, MCP validation, and reruns', async (t) => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-lock-ancestor-'));
  t.after(() => rm(tmpRoot, { recursive: true, force: true }));

  const store = new ProjectStore(tmpRoot);
  const { project, canvas } = await store.createProject({ name: 'Ancestor Guard', kind: 'short-drama', aspectRatio: '16:9' });
  const baseAsset = await store.saveAssetBuffer(project.id, { buffer: TINY_PNG, filename: 'base.png', kind: 'image' });
  const priorChar = await store.saveAssetBuffer(project.id, { buffer: TINY_PNG, filename: 'char-old.png', kind: 'image' });
  const entities: StoryEntity[] = [
    {
      id: 'ent-a',
      name: 'HeroA',
      kind: 'character',
      description: 'Hero A',
      visualPrompt: 'Crimson jacket detective',
      refAssetPath: priorChar.relativePath,
      refNodeId: 'char-a',
    },
  ];
  await store.updateProject(project.id, { entities });
  const mask = { relativePath: 'assets/mask.png', source: baseAsset.relativePath, imageCount: 1, route: 'r' };
  const updated = await store.updateCanvas(project.id, canvas.id, {
    consistencyLock: { locked: true, characterIds: ['ent-a'], stylePrompt: 'Noir film grain' },
    nodes: [
      {
        id: 'sketch-a',
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          label: 'Sketch A',
          nodeType: 'image',
          status: 'idle',
          mode: 'image-to-image',
          model: 'fal-edit',
          providerId: 'fal',
          prompt: 'Refine sketch pose',
          inputAssets: [baseAsset],
          imageMask: mask,
        },
      },
      {
        id: 'char-a',
        type: 'image',
        position: { x: 300, y: 0 },
        data: {
          label: 'Char A',
          nodeType: 'image',
          status: 'idle',
          mode: 'image-to-image',
          model: 'fal-edit',
          providerId: 'fal',
          prompt: 'Turnaround from sketch',
          outputAssets: [priorChar],
        },
      },
    ],
    edges: [{ id: 'e-sketch-char', source: 'sketch-a', target: 'char-a' }],
  });

  assert.equal(hasPlannedMaskInput(updated, updated.nodes, entities), false);
  const models: ModelDescriptor[] = [
    {
      id: 'fal-edit',
      name: 'Fal Edit',
      displayName: 'Fal Edit',
      providerId: 'fal',
      providerKind: 'fal',
      modality: 'image',
      supportedModes: ['image-to-image'],
      categories: ['IMAGE-TO-IMAGE'],
      costTier: 'standard',
      available: true,
    },
  ];
  const providers: ProviderConfig[] = [{ id: 'fal', kind: 'fal', name: 'fal', enabled: true, hasApiKey: true }];
  const report = await validateCanvasWorkflow({ canvas: updated, entities, models, providers, checkModels: true });
  assert.equal(report.valid, true);
  assert.deepEqual(report.warnings, []);

  // Remove imageMask for direct mock execution without mask file on disk
  await store.updateNode(project.id, canvas.id, 'sketch-a', { data: { imageMask: undefined } });
  const calls: Array<{ prompt: string; consistencyImagePaths?: string[] }> = [];
  const executor = new WorkflowExecutor(store, {
    async listAvailableModels() {
      return [];
    },
    async generateImage(req: { prompt: string; consistencyImagePaths?: string[] }) {
      calls.push({ prompt: req.prompt, consistencyImagePaths: req.consistencyImagePaths });
      return { outputs: [{ buffer: TINY_PNG, mimeType: 'image/png' }], model: 'mock-img', providerId: 'mock', costUsd: 0 };
    },
  } as unknown as ProviderGatewayLike);

  await executor.runWorkflow(project.id, canvas.id, { all: true });
  assert.equal(calls.length, 2);
  assert.match(calls[0].prompt, /Noir film grain/);
  assert.doesNotMatch(calls[0].prompt, /Crimson jacket detective/);
  assert.deepEqual(calls[0].consistencyImagePaths, []);
});

for (const pinned of [true, false]) test(`${pinned ? 'pinned' : 'aliased'} video edits run independently of failed character sheets without discovery`, async (t) => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-lock-v2v-'));
  t.after(() => rm(tmpRoot, { recursive: true, force: true }));

  const store = new ProjectStore(tmpRoot);
  const { project, canvas } = await store.createProject({ name: 'V2V Isolation', kind: 'short-drama', aspectRatio: '16:9' });
  const srcVideo = await store.saveAssetBuffer(project.id, { buffer: VALID_MP4_BUFFER, filename: 'clip.mp4', kind: 'video' });
  const entities: StoryEntity[] = [
    { id: 'ent-a', name: 'A', kind: 'character', description: '', visualPrompt: 'A', refNodeId: 'char-a' },
  ];
  await store.updateProject(project.id, { entities });
  await store.updateCanvas(project.id, canvas.id, {
    consistencyLock: { locked: true, characterIds: ['ent-a'] },
    nodes: [
      { id: 'char-a', type: 'image', position: { x: 0, y: 0 }, data: { label: 'Char A', nodeType: 'image', status: 'idle', prompt: 'Portrait' } },
      {
        id: 'vid-edit',
        type: 'video',
        position: { x: 300, y: 0 },
        data: {
          label: 'Compatible Edit',
          nodeType: 'video',
          status: 'idle',
          mode: 'video-to-video',
          model: pinned ? 'studio-edit' : 'edit-alias',
          providerId: pinned ? 'studio' : undefined,
          prompt: 'Restyle clip',
          inputAssets: [srcVideo],
        },
      },
    ],
    edges: [],
  });

  let videoCalled = 0;
  let catalogCalls = 0;
  const executor = new WorkflowExecutor(store, {
    consistencyProviders: async () => [{ id: 'studio', kind: 'openai-compatible', enabled: true }],
    consistencyModels: () => pinned ? undefined : [{ id: 'studio-edit', aliases: ['edit-alias'], modality: 'video',
      providerKind: 'openai-compatible', providerId: 'studio', available: true, supportedModes: ['video-to-video'] }],
    async listModels() {
      catalogCalls += 1;
      throw new Error('Catalog unavailable');
    },
    async generateImage() {
      throw new Error('Character sheet failed');
    },
    async generateVideo() {
      videoCalled += 1;
      return { outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }], model: 'studio-edit', providerId: 'studio', costUsd: 0 };
    },
  } as unknown as ProviderGatewayLike);

  const result = await executor.runWorkflow(project.id, canvas.id, { all: true, stopOnError: false });
  assert.equal(videoCalled, 1);
  assert.equal(catalogCalls, 0);
  assert.equal(result.canvas.nodes.find((n) => n.id === 'vid-edit')?.data.status, 'completed');
});

test('validateCanvasWorkflow still reports video_ref_single_image on acyclic subgraph when another subgraph has a cycle', async () => {
  const entities: StoryEntity[] = [
    { id: 'ent-a', name: 'A', kind: 'character', description: '', visualPrompt: 'A', refAssetPath: '  assets/a.png  ' },
  ];
  const models: ModelDescriptor[] = [
    {
      id: 'fal-r2v',
      name: 'Fal R2V',
      displayName: 'Fal R2V',
      providerId: 'fal',
      providerKind: 'fal',
      modality: 'video',
      supportedModes: ['reference-to-video'],
      categories: ['REFERENCE-TO-VIDEO'],
      costTier: 'standard',
      available: true,
    },
  ];
  const providers: ProviderConfig[] = [{ id: 'fal', kind: 'fal', name: 'fal', enabled: true, hasApiKey: true }];
  const canvas: CanvasDocument = {
    id: 'c-cyc',
    projectId: 'p-cyc',
    name: 'CyclePlusR2V',
    createdAt: '',
    updatedAt: '',
    consistencyLock: { locked: true, characterIds: ['ent-a'] },
    nodes: [
      { id: 't1', type: 'text', position: { x: 0, y: 0 }, data: { label: 'T1', nodeType: 'text', status: 'idle', prompt: 'A' } },
      { id: 't2', type: 'text', position: { x: 200, y: 0 }, data: { label: 'T2', nodeType: 'text', status: 'idle', prompt: 'B' } },
      {
        id: 'vid-r2v',
        type: 'video',
        position: { x: 400, y: 0 },
        data: {
          label: 'Fal R2V',
          nodeType: 'video',
          status: 'idle',
          mode: 'reference-to-video',
          model: 'fal-r2v',
          providerId: 'fal',
          prompt: 'Act',
          inputAssets: [{ id: 'p1', name: 'p1.png', kind: 'image', relativePath: 'assets/p1.png', createdAt: '' }],
        },
      },
    ],
    edges: [
      { id: 'cyc1', source: 't1', target: 't2' },
      { id: 'cyc2', source: 't2', target: 't1' },
    ],
  };

  const report = await validateCanvasWorkflow({ canvas, entities, models, providers, checkModels: true });
  assert.equal(report.valid, false);
  const codes = report.issues.map((i) => i.code);
  assert.ok(codes.includes('workflow_cycle'));
  assert.ok(codes.includes('video_ref_single_image'));
});
