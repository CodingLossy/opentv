import { workflowInputIssues } from '../shared/node-validation.ts';
import assert from 'node:assert/strict';
import fs, { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CanvasRevisionConflictError, ProjectStore } from '../server/projects/store.ts';
import { TurnGuard } from '../server/agents/turn-guard.ts';
import { AgentRuntime } from '../server/agents/runtime.ts';
import { extractProjectEntities } from '../server/projects/entities.ts';
import { MissingProviderCredentialsError } from '../server/providers/errors.ts';
import { LinkError } from '../server/providers/link.ts';
import { OpenDesignMediaError } from '../server/providers/opendesign.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';

async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-execution-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Scoped execution' });
  const ids = [project.id, canvas.id] as const;
  const calls: string[] = [];
  const providers: ProviderGatewayLike = {
    async generateText() { throw new Error('unexpected text call'); },
    async generateImage(input) {
      calls.push(input.prompt);
      return { outputs: [], model: 'image' };
    },
    async generateVideo() { throw new Error('unexpected video call'); },
    async generateAudio() { throw new Error('unexpected audio call'); },
  };
  for (const id of ['a', 'b', 'c']) {
    await store.addNode(...ids, { id, type: 'image', data: { prompt: id } });
  }
  const { revision } = await store.updateCanvas(...ids, {
    edges: [{ id: 'a-c', source: 'a', target: 'c' }, { id: 'b-c', source: 'b', target: 'c' }],
  });
  return { root, ids, store, revision, providers, calls, executor: new WorkflowExecutor(store, providers) };
}

test('missing, malformed, conflicting, unknown and unauthorized scopes never dispatch a partial or full run', async t => {
  const { ids, calls, executor } = await setup(t);
  for (const options of [
    {}, { all: false }, { nodeIds: [] }, { nodeIds: ['a', ' '] }, { nodeIds: ['a', 'missing'] },
    { all: true, nodeIds: ['a'] }, { all: true, nodeIds: [] }, { nodeIds: ['a', 'b'], authorizedNodeIds: ['a'] },
    { all: true, authorizedNodeIds: [] }, { nodeIds: 'a' as unknown as string[] },
  ]) {
    await assert.rejects(executor.runWorkflow(...ids, options));
  }
  await assert.rejects(executor.runNode(...ids, 'a', { authorizedNodeIds: ['b'] }));
  assert.deepEqual(calls, []);
  assert.deepEqual(executor.listJobs(), []);
});

test('a partial workflow reads, but never generates, upstream inputs', async t => {
  const { ids, revision, executor, calls } = await setup(t);
  await executor.runWorkflow(...ids, { nodeIds: ['c'], authorizedNodeIds: ['c'], expectedRevision: revision });
  assert.deepEqual(calls, ['c']);
});

test('guarded workflows validate every planned input before any paid sibling, even with stopOnError disabled', async t => {
  const { ids, store, executor, calls } = await setup(t);
  await store.addNode(...ids, { id: 'missing-frame', type: 'video', data: { mode: 'image-to-video' } });
  await assert.rejects(executor.runWorkflow(...ids, {
    nodeIds: ['a', 'missing-frame'], guarded: true, concurrency: 1, stopOnError: false,
  }), { code: 'video_i2v_missing_first_frame' });
  assert.deepEqual(calls, []);
  assert.deepEqual(executor.listJobs(), []);
});

test('guarded workflows accept their own parallel changes and reject stale or concurrent edits', async t => {
  const { ids, revision, executor, calls, store, providers } = await setup(t);
  const { canvas } = await executor.runWorkflow(...ids, { all: true, guarded: true, expectedRevision: revision });
  assert.deepEqual(calls.slice().sort(), ['a', 'b', 'c']);
  await assert.rejects(executor.runNode(...ids, 'a', { expectedRevision: revision }), CanvasRevisionConflictError);
  await assert.rejects(executor.runWorkflow(...ids, { all: true, expectedRevision: revision }), CanvasRevisionConflictError);
  providers.generateImage = async ({ prompt }) => {
    calls.push(prompt);
    await store.updateNode(...ids, 'c', { data: { prompt: 'user edit' } });
    return { outputs: [], model: 'image' };
  };
  await assert.rejects(executor.runWorkflow(...ids, {
    guarded: true, expectedRevision: canvas.revision, nodeIds: ['a', 'c'],
  }), CanvasRevisionConflictError);
  assert.deepEqual(calls.slice(3), ['a']);
  assert.equal((await store.getCanvas(...ids)).nodes[2].data.prompt, 'user edit');
  assert.equal(executor.isNodeRunning(...ids, 'a'), false);
});

test('media routes respect per-modality billing choices, and a disabled required provider never falls back', async t => {
  const { root, ids, executor, providers, store } = await setup(t);
  const requiredProviderIds = { image: 'atlascloud', video: 'atlascloud' };
  await store.addNode(...ids, { id: 'voice', type: 'audio', data: { prompt: 'voice', providerId: 'wavespeed' } });
  const received: Array<string | undefined> = [];
  providers.generateImage = providers.generateAudio = async input => {
    received.push(input.providerId);
    return { outputs: [], model: 'test' };
  };
  await executor.runNode(...ids, 'a', { requiredProviderIds });
  await executor.runNode(...ids, 'voice', { requiredProviderIds });
  assert.deepEqual(received, ['atlascloud', 'wavespeed']);
  const config = path.join(root, 'config.json');
  await writeFile(config, JSON.stringify({ providers: [
    { id: 'atlascloud', kind: 'atlascloud', enabled: false },
    { id: 'fal', kind: 'fal', enabled: true, apiKey: 'local-test' },
  ] }));
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('unexpected request'); });
  const service = new ProviderService(config);
  const restricted = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  await assert.rejects(restricted.runNode(...ids, 'b', { requiredProviderIds }), /atlascloud/i);
  assert.equal(requests, 0);
});

test('an uncertain result blocks automatic resubmission across requests and restarts until manual generation', async t => {
  const { ids, executor, providers, store, calls } = await setup(t);
  const successful = providers.generateImage;
  providers.generateImage = async input => { calls.push(input.prompt); throw new Error('upstream timeout'); };
  await assert.rejects(executor.runNode(...ids, 'a', { guarded: true }), /timeout/);
  const job = executor.listJobs()[0];
  assert.equal(job.status, 'error');
  const fresh = new WorkflowExecutor(store, providers);
  providers.generateImage = successful;
  await assert.rejects(fresh.runNode(...ids, 'a', { guarded: true, idempotencyKey: 'next' }), new RegExp(job.id));
  await assert.rejects(fresh.runWorkflow(...ids, { guarded: true, all: true }), new RegExp(job.id));
  assert.deepEqual(calls, ['a']);
  await fresh.runNode(...ids, 'a', { expectedRevision: (await store.getCanvas(...ids)).revision });
  await fresh.runNode(...ids, 'a', { guarded: true });
  assert.deepEqual(calls, ['a', 'a', 'a']);
});

test('OPEND-7235: a rejected Link credential releases the guarded text receipt', async t => {
  const { ids, store, providers, executor } = await setup(t);
  await store.addNode(...ids, { id: 'text', type: 'text', data: { mode: 'llm', prompt: 'Write' } });
  const options = { guarded: true, idempotencyKey: 'text-attempt' };
  providers.generateText = async () => { throw new LinkError(401); };
  await assert.rejects(executor.runNode(...ids, 'text', options), LinkError);
  providers.generateText = async () => ({ text: 'ok', model: 'text' });
  const result = await executor.runNode(...ids, 'text', options);
  assert.equal(result.node.data.outputText, 'ok');
});

test('empty extraction never supplies a demo cast or creates materials from a previous script', async t => {
  const { ids, store, providers } = await setup(t);
  const before = await store.updateProject(ids[0], { entities: [
    { id: 'original', kind: 'character', name: 'Mira', description: 'Pilot', visualPrompt: 'Flight suit' },
  ] });
  const canvas = await store.getCanvas(...ids);
  const material = t.mock.method(store, 'createUserMaterial');
  providers.generateText = async () => ({ text: '{"entities":[]}', model: 'text' });
  for (const text of ['Fade to black.', 'A cyber city at night.']) {
    const result = await extractProjectEntities(store, providers, ids[0], { text, createCharacterNodes: true });
    assert.deepEqual(result.createdNodes, []);
    assert.deepEqual(result.entities, before.entities);
    assert.deepEqual(result.project.entities, before.entities);
  }
  assert.deepEqual((await store.getProject(ids[0])).entities, before.entities);
  assert.deepEqual((await store.getCanvas(...ids)).nodes, canvas.nodes);
  assert.equal(material.mock.callCount(), 0);
});

for (const [initial, next] of [
  [['Mira'], ['Sam']],
  [['Mira', 'Sam'], ['Sam', 'Alex']],
]) {
  test(`extracting ${next.join(', ')} after ${initial.join(', ')} keeps character sheets separate`, async t => {
    const { ids, store, providers } = await setup(t);
    const extract = (names: string[]) => {
      providers.generateText = async () => ({ text: JSON.stringify(names.map(name => ({ name }))), model: 'text' });
      return extractProjectEntities(store, providers, ids[0], { text: names.join(', '), createCharacterNodes: true });
    };
    const first = await extract(initial);
    assert.equal(first.createdNodes.length, initial.length);
    const second = await extract(next);
    assert.equal(second.createdNodes.length, 1);
    const [added] = second.createdNodes;
    assert.equal(second.entities.at(-1)?.refNodeId, added.id);
    const canvas = await store.getCanvas(...ids);
    for (const sheet of first.createdNodes) {
      assert.deepEqual(canvas.nodes.find(node => node.id === sheet.id)?.position, sheet.position);
      assert.ok(added.position.x >= sheet.position.x + 320);
    }
  });
}

function failProjectSave(t: TestContext, rootDir: string) {
  const rename = fs.rename;
  return t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === path.join(rootDir, 'project.json')) throw new Error('save failed');
    await rename(from, to);
  });
}

for (const failure of ['material', 'metadata']) {
  test(`retry after a ${failure} save failure reuses the committed character sheet`, async t => {
    const { root, store, ids, providers, calls } = await setup(t);
    await store.updateCanvas(...ids, { nodes: [], edges: [] });
    providers.generateText = async () => ({ text: '[{"name":"Sam"}]', model: 'text' });
    const extract = (target: ProjectStore) => extractProjectEntities(target, providers, ids[0], {
      text: 'Sam', createCharacterNodes: true,
    });
    const project = await store.getProject(ids[0]);
    const fault = failure === 'material'
      ? t.mock.method(store, 'createUserMaterial', async () => { throw new Error('save failed'); })
      : failProjectSave(t, project.rootDir);
    await assert.rejects(extract(store), /save failed/);
    fault.mock.restore();

    const reopened = new ProjectStore(root);
    const [sheet] = (await reopened.getCanvas(...ids)).nodes;
    if (failure === 'material') {
      await reopened.updateNode(...ids, sheet.id, { data: { label: 'Edited', prompt: 'Keep this' } });
    }
    const before = await reopened.getCanvas(...ids);
    const retried = await extract(reopened);
    assert.deepEqual(retried.createdNodes, []);
    const saved = await reopened.getProject(ids[0]);
    assert.equal(saved.entities?.[0].refNodeId, sheet.id);
    assert.equal(saved.canvases[0].nodeCount, 1);
    assert.deepEqual((await reopened.getCanvas(...ids)).nodes, before.nodes);
    await new WorkflowExecutor(reopened, providers).runWorkflow(...ids, { all: true });
    assert.deepEqual(calls, [before.nodes[0].data.prompt]);
  });
}

test('recovery keeps the completed sheet even when a copy comes first', async t => {
  const { ids, store, providers } = await setup(t);
  providers.generateText = async () => ({ text: '[{"name":"Sam"}]', model: 'text' });
  await store.updateCanvas(...ids, { nodes: [], edges: [] });
  const extract = () => extractProjectEntities(store, providers, ids[0], { text: 'Sam', createCharacterNodes: true });
  const fault = failProjectSave(t, (await store.getProject(ids[0])).rootDir);
  await assert.rejects(extract(), /save failed/);
  fault.mock.restore();
  const [sheet] = (await store.getCanvas(...ids)).nodes;
  const asset = await store.saveAssetBuffer(ids[0], {
    buffer: VALID_PNG_BUFFER, filename: 'sam.png', kind: 'image',
  });
  const { node } = await store.updateNode(...ids, sheet.id, { data: {
    status: 'completed', label: 'Edited', prompt: 'Keep this', outputAssets: [asset],
    takeHistory: [{ id: 'take', createdAt: asset.createdAt, prompt: 'Sam', outputAssets: [asset] }],
  } });
  await store.updateCanvas(...ids, { nodes: [{ ...node, id: 'copy' }, node] });
  const before = await store.getCanvas(...ids);
  const result = await extract();
  assert.equal(result.entities[0].refNodeId, node.id);
  assert.deepEqual((await store.getCanvas(...ids)).nodes, before.nodes);
});

for (const relinked of [false, true]) {
  test(`a retry respects deletion of a sheet ${relinked ? 'relinked by another client' : 'still missing its link'}`, async t => {
    const { root, ids, store, providers } = await setup(t);
    await store.updateCanvas(...ids, { nodes: [], edges: [] });
    providers.generateText = async () => ({ text: '[{"name":"Sam"}]', model: 'text' });
    const extract = () => extractProjectEntities(new ProjectStore(root), providers, ids[0], {
      text: 'Sam', createCharacterNodes: true, createMaterialPresets: false,
    });
    const fault = failProjectSave(t, (await store.getProject(ids[0])).rootDir);
    await assert.rejects(extract(), /save failed/);
    fault.mock.restore();
    assert.equal((await store.getCanvas(...ids)).nodes.length, 1);
    providers.resolveNodeModelBinding = async () => {
      const [sheet] = (await store.getCanvas(...ids)).nodes;
      if (relinked) {
        const other = await extractProjectEntities(store, { ...providers, resolveNodeModelBinding: undefined }, ids[0], {
          text: 'Sam', createCharacterNodes: true, createMaterialPresets: false,
        });
        assert.equal(other.entities[0].refNodeId, sheet.id);
      }
      await store.deleteNode(...ids, sheet.id);
      return { model: 'portrait', providerId: 'fixture' };
    };
    const result = await extract();
    assert.equal(result.entities[0].refNodeId, undefined);
    assert.deepEqual((await store.getCanvas(...ids)).nodes, []);
    providers.resolveNodeModelBinding = undefined;
    assert.equal((await extract()).createdNodes.length, 1);
  });
}

test('script characters with reused IDs resolve to their own descriptions after reopening', async t => {
  const { root, ids, store, providers } = await setup(t);
  const mira = { id: 'c1', name: 'Mira', description: 'Pilot' };
  await store.updateProject(ids[0], { entities: [
    { ...mira, kind: 'character', visualPrompt: 'Flight suit', refNodeId: 'a', refAssetPath: 'mira.png' },
  ] });
  const characters = [
    { id: 'c1', name: 'Sam', description: 'Navigator' },
    { id: 'c1', name: 'Alex', description: 'Mechanic' },
  ];
  providers.generateText = async () => ({ text: JSON.stringify({ characters, shots: [] }), model: 'text' });
  const result = await extractProjectEntities(store, providers, ids[0], { text: 'Sam and Alex', createCharacterNodes: true });
  const reopened = new ProjectStore(root);
  const runtime = new AgentRuntime({ projectStore: reopened, providers: new ProviderService(path.join(root, 'config.json')) });
  const saved = (await reopened.getProject(ids[0])).entities!;
  assert.deepEqual(saved, result.entities);
  assert.equal(saved[0].id, mira.id);
  assert.equal(saved[0].refAssetPath, 'mira.png');
  assert.equal(saved[0].refNodeId, 'a');
  for (const [index, character] of [mira, ...characters].entries()) {
    const { id } = saved[index];
    const mention = { kind: 'entity' as const, id, label: character.name, value: id };
    const { contextLines } = await runtime.resolveMentions(...ids, '', [mention]);
    assert.equal(contextLines.length, 1);
    assert.ok(contextLines[0].includes(character.description), contextLines[0]);
  }
  assert.equal(new Set(saved.map(e => e.id)).size, 3);
  assert.deepEqual(saved.slice(1).map(e => e.refNodeId), result.createdNodes.map(n => n.id));
  const together = await runtime.resolveMentions(...ids, saved.map(e => `@entity:${e.id}`).join(' '));
  assert.equal(together.contextLines.length, 3);
  assert.ok(together.contextLines.every((line, i) => line.includes(saved[i].description)));

  providers.generateText = async () => ({ text: JSON.stringify({ entities: [
    { ...mira, id: 'other', description: 'Captain' }, { ...characters[0], id: 'changed' },
  ] }), model: 'text' });
  const again = await extractProjectEntities(reopened, providers, ids[0], { text: 'Mira and Sam', createCharacterNodes: true });
  assert.deepEqual(again.createdNodes, []);
  assert.equal(again.entities[0].description, 'Captain');
  for (const [index, before] of saved.entries()) {
    const after = again.entities[index];
    assert.equal(after.id, before.id);
    assert.equal(after.refNodeId, before.refNodeId);
    assert.equal(after.refAssetPath, before.refAssetPath);
  }
});

test('the first new entity keeps an unused provider ID when the same response repeats it', async t => {
  const { ids, store, providers } = await setup(t);
  const entities = [
    { id: 'same', name: 'Sam' }, { id: 'same', name: 'Alex' },
    { id: 'same', name: 'Station', kind: 'scene' }, { id: 'prop1', name: 'Map', kind: 'prop' },
  ];
  providers.generateText = async () => ({ text: JSON.stringify(entities), model: 'text' });
  const result = await extractProjectEntities(store, providers, ids[0], { text: 'Sam and Alex at the station' });
  const saved = (await store.getProject(ids[0])).entities!;
  assert.equal(saved[0].id, 'same');
  assert.equal(saved[3].id, 'prop1');
  assert.equal(new Set(saved.map(e => e.id)).size, 4);
  assert.deepEqual(result.entities, saved);
});

test('an unavailable extractor cannot persist an invented character or scene', async t => {
  const { ids, store, providers } = await setup(t);
  const before = await store.getProject(ids[0]);
  const failure = new Error('Text provider unavailable');
  providers.generateText = async () => { throw failure; };
  await assert.rejects(extractProjectEntities(store, providers, ids[0], {
    text: 'The curtains rise.', createCharacterNodes: true,
  }), failure);
  providers.generateText = async () => ({ text: '{private draft}', model: 'text' });
  await assert.rejects(extractProjectEntities(store, providers, ids[0], { text: 'The curtains rise.' }),
    { message: 'Entity extraction returned invalid JSON' });
  assert.deepEqual((await store.getProject(ids[0])).entities, before.entities);
});

test('script-shaped model output preserves names outside the surname heuristic', async t => {
  const { ids, store, providers } = await setup(t);
  providers.generateText = async () => ({
    text: JSON.stringify({ characters: [{ name: '王岚', promptAnchor: 'A pilot in a red flight suit' }], shots: [] }),
    model: 'text',
  });
  const result = await extractProjectEntities(store, providers, ids[0], {
    text: '王岚推开舱门。', createCharacterNodes: true,
  });
  assert.deepEqual(result.entities.map(e => e.name), ['王岚']);
  assert.match(result.createdNodes[0].data.prompt!, /red flight suit/);
});

test('a fallback can still create a sheet for a name in the script, without rebuilding unrelated sheets', async t => {
  const { ids, store, providers } = await setup(t);
  providers.generateText = async () => ({ text: '[{"name":"Mira","kind":"character"}]', model: 'text' });
  const first = await extractProjectEntities(store, providers, ids[0], { text: 'Mira', createMaterialPresets: false });
  const material = t.mock.method(store, 'createUserMaterial');
  providers.generateText = async () => ({ text: 'invalid JSON', model: 'text' });
  const result = await extractProjectEntities(store, providers, ids[0], {
    text: '侦探苏晴：开门。', createCharacterNodes: true,
  });
  assert.deepEqual(result.entities.map(e => e.name), ['Mira', '苏晴']);
  assert.deepEqual(result.entities[0], first.entities[0]);
  assert.equal(result.createdNodes.length, 1);
  assert.equal(result.entities[1].refNodeId, result.createdNodes[0].id);
  assert.deepEqual(material.mock.calls.map(call => call.arguments[0].name), ['苏晴']);
});

test('OPEND-7235: entity extraction propagates a charge rejection without fallback writes', async t => {
  const { ids, store, providers } = await setup(t);
  providers.generateText = async () => { throw new MissingProviderCredentialsError('workspace changed'); };
  const before = await store.getProject(ids[0]);
  await assert.rejects(extractProjectEntities(store, providers, ids[0], { text: 'A detective enters.' }),
    MissingProviderCredentialsError);
  assert.deepEqual((await store.getProject(ids[0])).entities, before.entities);
});

test('explicit OpenDesign billing and auth rejections preserve CTA codes and permit a new attempt', async t => {
  const { ids, store, providers, executor } = await setup(t);
  const generate = providers.generateImage;
  const options = { guarded: true, idempotencyKey: 'task:a' };
  for (const [status, code] of [[401, 'auth_expired'], [402, 'insufficient_balance'], [403, 'tier_limit_exceeded']] as const) {
    providers.generateImage = async () => { throw new OpenDesignMediaError('image', status, 'mock'); };
    await assert.rejects(executor.runNode(...ids, 'a', options), OpenDesignMediaError);
    assert.equal((await store.getCanvas(...ids)).nodes.find(n => n.id === 'a')?.data.errorCode, code);
  }
  providers.generateImage = generate;
  const { node } = await executor.runNode(...ids, 'a', options);
  assert.equal(node.data.errorCode, undefined);
  assert.equal(node.data.status, 'completed');
  providers.generateImage = async () => { throw new OpenDesignMediaError('image', 503, 'mock'); };
  await assert.rejects(executor.runNode(...ids, 'b', { guarded: true }), OpenDesignMediaError);
  await assert.rejects(executor.runNode(...ids, 'b', { guarded: true }), /unknown/);
});

test('a rejected workflow reports its last sibling commit for a guarded retry', async t => {
  const { ids, revision, store, providers, executor } = await setup(t);
  const generate = providers.generateImage;
  providers.generateImage = async input => {
    if (input.prompt === 'a') throw new OpenDesignMediaError('image', 429, 'busy');
    return generate(input);
  };
  let committed: string | undefined;
  await assert.rejects(executor.runWorkflow(...ids, {
    nodeIds: ['a', 'b'], guarded: true, expectedRevision: revision, concurrency: 2, idempotencyKey: 'turn',
    onRejected: value => { committed = value; },
  }), OpenDesignMediaError);
  const canvas = await store.getCanvas(...ids);
  assert.equal(canvas.nodes.find(n => n.id === 'b')?.data.status, 'completed');
  assert.equal(committed, canvas.revision);
  providers.generateImage = generate;
  await executor.runNode(...ids, 'a', { guarded: true, expectedRevision: committed, idempotencyKey: 'turn:a' });
});

test('guarded text retries definite Link rejections and keeps ambiguous dispatches pending', async t => {
  const { ids, store, providers, executor } = await setup(t);
  await store.addNode(...ids, { id: 'text', type: 'text', data: { mode: 'llm', model: 'text', prompt: 'hello' } });
  const run = () => executor.runNode(...ids, 'text', { guarded: true, idempotencyKey: 'turn:text' });
  for (const [status, code] of [[400, undefined], [401, 'auth_expired'], [402, 'insufficient_balance'],
    [403, 'tier_limit_exceeded'], [429, 'rate_limited'], [503, undefined]] as const) {
    providers.generateText = async () => {
      throw new LinkError(status, status === 403 ? { error: { code } } : undefined);
    };
    await assert.rejects(run(), LinkError);
    assert.equal((await store.getCanvas(...ids)).nodes.find(n => n.id === 'text')?.data.errorCode, code);
  }
  await assert.rejects(run(), /unknown/);
});

test('OPEND-7249: Studio turns reuse an unchanged video after unrelated edits and reordered overrides', async t => {
  const { ids, store, providers, executor, calls } = await setup(t);
  const { canvas } = await store.addNode(...ids, {
    id: 'clip', type: 'video', data: { prompt: 'red ball', mode: 'text-to-video' },
  });
  const turn = new TurnGuard({
    projectId: ids[0], canvasId: ids[1], revision: canvas.revision!, mode: 'auto',
    initialNodeIds: canvas.nodes.map(n => n.id), selectedNodeIds: ['clip'], requiredProviderIds: {},
  }, 'run one clip');
  providers.generateVideo = async input => {
    calls.push(input.prompt);
    return { model: 'video', outputs: [] };
  };
  const run = (overrides: { prompt: string; durationSec: number }) =>
    turn.invoke(store, 'run_node', { nodeId: 'clip', overrides }, () =>
      executor.runNode(...ids, 'clip', { ...turn.executionOptions('clip'), overrides }));
  const first = await run({ prompt: 'blue ball', durationSec: 4 });
  const edited = await turn.invoke(store, 'update_node', { nodeId: 'a' }, () =>
    store.updateNode(...ids, 'a', { data: { prompt: 'unrelated' } }));
  const repeated = await run({ durationSec: 4, prompt: 'blue ball' });
  assert.equal(repeated.job.id, first.job.id);
  assert.equal(repeated.canvas.revision, edited.canvas.revision);
  assert.equal(turn.binding.revision, edited.canvas.revision);
  await assert.rejects(run({ durationSec: 4, prompt: 'changed' }), /already completed/);
  assert.deepEqual(calls, ['blue ball']);
});

test('a concurrent call and a later workflow replay cannot resubmit a completed paid operation', async t => {
  const { ids, executor, providers, calls, store } = await setup(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  providers.generateImage = async input => {
    calls.push(input.prompt);
    entered.resolve();
    await release.promise;
    return { outputs: [], model: 'image' };
  };
  const run = executor.runNode(...ids, 'a', { guarded: true, idempotencyKey: 'task:a' });
  await entered.promise;
  try {
    await assert.rejects(executor.runNode(...ids, 'a', { guarded: true }));
  } finally {
    release.resolve();
  }
  const { job } = await run;
  const fresh = new WorkflowExecutor(store, providers);
  await assert.rejects(fresh.runWorkflow(...ids, {
    guarded: true, idempotencyKey: 'task', nodeIds: ['a', 'b'],
  }), new RegExp(job.id));
  assert.deepEqual(calls, ['a']);
});

test('a cancelled paid call with a late result cannot advance the workflow or be submitted again', async t => {
  const { ids, executor, providers, calls, store } = await setup(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  providers.generateImage = async input => {
    calls.push(input.prompt);
    entered.resolve();
    await release.promise;
    return { outputs: [], model: 'image' };
  };
  const run = executor.runWorkflow(...ids, { guarded: true, nodeIds: ['a', 'c'] });
  await entered.promise;
  const workflow = executor.listJobs().find(job => job.kind === 'workflow')!;
  executor.cancelJob(workflow.id);
  release.resolve();
  await assert.rejects(run);
  assert.equal(executor.getJob(workflow.id)?.status, 'cancelled');
  const fresh = new WorkflowExecutor(store, providers);
  await assert.rejects(fresh.runNode(...ids, 'a', { guarded: true }), /unknown/);
  assert.deepEqual(calls, ['a']);
});

test('a revision conflict during provider discovery stops before charging and permits a fresh request', async t => {
  const { ids, providers, executor, calls, store } = await setup(t);
  const generate = providers.generateImage;
  providers.checksDispatch = true;
  providers.generateImage = async input => {
    await store.updateNode(...ids, 'b', { data: { prompt: 'edited during model discovery' } });
    await input.beforeDispatch?.();
    return generate(input);
  };
  await assert.rejects(executor.runNode(...ids, 'a', { guarded: true }), CanvasRevisionConflictError);
  assert.deepEqual(calls, []);
  providers.generateImage = generate;
  providers.checksDispatch = false;
  await executor.runNode(...ids, 'a', { guarded: true });
  assert.deepEqual(calls, ['a']);
});

test('a paid provider prefix cannot override a confirmed billing route', async t => {
  const { root } = await setup(t);
  const config = path.join(root, 'provider.json');
  await writeFile(config, JSON.stringify({ providers: [
    { id: 'atlascloud', kind: 'atlascloud', enabled: true, apiKey: 'local-test' },
  ] }));
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('unexpected request'); });
  const service = new ProviderService(config);
  for (const model of ['opendesign:example', 'fal:example', 'wavespeed:example']) {
    await assert.rejects(service.generateVideo({ model, prompt: 'test', requiredProviderId: 'atlascloud' }), /No fallback/);
  }
  assert.equal(requests, 0);
});

test('limited permissions do not let a director create a graph outside the selection', async t => {
  const { ids, store, executor, providers } = await setup(t);
  await store.addNode(...ids, { id: 'director', type: 'director', data: { prompt: 'scene' } });
  providers.generateText = async () => ({ text: '{"shots":[{"title":"First"}]}', model: 'mock' });
  const result = await executor.runNode(...ids, 'director', { authorizedNodeIds: ['director'] });
  assert.equal(result.canvas.nodes.length, 4);
  assert.equal(result.node.data.scriptShots?.length, 1);
});

test('disabled local models never fall through to a cloud catalog or generation', async t => {
  const { root } = await setup(t);
  const config = path.join(root, 'config.json');
  await writeFile(config, JSON.stringify({ providers: [
    { id: 'local-minimax-h3', kind: 'local-video', enabled: false },
    { id: 'opendesign-account', kind: 'opendesign-account', enabled: false },
    { id: 'atlascloud', kind: 'atlascloud', enabled: true, apiKey: 'local-test' },
  ] }));
  const service = new ProviderService(config);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('unexpected request'); });
  await assert.rejects(service.resolveModel('local/minimax-h3-fl2va', 'video'), /local/i);
  await assert.rejects(service.resolveModel('local/minimax-h3-image', 'image', 'atlascloud'), /local/i);
  assert.equal(requests, 0);
});

test('unsupported local and compatible routes fail before dispatch without locking the node for later requests', async t => {
  const { root, ids, store, executor, providers, calls } = await setup(t);
  const config = path.join(root, 'config.json');
  await writeFile(config, JSON.stringify({ providers: [
    { id: 'local-minimax-h3', kind: 'local-video', enabled: true, notes: 'engine=h3c' },
    { id: 'compatible', kind: 'openai-compatible', enabled: true, baseUrl: 'http://localhost:1' },
  ] }));
  const service = new ProviderService(config);
  const restricted = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('unexpected request'); });
  const local = 'local-minimax-h3';
  const frame = await store.saveAssetBuffer(ids[0], {
    buffer: VALID_PNG_BUFFER, filename: 'first.png', kind: 'image', role: 'first_frame',
  });
  providers.generateAudio = providers.generateVideo = async () => {
    calls.push('test');
    return { outputs: [], model: 'mock' };
  };
  for (const [type, model, requiredProviderId] of [
    ['audio', 'voice', local], ['image', 'local/minimax-h3-image', local],
    ['video', 'clip', 'compatible'], ['video', 'alibaba/happywan/image-to-video', local],
  ] as const) {
    const id = 'test-' + type + '-' + requiredProviderId;
    await store.addNode(...ids, { id, type, data: { prompt: 'test', model, inputAssets: type === 'video' ? [frame] : [] } });
    await assert.rejects(restricted.runNode(...ids, id, { requiredProviderId }), type === 'image'
      ? { code: 'local_image_endpoint_unsupported', message: "This endpoint doesn't support images. Switch to an engine that does." }
      : /does not support|not available|incompatible/i);
    // The next attempt must reach an available adapter, even with the same node ID.
    const result = await executor.runNode(...ids, id, { guarded: true });
    assert.equal(result.job.status, 'completed');
  }
  assert.equal(calls.length, 4);
  assert.equal(requests, 0);
  const route = await service.resolveModel('local/h3', 'video', local, undefined, true);
  assert.equal(route.provider.id, local);
  assert.equal(route.model.id, 'local/minimax-h3-fl2va');
});

test('OPEND-7499/7524: workflow reuses finished sources, validates actual files and only dispatches the consumer', async t => {
  const { ids, store, executor, calls, providers, root } = await setup(t);
  const file = 'assets/images/source.png';
  const image = { id: 'still', kind: 'image' as const, name: 'still', relativePath: file, createdAt: '' };
  const audio = { ...image, id: 'audio', kind: 'audio' as const, relativePath: 'assets/audio/voice.mp3' };
  await store.updateNode(...ids, 'a', { data: { status: 'completed', mode: undefined, prompt: '', outputAssets: [image] } });
  await store.addNode(...ids, { id: 'voice', type: 'audio', data: {
    model: 'libtv/audio', status: 'completed', prompt: '', outputAssets: [audio],
  } });
  const canvas = await store.getCanvas(...ids);
  assert.deepEqual([...workflowInputIssues(canvas)], []);
  const source = canvas.nodes.find(n => n.id === 'a')!;
  for (const patch of [{ status: 'idle' as const }, { outputAssets: [] }, { outputAssets: [audio] }, { mode: 'text-to-image' }]) {
    const nodes = [{ ...source, data: { ...source.data, ...patch } }];
    assert.equal([...workflowInputIssues({ ...canvas, nodes })][0]?.issue.code, 'image_t2i_missing_prompt');
  }
  const run = () => executor.runWorkflow(...ids, { all: true, concurrency: 1 });
  await assert.rejects(run(), { code: 'media_input_missing' });
  assert.deepEqual(calls, []);
  await writeFile(path.join(root, ids[0], file), VALID_PNG_BUFFER);
  const planned: string[] = [];
  providers.validateMediaBindings = async nodes => { planned.push(...nodes.map(n => n.id)); };
  const result = await run();
  assert.deepEqual(calls, ['b', 'c']);
  assert.ok(!planned.includes('a') && !planned.includes('voice'));
  assert.deepEqual(result.canvas.nodes.find(n => n.id === 'a')?.data.outputAssets, [image]);
});

test('OPEND-7499: a connected remote template still is fetched once, checked and passed as a local file', async t => {
  const { store, ids, executor, providers } = await setup(t);
  const url = 'https://libtv-res.liblib.art/example.webp';
  const asset = { id: 'img', kind: 'image' as const, relativePath: 'remote/img.webp', url, name: 'still', createdAt: '' };
  const fetches: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    fetches.push(input);
    assert.equal(init.redirect, 'error');
    return new Response(new Uint8Array(VALID_PNG_BUFFER));
  });
  const setSource = (url: string) => store.updateNode(...ids, 'a', { data: {
    status: 'completed', prompt: '', outputAssets: [{ ...asset, url }],
  } });
  const run = () => executor.runWorkflow(...ids, { all: true, concurrency: 1 });
  for (const unsafe of ['https://libtv-res.liblib.art.example.org/untrusted',
    'https://storage.googleapis.com/tablabs-453508-data-agent/../other/file.webp']) {
    await setSource(unsafe);
    await assert.rejects(run(), /输入图片/);
  }
  assert.deepEqual(fetches, []);
  await setSource(url);
  const { collectCanvasMediaRefs } = await import('../shared/media-refs.ts');
  assert.deepEqual(collectCanvasMediaRefs(await store.getCanvas(...ids)), []);
  let consumed = false;
  providers.generateImage = async input => {
    if (input.prompt === 'c') {
      const { readFile } = await import('node:fs/promises');
      assert.deepEqual(await readFile(input.imagePaths![0]), VALID_PNG_BUFFER);
      consumed = true;
    }
    return { outputs: [], model: 'image' };
  };
  await run();
  assert.ok(consumed);
  assert.deepEqual(fetches, [url]);
});

test('OPEND-7499: a missing still in a mixed edit blocks before video dispatch', async t => {
  const { ids, store, executor, calls } = await setup(t);
  await store.updateNode(...ids, 'a', { data: { status: 'completed', prompt: '', outputAssets: [
    { id: 'still', name: 'still', relativePath: 'assets/images/missing.png', kind: 'image', createdAt: '' },
  ] } });
  await store.addNode(...ids, { id: 'video', type: 'video', data: { prompt: 'video', mode: 'text-to-video' } });
  await store.addNode(...ids, { id: 'edit', type: 'editor' });
  await store.updateCanvas(...ids, { edges: ['a', 'video'].map(source => ({ id: source, source, target: 'edit' })) });
  await assert.rejects(executor.runWorkflow(...ids, { all: true }), { code: 'media_input_missing' });
  assert.deepEqual(calls, []);
});

for (const guarded of [false, true]) {
  test('a canvas edit during cast extraction ' + (guarded ? 'rejects a stale revision' : 'survives the new sheet'), async t => {
    const { root, ids, store, providers, revision } = await setup(t);
    const editor = new ProjectStore(root);
    providers.generateText = async () => ({ text: '{"entities":[{"name":"Mira","kind":"character"}]}', model: 'text' });
    // The editor saves after text generation, while the sheet's image model is being resolved.
    providers.resolveNodeModelBinding = async () => {
      const current = await editor.getCanvas(...ids);
      const [a, , c] = current.nodes;
      assert.ok(a && c);
      await editor.updateCanvas(...ids, {
        nodes: [
          { ...a, position: { x: 50, y: 90 }, data: { ...a.data, prompt: 'revised' } }, c,
          { id: 'note', type: 'text', position: { x: 20, y: 10 }, data: { nodeType: 'text', status: 'idle', label: 'Note' } },
        ],
        edges: [{ id: 'a-note', source: 'a', target: 'note' }],
      });
      return { model: 'portrait', providerId: 'fixture' };
    };
    const extract = extractProjectEntities(store, providers, ids[0], {
      text: 'Mira arrives.', canvasId: ids[1], createCharacterNodes: true, createMaterialPresets: false,
      expectedRevision: guarded ? revision : undefined,
    });
    const result = guarded ? await assert.rejects(extract, CanvasRevisionConflictError) : await extract;
    const saved = await editor.getCanvas(...ids);
    assert.deepEqual(saved.nodes.map(n => n.id), ['a', 'c', 'note', ...(result?.createdNodes.map(n => n.id) ?? [])]);
    assert.deepEqual(saved.nodes[0]?.position, { x: 50, y: 90 });
    assert.equal(saved.nodes[0]?.data.prompt, 'revised');
    assert.deepEqual(saved.edges.map(edge => edge.id), ['a-note']);
    if (result) {
      assert.equal(result.createdNodes.length, 1);
      assert.equal(result.createdNodes[0]?.data.model, 'portrait');
      assert.equal(result.entities[0]?.refNodeId, result.createdNodes[0]?.id);
      assert.equal(result.canvas?.revision, saved.revision);
    } else {
      assert.equal((await editor.getProject(ids[0])).entities?.length ?? 0, 0);
    }
  });
}

for (const [first, pending] of [
  [['Mira'], ['Mira']],
  [['Mira', 'Sam'], ['Sam', 'Alex']],
  [['Mira'], ['Alex']],
]) {
  test(`overlapping extraction of ${first} and ${pending} generates each character once`, async t => {
    const { root, ids, store, providers, calls } = await setup(t);
    await store.updateCanvas(...ids, { nodes: [], edges: [] });
    const extract = (client: ProjectStore, names: string[], resolveNodeModelBinding?: ProviderGatewayLike['resolveNodeModelBinding']) =>
      extractProjectEntities(client, {
        ...providers, resolveNodeModelBinding,
        async generateText() {
          return { text: JSON.stringify(names.map(name => ({ name, id: 'c1' }))), model: 'text' };
        },
      }, ids[0], { text: names.join(', '), createCharacterNodes: true, createMaterialPresets: false });

    const result = await extract(store, pending, async () => {
      await extract(new ProjectStore(root), first);
      return { model: 'portrait', providerId: 'fixture' };
    });
    const names = [...new Set([...first, ...pending])];
    const reopened = new ProjectStore(root);
    const check = async () => {
      const entities = (await reopened.getProject(ids[0])).entities!;
      const canvas = await reopened.getCanvas(...ids);
      assert.equal(canvas.nodes.length, names.length);
      assert.deepEqual(entities.map(e => e.name), names);
      assert.equal(new Set(entities.map(e => e.id)).size, names.length);
      assert.equal(entities[0].id, 'c1');
      for (const [index, entity] of entities.entries()) {
        const sheet = canvas.nodes.find(n => n.id === entity.refNodeId);
        assert.ok(sheet && sheet.data.prompt?.includes(entity.name));
        assert.deepEqual(sheet.position, { x: 100 + index * 320, y: -220 });
      }
      assert.equal(canvas.revision, result.canvas?.revision);
    };
    await check();
    assert.equal(result.createdNodes.length, names.length - first.length);
    for (const cast of [first, pending]) assert.deepEqual((await extract(reopened, cast)).createdNodes, []);
    await check();
    await new WorkflowExecutor(reopened, providers).runWorkflow(...ids, { all: true });
    assert.equal(calls.length, names.length);
    for (const name of names) assert.equal(calls.filter(prompt => prompt.includes(name)).length, 1);
  });
}

test('a sheet deleted during extraction stays deleted until a project-only retry', async t => {
  const { root, ids, store, providers } = await setup(t);
  const options = { text: 'Mira and Sam', createCharacterNodes: true, createMaterialPresets: false };
  const client = () => new ProjectStore(root, { hosted: true });
  providers.generateText = async () => ({ text: '[{"name":"Mira"}]', model: 'text' });
  const first = await extractProjectEntities(store, providers, ids[0], { ...options, text: 'Mira' });
  providers.generateText = async () => ({ text: '[{"name":"Mira"},{"name":"Sam"}]', model: 'text' });
  providers.resolveNodeModelBinding = async () => {
    const canvas = await store.getCanvas(...ids);
    await store.updateCanvas(...ids, { nodes: canvas.nodes.filter(n => n.id !== first.createdNodes[0].id) });
    return { model: 'portrait', providerId: 'fixture' };
  };
  const result = await extractProjectEntities(client(), providers, ids[0], options);
  assert.equal(result.entities[0].refNodeId, undefined);
  assert.deepEqual(result.createdNodes.map(n => n.id), [result.entities[1].refNodeId]);
  const retry = await extractProjectEntities(client(), { ...providers, resolveNodeModelBinding: undefined }, ids[0], options);
  assert.equal(retry.createdNodes.length, 1);
  assert.equal(retry.entities[0].refNodeId, retry.createdNodes[0].id);
});

for (const deleted of [false, true]) {
  test(`overlapping extraction on another canvas ${deleted ? 'does not restore a deleted sheet' : 'keeps the sheet a canvas already has'}`, async t => {
    const { root, ids, store, providers, calls } = await setup(t);
    await store.updateCanvas(...ids, { nodes: [], edges: [] });
    const other = await store.createCanvas(ids[0], { name: 'Other', activate: false });
    providers.generateText = async () => ({ text: '[{"name":"Mira"}]', model: 'text' });
    const extract = (canvasId: string, resolveNodeModelBinding?: ProviderGatewayLike['resolveNodeModelBinding']) =>
      extractProjectEntities(new ProjectStore(root), { ...providers, resolveNodeModelBinding }, ids[0],
        { text: 'Mira', canvasId, createCharacterNodes: true, createMaterialPresets: false });
    const [sheet] = (await extract(ids[1])).createdNodes;

    const result = await extract(ids[1], async () => {
      assert.equal((await extract(other.id)).createdNodes.length, 1);
      if (deleted) await store.updateCanvas(...ids, { nodes: [] });
      return { model: 'portrait', providerId: 'fixture' };
    });
    assert.deepEqual(result.createdNodes, []);
    const { nodes } = await store.getCanvas(...ids);
    const copy = (await store.getCanvas(ids[0], other.id)).nodes[0];
    const [mira] = (await store.getProject(ids[0])).entities!;
    assert.deepEqual(nodes.map(n => n.id), deleted ? [] : [sheet.id]);
    assert.equal(mira.refNodeId, deleted ? copy.id : sheet.id);
    if (deleted) return;

    assert.deepEqual((await extract(ids[1])).createdNodes, []);
    await new WorkflowExecutor(new ProjectStore(root), providers).runWorkflow(...ids, { all: true });
    assert.equal(calls.length, 1);
  });
}
