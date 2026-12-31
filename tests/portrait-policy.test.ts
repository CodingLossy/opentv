import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { graphVideoDefault } from '../server/providers/graph-video-policy.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { assessPortraitInput, isPortraitRestricted } from '../shared/portrait-policy.ts';
import type { AssetRef, CanvasDocument, CanvasNode, ModelDescriptor } from '../shared/types.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';

const providerId = 'opendesign-account';
const imageModel = 'opendesign:seedream-5.0-pro';
const videoModel = 'opendesign:doubao-seedance-2-5-260628';

test('provenance follows the rendered take, including implicit provider references and asset reload', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-image-origin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Portrait inputs' });
  const ids = [project.id, canvas.id] as const;
  await store.addNode(...ids, { id: 'i', type: 'image', data: { prompt: 'An office' } });
  await store.addNode(...ids, { id: 'v', type: 'video', data: { mode: 'image-to-video', model: videoModel } });
  await store.updateCanvas(...ids, { edges: [{ id: 'iv', source: 'i', target: 'v', targetHandle: 'first_frame' }] });
  let edited = false;
  const executor = new WorkflowExecutor(store, {
    async generateText() { throw new Error('unexpected text'); },
    async generateVideo() { throw new Error('unexpected video'); },
    async generateAudio() { throw new Error('unexpected audio'); },
    async generateImage() {
      return { outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }],
        model: imageModel, providerId, imageEdited: edited };
    },
  });
  for (edited of [false, true]) {
    await executor.runNode(...ids, 'i');
    const snapshot = await store.getCanvas(...ids);
    const source = snapshot.nodes.find(n => n.id === 'i')!;
    const ref = source.data.outputAssets![0]!;
    const origin = { model: imageModel, providerId, mode: edited ? 'image-to-image' : 'text-to-image' };
    assert.deepEqual(ref.imageOrigin, origin);
    assert.deepEqual((await new ProjectStore(root).listAssets(project.id)).find(a => a.id === ref.id)?.imageOrigin, origin);
    source.data.mode = edited ? 'text-to-image' : 'image-to-image';
    source.data.model = 'opendesign:another';
    const video = snapshot.nodes.find(n => n.id === 'v')!;
    assert.equal(assessPortraitInput(snapshot, video)?.reason, edited ? 'edited' : 'candidate');
  }
});

test('only recent matching originals are candidates, and a second risky input always wins', () => {
  const ref: AssetRef = {
    id: 'a', kind: 'image', relativePath: 'a.jpg', name: 'frame', createdAt: new Date().toISOString(),
    imageOrigin: { mode: 'text-to-image', model: imageModel, providerId },
  };
  const node: CanvasNode = {
    id: 'v', type: 'video', position: { x: 0, y: 0 },
    data: { nodeType: 'video', label: 'Shot', status: 'idle', model: videoModel, mode: 'reference-to-video' },
  };
  const canvas: CanvasDocument = { id: 'c', projectId: 'p', name: 'test', nodes: [node], edges: [], createdAt: '', updatedAt: '' };
  const assess = (patch: Partial<AssetRef>) => {
    node.data.inputAssets = [ref, { ...ref, id: 'b', relativePath: 'b.jpg', ...patch }];
    return assessPortraitInput(canvas, node)?.reason;
  };
  assert.equal(assess({}), 'candidate');
  assert.equal(assess({ createdAt: new Date(Date.now() - 30 * 86400000).toISOString() }), 'expired');
  for (const patch of [
    { sourceProjectId: 'another' }, { imageOrigin: undefined }, { createdAt: '' },
    { imageOrigin: { ...ref.imageOrigin!, mode: 'extracted-frame' as const } },
    { imageOrigin: { ...ref.imageOrigin!, model: 'opendesign:seedream-5.5' } },
    { imageOrigin: { ...ref.imageOrigin!, providerId: 'other' } },
  ]) assert.equal(assess(patch), 'unverified');
  assert.equal(assess({ imageOrigin: { ...ref.imageOrigin!, mode: 'upscale' } }), 'edited');
  node.data.mode = 'text-to-video';
  assert.equal(assess({ imageOrigin: undefined }), undefined);
  assert.equal(isPortraitRestricted('opendesign:seedance-1-5-pro'), false);
  assert.equal(isPortraitRestricted('opendesign:doubao-seedance-2-6-261215'), true);
  assert.equal(isPortraitRestricted('opendesign:doubao-seedance-2-6-flash-261215'), true);
  assert.equal(isPortraitRestricted('opendesign:doubao-seedance-2-5-flash-261115'), true);
});

test('auto planning considers equivalent video inputs only and leaves explicit choices alone', () => {
  const preferred: ModelDescriptor = {
    id: videoModel, name: 'Seedance', displayName: 'Seedance', providerId, providerKind: providerId,
    modality: 'video', categories: ['IMAGE-TO-VIDEO'], supportedModes: ['image-to-video'],
    costTier: 'standard', supportsAudioOutput: true, available: true,
    capabilities: { durations: [4, 5, 6], resolutions: ['720P'], aspectRatios: ['9:16'] },
  };
  const alt = { ...preferred, id: 'opendesign:wan-2.7' };
  const request = { nodeType: 'video', mode: 'image-to-video', hasFirstFrame: true, imageInputCount: 1, generateAudio: true,
    aspectRatio: '9:16', durationSec: 4, resolution: '720p' } as const;
  const models = [preferred, alt];
  assert.equal(graphVideoDefault(request, models, preferred), alt);
  assert.equal(graphVideoDefault(request, models, preferred, videoModel), preferred);
  assert.equal(graphVideoDefault(request, models, preferred, 'opendesign:unavailable'), alt);
  assert.equal(graphVideoDefault({ ...request, hasFirstFrame: false, imageInputCount: 0 }, models, preferred), alt);
  assert.equal(graphVideoDefault({ ...request, imageInputCount: undefined }, models, preferred), preferred);
  for (const override of [{ model: videoModel }, { mode: 'text-to-video' }, { durationSec: 26 },
    { generateAudio: false }, { generateAudio: undefined }, { imageInputCount: 2 }, { hasVideoInput: true }]) {
    assert.equal(graphVideoDefault({ ...request, ...override }, models, preferred), preferred);
  }
  assert.equal(graphVideoDefault(request, [
    { ...alt, providerId: 'other' }, { ...alt, available: false }, { ...alt, supportsAudioOutput: false },
  ], preferred), preferred);
});
