import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ModelUnavailableError } from '../server/providers/errors.ts';
import { checkCompatibleLimits } from '../server/providers/provider-support.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { withoutBlockedBranches } from '../server/workflows/blocked-branches.ts';
import { compatibleCatalog } from '../shared/compatible-capabilities.ts';
import type { CanvasDocument, CanvasNode, CanvasNodeData, NodeType } from '../shared/types.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';

type Link = readonly [source: string, target: string, targetHandle?: string];
interface Setup { nodes: Record<string, [NodeType, Partial<CanvasNodeData>?]>; links?: Link[]; locked?: string[]; existing?: boolean; discovered?: boolean }

/** `clip` is a video model that accepts one image. Calls record exactly what each provider received. */
async function setup(t: TestContext, { nodes, links = [], locked = [], existing, discovered }: Setup) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-blocked-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Blocked branches' });
  const ids = [project.id, canvas.id] as const;
  const [clip] = compatibleCatalog({ providerId: 'studio', baseUrl: 'https://studio.invalid/v1' },
    new Map([['clip', { modality: 'video', supportsReferenceImages: true, maxInputImages: discovered ? undefined : 1 }]]));
  assert.equal(clip.compatible?.declared.maxInputImages, discovered ? undefined : 1);
  assert.equal(clip.capabilities?.maxInputImages, 1);

  const old = new Map<string, string>();
  for (const [id, [type, data]] of Object.entries(nodes)) {
    const outputAssets = existing && locked.includes(id)
      ? [await store.saveAssetBuffer(project.id, { filename: 'old.png', kind: 'image', buffer: makeValidPng(200) })] : undefined;
    for (const asset of outputAssets ?? []) old.set(id, await store.resolveAssetAbsolutePath(project.id, asset.relativePath));
    await store.addNode(...ids, { id, type, data: { label: id, prompt: id, outputAssets, ...data } });
  }
  await store.updateProject(project.id, { entities: locked.map(id => ({
    id: 'hero-' + id, kind: 'character' as const, name: id, description: '', visualPrompt: '', refNodeId: id,
  })) });
  await store.updateCanvas(...ids, {
    edges: links.map(([source, target, targetHandle]) => ({ id: `${source}-${target}`, source, target, targetHandle })),
    consistencyLock: { locked: locked.length > 0, characterIds: locked.map(id => 'hero-' + id) },
  });

  const images: { id: string; refs: string[] }[] = [];
  const videos = new Map<string, string[]>();
  const nameOf = (prompt: string) => Object.keys(nodes).find(id => prompt.startsWith(id))!;
  const failing = new Set<string>();
  const providers: ProviderGatewayLike = {
    generateAudio: async () => { throw new Error('Unexpected audio'); },
    generateText: async () => ({ text: 'brief', model: 'mock' }),
    validateMediaBindings: async (checked, _signal, contexts) => {
      for (const node of checked) {
        const inputs = contexts?.get(node.id)?.videoInputs;
        if (node.data.model === 'offline') throw new ModelUnavailableError('offline', 'Offline');
        if (inputs && node.data.model === 'clip') checkCompatibleLimits(clip, inputs);
      }
      return new Map();
    },
    generateImage: async ({ prompt, imagePaths, consistencyImagePaths }) => {
      const id = nameOf(prompt);
      images.push({ id, refs: [...(imagePaths ?? []), ...(consistencyImagePaths ?? [])] });
      if (failing.has(id)) throw new Error(id + ' failed');
      return { model: 'mock', outputs: [{ buffer: makeValidPng(images.length), mimeType: 'image/png' }] };
    },
    generateVideo: async ({ prompt, firstFramePath, referenceImagePaths }) => {
      videos.set(nameOf(prompt), [...new Set([...(firstFramePath ? [firstFramePath] : []), ...(referenceImagePaths ?? [])])]);
      return { model: 'mock', outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }] };
    },
  };
  const executor = new WorkflowExecutor(store, providers);
  const run = async (concurrency = 3, nodeIds?: string[]) => {
    const { canvas: result, job } = await executor.runWorkflow(...ids, { ...(nodeIds ? { nodeIds } : { all: true }), stopOnError: false, concurrency });
    const data = (id: string) => result.nodes.find(node => node.id === id)!.data;
    const outputs = (id: string) => Promise.all((data(id).outputAssets ?? [])
      .map(asset => store.resolveAssetAbsolutePath(project.id, asset.relativePath)));
    return { job, data, outputs };
  };
  const count = (id: string) => images.filter(call => call.id === id).length;
  /** Every request from `reader` contains the sheet made in this run, never the earlier one. */
  const assertFresh = async (reader: string[], id: string, outputs: (id: string) => Promise<string[]>) => {
    const sheet = await outputs(id);
    assert.equal(sheet.length, nodes[id][1]?.batchCount);
    for (const file of sheet) assert.ok(reader.includes(file), 'missing a fresh character image');
    assert.ok(!reader.includes(old.get(id) ?? ''), 'used an outdated character image');
  };
  return { executor, ids, run, count, images, videos, failing, assertFresh };
}

const clipNode: [NodeType, Partial<CanvasNodeData>] = ['video', { model: 'clip', providerId: 'studio', mode: 'reference-to-video' }];
const image = (batchCount = 1, data: Partial<CanvasNodeData> = {}): [NodeType, Partial<CanvasNodeData>] => ['image', { batchCount, ...data }];
const limit = /clip supports at most 1 input images/;

for (const discovered of [false, true]) {
  test(`skips images only an incompatible video needs (${discovered ? 'discovered' : 'declared'} limit)`, async t => {
    const s = await setup(t, { discovered, nodes: { sheet: image(4), extra: image(), clip: clipNode, other: image(), next: ['video', { mode: 'video-to-video' }] },
      links: [['sheet', 'clip'], ['extra', 'clip'], ['clip', 'next']] });
    const { job, data } = await s.run();
    assert.deepEqual(s.images.map(call => call.id), ['other']);
    assert.equal(s.videos.size, 0);
    assert.equal(job.status, 'error');
    assert.match(job.error ?? '', limit);
    assert.match(data('clip').errorMessage ?? '', limit);
    assert.equal(data('clip').status, 'error');
    assert.equal(data('other').status, 'completed');
    const failures = new Map(job.nodeFailures?.map(failure => [failure.nodeId, failure.reason]));
    assert.deepEqual([...failures].sort(), [['clip', 'other'], ['extra', 'skipped'], ['next', 'skipped'], ['sheet', 'skipped']]);
  });
}

test('one image still reaches a video that accepts one', async t => {
  const s = await setup(t, { nodes: { sheet: image(), clip: clipNode }, links: [['sheet', 'clip']] });
  assert.equal((await s.run()).job.status, 'completed');
  assert.equal(s.videos.get('clip')?.length, 1);
});

test('keeps images shared with a valid video, and shots beside the blocked one', async t => {
  const wide: [NodeType, Partial<CanvasNodeData>] = ['video', { model: 'wide', mode: 'reference-to-video' }];
  const s = await setup(t, { nodes: { sheet: image(4), solo: image(), clip: clipNode, wide, final: ['editor'] },
    links: [['sheet', 'clip'], ['solo', 'clip'], ['sheet', 'wide'], ['clip', 'final'], ['wide', 'final']] });
  const { job, outputs } = await s.run();
  await s.assertFresh(s.videos.get('wide')!, 'sheet', outputs);
  assert.equal(s.count('solo'), 0);
  assert.equal(job.nodeFailures?.find(failure => failure.nodeId === 'final')?.reason, 'skipped');
});

for (const [handle, batchCount, shared] of [
  ['last_frame', 4, false], ['last_frame', 1, false], ['last_frame', 4, true], ['first_frame', 4, false],
] as const) {
  test(`HappyWan with a missing opposite frame and a ${shared ? 'shared' : 'private'} ${handle} batch of ${batchCount}`, async t => {
    const nodes: Setup['nodes'] = {
      frames: image(batchCount),
      shot: ['video', { model: 'opendesign:happywan', mode: 'first-last-frame',
        inputAssets: [{ id: 'saved', kind: 'image', name: 'saved.png', relativePath: 'assets/saved.png',
          createdAt: '', role: handle === 'last_frame' ? 'first_frame' : 'end_frame' }] }],
    };
    const links: Link[] = [['frames', 'shot', handle]];
    if (shared) {
      nodes.wide = ['video', { mode: 'reference-to-video' }];
      links.push(['frames', 'wide']);
    }
    const s = await setup(t, { nodes, links });
    await assert.rejects(s.executor.runWorkflow(...s.ids, { all: true, stopOnError: true }), {
      code: 'media_input_missing', message: /saved\.png/,
    });
    assert.equal(s.images.length, 0);
    const { job, outputs } = await s.run();
    assert.equal(job.status, 'error');
    // Continue-on-error can detect excess first frames before checking the missing last frame.
    assert.match(job.error ?? '', handle === 'first_frame'
      ? /HappyWan 图生视频不支持首帧或尾帧与参考图混用/
      : /saved\.png/);
    assert.equal(s.images.length, shared || batchCount === 1 ? batchCount : 0);
    assert.equal(s.videos.size, shared ? 1 : 0);
    if (shared) await s.assertFresh(s.videos.get('wide')!, 'frames', outputs);
  });
}

test('an unavailable model does not hold back its images', async t => {
  const s = await setup(t, { nodes: { sheet: image(4), offline: ['video', { model: 'offline', mode: 'reference-to-video' }] },
    links: [['sheet', 'offline']] });
  assert.match((await s.run()).job.error ?? '', /Offline/);
  assert.equal(s.count('sheet'), 4);
});

test('still collects an image that is already paid for', () => {
  const node = (id: string, type: NodeType) => ({ id, type, data: {} }) as CanvasNode;
  const [source, ordered, video] = [node('source', 'image'), node('ordered', 'image'), node('video', 'video')];
  const canvas = { nodes: [source, ordered, video], edges: [
    { id: 'a', source: 'source', target: 'ordered' }, { id: 'b', source: 'ordered', target: 'video' }] } as CanvasDocument;
  const plan = withoutBlockedBranches([[source], [ordered], [video]], canvas, new Map([['video', new Error('limit')]]), n => n === ordered);
  assert.deepEqual(plan.levels.flat().map(n => n.id), ['ordered']);
  assert.deepEqual(plan.unused.map(n => n.id), ['source']);
});

// Locked sheets reach videos without a wire, so these workflows keep the schedule they always had.
const framed: [NodeType, Partial<CanvasNodeData>] = ['video', { model: 'clip', providerId: 'studio', mode: 'image-to-video' }];
const oversized = { extra: image(2), clip: clipNode };
for (const concurrency of [1, 2, 3]) {
  test(`a workflow that generates a locked sheet skips nothing (concurrency ${concurrency})`, async t => {
    const s = await setup(t, { nodes: { sheet: image(4), frame: image(), shot: framed, scene: image(), ...oversized },
      links: [['frame', 'shot'], ['extra', 'clip']], locked: ['sheet'] });
    s.failing.add('sheet');
    const { data, outputs } = await s.run(concurrency);
    assert.equal(s.count('extra'), 2);
    assert.equal(data('scene').status, 'completed');
    assert.deepEqual(s.videos.get('shot'), await outputs('frame'));
  });

  test(`a video uses the surviving sheet when another fails (concurrency ${concurrency})`, async t => {
    const s = await setup(t, { nodes: { first: image(), second: image(), shot: clipNode, ...oversized },
      links: [['extra', 'clip']], locked: ['first', 'second'] });
    s.failing.add('first');
    const { outputs } = await s.run(concurrency);
    assert.deepEqual(s.videos.get('shot'), await outputs('second'));
  });
}

test('a locked sheet that is not being generated does not stop unused images from being skipped', async t => {
  const s = await setup(t, { existing: true, nodes: { sheet: image(), other: image(), ...oversized }, links: [['extra', 'clip']], locked: ['sheet'] });
  await s.run(3, ['other', 'extra', 'clip']);
  assert.deepEqual(s.images.map(call => call.id), ['other']);
});
