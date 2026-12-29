import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { validateCanvasWorkflow, type CanvasValidationReport, type ValidateCanvasOptions } from '../server/mcp/canvas-validate.ts';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import type { ModelDescriptor, ModelModality } from '../shared/types.ts';

const studio: ModelDescriptor = {
  id: 'studio-v1', name: 'Studio', displayName: 'Studio', aliases: ['SnowCut'],
  providerId: 'edit-studio', providerKind: 'openai-compatible', modality: 'video',
  categories: [], costTier: 'standard', available: true,
};

async function warnings(model: string, models: ModelDescriptor[], providerId?: string,
  modality: ModelModality = 'video', catalogWarnings?: ValidateCanvasOptions['catalogWarnings']) {
  const report = await validateCanvasWorkflow({
    canvas: {
      id: 'canvas', projectId: 'project', name: 'Catalog', createdAt: '', updatedAt: '',
      edges: [], viewport: { x: 0, y: 0, zoom: 1 },
      nodes: [{
        id: 'shot', type: modality, position: { x: 0, y: 0 },
        data: { nodeType: modality, label: 'Shot', status: 'idle', prompt: 'Ocean', model, providerId },
      }],
    },
    models, catalogWarnings,
  });
  assert.equal(report.valid, true, JSON.stringify(report.issues));
  return report.warnings.map(w => [w.code, w.modelId]);
}

test('canvas catalog checks fold aliases but preserve the case of compatible model IDs', async () => {
  for (const modality of ['video', 'image', 'audio', 'text'] as const) {
    const models = [{ ...studio, modality }];
    for (const name of ['studio-v1', 'SnowCut', ' snowcut ', 'SNOWCUT']) {
      assert.deepEqual(await warnings(name, models, studio.providerId, modality), []);
    }
    assert.deepEqual(await warnings('STUDIO-V1', models, studio.providerId, modality), [['model_not_found', 'STUDIO-V1']]);
  }
  assert.deepEqual(await warnings('snowcut', [{ ...studio, available: false }], studio.providerId),
    [['model_unavailable', studio.id]]);
  assert.deepEqual(await warnings('snowcut', [studio], studio.providerId, 'image'), [['model_not_found', 'snowcut']]);
});

test('literal IDs win over aliases and ambiguous aliases never select the first catalog row', async () => {
  const other = { ...studio, id: 'other-v1', providerId: 'other', aliases: ['snowcut'] };
  const shadow = { ...studio, id: 'shadow', aliases: [studio.id], available: false };
  for (const reverse of [false, true]) {
    const order = (models: ModelDescriptor[]) => reverse ? models.reverse() : models;
    assert.deepEqual(await warnings(studio.id, order([shadow, studio]), studio.providerId), []);
    const models = order([studio, other]);
    assert.deepEqual(await warnings('SNOWCUT', models, other.providerId), []);
    const paused = { ...other, available: false };
    assert.deepEqual(await warnings('SnowCut', [studio, paused], other.providerId), [['model_unavailable', other.id]]);
    assert.deepEqual(await warnings('snowcut', order([studio, paused])), []);
    assert.deepEqual(await warnings('SnowCut', models), [['model_not_found', 'SnowCut']]);
    const collision = order([studio, { ...other, providerId: studio.providerId, available: false }]);
    assert.deepEqual(await warnings('snowcut', collision, studio.providerId), [['model_not_found', 'snowcut']]);
  }
});

test('compatible prefixes require an exact bare ID and respect the pinned provider', async () => {
  assert.deepEqual(await warnings('edit-studio/studio-v1', [studio]), []);
  for (const name of ['edit-studio/snowcut', 'edit-studio/STUDIO-V1']) {
    assert.deepEqual(await warnings(name, [studio]), [['model_not_found', name]]);
  }
  const other = { ...studio, providerId: 'other' };
  assert.deepEqual(await warnings('edit-studio/studio-v1', [studio, other], 'other'),
    [['model_not_found', 'edit-studio/studio-v1']]);
});

test('only OpenDesign account models receive slug matching and failed catalogs retain their warning', async () => {
  const atlas: ModelDescriptor = { ...studio, providerId: 'atlascloud', providerKind: 'atlascloud' };
  const account: ModelDescriptor = {
    ...studio, id: 'opendesign:studio-v1', providerId: 'opendesign-account', providerKind: 'opendesign-account',
  };
  assert.deepEqual(await warnings('STUDIO-V1', [atlas, account], atlas.providerId), [['model_not_found', 'STUDIO-V1']]);
  assert.deepEqual(await warnings('STUDIO-V1', [account], account.providerId), []);
  assert.deepEqual(await warnings('snowcut', [atlas], atlas.providerId), []);
  const preset = { ...atlas, id: 'alibaba/happywan/text-to-video', aliases: [] };
  assert.deepEqual(await warnings('happywan-t2v', [preset], atlas.providerId), []);
  const custom = { ...studio, aliases: ['happywan-t2v'], available: false };
  assert.deepEqual(await warnings('HappyWan-T2V', [custom, preset], studio.providerId), [['model_unavailable', studio.id]]);
  assert.deepEqual(await warnings('snowcut', [account], account.providerId), []);
  assert.deepEqual(await warnings('snowcut', [], studio.providerId, 'video', [
    { providerId: studio.providerId, code: 'provider_catalog_failed', message: 'Offline' },
  ]), [['provider_catalog_failed', undefined]]);
});

test('an unpinned exact ID is present if any provider offers it, regardless of order', async () => {
  for (const [modality, id, first, second] of [
    ['text', 'gpt-4o', 'openai', 'openrouter'],
    ['image', 'flux-dev', 'fal', 'atlascloud'],
    ['video', studio.id, studio.providerId, 'atlascloud'],
    ['audio', 'voice-v1', 'studio-a', 'studio-b'],
  ] as const) {
    const a: ModelDescriptor = { ...studio, modality, id, providerId: first,
      providerKind: first === 'fal' ? 'fal' : 'openai-compatible' };
    const b: ModelDescriptor = { ...a, providerId: second,
      providerKind: second === 'atlascloud' ? 'atlascloud' : 'openai-compatible' };
    const paused = { ...b, available: false };
    for (const models of [[a, b], [b, a], [a, paused], [paused, a]]) {
      assert.deepEqual(await warnings(id, models, undefined, modality), []);
    }
    const unavailable = [['model_unavailable', id]];
    assert.deepEqual(await warnings(id, [a, paused], second, modality), unavailable);
    assert.deepEqual(await warnings(id, [{ ...a, available: false }, paused], undefined, modality), unavailable);
  }
});

test('MCP keeps unresolved provider prefixes when checking saved video models', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const deps = createDefaultMcpDeps({ projectsRoot: path.join(root, 'projects'), configPath: path.join(root, 'config.json') });
  deps.skipToolCallTracking = true;
  const { providers, projectStore: store } = deps;
  const baseUrl = 'https://studio.example.invalid/v1';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, baseUrl + '/models');
    return Response.json({ data: [{ id: studio.id, type: 'video' }] });
  });
  for (const existing of await providers.listProviders()) {
    if (existing.enabled) await providers.upsertProvider({ id: existing.id, enabled: false });
  }
  await providers.upsertProvider({ id: studio.providerId, kind: 'openai-compatible', baseUrl, apiKey: 'fixture',
    customModels: [{ ...studio, supportedModes: ['text-to-video'] }] });
  t.mock.method(providers, 'listModelsWithWarnings', async () => ({ models: [studio], warnings: [] }));
  const { project, canvas } = await store.createProject({ name: 'Prefix' });
  const args = { projectId: project.id, canvasId: canvas.id };
  for (const [model, providerId, accepted] of [
    ['edit-studio/studio-v1', undefined, true],
    ['edit-studio/snowcut', undefined, false],
    ['edit-studio/snowcut', studio.providerId, false],
    ['snowcut', studio.providerId, true],
  ] as const) {
    const binding = providers.resolveModel(model, 'video', providerId);
    if (accepted) assert.equal((await binding).model.id, studio.id);
    else await assert.rejects(binding, { name: 'ModelUnavailableError' });
    const saved = await store.updateCanvas(project.id, canvas.id, { nodes: [{
      id: 'shot', type: 'video', position: { x: 0, y: 0 },
      data: { nodeType: 'video', label: 'Shot', status: 'idle', prompt: 'Ocean', model, providerId },
    }] });
    const result = await callOpenTvMcpTool('opentv_validate_canvas', args, deps);
    assert.equal(result.isError, undefined);
    const report = result.structuredContent as Pick<CanvasValidationReport, 'warnings'>;
    const expected = accepted ? [] : [['model_not_found', model]];
    assert.deepEqual(report.warnings.map(w => [w.code, w.modelId]), expected);
    assert.deepEqual(await warnings(model, [studio], providerId), expected);
    assert.equal((await store.getCanvas(project.id, canvas.id)).revision, saved.revision);
  }
});
