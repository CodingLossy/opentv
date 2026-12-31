import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { uncheckedMediaHealth } from '../shared/media-health.ts';
import type { CanvasNode, StoryEntity } from '../shared/types.ts';
import { falReferencePlan } from '../web/src/components/canvas/falReferencePlan.ts';
import { makeValidPng } from './fixtures/media.ts';
import { browserTestConfig } from './helpers/browser.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

test('Fal dock plan matches the serialized image request after validation and lock deduplication', async t => {
  const home = await mkdtemp(join(tmpdir(), 'fal-plan-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, USERPROFILE: home, PATH: browserTestConfig.path, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' });
  const baseUrl = 'https://fal.invalid';
  const config = join(home, 'config.json');
  await writeFile(config, JSON.stringify({ providers: [{ id: 'fal', name: 'Fal', kind: 'fal', enabled: true, baseUrl, apiKey: 'fixture' }] }));
  const service = new ProviderService(config);
  const posts: string[] = [];
  const data = (png: Buffer) => 'data:image/png;base64,' + png.toString('base64');
  const endpoint = 'fixture/flux';
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit = {}) => {
    const { pathname } = new URL(input);
    if (pathname === '/v1/models') return Response.json({ models: [
      { endpoint_id: endpoint, metadata: { category: 'image-to-image' } },
      { endpoint_id: endpoint + '-text', metadata: { category: 'text-to-image' } },
    ] });
    if (pathname === '/status') return Response.json({ status: 'COMPLETED' });
    if (pathname === '/result') return Response.json({ images: [{ url: data(makeValidPng()) }] });
    assert.equal(init.method, 'POST');
    assert.ok(input.startsWith(baseUrl + '/' + endpoint));
    posts.push(String(init.body));
    return Response.json({ request_id: 'fixture', status_url: baseUrl + '/status', response_url: baseUrl + '/result' });
  });
  const store = new ProjectStore(join(home, 'projects'));
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  t.after(() => executor.close());
  const [edit, text] = await service.listModels({ providerId: 'fal', modality: 'image' });
  const provider = (await service.listProviders()).find(p => p.id === 'fal')!;
  const { project, canvas } = await store.createProject({ name: 'Ferry' });
  const ids = [project.id, canvas.id] as const;
  const buffers = { A: makeValidPng(), B: makeValidPng(50), S: makeValidPng(75) };
  await store.updateCanvas(...ids, { nodes: [{
    id: 'A', type: 'image', position: { x: 0, y: 0 },
    data: { label: 'A', nodeType: 'image', status: 'idle', model: text.id, providerId: 'fal', mode: 'text-to-image', prompt: 'Portrait' },
  }] });
  await executor.runNode(...ids, 'A');
  assert.deepEqual(posts.splice(0), [JSON.stringify({ prompt: 'Portrait' })]);
  const sources = (await store.getCanvas(...ids)).nodes;
  const generated = sources[0].data.outputAssets![0];
  assert.equal(generated.role, 'first_frame');
  const entities: StoryEntity[] = [{ id: 'A', name: 'A', kind: 'character', description: '', visualPrompt: 'actor A',
    refNodeId: 'A', refAssetPath: generated.relativePath }];
  for (const id of ['B', 'S'] as const) {
    const ref = await store.saveAssetBuffer(project.id, { kind: 'image', filename: id + '.png', buffer: buffers[id],
      role: id === 'S' ? 'end_frame' : undefined });
    sources.push({ id, type: 'image', position: { x: 0, y: -sources.length * 200 },
      data: { label: id, nodeType: 'image', status: 'completed', outputAssets: [ref] } });
    if (id !== 'S') entities.push({ id, name: id, kind: 'character', description: '', visualPrompt: 'actor ' + id,
      refNodeId: id, refAssetPath: ref.relativePath });
  }
  await store.updateProject(project.id, { entities });
  const assets = await store.listProjectAssets(project.id);
  const portrait = assets.find(item => item.relativePath === generated.relativePath)!;
  assert.equal(portrait.source, 'generated');
  assert.equal(portrait.role, 'first_frame');
  const endFrame = assets.find(item => item.name === 'S.png')!;
  assert.equal(endFrame.role, 'end_frame');
  for (const [model, direct, lock, first, omitted, manualRef] of [
    [edit, '', 'AB', 'A', ['B']], [edit, '', 'BA', 'B', ['A']],
    [edit, 'B', 'AB', 'B', ['A']], [edit, 'BA', 'AB', 'A', ['B']],
    [edit, 'S', 'AB', 'S', ['A', 'B']], [edit, 'A', 'A', 'A', []],
    [edit, 'BA', '', 'A', ['B']], [text, '', 'AB', undefined, ['A', 'B']],
    [edit, '', 'B', 'A', ['B'], portrait],
    [edit, '', 'B', 'S', ['B'], endFrame],
  ] as const) {
    const node: CanvasNode = { id: 'shot', type: 'image', position: { x: 400, y: 0 },
      data: { nodeType: 'image', label: 'Shot', model: model.id, providerId: 'fal', prompt: 'Ferry',
        status: 'idle', mode: direct || manualRef ? 'image-to-image' : 'text-to-image', inputAssets: manualRef && [manualRef] } };
    const graph = await store.updateCanvas(...ids, {
      nodes: [...sources, node], consistencyLock: { locked: !!lock, characterIds: [...lock] },
      edges: [...direct].map(source => ({ id: source, source, target: node.id, sourceHandle: 'out_image', targetHandle: 'ref_image' })),
    });
    const plan = falReferencePlan(graph, node, model, provider, entities, assets, {});
    assert.equal(posts.length, 0);
    await executor.runNode(...ids, node.id);
    const prompt = ['Ferry', ...[...lock].map(id => id + ': actor ' + id)].join('\n\n');
    assert.deepEqual(posts.splice(0), [JSON.stringify({ prompt, image_url: first && data(buffers[first]) })]);
    assert.deepEqual(plan, omitted.length ? { selected: first === 'S' ? 'S.png' : first, omitted } : undefined);

    if (manualRef === portrait) {
      for (const targetHandle of ['first_frame', 'last_frame']) {
        const edges = [{ id: 'frame', source: 'A', target: node.id, sourceHandle: 'out_image', targetHandle }];
        assert.equal(falReferencePlan({ ...graph, edges }, node, model, provider, entities, assets, {}), undefined);
      }
      for (const patch of [{ sourceProjectId: 'elsewhere' }, { relativePath: 'assets/../outside.png' }]) {
        const unsafe: CanvasNode = { ...node, data: { ...node.data, inputAssets: [portrait, { ...portrait, ...patch }] } };
        assert.equal(falReferencePlan(graph, unsafe, model, provider, entities, assets, {}), undefined);
      }
      const foreign = assets.map(item => item === portrait ? { ...item, projectId: 'elsewhere' } : item);
      assert.equal(falReferencePlan(graph, node, model, provider, entities, foreign, {}), undefined);
    }

    if (model !== edit || direct || lock !== 'AB') continue;
    assert.equal(falReferencePlan(graph, node, model, provider, entities, assets, uncheckedMediaHealth), undefined);
    assert.equal(falReferencePlan(graph, node, { ...model, categories: ['IMAGE'] }, provider, entities, assets, {}), undefined);
    assert.equal(falReferencePlan(graph, node, text, provider, entities, assets, {}), undefined);
    assert.equal(falReferencePlan(graph, node, model, provider, entities, [], {}), undefined);
    assert.equal(falReferencePlan(graph, node, model, provider, [...entities, entities[0]], assets, {}), undefined);
    assert.equal(falReferencePlan(graph, node, model, { ...provider, kind: 'atlascloud' }, entities, assets, {}), undefined);
    const manual = { ...node, data: { ...node.data, inputAssets: [endFrame] } };
    assert.deepEqual(falReferencePlan(graph, manual, model, provider, entities, assets, {}), { selected: 'S.png', omitted: ['A', 'B'] });
    const mask = { relativePath: 'assets/mask.png', source: endFrame.relativePath, route: 'mask', imageCount: 1 };
    const masked = { ...manual, data: { ...manual.data, imageMask: mask } };
    assert.equal(falReferencePlan(graph, masked, model, provider, entities, assets, {}), undefined);
    const path = entities[1].refAssetPath!;
    assert.equal(falReferencePlan(graph, node, model, provider, entities, assets, {
      ['image:' + path]: { relativePath: path, kind: 'image', reason: 'missing' },
    }), undefined);
    const other = structuredClone(graph);
    other.nodes[1].data.status = 'queued';
    assert.equal(falReferencePlan(other, node, model, provider, entities, assets, {}), undefined);
    other.nodes[1].data.status = 'completed';
    other.nodes[1].data.outputAssets![0].sourceProjectId = 'elsewhere';
    assert.equal(falReferencePlan(other, node, model, provider, entities, assets, {}), undefined);
  }
});
