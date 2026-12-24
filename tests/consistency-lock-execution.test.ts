import { reviewModel } from '../shared/run-review.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { hasWorkflowAccount } from '../server/providers/opendesign.ts';
import { captureRunInputs, fingerprint as reviewFingerprint, reviewRun, takeFingerprints } from '../server/workflows/run-review.ts';
import { withReferenceDependencies } from '../shared/canvas-inputs.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { validateCanvasWorkflow } from '../server/mcp/canvas-validate.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';
import type { CanvasNode, ModelDescriptor, ProviderConfig, StoryEntity } from '../shared/types.ts';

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

test('unchanged text-only takes saved with full character metadata remain reusable', async t => {
  const { ids, store, save, sheet, old } = await fixture(t);
  const shot = image('shot');
  Object.assign(shot.data, { model: scene.id, providerId: scene.providerId });
  const project = await store.getProject(ids[0]);
  const initial = await save([sheet, shot]);
  const snapshot = await captureRunInputs(store, project, initial, shot, undefined, undefined, scene);
  const legacy = reviewFingerprint({ ...snapshot, entities: project.entities });
  const hashes = await takeFingerprints(store, ids[0], legacy, [old], undefined);
  Object.assign(shot.data, { status: 'completed', outputAssets: [old], activeTakeIndex: 0,
    takeHistory: [{ id: 'old-take', modelId: scene.id, providerId: scene.providerId, outputAssets: [old], ...hashes }] });
  const canvas = await save([sheet, shot]);
  const review = () => reviewRun(store, ...ids, { nodeIds: ['shot'] }, canvas.revision!, [scene], () => true, {} as ProviderService);
  assert.equal((await review()).rows[0].state, 'reuse');
  await store.updateProject(ids[0], { entities: [{ ...project.entities![0], visualPrompt: 'new outfit' }] });
  assert.equal((await review()).rows[0].state, 'run');
});
