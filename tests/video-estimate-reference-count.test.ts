import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { buildMediaEstimateRequest } from '../shared/media-estimate.ts';
import type { AssetRef, CanvasDocument, CanvasNode } from '../shared/types.ts';
import { clearOpenDesignCaches, getAccountStatus, normalizeOpenDesignRow } from '../server/providers/opendesign.ts';
import { makeValidPng } from './fixtures/media.ts';
import { createTv104Fixture } from './helpers/opendesign-workspace-fixture.ts';

test('video quote counts distinct cross-project images with the same relative path', async t => {
  const { studio, state } = await createTv104Fixture(t);
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  clearOpenDesignCaches();
  const row = {
    model: 'happywan', kind: 'video',
    capabilities: { max_input_images: 4, max_input_videos: 1,
      durations: { values: [5], default: 5 }, resolutions: { values: ['720p'], default: '720p' },
      ratios: { values: ['16:9'], default: '16:9' } },
  };
  state.freeModels = [row];
  const descriptor = normalizeOpenDesignRow(row)!;
  const { accountScope } = await getAccountStatus(true, { workspaceId: 'ws_free' });
  const { project, canvas } = await studio.store.createProject({ name: 'Consumer', aspectRatio: '16:9' });
  const { project: source } = await studio.store.createProject({ name: 'Source' });
  const relativePath = 'assets/images/frame.png';
  const refs = [];
  for (const [i, owner] of [project, source].entries()) {
    const file = path.join(owner.rootDir, relativePath);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, makeValidPng(64, 64, i + 1));
    const ref = await studio.store.registerExistingAsset(owner.id, relativePath, { kind: 'image' });
    refs.push(i === 0 ? ref : { ...ref, sourceProjectId: owner.id });
  }
  const { node, canvas: updatedCanvas } = await studio.store.addNode(project.id, canvas.id, {
    type: 'video', position: { x: 0, y: 0 },
    data: { label: 'Shot', prompt: 'studio shot', model: descriptor.id,
      mode: 'reference-to-video', aspectRatio: '16:9', resolution: '720p', durationSec: 5,
      inputAssets: refs },
  });
  const estimateReq = buildMediaEstimateRequest(node, descriptor, updatedCanvas, '16:9');
  assert.ok(estimateReq);
  const quote = await studio.providers.estimateMediaCostUsd(estimateReq, accountScope);
  assert.equal(quote, 0.001);
  await studio.executor.runNode(project.id, canvas.id, node.id);
  const estimate = state.estimates.at(-1)!;
  const submission = state.videoSubmissions.at(-1)!.body;
  const images = submission.images as Array<{ asset_id: string; role: string }>;
  t.diagnostic(JSON.stringify({ quoteImages: estimate.input_images, submissionImages: images.length, roles: images.map(i => i.role) }));
  assert.equal(images.length, 2);
  assert.equal(estimate.input_images, images.length);
});

const image: AssetRef = {
  id: 'frame', name: 'frame.png', kind: 'image', relativePath: 'assets/images/frame.png', createdAt: '',
};
const local = { ...image, id: 'copy', sourceProjectId: 'consumer' };
const remote = { ...image, sourceProjectId: 'source' };
const model = normalizeOpenDesignRow({ model: 'happywan', kind: 'video', capabilities: { max_input_images: 4 } })!;

function shot(inputAssets: AssetRef[], mode = 'reference-to-video'): CanvasNode {
  return {
    id: 'shot', type: 'video', position: { x: 0, y: 0 },
    data: { nodeType: 'video', label: 'Shot', status: 'idle', mode, model: model.id,
      durationSec: 5, resolution: '720p', inputAssets },
  };
}

function canvasFor(node: CanvasNode, outputAssets: AssetRef[] = []): CanvasDocument {
  const source: CanvasNode = {
    id: 'image', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'Image', status: 'idle', outputAssets },
  };
  return {
    id: 'canvas', projectId: 'consumer', name: 'Canvas', createdAt: '', updatedAt: '',
    nodes: [source, node],
    edges: ['a', 'b'].map(id => ({ id, source: source.id, target: node.id, targetHandle: 'ref_image' })),
  };
}

test('estimate counts each owner once across repeated edges and attached images', () => {
  const node = shot([local, { ...image, relativePath: ' assets/images/frame.png ' }]);
  assert.equal(buildMediaEstimateRequest(node, model, canvasFor(node, [image]))?.inputImages, 1);
  assert.equal(buildMediaEstimateRequest(node, model, canvasFor(node, [remote]))?.inputImages, 2);
  assert.equal(buildMediaEstimateRequest(node, model)?.inputImages, 1);
});

test('estimate preserves both frame roles for one file', () => {
  const node = shot([{ ...image, role: 'first_frame' }, { ...local, role: 'end_frame' }], 'first-last-frame');
  const canvas = canvasFor(node);
  canvas.edges = [];
  assert.equal(buildMediaEstimateRequest(node, model, canvas)?.inputImages, 2);
});

test('estimate retains planned images per edge and applies the limit after deduplication', () => {
  const refs = Array.from({ length: 30 }, (_, i) => ({ ...image, relativePath: i + '.png' }));
  const node = shot([...refs, refs[0]]);
  const canvas = canvasFor(node);
  assert.equal(buildMediaEstimateRequest(node, model, canvas)?.inputImages, 32);
  node.data.inputAssets!.push({ ...refs[0], sourceProjectId: 'source' });
  assert.equal(buildMediaEstimateRequest(node, model, canvas), undefined);
});
