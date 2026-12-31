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
  const buffers = { A: makeValidPng(25), B: makeValidPng(50), S: makeValidPng(75) };
  const sources: CanvasNode[] = [];
  const entities: StoryEntity[] = [];
  for (const [id, buffer] of Object.entries(buffers)) {
    const ref = await store.saveAssetBuffer(project.id, { kind: 'image', filename: id + '.png', buffer });
    sources.push({ id, type: 'image', position: { x: 0, y: -sources.length * 200 },
      data: { label: id, nodeType: 'image', status: 'completed', outputAssets: [ref] } });
    if (id !== 'S') entities.push({ id, name: id, kind: 'character', description: '', visualPrompt: 'actor ' + id,
      refNodeId: id, refAssetPath: ref.relativePath });
  }
  await store.updateProject(project.id, { entities });
  const assets = await store.listProjectAssets(project.id);
  for (const [model, direct, lock, first, omitted] of [
    [edit, '', 'AB', 'A', ['B']], [edit, '', 'BA', 'B', ['A']],
    [edit, 'B', 'AB', 'B', ['A']], [edit, 'BA', 'AB', 'A', ['B']],
    [edit, 'S', 'AB', 'S', ['A', 'B']], [edit, 'A', 'A', 'A', []],
    [edit, 'BA', '', 'A', ['B']], [text, '', 'AB', undefined, ['A', 'B']],
  ] as const) {
    const node: CanvasNode = { id: 'shot', type: 'image', position: { x: 400, y: 0 },
      data: { nodeType: 'image', label: 'Shot', model: model.id, providerId: 'fal', prompt: 'Ferry',
        status: 'idle', mode: direct ? 'image-to-image' : 'text-to-image' } };
    const graph = await store.updateCanvas(...ids, {
      nodes: [...sources, node], consistencyLock: { locked: !!lock, characterIds: [...lock] },
      edges: [...direct].map(source => ({ id: source, source, target: node.id, sourceHandle: 'out_image', targetHandle: 'ref_image' })),
    });
    const plan = falReferencePlan(graph, node, model, provider, entities, assets, {});
    assert.deepEqual(plan, omitted.length ? { selected: first === 'S' ? 'S.png' : first, omitted } : undefined);
    assert.equal(posts.length, 0);
    await executor.runNode(...ids, node.id);
    const prompt = ['Ferry', ...[...lock].map(id => id + ': actor ' + id)].join('\n\n');
    assert.deepEqual(posts.splice(0), [JSON.stringify({ prompt, image_url: first && data(buffers[first]) })]);

    if (model !== edit || direct || lock !== 'AB') continue;
    assert.equal(falReferencePlan(graph, node, model, provider, entities, assets, uncheckedMediaHealth), undefined);
    assert.equal(falReferencePlan(graph, node, { ...model, categories: ['IMAGE'] }, provider, entities, assets, {}), undefined);
    assert.equal(falReferencePlan(graph, node, text, provider, entities, assets, {}), undefined);
    assert.equal(falReferencePlan(graph, node, model, provider, entities, [], {}), undefined);
    assert.equal(falReferencePlan(graph, node, model, provider, [...entities, entities[0]], assets, {}), undefined);
    assert.equal(falReferencePlan(graph, node, model, { ...provider, kind: 'atlascloud' }, entities, assets, {}), undefined);
    const asset = assets.find(item => item.name === 'S.png')!;
    const manual = { ...node, data: { ...node.data, inputAssets: [asset] } };
    assert.deepEqual(falReferencePlan(graph, manual, model, provider, entities, assets, {}), { selected: 'S.png', omitted: ['A', 'B'] });
    const mask = { relativePath: 'assets/mask.png', source: asset.relativePath, route: 'mask', imageCount: 1 };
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
