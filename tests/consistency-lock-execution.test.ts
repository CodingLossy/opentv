import { createHash } from 'node:crypto';
import { findCuratedModel } from '../shared/model-presets.ts';
import { mediaHealthKey, validateCanvasNodeInputs, validateCanvasNodeMediaHealth } from '../shared/node-validation.ts';
import { planConsistency } from '../server/workflows/consistency.ts';
import { reviewModel } from '../shared/run-review.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { hasWorkflowAccount } from '../server/providers/opendesign.ts';
import { confirmRun, capturePlannedInputs, captureRunInputs, fingerprint as reviewFingerprint, reviewRun, reviewRunWithContext } from '../server/workflows/run-review.ts';
import { withReferenceDependencies } from '../shared/canvas-inputs.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { collectWorkflowConsumedMediaRefs, validateCanvasWorkflow } from '../server/mcp/canvas-validate.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';
import type { AssetRef, CanvasDocument, CanvasNode, ProjectMetadata, ModelDescriptor, ProviderConfig, StoryEntity } from '../shared/types.ts';

function image(id: string): CanvasNode {
  return { id, type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: id, status: 'idle', prompt: id } };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lock-execution-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Continuity' });
  const ids = [project.id, canvas.id] as const;
  const entities: StoryEntity[] = [{ id: 'hero', kind: 'character', name: 'Hero', description: '', visualPrompt: 'red coat', refNodeId: 'sheet' }];
  await store.updateProject(project.id, { entities });
  const consistencyLock = { locked: true, characterIds: ['hero'] };
  const sheet = image('sheet');
  const old = await store.saveAssetBuffer(project.id, { buffer: VALID_PNG_BUFFER, filename: 'old.png', kind: 'image' });
  sheet.data.outputAssets = [old];
  const save = (nodes: CanvasNode[]) => store.updateCanvas(...ids, { nodes, edges: [], consistencyLock });
  return { ids, store, save, sheet, entities, old };
}

const output = () => ({ outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }], model: 'mock' });

for (const providerId of ['atlascloud', 'opendesign-account', 'imagineart', undefined]) test(`${providerId ?? 'unbound'} video edit waits for the selected sheet refresh`, async t => {
  const { ids, store, save, sheet, entities, old } = await fixture(t);
  const clip = await store.saveAssetBuffer(ids[0], { buffer: VALID_MP4_BUFFER, filename: 'clip.mp4', kind: 'video' });
  const edit: CanvasNode = { id: 'edit', type: 'video', position: { x: 400, y: 0 }, data: { nodeType: 'video',
    status: 'idle', label: 'edit', mode: 'video-to-video', providerId, model: providerId ? undefined : 'alibaba/happywan/video-edit',
    prompt: 'rain', inputAssets: [clip] } };
  const canvas = await save([edit, sheet]);
  const report = await validateCanvasWorkflow({ canvas, entities });
  let refs: string[] = [];
  const executor = new WorkflowExecutor(store, {
    async generateImage() { return output(); },
    async generateVideo(req: { referenceImagePaths: string[] }) {
      refs = req.referenceImagePaths;
      return { outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }], model: 'mock' };
    },
  } as unknown as ProviderGatewayLike);
  const result = await executor.runWorkflow(...ids, { all: true, concurrency: 1 });
  const current = result.canvas.nodes.find(n => n.id === sheet.id)!.data.outputAssets![0];
  assert.notEqual(current.id, old.id);
  assert.deepEqual(refs, [await store.resolveAssetAbsolutePath(ids[0], current.relativePath)]);
  assert.deepEqual(report.executionLevels, [['sheet'], ['edit']]);
});

test('text-only images retain character prompts but ignore a failed sheet unless wired', async t => {
  const { ids, store, save, sheet, entities } = await fixture(t);
  const provider: ProviderConfig = { id: 'opendesign-account', kind: 'opendesign-account', name: 'Account', enabled: true, hasApiKey: true };
  const model: ModelDescriptor = { id: 'od-t2i', name: 'Scene', displayName: 'Scene', providerId: provider.id,
    providerKind: provider.kind, modality: 'image', supportedModes: ['text-to-image'], categories: ['TEXT-TO-IMAGE'],
    costTier: 'standard', available: true };
  const shot = image('shot');
  Object.assign(shot.data, { model: model.id, providerId: provider.id });
  const canvas = await save([sheet, shot]);
  const report = await validateCanvasWorkflow({ canvas, entities, models: [model], providers: [provider] });
  const calls: string[] = [];
  const executor = new WorkflowExecutor(store, {
    consistencyModels: () => [model],
    async generateImage(req: { prompt: string; consistencyImagePaths: string[] }) {
      if (req.prompt === 'sheet') throw new Error('sheet failed');
      assert.deepEqual(req.consistencyImagePaths, []);
      calls.push(req.prompt);
      return output();
    },
  } as unknown as ProviderGatewayLike);
  const result = await executor.runWorkflow(...ids, { all: true, stopOnError: false });
  assert.equal(result.canvas.nodes[1].data.status, 'completed');
  assert.match(calls[0], /Hero: red coat/);
  assert.deepEqual(report.executionLevels, [['sheet', 'shot']]);
  assert.deepEqual(report.warnings.map(w => w.code), ['consistency_images_ignored_by_model']);
  await store.updateCanvas(...ids, { edges: [{ id: 'wire', source: 'sheet', target: 'shot' }] });
  const wired = await executor.runWorkflow(...ids, { all: true, stopOnError: false });
  assert.ok(wired.job.nodeFailures?.some(f => f.nodeId === 'shot' && f.reason === 'skipped'));
  assert.equal(calls.length, 1);
});

test('cancelling the sheet skips implicit dependents, preserves the previous take and permits retry', async t => {
  const { ids, store, save, sheet, old } = await fixture(t);
  await save([sheet, image('shot')]);
  const calls: string[] = [];
  const executor = new WorkflowExecutor(store, {
    async generateImage({ prompt, signal }: { prompt: string; signal: AbortSignal }) {
      calls.push(prompt.split('\n')[0]);
      if (calls.length === 1) {
        const job = executor.listJobs(ids[0]).find(j => j.nodeId === 'sheet' && !j.finishedAt)!;
        executor.cancelJob(job.id);
        signal.throwIfAborted();
      }
      return output();
    },
  } as unknown as ProviderGatewayLike);
  const first = await executor.runWorkflow(...ids, { all: true, stopOnError: false });
  assert.deepEqual(calls, ['sheet']);
  assert.ok(first.job.nodeFailures?.some(f => f.nodeId === 'shot' && f.reason === 'skipped'));
  assert.equal(first.canvas.nodes[0].data.outputAssets?.[0].id, old.id);
  const retry = await executor.runWorkflow(...ids, { all: true });
  assert.equal(retry.job.status, 'completed');
  assert.deepEqual(calls, ['sheet', 'sheet', 'shot']);
});

test('a concurrent change to an unwired sheet stops guarded dispatch', async t => {
  const { ids, store, save, sheet } = await fixture(t);
  const { revision } = await save([sheet, image('shot')]);
  let dispatched = 0;
  const executor = new WorkflowExecutor(store, {
    checksDispatch: true,
    async generateImage(req: { beforeDispatch: () => Promise<void> }) {
      await store.updateNode(...ids, 'sheet', { data: { prompt: 'changed by author' } });
      await req.beforeDispatch();
      dispatched++;
      return output();
    },
  } as unknown as ProviderGatewayLike);
  await assert.rejects(executor.runWorkflow(...ids, { guarded: true, nodeIds: ['shot'], expectedRevision: revision }),
    { name: 'CanvasRevisionConflictError' });
  assert.equal(dispatched, 0);
  assert.equal((await store.getCanvas(...ids)).nodes[0].data.prompt, 'changed by author');
});

test('six shots use the selected historical sheet and a partial rerun preserves sibling takes', async t => {
  const { ids, store, save, sheet } = await fixture(t);
  const shots = ['street', 'cafe', 'meeting', 'letter', 'handover', 'exit'].map(image);
  await save([sheet, ...shots]);
  const calls: string[][] = [];
  const executor = new WorkflowExecutor(store, {
    async generateImage(req: { consistencyImagePaths: string[] }) {
      calls.push(req.consistencyImagePaths);
      return output();
    },
  } as unknown as ProviderGatewayLike);
  await executor.runNode(...ids, 'sheet');
  await executor.runNode(...ids, 'sheet');
  const selected = await executor.selectNodeTake(...ids, 'sheet', 0);
  const history = selected.node.data.takeHistory!;
  assert.equal(history.length, 2);
  const firstPath = history[0].outputAssets![0].relativePath;
  assert.notEqual(firstPath, history[1].outputAssets![0].relativePath);
  const expected = await store.resolveAssetAbsolutePath(ids[0], firstPath);
  calls.length = 0;
  const run = await executor.runWorkflow(...ids, { nodeIds: shots.map(n => n.id), concurrency: 3 });
  assert.deepEqual(calls, shots.map(() => [expected]));
  const rerun = await executor.runWorkflow(...ids, { nodeIds: ['letter'] });
  assert.equal(calls.length, 7);
  assert.deepEqual(calls.at(-1), [expected]);
  for (const [i, node] of rerun.canvas.nodes.entries()) {
    if (node.id === 'letter') assert.equal(node.data.takeHistory?.length, 2);
    else assert.deepEqual(node.data.outputAssets, run.canvas.nodes[i].data.outputAssets);
  }
});

test('whitespace on a locked asset does not duplicate a direct reference', async t => {
  const { save, old, entities } = await fixture(t);
  const shot = image('shot');
  shot.data.inputAssets = [old];
  shot.data.mode = 'image-to-image';
  shot.data.model = 'edit';
  shot.data.providerId = 'fal';
  const canvas = await save([shot]);
  const check = (refAssetPath: string) => validateCanvasWorkflow({ canvas, entities: [{ ...entities[0], refAssetPath }],
    models: [{ id: 'edit', name: 'edit', displayName: 'edit', modality: 'image', providerId: 'fal', providerKind: 'fal',
      available: true, categories: ['IMAGE-TO-IMAGE'], costTier: 'standard', supportedModes: ['image-to-image'] }] });
  assert.deepEqual((await check(`  ${old.relativePath}  `)).warnings, []);
  assert.deepEqual((await check('   ')).warnings, []);
  assert.deepEqual((await check('assets/other.png')).warnings.map(w => w.code), ['consistency_images_truncated_by_provider']);
});

const textOnly: ModelDescriptor = { id: 'opendesign:od-t2i', name: 'Scene', displayName: 'Scene', providerId: 'opendesign-account',
  providerKind: 'opendesign-account', modality: 'image', supportedModes: ['text-to-image'], categories: ['TEXT-TO-IMAGE'],
  costTier: 'standard', available: true };

test('account-scoped adapter resolves locked images for both single and workflow runs', async t => {
  const { ids, store, save, sheet, entities } = await fixture(t);
  const project = await store.updateProject(ids[0], { entities: [{ ...entities[0], refAssetPath: 'assets/missing.png' }] });
  const service = new ProviderService(path.join(project.rootDir, 'config.json'));
  t.mock.property(process, 'env', { OPENTV_TELEMETRY: '0', HOME: project.rootDir, USERPROFILE: project.rootDir, AMR_HOME: path.join(project.rootDir, 'amr') });
  const scopes: boolean[] = [];
  t.mock.method(service, 'listModels', async (query: { providerId: string; modality: string }) => {
    scopes.push(hasWorkflowAccount() && query.providerId === textOnly.providerId && query.modality === 'image');
    return [textOnly];
  });
  const adapter = createWorkflowProviderAdapter(service);
  const shot = image('shot');
  Object.assign(shot.data, { model: 'od-t2i', providerId: textOnly.providerId });
  await save([sheet, shot]);
  const executor = new WorkflowExecutor(store, {
    ...adapter, validateMediaBindings: undefined, isAccountImage: undefined,
    async generateImage(req: { prompt: string; consistencyImagePaths: string[] }) {
      if (req.prompt === 'sheet') throw new Error('sheet failed');
      assert.match(req.prompt, /red coat/);
      assert.deepEqual(req.consistencyImagePaths, []);
      return output();
    },
  } as unknown as ProviderGatewayLike);
  const run = await executor.runWorkflow(...ids, { all: true, stopOnError: false });
  assert.equal(run.canvas.nodes[1].data.status, 'completed');
  assert.equal((await executor.runNode(...ids, 'shot')).node.data.status, 'completed');
  assert.deepEqual(scopes, [true, true]);
});

test('guarded runNode stops before dispatch if a concurrent job replaces an unwired sheet', async t => {
  const { ids, store, save, sheet } = await fixture(t);
  const { revision } = await save([sheet, image('shot')]);
  let sent = false;
  const executor = new WorkflowExecutor(store, {
    checksDispatch: true,
    async generateImage(req: { prompt: string; beforeDispatch: () => Promise<void> }) {
      if (req.prompt === 'sheet') return output();
      await executor.runNode(...ids, 'sheet');
      await req.beforeDispatch();
      sent = true;
      return output();
    },
  } as unknown as ProviderGatewayLike);
  await assert.rejects(executor.runNode(...ids, 'shot', { guarded: true, expectedRevision: revision }),
    { name: 'CanvasRevisionConflictError' });
  assert.equal(sent, false);
});

test('locked asset whitespace is normalized in execution and non-asset paths fail preflight', async t => {
  const { ids, store, save, entities, old } = await fixture(t);
  const canvas = await save([image('shot')]);
  await store.updateProject(ids[0], { entities: [{ ...entities[0], refAssetPath: `  ${old.relativePath}  ` }] });
  const refs: string[] = [];
  const executor = new WorkflowExecutor(store, { async generateImage(req: { consistencyImagePaths: string[] }) {
    refs.push(...req.consistencyImagePaths);
    return output();
  } } as unknown as ProviderGatewayLike);
  await executor.runWorkflow(...ids, { all: true });
  assert.deepEqual(refs, [await store.resolveAssetAbsolutePath(ids[0], old.relativePath)]);
  const report = await validateCanvasWorkflow({ canvas, entities: [{ ...entities[0], refAssetPath: '  other/test.png  ' }] });
  assert.deepEqual(report.issues.map(i => i.code), ['media_input_corrupt']);
});

test('an idle locked sheet warns only when scheduled with the text-only shot', async t => {
  const { save, entities } = await fixture(t);
  const shot = image('s1');
  Object.assign(shot.data, { model: 'od-t2i', providerId: textOnly.providerId });
  const canvas = await save([image('sheet'), shot]);
  const options = { canvas, entities, models: [textOnly] };
  const full = await validateCanvasWorkflow(options);
  assert.deepEqual(full.executionLevels, [['sheet', 's1']]);
  assert.deepEqual(full.warnings.map(w => [w.nodeId, w.code]), [['s1', 'consistency_images_ignored_by_model']]);
  const partial = await validateCanvasWorkflow({ ...options, nodeIds: ['s1'] });
  assert.deepEqual(partial.warnings, []);
});

test('short account image names agree in scheduling and run review', async t => {
  const { ids, store, save, sheet, entities } = await fixture(t);
  const shot = image('shot');
  Object.assign(shot.data, { model: 'od-t2i', providerId: textOnly.providerId });
  const canvas = await save([sheet, shot]);
  const project = await store.updateProject(ids[0], { entities: [{ ...entities[0], refAssetPath: 'assets/missing.png' }] });
  const report = await validateCanvasWorkflow({ canvas, entities, models: [textOnly] });
  assert.deepEqual(report.executionLevels, [['sheet', 'shot']]);
  await captureRunInputs(store, project, canvas, shot, undefined, undefined, textOnly);
});

test('model-only fal catalog warns about ignored references before truncation', async t => {
  const { save, sheet, entities } = await fixture(t);
  const shot = image('shot');
  Object.assign(shot.data, { model: 'fal-text', providerId: 'fal' });
  const canvas = await save([sheet, shot]);
  const report = await validateCanvasWorkflow({ canvas, entities: [{ ...entities[0], refAssetPath: 'assets/second.png' }],
    models: [{ ...textOnly, id: 'fal-text', providerKind: 'fal', providerId: 'fal' }] });
  assert.deepEqual(report.warnings.map(w => w.code), ['consistency_images_ignored_by_model']);
});

test('sparse graph nodes retain implicit image dependencies', async t => {
  const { save, sheet, entities } = await fixture(t);
  const canvas = await save([sheet]);
  canvas.nodes.push({ id: 'shot', type: 'image' } as CanvasNode);
  assert.equal(withReferenceDependencies(canvas, entities).edges[0].source, 'sheet');
});

test('R15: text-only image take fingerprint matches run-review reuse after execution', async t => {
  const { ids, store, save, sheet, entities } = await fixture(t);
  const shot = image('shot');
  Object.assign(shot.data, { model: 'od-t2i', providerId: textOnly.providerId });
  await save([sheet, shot]);
  const executor = new WorkflowExecutor(store, {
    consistencyModels: () => [textOnly],
    async generateImage() {
      return { ...output(), model: 'od-t2i', providerId: textOnly.providerId };
    },
  } as unknown as ProviderGatewayLike);
  const run = await executor.runWorkflow(...ids, { nodeIds: ['shot'] });
  const savedShot = run.canvas.nodes.find(n => n.id === 'shot')!;
  const project = await store.getProject(ids[0]);
  const reviewSnap = await captureRunInputs(store, project, run.canvas, savedShot, undefined, undefined, textOnly, false, [textOnly]);
  assert.equal(reviewSnap.files.length, 0);
  const review = await reviewRun(
    store, ids[0], ids[1], { nodeIds: ['shot'] }, run.canvas.revision!, [textOnly], () => true,
    { async listProviders() { return []; } } as unknown as ProviderService,
  );
  assert.equal(review.rows.find(r => r.id === 'shot')?.state, 'reuse');
  assert.ok(savedShot.data.takeHistory?.[0]?.inputFingerprint);
  assert.equal(reviewFingerprint(reviewSnap).length, 64);
  assert.equal(entities.length, 1);
});

test('R16: cold cache fetches pinned non-account image provider catalog once to match warm cache', async t => {
  const { ids, store, save, sheet } = await fixture(t);
  const falTextOnly: ModelDescriptor = { ...textOnly, id: 'fal-t2i', providerId: 'fal', providerKind: 'fal' };
  const shot = image('shot');
  Object.assign(shot.data, { model: 'fal-t2i', providerId: 'fal' });
  await save([sheet, shot]);
  const queries: Array<{ providerId?: string; modality?: string }> = [];
  const executor = new WorkflowExecutor(store, {
    consistencyModels: () => undefined,
    async listModels(query: { providerId?: string; modality?: string }) {
      queries.push(query);
      return [falTextOnly];
    },
    async generateImage(req: { prompt: string; consistencyImagePaths: string[] }) {
      if (req.prompt === 'sheet') throw new Error('sheet failed');
      assert.deepEqual(req.consistencyImagePaths, []);
      return output();
    },
  } as unknown as ProviderGatewayLike);
  const result = await executor.runWorkflow(...ids, { all: true, stopOnError: false });
  assert.equal(result.canvas.nodes.find(n => n.id === 'shot')?.data.status, 'completed');
  assert.deepEqual(queries.map(q => [q.providerId, q.modality]), [['fal', 'image']]);
});

test('R17: ambiguous duplicate model IDs across providers yield order-independent preflight results', async t => {
  const { save, sheet, entities } = await fixture(t);
  const falScene: ModelDescriptor = { ...textOnly, id: 'scene', providerId: 'fal', providerKind: 'fal', supportedModes: ['text-to-image'] };
  const wsScene: ModelDescriptor = { ...textOnly, id: 'scene', providerId: 'wavespeed', providerKind: 'wavespeed', supportedModes: ['text-to-image', 'image-to-image'], categories: ['IMAGE-TO-IMAGE'] };
  const shot = image('shot');
  shot.data.model = 'scene';
  const canvas = await save([sheet, shot]);
  const first = await validateCanvasWorkflow({ canvas, entities, models: [falScene, wsScene] });
  const second = await validateCanvasWorkflow({ canvas, entities, models: [wsScene, falScene] });
  assert.deepEqual(first.executionLevels, [['sheet'], ['shot']]);
  assert.deepEqual(second.executionLevels, [['sheet'], ['shot']]);
  assert.deepEqual(first.warnings, []);
  assert.deepEqual(second.warnings, []);
});

test('R18: external URL locked refAssetPath fails preflight with media_input_corrupt unless ignored', async t => {
  const { save, entities } = await fixture(t);
  const shot = image('shot');
  const upscale = image('up');
  upscale.data.mode = 'upscale';
  const t2iShot = image('t2i');
  Object.assign(t2iShot.data, { model: 'od-t2i', providerId: textOnly.providerId });
  const badEntities: StoryEntity[] = [{ ...entities[0], refNodeId: undefined, refAssetPath: 'https://example.invalid/pic.png' }];
  const canvasShot = await save([shot]);
  const reportShot = await validateCanvasWorkflow({ canvas: canvasShot, entities: badEntities });
  assert.equal(reportShot.valid, false);
  assert.deepEqual(reportShot.issues.map(i => i.code), ['media_input_corrupt']);
  const canvasT2i = await save([t2iShot]);
  const reportT2i = await validateCanvasWorkflow({ canvas: canvasT2i, entities: badEntities, models: [textOnly] });
  assert.equal(reportT2i.valid, true);
  assert.deepEqual(reportT2i.issues, []);
});

const scene: ModelDescriptor = { ...textOnly, id: 'scene', providerKind: 'fal', providerId: 'fal' };

test('compatible text-only shots stay reusable even when the sheet is scheduled again', async t => {
  const { ids, store, save, sheet } = await fixture(t);
  const provider: ProviderConfig = { id: 'studio', kind: 'openai-compatible', enabled: true, name: 'Studio', baseUrl: 'https://studio.invalid/v1' };
  const model = { ...scene, providerKind: provider.kind, providerId: provider.id };
  const shot = image('shot');
  Object.assign(shot.data, { model: model.id, providerId: provider.id });
  await save([sheet, shot]);
  const listProviders = async () => [provider];
  const executor = new WorkflowExecutor(store, {
    consistencyModels: () => [model], consistencyProviders: listProviders,
    async generateImage(req: { consistencyImagePaths: string[] }) {
      assert.deepEqual(req.consistencyImagePaths, []);
      return { ...output(), model: model.id, providerId: provider.id };
    },
  } as unknown as ProviderGatewayLike);
  const { canvas } = await executor.runNode(...ids, 'shot');
  for (const nodeIds of [['shot'], ['sheet', 'shot']]) {
    const review = await reviewRun(store, ...ids, { nodeIds }, canvas.revision!, [model], () => true,
      { listProviders } as unknown as ProviderService);
    assert.equal(review.rows.find(row => row.id === 'shot')?.state, 'reuse');
  }
});

test('partial image cache refreshes once without duplicating existing model matches', async t => {
  const { ids, store, save, sheet } = await fixture(t);
  const other = { ...scene, id: 'other', aliases: ['OLD'] };
  const shots = ['scene', 'old', 'scene'].map((model, i) => {
    const shot = image('shot' + i);
    Object.assign(shot.data, { model, providerId: 'fal' });
    return shot;
  });
  await save([sheet, ...shots]);
  let queries = 0;
  const executor = new WorkflowExecutor(store, {
    consistencyModels: () => [other],
    async listModels() { queries++; return [scene, other]; },
    async generateImage(req: { prompt: string }) {
      if (req.prompt === 'sheet') throw new Error('failed sheet');
      return output();
    },
  } as unknown as ProviderGatewayLike);
  const result = await executor.runWorkflow(...ids, { all: true, stopOnError: false });
  assert.equal(queries, 1);
  assert.ok(result.canvas.nodes.slice(1).every(n => n.data.status === 'completed'));
  await executor.runNode(...ids, 'shot1');
  assert.equal(queries, 1);
});

test('exact image IDs precede case-insensitive aliases in both scheduling and review', async t => {
  const { save, sheet, entities } = await fixture(t);
  const alias: ModelDescriptor = { ...scene, id: 'other', aliases: ['SCENE'], providerKind: 'wavespeed', providerId: 'wavespeed',
    supportedModes: ['image-to-image'], categories: ['IMAGE-TO-IMAGE'] };
  const shot = image('shot');
  shot.data.model = 'scene';
  const canvas = await save([sheet, shot]);
  for (const models of [[alias, scene], [scene, alias]]) {
    const report = await validateCanvasWorkflow({ canvas, entities, models });
    assert.deepEqual(report.executionLevels, [['sheet', 'shot']]);
    assert.deepEqual(report.warnings.map(w => w.code), ['consistency_images_ignored_by_model']);
    assert.equal(reviewModel(shot, models), scene);
  }
  const onlyAlias = await validateCanvasWorkflow({ canvas, entities, models: [alias] });
  assert.deepEqual(onlyAlias.executionLevels, [['sheet'], ['shot']]);
  assert.deepEqual(onlyAlias.warnings, []);
  assert.equal(reviewModel(shot, [alias]), alias);
});

test('text-only reuse ignores changed locked images but tracks the character prompt', async t => {
  const { ids, store, save, sheet, entities, old } = await fixture(t);
  const shot = image('shot');
  Object.assign(shot.data, { model: scene.id, providerId: scene.providerId });
  const update = (refAssetPath: string, visualPrompt = 'red coat', refNodeId = 'sheet') =>
    store.updateProject(ids[0], { entities: [{ ...entities[0], refAssetPath, refNodeId, visualPrompt }] });
  await update(old.relativePath);
  await save([sheet, image('alternate'), shot]);
  const executor = new WorkflowExecutor(store, {
    consistencyModels: () => [scene],
    async generateImage(req: { prompt: string; consistencyImagePaths: string[] }) {
      assert.match(req.prompt, /Hero: red coat/);
      assert.deepEqual(req.consistencyImagePaths, []);
      return { ...output(), model: scene.id, providerId: scene.providerId };
    },
  } as unknown as ProviderGatewayLike);
  const { canvas } = await executor.runNode(...ids, 'shot');
  const review = () => reviewRun(store, ...ids, { nodeIds: ['shot'] }, canvas.revision!, [scene], () => true, {} as ProviderService);
  const original = await review();
  assert.equal(original.rows[0].state, 'reuse');
  await update('assets/new.png');
  assert.equal((await review()).rows[0].state, 'reuse');
  await update('assets/new.png', 'red coat', 'alternate');
  assert.equal((await review()).signature, original.signature);
  await update('assets/new.png', 'blue coat', 'alternate');
  assert.equal((await review()).rows[0].state, 'run');
});

// Ordered refAssetPath and refNodeId digests captured with 9092de77 before the lock policy changed.
const legacyFiles = ['d5b2abade101fbee07f8457e1a206cb203a43ee586f03e803756b5208d2273f0',
  'b1ff9c8ea3a780bad09b346c423d2d0e46815926879b18e841d928376a946640'];
function legacyTake(project: ProjectMetadata, canvas: CanvasDocument, node: CanvasNode, asset: AssetRef, fileCount = 1) {
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const media = createHash('sha256').update(asset.kind === 'video' ? VALID_MP4_BUFFER : VALID_PNG_BUFFER).digest('hex');
  const files = legacyFiles.slice(legacyFiles.length - fileCount);
  if (asset.kind === 'video') files.unshift(media);
  const { status: _status, outputAssets: _outputs, ...request } = node.data;
  const key = hash([project.id, canvas.id, node.id, request, [], project.aspectRatio,
    project.entities, canvas.consistencyLock, files]);
  return { inputFingerprint: hash([key, [[asset.id, asset.relativePath, media]]]) };
}

for (const count of [0, 1, 2]) test('unchanged text-only takes reuse full metadata with locked file count ' + count, async t => {
  const { ids, store, save, sheet, old } = await fixture(t);
  const shot = image('shot');
  Object.assign(shot.data, { model: scene.id, providerId: scene.providerId });
  if (count === 2) {
    const extra = await store.saveAssetBuffer(ids[0], { filename: 'extra.png', kind: 'image',
      buffer: Buffer.concat([VALID_PNG_BUFFER, Buffer.from('other')]) });
    const hero = (await store.getProject(ids[0])).entities![0];
    await store.updateProject(ids[0], { entities: [{ ...hero, refAssetPath: extra.relativePath }] });
  }
  const project = await store.getProject(ids[0]);
  const initial = await save([sheet, shot]);
  const hashes = legacyTake(project, initial, shot, old, count);
  Object.assign(shot.data, { status: 'completed', outputAssets: [old], activeTakeIndex: 0,
    takeHistory: [{ id: 'old-take', modelId: scene.id, providerId: scene.providerId, outputAssets: [old], ...hashes }] });
  const canvas = await save([sheet, shot]);
  const review = () => reviewRun(store, ...ids, { nodeIds: ['shot'] }, canvas.revision!, [scene], () => true, {} as ProviderService);
  assert.equal((await review()).rows[0].state, 'reuse');
  await store.updateProject(ids[0], { entities: [{ ...project.entities![0], visualPrompt: 'new outfit' }] });
  assert.equal((await review()).rows[0].state, 'run');
});

const studio: ProviderConfig = { id: 'studio', name: 'Studio', kind: 'openai-compatible', enabled: true, baseUrl: 'https://studio.invalid/v1' };
const studioScene: ModelDescriptor = { ...scene, providerId: studio.id, providerKind: studio.kind };

test('lock policy follows compatible aliases before global presets, including prefixed IDs', async t => {
  const { save, sheet, entities } = await fixture(t);
  const shot = image('shot');
  const custom = { ...studioScene, id: 'custom', aliases: ['nano-banana-3'] };
  const canonical: ModelDescriptor = { ...studioScene, id: 'google/nano-banana-3/text-to-image', supportedModes: ['image-to-image'] };
  for (const model of ['nano-banana-3', 'studio/custom']) {
    Object.assign(shot.data, { model, providerId: studio.id });
    const canvas = await save([sheet, shot]);
    assert.equal(reviewModel(shot, [canonical, custom]), custom);
    assert.deepEqual(withReferenceDependencies(canvas, entities, [canonical, custom], [studio]).edges, []);
  }
});

test('lock policy resolves unpinned shots with cold and warm catalogs', async t => {
  const { save, sheet, store, ids } = await fixture(t);
  const shot = image('shot');
  shot.data.model = studioScene.id;
  const canvas = await save([sheet, shot]);
  for (const cached of [[], [studioScene]]) {
    const plan = await planConsistency(canvas, await store.getProject(ids[0]), new Set(['shot']), {
      consistencyModels: () => cached, consistencyProviders: async () => [studio], listModels: async () => [studioScene],
    } as unknown as ProviderGatewayLike, {});
    assert.equal(plan.ignored.has('shot'), true);
    assert.deepEqual(plan.dependencies.edges, []);
  }
});

test('lock policy preserves references until AtlasCloud ownership or account capability is known', async t => {
  const { save, sheet, entities, store, ids } = await fixture(t);
  const shot = image('shot');
  Object.assign(shot.data, { model: 'google/nano-banana-3/text-to-image', providerId: 'atlascloud' });
  const canvas = await save([sheet, shot]);
  const atlas: ProviderConfig = { id: 'atlascloud', name: 'Atlas', kind: 'atlascloud', enabled: true, hasApiKey: false };
  const fallback = { ...textOnly, id: 'opendesign:nano-banana-3' };
  const edges = (models: ModelDescriptor[], hasApiKey = false) => withReferenceDependencies(canvas, entities, models, [{ ...atlas, hasApiKey }]).edges.length;
  assert.equal(edges([]), 1);
  assert.equal(edges([{ ...fallback, supportedModes: ['image-to-image'] }]), 1);
  assert.equal(edges([fallback]), 0);
  assert.equal(edges([], true), 0);
  const project = await store.getProject(ids[0]);
  for (const editable of [true, false]) {
    const plan = await planConsistency(canvas, project, new Set(['shot']), {
      consistencyProviders: async () => [atlas],
      consistencyModels: () => [fallback],
      listModels: async () => [editable ? { ...fallback, supportedModes: ['image-to-image'] } : fallback],
    } as unknown as ProviderGatewayLike, {});
    assert.equal(plan.ignored.has('shot'), !editable);
    assert.equal(plan.dependencies.edges.length, Number(editable));
  }
});

test('lock policy distinguishes implicit compatible edits from image-to-video on the same model', async t => {
  const { save, sheet, entities, old } = await fixture(t);
  const edit: ModelDescriptor = { ...studioScene, modality: 'video', id: 'edit', supportedModes: ['video-to-video', 'image-to-video'],
    compatible: { source: 'manual', declared: { maxInputVideos: 1 }, protocol: 'openai-videos' }, capabilities: { maxInputVideos: 1 } };
  const shot = image('shot');
  shot.type = 'video';
  Object.assign(shot.data, { nodeType: 'video', model: edit.id, providerId: studio.id, inputAssets: [old, { ...old, id: 'video', kind: 'video', relativePath: 'assets/v.mp4' }] });
  const edges = async () => withReferenceDependencies(await save([sheet, shot]), entities, [edit], [studio]).edges.length;
  assert.equal(await edges(), 0);
  const canvas = await save([sheet, shot]);
  const refs = collectWorkflowConsumedMediaRefs(canvas, { nodeIds: ['shot'], entities, models: [edit], providers: [studio] });
  assert.deepEqual(refs.map(ref => ref.kind), ['video', 'image']);
  shot.data.inputAssets = [old];
  assert.equal(await edges(), 1);
});

test('video-only review carries the channel into confirmation and keeps it out of the public review', async t => {
  const { ids, store, save, sheet } = await fixture(t);
  const node: CanvasNode = { id: 'video', type: 'video', position: { x: 0, y: 0 }, data: {
    label: 'Video', nodeType: 'video', status: 'idle', mode: 'text-to-video', model: 'video', providerId: studio.id, prompt: 'sky',
  } };
  const canvas = await save([sheet, node]);
  const { review, channels } = await reviewRunWithContext(store, ...ids, { nodeIds: ['video'] }, canvas.revision!, [],
    () => true, { listProviders: async () => [studio] } as unknown as ProviderService);
  assert.deepEqual(channels, [studio]);
  assert.deepEqual(Object.keys(review).sort(), ['rows', 'signature']);
});

for (const self of [true, false]) test('legacy sheet digest is verified for ' + (self ? 'the sheet' : 'its ancestor'), async t => {
  const { ids, store, save, sheet, old } = await fixture(t);
  const shot = self ? sheet : image('ancestor');
  Object.assign(shot.data, { model: scene.id, providerId: scene.providerId });
  const project = await store.getProject(ids[0]);
  const initial = await save(self ? [sheet] : [shot, sheet]);
  const edges = self ? [] : [{ id: 'wire', source: shot.id, target: sheet.id }];
  const hashes = legacyTake(project, initial, shot, old);
  Object.assign(shot.data, { status: 'completed', outputAssets: [old], activeTakeIndex: 0,
    takeHistory: [{ id: 'legacy', modelId: scene.id, providerId: scene.providerId, outputAssets: [old], ...hashes }] });
  const canvas = await store.updateCanvas(...ids, { nodes: self ? [sheet] : [shot, sheet], edges });
  const review = await reviewRun(store, ...ids, { nodeIds: [shot.id] }, canvas.revision!, [scene], () => true, {} as ProviderService);
  assert.equal(review.rows[0].state, 'reuse');
});

const editor: ModelDescriptor = { ...studioScene, id: 'custom', aliases: ['nano-banana-3'],
  compatible: { source: 'manual', protocol: 'openai-images-edit', declared: { protocol: 'openai-images-edit' } },
  supportedModes: ['text-to-image', 'image-to-image'], categories: ['IMAGE-TO-IMAGE'], supportsReferenceImages: true };

for (const model of ['nano-banana-3', 'target']) test('unbound route preserves editor references for ' + model, async t => {
  const { save, sheet, store, ids } = await fixture(t);
  const shot = image('shot');
  shot.data.model = model;
  const canvas = await save([sheet, shot]);
  const cached = model === 'target' ? { ...scene, aliases: [model] } : { ...textOnly, id: 'opendesign:nano-banana-3' };
  const selected = model === 'target' ? { ...editor, id: model } : editor;
  const sent: number[] = [];
  const gateway = {
    consistencyProviders: async () => [studio], consistencyModels: () => [cached],
    listModels: async ({ providerId }: { providerId?: string }) => providerId ? [cached] : [cached, selected],
    async generateImage(req: { consistencyImagePaths: string[] }) {
      sent.push(req.consistencyImagePaths.length);
      return output();
    },
  } as unknown as ProviderGatewayLike;
  const plan = await planConsistency(canvas, await store.getProject(ids[0]), new Set(['shot']), gateway, {});
  assert.equal(plan.ignored.has('shot'), false);
  assert.equal(plan.dependencies.edges.length, 1);
  assert.equal(reviewModel(shot, [cached, selected]), selected);
  await new WorkflowExecutor(store, gateway).runNode(...ids, shot.id);
  assert.deepEqual(sent, [1]);
});

test('a catalog failure warning cannot authorize ignoring an unbound image', async t => {
  const { save, sheet, store, ids } = await fixture(t);
  const shot = image('shot');
  shot.data.model = 'target';
  const canvas = await save([sheet, shot]);
  const project = await store.getProject(ids[0]);
  const service = new ProviderService(path.join(project.rootDir, 'config.json'));
  const partial = { models: [{ ...studioScene, aliases: ['target'] }],
    warnings: [{ providerId: 'other', code: 'provider_catalog_failed', message: 'offline' }] };
  t.mock.method(service, 'alternativeCatalog', () => partial);
  t.mock.method(service, 'listModelsWithWarnings', async () => partial);
  t.mock.method(service, 'listProviders', async () => [studio]);
  const plan = await planConsistency(canvas, project, new Set(['shot']), createWorkflowProviderAdapter(service), {});
  assert.equal(plan.ignored.size, 0);
  assert.equal(plan.dependencies.edges.length, 1);
});

test('partial image catalogs keep missing sheet diagnostics in both node checks', async t => {
  const { save, sheet, old, entities } = await fixture(t);
  const shot = image('shot');
  shot.data.model = 'target';
  const canvas = await save([sheet, shot]);
  const opts = {
    entities, models: [{ ...studioScene, aliases: ['target'] }], providers: [studio],
    catalogWarnings: [{ providerId: 'offline', code: 'provider_catalog_failed' as const, message: 'offline' }],
    mediaHealth: { [mediaHealthKey('image', old.relativePath)]: { kind: 'image' as const, relativePath: old.relativePath, reason: 'missing' as const } },
  };
  for (const validate of [validateCanvasNodeMediaHealth, validateCanvasNodeInputs]) {
    assert.equal(validate(canvas, shot, opts)?.code, 'media_input_missing');
    assert.equal(validate(canvas, shot, { ...opts, catalogWarnings: [] }), null);
    assert.equal(validate(canvas, shot, { ...opts, overrides: { providerId: studio.id } }), null);
  }
});

for (const video of [false, true]) test('partial catalogs keep unpinned sheets in review, confirmation and MCP planning, video=' + video, async t => {
  const { store, ids, sheet, old, entities } = await fixture(t);
  const shot = image('shot');
  shot.data.model = 'target';
  if (video) {
    const clip = await store.saveAssetBuffer(ids[0], { buffer: VALID_MP4_BUFFER, filename: 'clip.mp4', kind: 'video' });
    shot.type = 'video';
    Object.assign(shot.data, { nodeType: 'video', mode: 'video-to-video', inputAssets: [clip] });
  }
  const other = image('other');
  const direct = await store.saveAssetBuffer(ids[0], { buffer: VALID_PNG_BUFFER, filename: 'direct.png', kind: 'image' });
  Object.assign(other.data, { providerId: studio.id, model: studioScene.id, inputAssets: [direct] });
  const canvas = await store.updateCanvas(...ids, { nodes: [sheet, shot, other],
    edges: [{ id: 'wire', source: 'other', target: 'sheet' }], consistencyLock: { locked: true, characterIds: ['hero'] } });
  const edit: ModelDescriptor = { ...studioScene, modality: 'video', id: 'edit', aliases: ['target'], supportedModes: ['video-to-video'],
    compatible: { source: 'manual', declared: { maxInputVideos: 1 }, protocol: 'openai-videos' }, capabilities: { maxInputVideos: 1 } };
  const models = video ? [edit, studioScene, editor] : [{ ...studioScene, aliases: ['target'] }, editor];
  const providers = [studio, { ...studio, id: 'offline' }];
  const catalogWarnings = [{ providerId: 'offline', code: 'provider_catalog_failed' as const, message: 'offline' }];
  const review = () => reviewRunWithContext(store, ...ids, { nodeIds: ['shot', 'other'] }, canvas.revision!, models, () => true,
    { listProviders: async () => providers } as ProviderService, catalogWarnings);
  const { review: first } = await review();
  await writeFile(await store.resolveAssetAbsolutePath(ids[0], old.relativePath), Buffer.concat([VALID_PNG_BUFFER, Buffer.from('new')]));
  const { review: next, channels, unresolved } = await review();
  const project = await store.getProject(ids[0]);
  const confirm = (signature: string) => confirmRun(next, { signature, selections: { other: 0 } }, canvas, models, project, channels, unresolved);
  assert.throws(() => confirm(first.signature), /Recheck/);
  assert.deepEqual(confirm(next.signature).nodeIds, ['shot', 'other']);
  const opts = { canvas, entities, models, providers, catalogWarnings };
  const report = await validateCanvasWorkflow(opts);
  assert.deepEqual(report.executionLevels, [['other'], ['sheet'], ['shot']]);
  assert.ok(!report.warnings.some(w => w.code === 'consistency_images_ignored_by_model' && w.nodeId === 'shot'));
  const refs = collectWorkflowConsumedMediaRefs(canvas, { ...opts, nodeIds: ['shot'] });
  assert.deepEqual(refs.filter(ref => ref.kind === 'image').map(ref => ref.relativePath), [old.relativePath]);
});

test('direct image validation uses pinned local aliases before global aliases', async t => {
  const { save, old } = await fixture(t);
  const shot = image('shot');
  Object.assign(shot.data, { providerId: studio.id, model: 'nano-banana-3', inputAssets: [old] });
  const canvas = await save([shot]);
  const models = [{ ...studioScene, id: 'google/nano-banana-3/text-to-image' }, editor];
  for (const catalog of [models, [...models].reverse()]) {
    const report = await validateCanvasWorkflow({ canvas, models: catalog, providers: [studio] });
    assert.deepEqual(report.issues, []);
  }
});

test('editor choice binds the bytes of the locked sheet to confirmation', async t => {
  const { save, old, store, ids, sheet } = await fixture(t);
  const shot = image('shot');
  const direct = await store.saveAssetBuffer(ids[0], { buffer: VALID_PNG_BUFFER, filename: 'direct.png', kind: 'image' });
  Object.assign(shot.data, { providerId: studio.id, model: studioScene.id, inputAssets: [direct] });
  const canvas = await save([sheet, shot]);
  const models = [studioScene, editor];
  const review = () => reviewRun(store, ...ids, { nodeIds: ['shot'] }, canvas.revision!, models, () => true,
    { listProviders: async () => [studio] } as ProviderService);
  const first = await review();
  assert.equal(first.rows[0].choices[0]?.model, editor.id);
  await writeFile(await store.resolveAssetAbsolutePath(ids[0], old.relativePath), Buffer.concat([VALID_PNG_BUFFER, Buffer.from('new')]));
  const next = await review();
  const project = await store.getProject(ids[0]);
  const confirm = (signature: string) => confirmRun(next, { signature, selections: { shot: 0 } }, canvas, models, project, [studio]);
  assert.throws(() => confirm(first.signature), /Recheck/);
  assert.deepEqual(confirm(next.signature).nodeIds, ['shot']);
});

test('single-image video limit applies without model discovery or diagnostics', async t => {
  const { save, old, sheet, entities } = await fixture(t);
  const shot = image('shot');
  shot.type = 'video';
  Object.assign(shot.data, { nodeType: 'video', providerId: 'fal', model: 'clip', mode: 'reference-to-video',
    inputAssets: [{ ...old, relativePath: 'assets/direct.png' }] });
  const canvas = await save([sheet, shot]);
  const direct = { ...shot, data: { ...shot.data, inputAssets: [old, ...shot.data.inputAssets!] } };
  assert.equal(validateCanvasNodeInputs(undefined, direct)?.code, 'video_ref_single_image');
  for (const checkModels of [false, true]) {
    const report = await validateCanvasWorkflow({ canvas, nodeIds: ['shot'], entities, models: [], checkModels });
    assert.equal(report.issues.filter(i => i.code === 'video_ref_single_image').length, 1);
  }
});

test('unlocked fal still checks direct references and graph-driven engines keep their own limits', async t => {
  const { save, old, sheet, entities } = await fixture(t);
  const shot = image('shot');
  shot.type = 'video';
  const direct = { ...old, relativePath: 'assets/direct.png' };
  Object.assign(shot.data, { nodeType: 'video', model: 'clip', mode: 'reference-to-video', inputAssets: [direct, old] });
  const canvas = await save([sheet, shot]);
  for (const engine of ['comfyui', 'freevideo', 'fal']) {
    const kind = engine === 'fal' ? 'fal' : 'local-video';
    const provider: ProviderConfig = { id: kind, name: kind, kind, enabled: true, notes: 'engine=' + engine };
    const model: ModelDescriptor = { ...scene, id: 'clip', modality: 'video', providerId: kind, providerKind: kind,
      categories: ['REFERENCE-TO-VIDEO'], supportedModes: ['reference-to-video'] };
    const graph = { ...canvas, consistencyLock: { ...canvas.consistencyLock!, locked: engine !== 'fal' },
      nodes: [sheet, { ...shot, data: { ...shot.data, providerId: kind } }] };
    const opts = { entities, models: [model], providers: [provider] };
    const expected = engine === 'fal' ? 'video_ref_single_image' : undefined;
    assert.equal(validateCanvasNodeInputs(graph, graph.nodes[1], opts)?.code, expected);
    const report = await validateCanvasWorkflow({ canvas: graph, nodeIds: ['shot'], ...opts });
    assert.deepEqual(report.issues.map(i => i.code), expected ? [expected] : []);
  }
});

test('an unbound video alias cannot hide an exact native route and a failed refresh keeps the sheet', async t => {
  const { store, save, sheet, ids } = await fixture(t);
  const shot = image('shot');
  shot.type = 'video';
  Object.assign(shot.data, { nodeType: 'video', mode: 'video-to-video', model: 'target' });
  const canvas = await save([sheet, shot]);
  const alias: ModelDescriptor = { ...studioScene, modality: 'video', aliases: ['target'] };
  const native: ModelDescriptor = { ...alias, providerKind: 'atlascloud', providerId: 'atlascloud', id: 'target' };
  for (const failed of [true, false]) {
    let calls = 0;
    const plan = await planConsistency(canvas, await store.getProject(ids[0]), new Set([shot.id]), {
      consistencyModels: () => [alias], listModels: async () => {
        calls++;
        if (failed) throw new Error('catalog unavailable');
        return [alias, native];
      },
    } as unknown as ProviderGatewayLike, {});
    assert.equal(calls, 1);
    assert.equal(plan.dependencies.edges.length, 1);
  }
});

test('an unpinned Atlas edit alias retains the native route with a same-name compatible model', async t => {
  const { save, sheet, old, entities } = await fixture(t);
  const shot = image('shot');
  const id = 'nano-banana-3-edit';
  shot.data.model = id;
  const native = findCuratedModel(id)!;
  const models = [native, { ...studioScene, id }];
  const providers: ProviderConfig[] = [studio, { id: 'atlascloud', kind: 'atlascloud', enabled: true, name: 'Atlas', hasApiKey: true }];
  assert.equal(reviewModel(shot, models), native);
  assert.equal(withReferenceDependencies(await save([sheet, shot]), entities, models, providers).edges.length, 1);
  shot.data.inputAssets = [old];
  assert.equal(validateCanvasNodeInputs(undefined, shot, { models, providers }), null);
});

test('a failed unbound lookup cannot erase the pinned channel of another shot', async t => {
  const { save, sheet, store, ids } = await fixture(t);
  const shot = image('shot');
  Object.assign(shot.data, { providerId: studio.id, model: studioScene.id });
  const other = image('other');
  other.data.model = 'scene-alias';
  const canvas = await save([sheet, shot, other]);
  const plan = await planConsistency(canvas, await store.getProject(ids[0]), new Set(['shot', 'other']), {
    consistencyModels: () => [{ ...studioScene, aliases: ['scene-alias'] }], consistencyProviders: async () => [studio],
    consistencyCatalog: async () => [], listModels: async () => [studioScene],
  } as unknown as ProviderGatewayLike, {});
  assert.deepEqual([...plan.ignored], ['shot']);
  assert.deepEqual(plan.dependencies.edges.map(e => e.target), ['other']);
});

test('a new take cannot follow a change of character-sheet ancestry in either direction', async t => {
  const { ids, store, save, sheet } = await fixture(t);
  const shot = image('shot');
  Object.assign(shot.data, { model: editor.id, providerId: studio.id });
  await save([sheet, shot]);
  const listProviders = async () => [studio];
  const executor = new WorkflowExecutor(store, {
    consistencyModels: () => [editor], consistencyProviders: listProviders,
    async generateImage() { return { ...output(), model: editor.id, providerId: studio.id }; },
  } as unknown as ProviderGatewayLike);
  const state = async (canvas: CanvasDocument) => (await reviewRun(store, ...ids, { nodeIds: ['shot'] },
    canvas.revision!, [editor], () => true, { listProviders } as ProviderService)).rows[0].state;
  assert.equal(await state((await executor.runNode(...ids, 'shot')).canvas), 'reuse');
  const linked = await store.updateCanvas(...ids, { edges: [{ id: 'back', source: 'shot', target: 'sheet' }] });
  assert.equal(await state(linked), 'run');
  assert.equal(await state((await executor.runNode(...ids, 'shot')).canvas), 'reuse');
  assert.equal(await state(await store.updateCanvas(...ids, { edges: [] })), 'run');
});

for (const id of [undefined, '', '   ', studioScene.id]) test('failed sheet with compatible default ' + JSON.stringify(id), async t => {
  const { ids, store, save, sheet, entities, old } = await fixture(t);
  const shot = image('shot');
  shot.data.providerId = studio.id;
  if (id !== undefined) shot.data.model = id;
  const canvas = await save([sheet, shot]);
  const listProviders = async () => [{ ...studio, defaultImageModel: studioScene.id }];
  const providers = await listProviders();
  const models = [studioScene];
  const report = await validateCanvasWorkflow({ canvas, entities, models, providers });
  const executor = new WorkflowExecutor(store, {
    consistencyProviders: listProviders, listModels: async () => models,
    async generateImage(req: { prompt: string; consistencyImagePaths: string[] }) {
      if (req.prompt === 'sheet') throw new Error('sheet failed');
      assert.match(req.prompt, /Hero: red coat/);
      assert.deepEqual(req.consistencyImagePaths, []);
      return { ...output(), model: studioScene.id, providerId: studio.id };
    },
  } as unknown as ProviderGatewayLike);
  const result = await executor.runWorkflow(...ids, { all: true, stopOnError: false });
  assert.equal(result.canvas.nodes[1].data.status, 'completed');
  assert.ok(result.job.nodeFailures?.some(f => f.nodeId === sheet.id));
  assert.deepEqual(report.executionLevels, [['sheet', 'shot']]);
  assert.ok(report.warnings.some(w => w.code === 'consistency_images_ignored_by_model'));
  assert.equal(validateCanvasNodeInputs(canvas, shot, { entities, models, providers, mediaHealth: {
    [mediaHealthKey('image', old.relativePath)]: { kind: 'image', reason: 'missing', relativePath: old.relativePath },
  } }), null);
  const review = await reviewRun(store, ...ids, { all: true }, result.canvas.revision!, models, () => true,
    { listProviders } as unknown as ProviderService);
  assert.equal(review.rows[1].state, 'reuse');
});

test('review accepts a legacy video edit that included the sheet only while those bytes match', async t => {
  const { ids, store, save, sheet, old } = await fixture(t);
  const model: ModelDescriptor = { ...studioScene, modality: 'video', id: 'edit', supportedModes: ['video-to-video'],
    compatible: { source: 'manual', declared: { maxInputVideos: 1 }, protocol: 'openai-videos' }, capabilities: { maxInputVideos: 1 } };
  const clip = await store.saveAssetBuffer(ids[0], { filename: 'clip.mp4', kind: 'video', buffer: VALID_MP4_BUFFER });
  const shot = image('shot');
  shot.type = 'video';
  Object.assign(shot.data, { nodeType: 'video', mode: 'video-to-video', inputAssets: [clip], providerId: studio.id, model: model.id });
  const project = await store.getProject(ids[0]);
  const initial = await save([sheet, shot]);
  const hashes = legacyTake(project, initial, initial.nodes[1], clip);
  Object.assign(shot.data, { status: 'completed', outputAssets: [clip], activeTakeIndex: 0,
    takeHistory: [{ id: 'legacy', modelId: model.id, providerId: studio.id, outputAssets: [clip], ...hashes }] });
  const canvas = await save([sheet, shot]);
  const review = () => reviewRun(store, ...ids, { nodeIds: ['shot'] }, canvas.revision!, [model], () => true,
    { listProviders: async () => [studio] } as ProviderService);
  assert.equal((await review()).rows[0].state, 'reuse');
  await writeFile(await store.resolveAssetAbsolutePath(ids[0], old.relativePath), Buffer.concat([VALID_PNG_BUFFER, Buffer.from('new')]));
  assert.equal((await review()).rows[0].state, 'run');
});

test('failed catalog keeps even a ready unpinned Atlas preset bound to the sheet', async t => {
  const { store, ids, save, sheet, old, entities } = await fixture(t);
  const shot = image('shot');
  shot.data.model = 'google/nano-banana-3/text-to-image';
  const canvas = await save([sheet, shot]);
  const project = await store.getProject(ids[0]);
  const providers: ProviderConfig[] = [{ id: 'atlascloud', name: 'Atlas', kind: 'atlascloud', enabled: true, hasApiKey: true }];
  const catalogWarnings = [{ providerId: 'offline', code: 'provider_catalog_failed' as const, message: 'offline' }];
  const listProviders = async () => providers;
  const plan = await planConsistency(canvas, project, new Set(['shot']), {
    consistencyProviders: listProviders, listModels: async () => { throw new Error('offline'); },
  } as unknown as ProviderGatewayLike, {});
  const inputs = await capturePlannedInputs(store, project, canvas, shot, undefined, plan);
  assert.equal(inputs.promptOnly, false);
  assert.equal(inputs.files.length, 1);
  const review = () => reviewRun(store, ...ids, { nodeIds: ['shot'] }, canvas.revision!, [], () => true,
    { listProviders } as ProviderService, catalogWarnings);
  const before = await review();
  await writeFile(await store.resolveAssetAbsolutePath(ids[0], old.relativePath), Buffer.concat([VALID_PNG_BUFFER, Buffer.from('new')]));
  assert.notEqual((await review()).signature, before.signature);
  const refs = collectWorkflowConsumedMediaRefs(canvas, { entities, providers, catalogWarnings, models: [], nodeIds: ['shot'] });
  assert.deepEqual(refs.map(r => r.relativePath), [old.relativePath]);
});
