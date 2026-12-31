import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { validateCanvasWorkflow, type CanvasValidationReport, type ValidateCanvasOptions } from '../server/mcp/canvas-validate.ts';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import type { ModelDescriptor, ModelModality } from '../shared/types.ts';
import { createTv104Fixture, PLUS_MEDIA_MODELS } from './helpers/opendesign-workspace-fixture.ts';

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

async function startCompatibleCatalogServer(t: TestContext, models: Array<{ id: string; type?: string }>) {
  const server = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: models }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}/v1`;
}

test('disabled compatible providers warn across video, image, audio, and text even with overlapping OpenDesign models', async t => {
  const { studio: app, state } = await createTv104Fixture(t);
  const { store, providers, executor } = app;
  state.plusModels = [
    ...PLUS_MEDIA_MODELS,
    { model: 'north-film', kind: 'video', display_name: 'North Film', enabled: true },
    { model: 'north-img', kind: 'image', display_name: 'North Img', enabled: true },
    {
      model: 'north-voice', kind: 'audio_speech', display_name: 'North Voice', enabled: true,
      capabilities: { voices: ['zh_female_1'], default_voice: 'zh_female_1' },
    },
    { model: 'gpt-image-2.6-flare', kind: 'image', display_name: 'GPT Image', enabled: true },
  ];
  await providers.setActiveOpenDesignWorkspace('ws_plus');
  await providers.upsertProvider({ id: 'atlascloud', enabled: false });
  await providers.upsertProvider({ id: 'openai', enabled: false });

  const northUrl = await startCompatibleCatalogServer(t, [
    { id: 'north-film', type: 'video' },
    { id: 'north-img', type: 'image' },
    { id: 'north-voice', type: 'audio' },
    { id: 'deepseek-v4.1-flash', type: 'text' },
  ]);
  const northModels: ModelDescriptor[] = [
    { ...studio, id: 'north-film', providerId: 'north', modality: 'video', supportedModes: ['text-to-video'], aliases: [] },
    { ...studio, id: 'north-img', providerId: 'north', modality: 'image', supportedModes: ['text-to-image'], aliases: [] },
    {
      ...studio, id: 'north-voice', providerId: 'north', modality: 'audio',
      categories: ['TEXT-TO-SPEECH'], supportedModes: ['text-to-speech'], aliases: [],
      capabilities: { voices: ['alloy'], defaultVoice: 'alloy' },
    },
    { ...studio, id: 'deepseek-v4.1-flash', providerId: 'north', modality: 'text', categories: ['LLM'], aliases: [] },
  ];
  await providers.upsertProvider({
    id: 'north', kind: 'openai-compatible', name: 'North', enabled: true,
    baseUrl: northUrl, apiKey: 'fixture', customModels: northModels,
  });

  const { project, canvas } = await store.createProject({ name: 'Disabled Compatible' });
  const deps = {
    ...createDefaultMcpDeps({ projectsRoot: store.projectsRoot, configPath: providers.configPath }),
    providers, executor, skipToolCallTracking: true,
  };
  const args = { projectId: project.id, canvasId: canvas.id };
  const cases = [
    { id: 'vid', modality: 'video' as const, model: 'north/north-film', providerId: undefined, extra: { mode: 'text-to-video' } },
    { id: 'img', modality: 'image' as const, model: 'north/north-img', providerId: undefined, extra: { mode: 'text-to-image' } },
    { id: 'aud', modality: 'audio' as const, model: 'north/north-voice', providerId: undefined, extra: { mode: 'text-to-speech', dialogueText: 'Hello' } },
    { id: 'txt-pinned', modality: 'text' as const, model: 'deepseek-v4.1-flash', providerId: 'north', extra: { mode: 'llm' } },
  ];

  // While north is enabled, both resolution and validation accept every node cleanly.
  for (const item of cases) {
    const resolved = await providers.resolveModel(item.model, item.modality, item.providerId);
    assert.equal(resolved.provider.id, 'north');
  }
  await store.updateCanvas(project.id, canvas.id, {
    nodes: cases.map(item => ({
      id: item.id, type: item.modality, position: { x: 0, y: 0 },
      data: {
        nodeType: item.modality, label: item.id, status: 'idle', prompt: 'Ocean',
        model: item.model, providerId: item.providerId, ...item.extra,
      },
    })),
  });
  const enabledRes = await callOpenTvMcpTool('opentv_validate_canvas', args, deps);
  assert.equal(enabledRes.isError, undefined);
  assert.deepEqual((enabledRes.structuredContent as unknown as CanvasValidationReport).warnings, []);

  // Disable north: generation rejects all four and validation must warn on all four, plus unpinned text prefix.
  await providers.upsertProvider({ id: 'north', enabled: false });
  const saved = await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      ...cases.map(item => ({
        id: item.id, type: item.modality, position: { x: 0, y: 0 },
        data: {
          nodeType: item.modality, label: item.id, status: 'idle' as const, prompt: 'Ocean',
          model: item.model, providerId: item.providerId, ...item.extra,
        },
      })),
      {
        id: 'txt-prefixed', type: 'text' as const, position: { x: 0, y: 0 },
        data: {
          nodeType: 'text' as const, label: 'txt-prefixed', status: 'idle' as const, prompt: 'Ocean',
          mode: 'llm', model: 'north/deepseek-v4.1-flash',
        },
      },
    ],
  });
  for (const item of cases) {
    await assert.rejects(providers.resolveModel(item.model, item.modality, item.providerId), /disabled|missing/i);
  }
  const disabledRes = await callOpenTvMcpTool('opentv_validate_canvas', args, deps);
  assert.equal(disabledRes.isError, undefined);
  const disabledReport = disabledRes.structuredContent as unknown as CanvasValidationReport;
  assert.equal(disabledReport.valid, true, JSON.stringify(disabledReport.issues));
  assert.deepEqual(
    disabledReport.warnings.map(w => [w.nodeId, w.code, w.providerId, w.modelId]),
    [
      ['vid', 'model_unavailable', 'north', 'north/north-film'],
      ['img', 'model_unavailable', 'north', 'north/north-img'],
      ['aud', 'model_unavailable', 'north', 'north/north-voice'],
      ['txt-pinned', 'model_unavailable', 'north', 'deepseek-v4.1-flash'],
      ['txt-prefixed', 'model_unavailable', 'north', 'north/deepseek-v4.1-flash'],
    ],
  );
  assert.equal((await store.getCanvas(project.id, canvas.id)).revision, saved.revision);

  // Control: curated model whose vendor segment matches a disabled default compatible provider still routes to OpenDesign.
  const curatedModel = 'openai/gpt-image-2.6-flare/text-to-image';
  const curatedResolved = await providers.resolveModel(curatedModel, 'image');
  assert.equal(curatedResolved.provider.id, 'opendesign-account');
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [{
      id: 'curated', type: 'image', position: { x: 0, y: 0 },
      data: { nodeType: 'image', label: 'Curated', status: 'idle', mode: 'text-to-image', prompt: 'Ocean', model: curatedModel },
    }],
  });
  const curatedRes = await callOpenTvMcpTool('opentv_validate_canvas', args, deps);
  assert.equal(curatedRes.isError, undefined);
  assert.deepEqual((curatedRes.structuredContent as unknown as CanvasValidationReport).warnings, []);

  // Direct validateCanvasWorkflow check with providers list (including stale disabled model rows).
  const directReport = await validateCanvasWorkflow({
    canvas: saved,
    models: [
      ...northModels,
      { ...studio, id: 'opendesign:north-film', providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'video', aliases: [] },
      { ...studio, id: 'opendesign:north-img', providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'image', aliases: [] },
      { ...studio, id: 'opendesign:north-voice', providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'audio', aliases: [] },
      { ...studio, id: 'opendesign:deepseek-v4.1-flash', providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'text', aliases: [] },
    ],
    providers: [{ id: 'north', kind: 'openai-compatible', name: 'North', enabled: false }],
  });
  assert.deepEqual(
    directReport.warnings.map(w => [w.nodeId, w.code, w.providerId, w.modelId]),
    [
      ['vid', 'model_unavailable', 'north', 'north/north-film'],
      ['img', 'model_unavailable', 'north', 'north/north-img'],
      ['aud', 'model_unavailable', 'north', 'north/north-voice'],
      ['txt-pinned', 'model_unavailable', 'north', 'deepseek-v4.1-flash'],
      ['txt-prefixed', 'model_unavailable', 'north', 'north/deepseek-v4.1-flash'],
    ],
  );
});

test('shared text aliases and curated video aliases resolve and validate without false warnings', async t => {
  const northChat: ModelDescriptor = {
    ...studio, id: 'north-chat', providerId: 'north', modality: 'text', categories: ['LLM'], aliases: ['WinterCut'],
  };
  const southChat: ModelDescriptor = {
    ...northChat, id: 'south-chat', providerId: 'south', aliases: ['WinterCut'],
  };
  const northWan: ModelDescriptor = {
    ...studio, id: 'north-wan', providerId: 'north', modality: 'video',
    supportedModes: ['text-to-video'], aliases: ['happywan-t2v', 'SnowCut'],
  };
  const southWan: ModelDescriptor = {
    ...northWan, id: 'south-wan', providerId: 'south', aliases: ['happywan-t2v', 'SnowCut'],
  };

  for (const models of [[northChat, southChat], [southChat, northChat]]) {
    assert.deepEqual(await warnings('WinterCut', models, undefined, 'text'), []);
    assert.deepEqual(await warnings('wintercut', models, undefined, 'text'), []);
    assert.deepEqual(await warnings('missing-chat', models, undefined, 'text'), [['model_not_found', 'missing-chat']]);
  }
  for (const models of [[northWan, southWan], [southWan, northWan]]) {
    assert.deepEqual(await warnings('happywan-t2v', models, undefined, 'video'), []);
    assert.deepEqual(await warnings('HappyWan-T2V', models, undefined, 'video'), []);
    assert.deepEqual(await warnings('SnowCut', models, undefined, 'video'), [['model_not_found', 'SnowCut']]);
    assert.deepEqual(await warnings('missing-video', models, undefined, 'video'), [['model_not_found', 'missing-video']]);
  }

  // End-to-end MCP + ProviderService parity check.
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-shared-aliases-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const deps = createDefaultMcpDeps({ projectsRoot: path.join(root, 'projects'), configPath: path.join(root, 'config.json') });
  deps.skipToolCallTracking = true;
  const { providers, projectStore: store } = deps;
  for (const existing of await providers.listProviders()) {
    if (existing.enabled) await providers.upsertProvider({ id: existing.id, enabled: false });
  }
  const northUrl = await startCompatibleCatalogServer(t, [{ id: 'north-chat', type: 'text' }, { id: 'north-wan', type: 'video' }]);
  const southUrl = await startCompatibleCatalogServer(t, [{ id: 'south-chat', type: 'text' }, { id: 'south-wan', type: 'video' }]);
  await providers.upsertProvider({
    id: 'north', kind: 'openai-compatible', name: 'North', enabled: true,
    baseUrl: northUrl, apiKey: 'fixture', customModels: [northChat, northWan],
  });
  await providers.upsertProvider({
    id: 'south', kind: 'openai-compatible', name: 'South', enabled: true,
    baseUrl: southUrl, apiKey: 'fixture', customModels: [southChat, southWan],
  });

  const resolvedText = await providers.resolveModel('WinterCut', 'text');
  assert.deepEqual([resolvedText.provider.id, resolvedText.model.id], ['north', 'north-chat']);
  const resolvedVideo = await providers.resolveModel('happywan-t2v', 'video');
  assert.deepEqual([resolvedVideo.provider.id, resolvedVideo.model.id], ['north', 'north-wan']);
  await assert.rejects(providers.resolveModel('SnowCut', 'video'), { name: 'ModelUnavailableError' });

  const { project, canvas } = await store.createProject({ name: 'Shared Aliases' });
  const args = { projectId: project.id, canvasId: canvas.id };
  const saved = await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      {
        id: 'text-ok', type: 'text', position: { x: 0, y: 0 },
        data: { nodeType: 'text', label: 'Text', status: 'idle', mode: 'llm', prompt: 'Scene', model: 'WinterCut' },
      },
      {
        id: 'video-ok', type: 'video', position: { x: 0, y: 0 },
        data: { nodeType: 'video', label: 'Video', status: 'idle', mode: 'text-to-video', prompt: 'Ocean', model: 'happywan-t2v' },
      },
      {
        id: 'video-ambiguous', type: 'video', position: { x: 0, y: 0 },
        data: { nodeType: 'video', label: 'Ambiguous', status: 'idle', mode: 'text-to-video', prompt: 'Ocean', model: 'SnowCut' },
      },
      {
        id: 'video-missing', type: 'video', position: { x: 0, y: 0 },
        data: { nodeType: 'video', label: 'Missing', status: 'idle', mode: 'text-to-video', prompt: 'Ocean', model: 'nonexistent-model' },
      },
    ],
  });
  const res = await callOpenTvMcpTool('opentv_validate_canvas', args, deps);
  assert.equal(res.isError, undefined);
  const report = res.structuredContent as unknown as CanvasValidationReport;
  assert.equal(report.valid, true, JSON.stringify(report.issues));
  assert.deepEqual(
    report.warnings.map(w => [w.nodeId, w.code, w.modelId]),
    [
      ['video-ambiguous', 'model_not_found', 'SnowCut'],
      ['video-missing', 'model_not_found', 'nonexistent-model'],
    ],
  );
  assert.equal((await store.getCanvas(project.id, canvas.id)).revision, saved.revision);
});

test('unavailable OpenDesign account models report model_unavailable for both short and full IDs', async t => {
  for (const modality of ['video', 'image', 'audio', 'text'] as const) {
    const unavailableAccount: ModelDescriptor = {
      ...studio, id: 'opendesign:studio-v1', providerId: 'opendesign-account',
      providerKind: 'opendesign-account', modality, aliases: [], available: false,
    };
    const siblingAvailable: ModelDescriptor = {
      ...unavailableAccount, id: 'opendesign:studio-v1-pro', available: true,
    };
    for (const models of [[unavailableAccount], [unavailableAccount, siblingAvailable]]) {
      assert.deepEqual(
        await warnings('studio-v1', models, 'opendesign-account', modality),
        [['model_unavailable', 'opendesign:studio-v1']],
      );
      assert.deepEqual(
        await warnings('opendesign:studio-v1', models, 'opendesign-account', modality),
        [['model_unavailable', 'opendesign:studio-v1']],
      );
      assert.deepEqual(
        await warnings('studio-missing', models, 'opendesign-account', modality),
        [['model_not_found', 'studio-missing']],
      );
      assert.deepEqual(
        await warnings('opendesign:studio-missing', models, 'opendesign-account', modality),
        [['model_not_found', 'opendesign:studio-missing']],
      );
    }
  }

  // End-to-end MCP + ProviderService parity check.
  const { studio: app, state } = await createTv104Fixture(t);
  const { store, providers, executor } = app;
  state.plusModels = [
    ...PLUS_MEDIA_MODELS,
    { model: 'studio-v1', kind: 'video', display_name: 'Studio V1', enabled: false },
    { model: 'studio-v1-pro', kind: 'video', display_name: 'Studio V1 Pro', enabled: true },
  ];
  await providers.setActiveOpenDesignWorkspace('ws_plus');
  await providers.upsertProvider({ id: 'atlascloud', enabled: false });

  await assert.rejects(
    providers.resolveModel('studio-v1', 'video', 'opendesign-account'),
    { name: 'ModelUnavailableError', modelId: 'opendesign:studio-v1' },
  );
  await assert.rejects(
    providers.resolveModel('opendesign:studio-v1', 'video', 'opendesign-account'),
    { name: 'ModelUnavailableError', modelId: 'opendesign:studio-v1' },
  );

  const { project, canvas } = await store.createProject({ name: 'Account Unavailable' });
  const deps = {
    ...createDefaultMcpDeps({ projectsRoot: store.projectsRoot, configPath: providers.configPath }),
    providers, executor, skipToolCallTracking: true,
  };
  const saved = await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      {
        id: 'short-unavail', type: 'video', position: { x: 0, y: 0 },
        data: { nodeType: 'video', label: 'Short', status: 'idle', prompt: 'Ocean', model: 'studio-v1', providerId: 'opendesign-account' },
      },
      {
        id: 'full-unavail', type: 'video', position: { x: 0, y: 0 },
        data: { nodeType: 'video', label: 'Full', status: 'idle', prompt: 'Ocean', model: 'opendesign:studio-v1', providerId: 'opendesign-account' },
      },
      {
        id: 'short-missing', type: 'video', position: { x: 0, y: 0 },
        data: { nodeType: 'video', label: 'Missing Short', status: 'idle', prompt: 'Ocean', model: 'studio-missing', providerId: 'opendesign-account' },
      },
      {
        id: 'full-missing', type: 'video', position: { x: 0, y: 0 },
        data: { nodeType: 'video', label: 'Missing Full', status: 'idle', prompt: 'Ocean', model: 'opendesign:studio-missing', providerId: 'opendesign-account' },
      },
    ],
  });
  const res = await callOpenTvMcpTool('opentv_validate_canvas', { projectId: project.id, canvasId: canvas.id }, deps);
  assert.equal(res.isError, undefined);
  const report = res.structuredContent as unknown as CanvasValidationReport;
  assert.equal(report.valid, true, JSON.stringify(report.issues));
  assert.deepEqual(
    report.warnings.map(w => [w.nodeId, w.code, w.modelId]),
    [
      ['short-unavail', 'model_unavailable', 'opendesign:studio-v1'],
      ['full-unavail', 'model_unavailable', 'opendesign:studio-v1'],
      ['short-missing', 'model_not_found', 'studio-missing'],
      ['full-missing', 'model_not_found', 'opendesign:studio-missing'],
    ],
  );
  assert.equal((await store.getCanvas(project.id, canvas.id)).revision, saved.revision);
});

test('shared aliases preserve runtime selection order when the first matching model is unavailable', async t => {
  const northChat: ModelDescriptor = {
    ...studio, id: 'north-chat', providerId: 'north', modality: 'text', categories: ['LLM'], aliases: ['WinterCut'],
  };
  const southChat: ModelDescriptor = {
    ...northChat, id: 'south-chat', providerId: 'south', aliases: ['WinterCut'],
  };
  const northWan: ModelDescriptor = {
    ...studio, id: 'north-wan', providerId: 'north', modality: 'video',
    supportedModes: ['text-to-video'], aliases: ['happywan-t2v'],
  };
  const southWan: ModelDescriptor = {
    ...northWan, id: 'south-wan', providerId: 'south', aliases: ['happywan-t2v'],
  };

  assert.deepEqual(await warnings('WinterCut', [{ ...northChat, available: false }, southChat], undefined, 'text'), [
    ['model_unavailable', 'north-chat'],
  ]);
  assert.deepEqual(await warnings('WinterCut', [southChat, { ...northChat, available: false }], undefined, 'text'), []);
  assert.deepEqual(await warnings('happywan-t2v', [{ ...northWan, available: false }, southWan], undefined, 'video'), [
    ['model_unavailable', 'north-wan'],
  ]);
  assert.deepEqual(await warnings('happywan-t2v', [southWan, { ...northWan, available: false }], undefined, 'video'), []);

  // End-to-end MCP + ProviderService parity check.
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-shared-alias-order-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const deps = createDefaultMcpDeps({ projectsRoot: path.join(root, 'projects'), configPath: path.join(root, 'config.json') });
  deps.skipToolCallTracking = true;
  const { providers, projectStore: store } = deps;
  for (const existing of await providers.listProviders()) {
    if (existing.enabled) await providers.upsertProvider({ id: existing.id, enabled: false });
  }
  const northUrl = await startCompatibleCatalogServer(t, [{ id: 'north-chat', type: 'text' }, { id: 'north-wan', type: 'video' }]);
  const southUrl = await startCompatibleCatalogServer(t, [{ id: 'south-chat', type: 'text' }, { id: 'south-wan', type: 'video' }]);
  await providers.upsertProvider({
    id: 'north', kind: 'openai-compatible', name: 'North', enabled: true,
    baseUrl: northUrl, apiKey: 'fixture',
    customModels: [{ ...northChat, available: false }, { ...northWan, available: false }],
  });
  await providers.upsertProvider({
    id: 'south', kind: 'openai-compatible', name: 'South', enabled: true,
    baseUrl: southUrl, apiKey: 'fixture',
    customModels: [southChat, southWan],
  });

  await assert.rejects(
    providers.resolveModel('WinterCut', 'text'),
    { name: 'ModelUnavailableError', modelId: 'north-chat' },
  );
  await assert.rejects(
    providers.resolveModel('happywan-t2v', 'video'),
    { name: 'ModelUnavailableError', modelId: 'north-wan' },
  );
  const pinnedSouth = await providers.resolveModel('WinterCut', 'text', 'south');
  assert.deepEqual([pinnedSouth.provider.id, pinnedSouth.model.id], ['south', 'south-chat']);

  const { project, canvas } = await store.createProject({ name: 'Shared Alias Order' });
  const saved = await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      {
        id: 'text-first-unavail', type: 'text', position: { x: 0, y: 0 },
        data: { nodeType: 'text', label: 'Text First Unavail', status: 'idle', mode: 'llm', prompt: 'Scene', model: 'WinterCut' },
      },
      {
        id: 'video-first-unavail', type: 'video', position: { x: 0, y: 0 },
        data: { nodeType: 'video', label: 'Video First Unavail', status: 'idle', mode: 'text-to-video', prompt: 'Ocean', model: 'happywan-t2v' },
      },
      {
        id: 'text-pinned-south', type: 'text', position: { x: 0, y: 0 },
        data: { nodeType: 'text', label: 'Text South', status: 'idle', mode: 'llm', prompt: 'Scene', model: 'WinterCut', providerId: 'south' },
      },
    ],
  });
  const res = await callOpenTvMcpTool('opentv_validate_canvas', { projectId: project.id, canvasId: canvas.id }, deps);
  assert.equal(res.isError, undefined);
  const report = res.structuredContent as unknown as CanvasValidationReport;
  assert.equal(report.valid, true, JSON.stringify(report.issues));
  assert.deepEqual(
    report.warnings.map(w => [w.nodeId, w.code, w.modelId]),
    [
      ['text-first-unavail', 'model_unavailable', 'north-chat'],
      ['video-first-unavail', 'model_unavailable', 'north-wan'],
    ],
  );
  assert.equal((await store.getCanvas(project.id, canvas.id)).revision, saved.revision);
});

test('missing account models report model_not_found instead of pointing to a sibling', async t => {
  for (const modality of ['video', 'image', 'audio', 'text'] as const) {
    const unavailableExact: ModelDescriptor = {
      ...studio, id: 'opendesign:studio-v1', providerId: 'opendesign-account',
      providerKind: 'opendesign-account', modality, aliases: [], available: false,
    };
    const siblingUnavailable: ModelDescriptor = {
      ...unavailableExact, id: 'opendesign:studio-v1-pro', available: false,
    };
    const siblingAvailable: ModelDescriptor = {
      ...unavailableExact, id: 'opendesign:studio-v1-pro', available: true,
    };

    // Only a sibling exists (disabled or enabled): missing base model must report model_not_found.
    for (const models of [[siblingUnavailable], [siblingAvailable]]) {
      for (const providerId of ['opendesign-account', undefined] as const) {
        assert.deepEqual(
          await warnings('studio-v1', models, providerId, modality),
          [['model_not_found', 'studio-v1']],
        );
        assert.deepEqual(
          await warnings('opendesign:studio-v1', models, providerId, modality),
          [['model_not_found', 'opendesign:studio-v1']],
        );
      }
    }
  }

  // Control: curated alias still reports model_unavailable when its OpenDesign equivalent is unavailable.
  const disabledSeedream: ModelDescriptor = {
    ...studio, id: 'opendesign:seedream-5-0-flash', providerId: 'opendesign-account',
    providerKind: 'opendesign-account', modality: 'image', aliases: [], available: false,
  };
  assert.deepEqual(
    await warnings('seedream-5.0', [disabledSeedream], undefined, 'image'),
    [['model_unavailable', 'opendesign:seedream-5-0-flash']],
  );

  // End-to-end MCP + ProviderService parity check with only disabled sibling in account catalog.
  const { studio: app, state } = await createTv104Fixture(t);
  const { store, providers, executor } = app;
  state.plusModels = [
    ...PLUS_MEDIA_MODELS,
    { model: 'studio-v1-pro', kind: 'video', display_name: 'Studio V1 Pro', enabled: false },
  ];
  await providers.setActiveOpenDesignWorkspace('ws_plus');
  await providers.upsertProvider({ id: 'atlascloud', enabled: false });

  await assert.rejects(
    providers.resolveModel('studio-v1', 'video', 'opendesign-account'),
    { name: 'ModelUnavailableError', modelId: 'studio-v1' },
  );
  await assert.rejects(
    providers.resolveModel('opendesign:studio-v1', 'video', 'opendesign-account'),
    { name: 'ModelUnavailableError', modelId: 'opendesign:studio-v1' },
  );

  const { project, canvas } = await store.createProject({ name: 'Account Missing Sibling' });
  const deps = {
    ...createDefaultMcpDeps({ projectsRoot: store.projectsRoot, configPath: providers.configPath }),
    providers, executor, skipToolCallTracking: true,
  };
  const saved = await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      {
        id: 'short-missing', type: 'video', position: { x: 0, y: 0 },
        data: { nodeType: 'video', label: 'Short Missing', status: 'idle', prompt: 'Ocean', model: 'studio-v1', providerId: 'opendesign-account' },
      },
      {
        id: 'full-missing', type: 'video', position: { x: 0, y: 0 },
        data: { nodeType: 'video', label: 'Full Missing', status: 'idle', prompt: 'Ocean', model: 'opendesign:studio-v1', providerId: 'opendesign-account' },
      },
    ],
  });
  const res = await callOpenTvMcpTool('opentv_validate_canvas', { projectId: project.id, canvasId: canvas.id }, deps);
  assert.equal(res.isError, undefined);
  const report = res.structuredContent as unknown as CanvasValidationReport;
  assert.equal(report.valid, true, JSON.stringify(report.issues));
  assert.deepEqual(
    report.warnings.map(w => [w.nodeId, w.code, w.modelId]),
    [
      ['short-missing', 'model_not_found', 'studio-v1'],
      ['full-missing', 'model_not_found', 'opendesign:studio-v1'],
    ],
  );
  assert.equal((await store.getCanvas(project.id, canvas.id)).revision, saved.revision);
});

test('case-insensitive exact account matching reports model_unavailable instead of falling through to an available sibling', async () => {
  for (const modality of ['video', 'image', 'audio', 'text'] as const) {
    const unavailableExact: ModelDescriptor = {
      ...studio, id: 'opendesign:studio-v1', providerId: 'opendesign-account',
      providerKind: 'opendesign-account', modality, aliases: [], available: false,
    };
    const siblingAvailable: ModelDescriptor = {
      ...unavailableExact, id: 'opendesign:studio-v1-pro', available: true,
    };
    for (const query of ['STUDIO-V1', 'OPENDESIGN:STUDIO-V1']) {
      assert.deepEqual(
        await warnings(query, [unavailableExact, siblingAvailable], 'opendesign-account', modality),
        [['model_unavailable', 'opendesign:studio-v1']],
      );
    }
  }
});

test('pinned compatible image models preserve the provider prefix even for curated model IDs', async t => {
  const curatedId = 'openai/gpt-image-2.6-flare/text-to-image';
  const bareId = 'gpt-image-2.6-flare/text-to-image';
  const openaiImage: ModelDescriptor = {
    ...studio, id: bareId, providerId: 'openai', providerKind: 'openai-compatible',
    modality: 'image', supportedModes: ['text-to-image'], aliases: [], available: true,
  };
  const odImage: ModelDescriptor = {
    ...studio, id: 'opendesign:gpt-image-2.6-flare', providerId: 'opendesign-account',
    providerKind: 'opendesign-account', modality: 'image', supportedModes: ['text-to-image'], aliases: [], available: true,
  };

  assert.deepEqual(await warnings(curatedId, [openaiImage], 'openai', 'image'), []);
  assert.deepEqual(await warnings(curatedId, [{ ...openaiImage, available: false }], 'openai', 'image'), [
    ['model_unavailable', bareId],
  ]);

  // Control: unpinned curated model still routes to OpenDesign when openai is disabled.
  const unpinnedReport = await validateCanvasWorkflow({
    canvas: {
      id: 'canvas', projectId: 'project', name: 'Curated Control', createdAt: '', updatedAt: '',
      edges: [], viewport: { x: 0, y: 0, zoom: 1 },
      nodes: [{
        id: 'img', type: 'image', position: { x: 0, y: 0 },
        data: { nodeType: 'image', label: 'Img', status: 'idle', mode: 'text-to-image', prompt: 'Ocean', model: curatedId },
      }],
    },
    models: [odImage],
    providers: [{ id: 'openai', kind: 'openai-compatible', name: 'OpenAI', enabled: false }],
  });
  assert.deepEqual(unpinnedReport.warnings, []);

  // End-to-end MCP + ProviderService parity check.
  const { studio: app, state } = await createTv104Fixture(t);
  const { store, providers, executor } = app;
  state.plusModels = [
    ...PLUS_MEDIA_MODELS,
    { model: 'gpt-image-2.6-flare', kind: 'image', display_name: 'GPT Image', enabled: true },
  ];
  await providers.setActiveOpenDesignWorkspace('ws_plus');
  await providers.upsertProvider({ id: 'atlascloud', enabled: false });

  const openaiUrl = await startCompatibleCatalogServer(t, [{ id: bareId, type: 'image' }]);
  await providers.upsertProvider({
    id: 'openai', kind: 'openai-compatible', name: 'OpenAI', enabled: true,
    baseUrl: openaiUrl, apiKey: 'fixture', customModels: [openaiImage],
  });

  const resolved = await providers.resolveModel(curatedId, 'image', 'openai');
  assert.deepEqual([resolved.provider.id, resolved.model.id], ['openai', bareId]);

  const { project, canvas } = await store.createProject({ name: 'Pinned Compatible Image' });
  const deps = {
    ...createDefaultMcpDeps({ projectsRoot: store.projectsRoot, configPath: providers.configPath }),
    providers, executor, skipToolCallTracking: true,
  };
  const saved = await store.updateCanvas(project.id, canvas.id, {
    nodes: [{
      id: 'pinned-openai-img', type: 'image', position: { x: 0, y: 0 },
      data: {
        nodeType: 'image', label: 'Pinned OpenAI Image', status: 'idle',
        mode: 'text-to-image', prompt: 'Ocean', model: curatedId, providerId: 'openai',
      },
    }],
  });
  const res = await callOpenTvMcpTool('opentv_validate_canvas', { projectId: project.id, canvasId: canvas.id }, deps);
  assert.equal(res.isError, undefined);
  const report = res.structuredContent as unknown as CanvasValidationReport;
  assert.equal(report.valid, true, JSON.stringify(report.issues));
  assert.deepEqual(report.warnings, []);
  assert.equal((await store.getCanvas(project.id, canvas.id)).revision, saved.revision);

  // Disabling openai rejects the pinned node while keeping unpinned curated routing intact.
  await providers.upsertProvider({ id: 'openai', enabled: false });
  await assert.rejects(providers.resolveModel(curatedId, 'image', 'openai'), /disabled|missing/i);
  const unpinnedResolved = await providers.resolveModel(curatedId, 'image');
  assert.equal(unpinnedResolved.provider.id, 'opendesign-account');
  const savedDisabled = await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      {
        id: 'pinned-openai-img', type: 'image', position: { x: 0, y: 0 },
        data: {
          nodeType: 'image', label: 'Pinned OpenAI Image', status: 'idle',
          mode: 'text-to-image', prompt: 'Ocean', model: curatedId, providerId: 'openai',
        },
      },
      {
        id: 'unpinned-curated-img', type: 'image', position: { x: 0, y: 0 },
        data: {
          nodeType: 'image', label: 'Unpinned Curated Image', status: 'idle',
          mode: 'text-to-image', prompt: 'Ocean', model: curatedId,
        },
      },
    ],
  });
  const disabledRes = await callOpenTvMcpTool('opentv_validate_canvas', { projectId: project.id, canvasId: canvas.id }, deps);
  assert.equal(disabledRes.isError, undefined);
  const disabledReport = disabledRes.structuredContent as unknown as CanvasValidationReport;
  assert.deepEqual(
    disabledReport.warnings.map(w => [w.nodeId, w.code, w.providerId, w.modelId]),
    [['pinned-openai-img', 'model_unavailable', 'openai', curatedId]],
  );
  assert.equal((await store.getCanvas(project.id, canvas.id)).revision, savedDisabled.revision);
});

test('account-prefixed IDs stay restricted to account resolution across text, image, video, and audio', async t => {
  for (const modality of ['text', 'image', 'video', 'audio'] as const) {
    const northAlias: ModelDescriptor = {
      ...studio, id: `north-${modality}`, providerId: 'north', modality, aliases: ['opendesign:gone'],
    };
    const southAlias: ModelDescriptor = {
      ...northAlias, id: `south-${modality}`, providerId: 'south',
    };
    const northLiteral: ModelDescriptor = {
      ...northAlias, id: 'opendesign:gone', aliases: [],
    };
    const unrelatedAccount: ModelDescriptor = {
      ...studio, id: 'opendesign:gone-pro', providerId: 'opendesign-account',
      providerKind: 'opendesign-account', modality, aliases: [], available: true,
    };
    const unavailableAccount: ModelDescriptor = {
      ...unrelatedAccount, id: 'opendesign:gone', available: false,
    };
    const availableAccount: ModelDescriptor = {
      ...unavailableAccount, available: true,
    };

    for (const models of [
      [northAlias, southAlias],
      [southAlias, northAlias],
      [northAlias],
      [northLiteral],
      [northAlias, southAlias, unrelatedAccount],
    ]) {
      assert.deepEqual(
        await warnings('opendesign:gone', models, undefined, modality),
        [['model_not_found', 'opendesign:gone']],
      );
    }
    assert.deepEqual(
      await warnings('opendesign:gone', [northAlias, southAlias, unavailableAccount], undefined, modality),
      [['model_unavailable', 'opendesign:gone']],
    );
    assert.deepEqual(
      await warnings('opendesign:gone', [northAlias, southAlias, availableAccount], undefined, modality),
      [],
    );

    // Uppercase prefix is not an account prefix in ProviderService.resolveModel:
    // text matches compatible aliases even across two providers, while media rejects ambiguous aliases
    // and resolves a unique compatible alias.
    assert.deepEqual(
      await warnings('OPENDESIGN:gone', [northAlias, southAlias, unrelatedAccount], undefined, modality),
      modality === 'text' ? [] : [['model_not_found', 'OPENDESIGN:gone']],
    );
    assert.deepEqual(
      await warnings('OPENDESIGN:gone', [northAlias, unrelatedAccount], undefined, modality),
      [],
    );
  }

  // End-to-end MCP + ProviderService.resolveModel parity check with two enabled compatible providers
  // sharing the alias `opendesign:gone` and no matching OpenDesign account model.
  const { studio: app } = await createTv104Fixture(t);
  const { store, providers, executor } = app;
  await providers.setActiveOpenDesignWorkspace('ws_plus');
  await providers.upsertProvider({ id: 'atlascloud', enabled: false });
  await providers.upsertProvider({ id: 'openai', enabled: false });

  const makeCompatibleModels = (providerId: string): ModelDescriptor[] => [
    { ...studio, id: `${providerId}-chat`, providerId, modality: 'text', categories: ['LLM'], aliases: ['opendesign:gone'] },
    { ...studio, id: `${providerId}-img`, providerId, modality: 'image', supportedModes: ['text-to-image'], aliases: ['opendesign:gone'] },
    { ...studio, id: `${providerId}-vid`, providerId, modality: 'video', supportedModes: ['text-to-video'], aliases: ['opendesign:gone'] },
    {
      ...studio, id: `${providerId}-aud`, providerId, modality: 'audio',
      categories: ['TEXT-TO-SPEECH'], supportedModes: ['text-to-speech'], aliases: ['opendesign:gone'],
      capabilities: { voices: ['alloy'], defaultVoice: 'alloy' },
    },
  ];
  const northUrl = await startCompatibleCatalogServer(t, [
    { id: 'north-chat', type: 'text' },
    { id: 'north-img', type: 'image' },
    { id: 'north-vid', type: 'video' },
    { id: 'north-aud', type: 'audio' },
  ]);
  const southUrl = await startCompatibleCatalogServer(t, [
    { id: 'south-chat', type: 'text' },
    { id: 'south-img', type: 'image' },
    { id: 'south-vid', type: 'video' },
    { id: 'south-aud', type: 'audio' },
  ]);
  await providers.upsertProvider({
    id: 'north', kind: 'openai-compatible', name: 'North', enabled: true,
    baseUrl: northUrl, apiKey: 'fixture', customModels: makeCompatibleModels('north'),
  });
  await providers.upsertProvider({
    id: 'south', kind: 'openai-compatible', name: 'South', enabled: true,
    baseUrl: southUrl, apiKey: 'fixture', customModels: makeCompatibleModels('south'),
  });

  const modalities = [
    { id: 'txt', modality: 'text' as const, extra: { mode: 'llm' } },
    { id: 'img', modality: 'image' as const, extra: { mode: 'text-to-image' } },
    { id: 'vid', modality: 'video' as const, extra: { mode: 'text-to-video' } },
    { id: 'aud', modality: 'audio' as const, extra: { mode: 'text-to-speech', dialogueText: 'Hello' } },
  ];

  for (const { modality } of modalities) {
    await assert.rejects(
      providers.resolveModel('opendesign:gone', modality),
      { name: 'ModelUnavailableError', modelId: 'opendesign:gone' },
    );
    if (modality === 'text') {
      const upper = await providers.resolveModel('OPENDESIGN:gone', 'text');
      assert.deepEqual([upper.provider.id, upper.model.id], ['north', 'north-chat']);
    } else {
      await assert.rejects(
        providers.resolveModel('OPENDESIGN:gone', modality),
        { name: 'ModelUnavailableError', modelId: 'OPENDESIGN:gone' },
      );
    }
  }

  const { project, canvas } = await store.createProject({ name: 'Account Prefixed Aliases' });
  const deps = {
    ...createDefaultMcpDeps({ projectsRoot: store.projectsRoot, configPath: providers.configPath }),
    providers, executor, skipToolCallTracking: true,
  };
  const args = { projectId: project.id, canvasId: canvas.id };
  const savedTwoProviders = await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      ...modalities.map(({ id, modality, extra }) => ({
        id: `lower-${id}`, type: modality, position: { x: 0, y: 0 },
        data: { nodeType: modality, label: `Lower ${id}`, status: 'idle' as const, prompt: 'Ocean', model: 'opendesign:gone', ...extra },
      })),
      ...modalities.map(({ id, modality, extra }) => ({
        id: `upper-${id}`, type: modality, position: { x: 0, y: 0 },
        data: { nodeType: modality, label: `Upper ${id}`, status: 'idle' as const, prompt: 'Ocean', model: 'OPENDESIGN:gone', ...extra },
      })),
    ],
  });
  const twoProvidersRes = await callOpenTvMcpTool('opentv_validate_canvas', args, deps);
  assert.equal(twoProvidersRes.isError, undefined);
  const twoProvidersReport = twoProvidersRes.structuredContent as unknown as CanvasValidationReport;
  assert.equal(twoProvidersReport.valid, true, JSON.stringify(twoProvidersReport.issues));
  assert.deepEqual(
    twoProvidersReport.warnings.map(w => [w.nodeId, w.code, w.modelId]),
    [
      ['lower-txt', 'model_not_found', 'opendesign:gone'],
      ['lower-img', 'model_not_found', 'opendesign:gone'],
      ['lower-vid', 'model_not_found', 'opendesign:gone'],
      ['lower-aud', 'model_not_found', 'opendesign:gone'],
      ['upper-img', 'model_not_found', 'OPENDESIGN:gone'],
      ['upper-vid', 'model_not_found', 'OPENDESIGN:gone'],
      ['upper-aud', 'model_not_found', 'OPENDESIGN:gone'],
    ],
  );
  assert.equal((await store.getCanvas(project.id, canvas.id)).revision, savedTwoProviders.revision);

  // With only one enabled compatible provider holding alias `opendesign:gone`:
  // lowercase `opendesign:gone` still rejects and warns `model_not_found`, while uppercase `OPENDESIGN:gone`
  // resolves to `north` and validates cleanly across all four modalities.
  await providers.upsertProvider({ id: 'south', enabled: false });
  for (const { modality } of modalities) {
    await assert.rejects(
      providers.resolveModel('opendesign:gone', modality),
      { name: 'ModelUnavailableError', modelId: 'opendesign:gone' },
    );
    const upper = await providers.resolveModel('OPENDESIGN:gone', modality);
    assert.equal(upper.provider.id, 'north');
  }
  const oneProviderRes = await callOpenTvMcpTool('opentv_validate_canvas', args, deps);
  assert.equal(oneProviderRes.isError, undefined);
  const oneProviderReport = oneProviderRes.structuredContent as unknown as CanvasValidationReport;
  assert.equal(oneProviderReport.valid, true, JSON.stringify(oneProviderReport.issues));
  assert.deepEqual(
    oneProviderReport.warnings.map(w => [w.nodeId, w.code, w.modelId]),
    [
      ['lower-txt', 'model_not_found', 'opendesign:gone'],
      ['lower-img', 'model_not_found', 'opendesign:gone'],
      ['lower-vid', 'model_not_found', 'opendesign:gone'],
      ['lower-aud', 'model_not_found', 'opendesign:gone'],
    ],
  );
  assert.equal((await store.getCanvas(project.id, canvas.id)).revision, savedTwoProviders.revision);
});
