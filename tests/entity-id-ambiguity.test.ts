import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentRuntime } from '../server/agents/runtime.ts';
import { buildTurnContext } from '../server/agents/turn-context.ts';
import { mutationMessage } from '../server/mcp/tool-failure.ts';
import { extractProjectEntities } from '../server/projects/entities.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { applyProjectUpdate, type ProjectPatchObject } from '../server/projects/project-update.ts';
import { ProviderService } from '../server/providers/store.ts';
import { NodeValidationError, WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { entitiesForId } from '../shared/entity-references.ts';
import { collectConsumedNodeMediaRefs, validateCanvasNodeInputs, validateCanvasWorkflowInputs } from '../shared/node-validation.ts';
import type { ProjectMetadata, StoryEntity } from '../shared/types.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

function entity(id: string, name: string, description: string, visualPrompt: string): StoryEntity {
  return {
    id, name, kind: 'character', description, visualPrompt,
    voiceId: name, refAssetPath: `assets/refs/${name.toLowerCase()}.png`, refNodeId: `sheet-${name.toLowerCase()}`,
  };
}

const duplicateCast = [
  entity('c1', 'Mira', 'Pilot of the old crew', 'short silver hair, flight suit'),
  entity('c1', 'Sam', 'Navigator with a secret', 'curly dark hair, blue scarf'),
  entity('c1', 'Alex', 'Mechanic who fixes everything', 'shaved head, oil-stained jacket'),
  entity('c2', 'Nora', 'Station chief', 'long braid, green coat'),
];

async function setup(t: TestContext, entities: StoryEntity[] = duplicateCast) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-entity-ambiguity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Legacy duplicate cast' });
  const ids = [project.id, canvas.id] as const;
  await store.addNode(...ids, {
    id: 'shot', type: 'image', data: { label: 'Shot', prompt: 'rainy street', mode: 'text-to-image' },
  });
  await store.updateProject(project.id, { entities });
  const { revision } = await store.updateCanvas(...ids, {
    consistencyLock: { locked: true, characterIds: ['c1', 'c2'] },
  });
  return { root, store, ids, revision };
}

function runtimeFor(root: string, store: ProjectStore) {
  return new AgentRuntime({ projectStore: store, providers: new ProviderService(path.join(root, 'config.json')) });
}

test('duplicate character IDs are ambiguous in Agent and validation regardless of list order', async t => {
  const { root, store, ids } = await setup(t);
  const reopened = new ProjectStore(root);
  const runtime = runtimeFor(root, reopened);
  const savedProject = await reopened.getProject(ids[0]);
  const savedCanvas = await reopened.getCanvas(...ids);
  const node = savedCanvas.nodes.find(n => n.id === 'shot')!;

  const validate = (entities: StoryEntity[]) =>
    validateCanvasNodeInputs(savedCanvas, node, { entities, locale: 'en-US' });

  const firstIssue = validate(savedProject.entities!);
  assert.equal(firstIssue?.code, 'consistency_character_ambiguous');
  assert.match(firstIssue!.message, /c1/);
  for (const name of ['Alex', 'Mira', 'Sam']) assert.match(firstIssue!.message, new RegExp(name));
  assert.equal(
    validateCanvasWorkflowInputs(savedCanvas, ['shot'], 'en-US', savedProject.entities)?.code,
    'consistency_character_ambiguous',
  );
  assert.equal(validateCanvasNodeInputs({
    ...savedCanvas, consistencyLock: { locked: true, characterIds: ['c2'] },
  }, node, { entities: savedProject.entities, locale: 'en-US' }), null);

  const resolved = await runtime.resolveMentions(ids[0], ids[1], '@entity:c1 @entity:c2');
  assert.equal(resolved.contextLines.length, 2);
  const ambiguousLine = resolved.contextLines.find(line => line.includes('@entity:c1'))!;
  assert.ok(ambiguousLine, JSON.stringify(resolved.contextLines));
  for (const description of ['Pilot of the old crew', 'Navigator with a secret', 'Mechanic who fixes everything']) {
    assert.ok(!ambiguousLine.includes(description), ambiguousLine);
  }
  for (const name of ['Alex', 'Mira', 'Sam']) assert.match(ambiguousLine, new RegExp(name));
  assert.ok(ambiguousLine.indexOf('Alex') < ambiguousLine.indexOf('Mira'));
  assert.ok(ambiguousLine.indexOf('Mira') < ambiguousLine.indexOf('Sam'));
  const uniqueLine = resolved.contextLines.find(line => line.includes('@entity:c2'))!;
  assert.match(uniqueLine, /Station chief/);

  const turnContext = buildTurnContext({
    project: savedProject, canvas: savedCanvas, mode: 'plan', references: [], query: 'use the cast',
  });
  const projectContext = JSON.parse(turnContext.match(/<project_context>(.*?)<\/project_context>/)![1]);
  assert.deepEqual(projectContext.consistencyLock.characters, [
    { id: 'c1', ambiguous: true, candidates: ['Alex', 'Mira', 'Sam'] },
    { id: 'c2', name: 'Nora' },
  ]);

  const forwardConsumed = collectConsumedNodeMediaRefs(savedCanvas, node, { entities: savedProject.entities });
  const reversedEntities = [...savedProject.entities!].reverse();
  await reopened.updateProject(ids[0], { entities: reversedEntities });
  await store.updateProject(ids[0], { entities: reversedEntities });

  const orderReopened = new ProjectStore(root);
  const orderRuntime = runtimeFor(root, orderReopened);
  const reversedProject = await orderReopened.getProject(ids[0]);
  const reversedCanvas = await orderReopened.getCanvas(...ids);
  const reversedNode = reversedCanvas.nodes.find(n => n.id === 'shot')!;
  const reversedIssue = validateCanvasNodeInputs(reversedCanvas, reversedNode, {
    entities: reversedProject.entities, locale: 'en-US',
  });
  assert.equal(reversedIssue?.code, firstIssue?.code);
  assert.equal(reversedIssue?.message, firstIssue?.message);

  const reversedMentions = await orderRuntime.resolveMentions(ids[0], ids[1], '@entity:c1 @entity:c2');
  assert.deepEqual(reversedMentions.contextLines, resolved.contextLines);
  assert.deepEqual(
    JSON.parse(buildTurnContext({
      project: reversedProject, canvas: reversedCanvas, mode: 'plan', references: [], query: 'use the cast',
    }).match(/<project_context>(.*?)<\/project_context>/)![1]).consistencyLock.characters,
    projectContext.consistencyLock.characters,
  );
  assert.deepEqual(
    collectConsumedNodeMediaRefs(reversedCanvas, reversedNode, { entities: reversedProject.entities })
      .map(ref => [ref.kind, ref.relativePath]).sort(),
    forwardConsumed.map(ref => [ref.kind, ref.relativePath]).sort(),
  );
});

test('a labeled Agent mention resolves a unique duplicate-ID character instead of the first one', async t => {
  const { root, store, ids } = await setup(t);
  const reopened = new ProjectStore(root);
  const runtime = runtimeFor(root, reopened);
  for (const [label, description] of [
    ['Sam', 'Navigator with a secret'],
    ['Alex', 'Mechanic who fixes everything'],
  ] as const) {
    const resolved = await runtime.resolveMentions(ids[0], ids[1], '@entity:c1', [
      { kind: 'entity', id: 'c1', label, value: '@entity:c1' },
    ]);
    assert.equal(resolved.contextLines.length, 1);
    assert.match(resolved.contextLines[0], new RegExp(description));
    assert.ok(!resolved.contextLines[0].includes('Pilot of the old crew'));
  }
  const repaired = duplicateCast.map(item =>
    item.id !== 'c1' || item.name === 'Mira'
      ? item
      : { ...item, id: item.name === 'Sam' ? 'sam' : 'alex' });
  await store.updateProject(ids[0], { entities: repaired });
  const savedMention = await runtimeFor(root, new ProjectStore(root)).resolveMentions(ids[0], ids[1], '@entity:c1', [
    { kind: 'entity', id: 'c1', label: 'Sam', value: '@entity:c1' },
  ]);
  assert.equal(savedMention.contextLines.length, 1);
  assert.match(savedMention.contextLines[0], /Navigator with a secret/);
});

test('generation rejects ambiguous locked characters before calling providers', async t => {
  const { root, ids, revision } = await setup(t);
  const calls: string[] = [];
  const providers: ProviderGatewayLike = {
    async generateText() { throw new Error('unexpected text call'); },
    async generateImage(input) { calls.push(input.prompt); return { outputs: [], model: 'image' }; },
    async generateVideo() { throw new Error('unexpected video call'); },
    async generateAudio() { throw new Error('unexpected audio call'); },
  };
  const executor = new WorkflowExecutor(new ProjectStore(root), providers);
  await assert.rejects(executor.runNode(...ids, 'shot', { guarded: true, expectedRevision: revision }), {
    code: 'consistency_character_ambiguous',
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(executor.listJobs(), []);
});

test('creator can resolve duplicate IDs, save and reopen with characters and assets intact', async t => {
  const { root, store, ids } = await setup(t);
  const initial = new ProjectStore(root);
  const beforeEntities = (await initial.getProject(ids[0])).entities!;
  const beforeCanvas = await initial.getCanvas(...ids);
  const beforeNode = beforeCanvas.nodes.find(n => n.id === 'shot')!;
  assert.equal(
    validateCanvasNodeInputs(beforeCanvas, beforeNode, { entities: beforeEntities, locale: 'en-US' })?.code,
    'consistency_character_ambiguous',
  );

  const repaired = beforeEntities.map(item =>
    item.id !== 'c1' || item.name === 'Mira'
      ? item
      : { ...item, id: item.name === 'Sam' ? 'sam' : 'alex' });
  await store.updateProject(ids[0], { entities: repaired });
  await store.updateCanvas(...ids, {
    consistencyLock: { locked: true, characterIds: ['sam', 'c2'] },
  });

  const reopened = new ProjectStore(root);
  const savedProject = await reopened.getProject(ids[0]);
  const savedCanvas = await reopened.getCanvas(...ids);
  const savedNode = savedCanvas.nodes.find(n => n.id === 'shot')!;
  assert.deepEqual(savedProject.entities, repaired);
  assert.deepEqual(savedProject.entities!.map(item => item.refAssetPath), beforeEntities.map(item => item.refAssetPath));
  assert.deepEqual(savedProject.entities!.map(item => item.refNodeId), beforeEntities.map(item => item.refNodeId));
  assert.equal(validateCanvasNodeInputs(savedCanvas, savedNode, {
    entities: savedProject.entities, locale: 'en-US',
  }), null);
  assert.equal(validateCanvasWorkflowInputs(savedCanvas, ['shot'], 'en-US', savedProject.entities), null);

  const runtime = runtimeFor(root, reopened);
  const resolved = await runtime.resolveMentions(ids[0], ids[1], '@entity:sam @entity:c1 @entity:c2');
  assert.equal(resolved.contextLines.length, 3);
  assert.match(resolved.contextLines[0], /Navigator with a secret/);
  assert.match(resolved.contextLines[1], /Pilot of the old crew/);
  assert.match(resolved.contextLines[2], /Station chief/);

  const turnContext = buildTurnContext({
    project: savedProject, canvas: savedCanvas, mode: 'plan', references: [], query: 'use the cast',
  });
  const projectContext = JSON.parse(turnContext.match(/<project_context>(.*?)<\/project_context>/)![1]);
  assert.deepEqual(projectContext.consistencyLock.characters, [
    { id: 'sam', name: 'Sam' },
    { id: 'c2', name: 'Nora' },
  ]);
  const consumed = collectConsumedNodeMediaRefs(savedCanvas, savedNode, { entities: savedProject.entities });
  assert.deepEqual(consumed.map(ref => ref.relativePath), ['assets/refs/sam.png', 'assets/refs/nora.png']);
});

test('creator chooses the intended lock character in the banner, then saves, reopens and generates with that character in either cast order', async t => {
  for (const reversed of [false, true]) {
    await t.test(reversed ? 'reversed cast' : 'original cast', async t => {
      const cast = (reversed ? [...duplicateCast].reverse() : duplicateCast).map(item => ({ ...item }));
      const { root, store, ids } = await setup(t, cast);
      await mkdir(path.join(root, ids[0], 'assets', 'refs'), { recursive: true });
      for (const name of ['mira', 'sam', 'alex', 'nora']) {
        await writeFile(path.join(root, ids[0], 'assets', 'refs', `${name}.png`), VALID_PNG_BUFFER);
      }
      const diskProject = await store.getProject(ids[0]);
      const diskCanvas = await store.getCanvas(...ids);
      const beforeNode = diskCanvas.nodes.find(node => node.id === 'shot')!;
      assert.equal(validateCanvasNodeInputs(diskCanvas, beforeNode, {
        entities: diskProject.entities, locale: 'en-US',
      })?.code, 'consistency_character_ambiguous');

      const { useAppStore, api, server } = await loadCanvasStore(t);
      api.updateProject = async (projectId: string, patch: ProjectPatchObject) =>
        applyProjectUpdate(store, projectId, patch);
      t.mock.method(React, 'useSyncExternalStore', (_sub: unknown, read: () => unknown) => read());
      useAppStore.setState({
        locale: 'en-US', activeProjectId: ids[0], activeCanvasId: ids[1],
        projects: [diskProject], canvases: { [`${ids[0]}:${ids[1]}`]: diskCanvas },
        refreshCanvasMediaHealth: async () => ({}),
        pushToast: () => {},
      });
      const { CharacterLockAmbiguity } = await server.ssrLoadModule('/src/components/canvas/CharacterLockAmbiguity.tsx');
      const html = renderToStaticMarkup(React.createElement(CharacterLockAmbiguity, {
        canvas: diskCanvas, node: beforeNode, entities: diskProject.entities,
      }));
      assert.match(html, /data-testid="character-lock-ambiguity"/);
      assert.match(html, /this shot/);
      assert.match(html, /every shot on every canvas/);
      for (const name of ['Alex', 'Mira', 'Sam']) assert.match(html, new RegExp(`>${name}<`));

      const samIndex = diskProject.entities!.findIndex(item => item.name === 'Sam');
      const sam = diskProject.entities![samIndex];
      const { recoverAmbiguousCharacterLock } = await server.ssrLoadModule('/src/store/characterLockRecovery.ts');
      assert.equal(await recoverAmbiguousCharacterLock({
        projectId: ids[0],
        entities: useAppStore.getState().projects.find((item: ProjectMetadata) => item.id === ids[0])?.entities,
        characterId: 'c1',
        selected: sam,
        canvasId: ids[1], nodeId: 'shot',
        confirmProject: async () => true,
        updateProject: useAppStore.getState().updateProject,
      }), true);

      const reopened = new ProjectStore(root);
      const savedProject = await reopened.getProject(ids[0]);
      const savedCanvas = await reopened.getCanvas(...ids);
      const savedEntities = savedProject.entities!;
      assert.equal(savedEntities.length, 4);
      assert.deepEqual(savedCanvas.consistencyLock, { locked: true, characterIds: ['c1', 'c2'] });
      assert.equal(savedEntities.find(item => item.name === 'Sam')?.id, 'c1');
      assert.equal(savedEntities.find(item => item.name === 'Nora')?.id, 'c2');
      assert.equal(new Set(savedEntities.map(item => item.id)).size, 4);
      for (const before of diskProject.entities!) {
        const after = savedEntities.find(item => item.name === before.name)!;
        assert.equal(after.description, before.description);
        assert.equal(after.visualPrompt, before.visualPrompt);
        assert.equal(after.voiceId, before.voiceId);
        assert.equal(after.refAssetPath, before.refAssetPath);
        assert.equal(after.refNodeId, before.refNodeId);
      }
      const savedNode = savedCanvas.nodes.find(node => node.id === 'shot')!;
      assert.equal(validateCanvasNodeInputs(savedCanvas, savedNode, {
        entities: savedEntities, locale: 'en-US',
      }), null);

      const runtime = runtimeFor(root, reopened);
      const mirId = savedEntities.find(item => item.name === 'Mira')!.id;
      const alexId = savedEntities.find(item => item.name === 'Alex')!.id;
      const mentions = await runtime.resolveMentions(ids[0], ids[1], `@entity:c1 @entity:c2 @entity:${mirId} @entity:${alexId}`);
      assert.deepEqual(mentions.contextLines.map(line => line.match(/"([^"]+)"/)?.[1]), ['Sam', 'Nora', 'Mira', 'Alex']);
      assert.match(mentions.contextLines[0], /Navigator with a secret/);
      const savedSamMention = await runtime.resolveMentions(ids[0], ids[1], '@entity:c1', [
        { kind: 'entity', id: 'c1', label: 'Sam', value: '@entity:c1' },
      ]);
      assert.match(savedSamMention.contextLines[0], /Navigator with a secret/);

      const captured: Array<string[] | undefined> = [];
      const providers: ProviderGatewayLike = {
        async generateText() { throw new Error('unexpected text call'); },
        async generateImage(input) { captured.push(input.consistencyImagePaths); return { outputs: [], model: 'image' }; },
        async generateVideo() { throw new Error('unexpected video call'); },
        async generateAudio() { throw new Error('unexpected audio call'); },
      };
      await new WorkflowExecutor(reopened, providers).runNode(...ids, 'shot', { guarded: true });
      assert.equal(captured.length, 1);
      assert.deepEqual((captured[0] ?? []).map(file => path.basename(file)).sort(), ['nora.png', 'sam.png']);
    });
  }
});

test('direct MCP validation failures keep ambiguous character details', () => {
  const message = mutationMessage(new NodeValidationError(
    'The character consistency lock contains duplicate character IDs. (ID "c1" matches: Alex, Mira, Sam)',
    'consistency_character_ambiguous',
  ), 'check_state', false);
  assert.match(message, /c1/);
  for (const name of ['Alex', 'Mira', 'Sam']) assert.match(message, new RegExp(name));
});

async function recoveryClient(t: TestContext, store: ProjectStore, projectId: string) {
  const { useAppStore, api, server } = await loadCanvasStore(t);
  const project = await store.getProject(projectId);
  useAppStore.setState({ projects: [project], activeProjectId: projectId, pushToast: () => {} });
  api.updateProject = (projectId: string, patch: ProjectPatchObject) => applyProjectUpdate(store, projectId, patch);
  const { recoverAmbiguousCharacterLock } = await server.ssrLoadModule('/src/store/characterLockRecovery.ts');
  return (canvasId: string, nodeId: string, choice: string | StoryEntity, entities = project.entities!, confirmProject?: () => Promise<boolean>) =>
    recoverAmbiguousCharacterLock({
      projectId, canvasId, nodeId, confirmProject, characterId: 'c1', entities,
      selected: typeof choice === 'string' ? entities.find(e => e.name === choice) : choice,
      updateProject: useAppStore.getState().updateProject,
    });
}

test('recovery preserves queued additions, reordering and voice edits', async t => {
  const { store, ids, root } = await setup(t);
  const choose = await recoveryClient(t, store, ids[0]);
  const newer = [entity('c3', 'Lee', 'Guest', 'coat'), ...duplicateCast.slice().reverse()]
    .map(e => ({ ...e, voiceId: 'new-' + e.name }));
  const [, success] = await Promise.all([store.updateProject(ids[0], { entities: newer }), choose(ids[1], 'shot', 'Sam')]);
  assert.equal(success, true);
  const saved = (await new ProjectStore(root).getProject(ids[0])).entities!;
  assert.deepEqual(saved.map(e => [e.name, e.voiceId]), newer.map(e => [e.name, e.voiceId]));
  assert.equal(new Set(saved.map(e => e.id)).size, newer.length);
});

test('conflicting stale choices cannot overwrite the first repair', async t => {
  const { store, ids, root } = await setup(t);
  const choose = await recoveryClient(t, store, ids[0]);
  assert.equal(await choose(ids[1], 'shot', 'Sam'), true);
  const first = await store.getProject(ids[0]);
  assert.equal(await choose(ids[1], 'shot', 'Mira'), false);
  assert.deepEqual(await new ProjectStore(root).getProject(ids[0]), first);
});

test('declining a project-wide choice leaves the project untouched', async t => {
  const { store, ids, root } = await setup(t);
  const choose = await recoveryClient(t, store, ids[0]);
  const before = await store.getProject(ids[0]);
  const decline = t.mock.fn(async () => false);
  assert.equal(await choose(ids[1], 'shot', 'Sam', before.entities, decline), false);
  assert.equal(decline.mock.callCount(), 1);
  assert.deepEqual(await new ProjectStore(root).getProject(ids[0]), before);
});

test('failed recovery saves never report success from cached duplicates', async t => {
  const { store, ids } = await setup(t);
  t.mock.method(store, 'updateProject', async () => { throw new Error('disk full'); });
  const choose = await recoveryClient(t, store, ids[0]);
  assert.equal(await choose(ids[1], 'shot', 'Sam'), false);
});

for (const reversed of [false, true]) for (const mode of ['extraction', 'saved-collision'] as const) {
  test(`${mode} keeps remaining shots recoverable after Sam's assignment (reversed=${reversed})`, async t => {
    const cast = reversed ? duplicateCast.slice().reverse() : duplicateCast;
    const { root, store, ids } = await setup(t, cast);
    const [projectId, canvasId] = ids;
    await store.addNode(...ids, { id: 'second', type: 'image', data: { label: 'Mira', prompt: 'rain' } });
    await mkdir(path.join(root, projectId, 'assets', 'refs'), { recursive: true });
    for (const item of cast) await writeFile(path.join(root, projectId, item.refAssetPath!), VALID_PNG_BUFFER);
    const choose = await recoveryClient(t, store, projectId);
    assert.equal(await choose(canvasId, 'shot', 'Sam'), true);

    if (mode === 'extraction') {
      const providers = {
        async generateText() {
          return { text: JSON.stringify({ characters: [{ id: 'c1', name: 'Lee', description: 'Scout', visualPrompt: 'green hood' }], shots: [] }), model: 'text' };
        },
      } as unknown as ProviderGatewayLike;
      await extractProjectEntities(store, providers, projectId, { text: 'Lee arrives', createCharacterNodes: false });
    } else {
      const current = await store.getProject(projectId);
      await store.updateProject(projectId, {
        entities: [...current.entities!, entity('c1', 'Lee', 'Scout', 'green hood')],
      });
    }

    const reopened = new ProjectStore(root);
    const after = await reopened.getProject(projectId);
    const lee = after.entities!.find(item => item.name === 'Lee')!;
    if (mode === 'extraction') {
      assert.notEqual(lee.id, 'c1');
      assert.equal(lee.lockRecovery?.legacyId, 'c1');
      assert.deepEqual(lee.lockRecovery?.shots, []);
    }
    const sam = after.entities!.find(item => item.name === 'Sam')!;
    assert.deepEqual(sam.lockRecovery, { legacyId: 'c1', shots: [{ canvasId, nodeId: 'shot' }] });

    const canvas = await reopened.getCanvas(...ids);
    const second = canvas.nodes.find(node => node.id === 'second')!;
    const issue = validateCanvasNodeInputs(canvas, second, { entities: after.entities, locale: 'en-US' });
    assert.equal(issue?.code, 'consistency_character_ambiguous');
    for (const name of ['Lee', 'Mira', 'Sam']) assert.match(issue!.message, new RegExp(name));
    assert.equal(await choose(canvasId, 'second', 'Mira', after.entities), true);

    const saved = await new ProjectStore(root).getProject(projectId);
    const savedCanvas = await new ProjectStore(root).getCanvas(...ids);
    const samAfter = saved.entities!.find(item => item.name === 'Sam')!;
    assert.deepEqual(samAfter.lockRecovery, { legacyId: 'c1', shots: [{ canvasId, nodeId: 'shot' }] });
    const miraAfter = saved.entities!.find(item => item.name === 'Mira')!;
    assert.deepEqual(miraAfter.lockRecovery, { legacyId: 'c1', shots: [{ canvasId, nodeId: 'second' }] });
    const leeAfter = saved.entities!.find(item => item.name === 'Lee')!;
    assert.notEqual(leeAfter.id, 'c1');
    assert.deepEqual(leeAfter.lockRecovery, { legacyId: 'c1', shots: [] });
    assert.equal(new Set(saved.entities!.map(item => item.id)).size, saved.entities!.length);
    for (const nodeId of ['shot', 'second']) {
      const node = savedCanvas.nodes.find(item => item.id === nodeId)!;
      assert.equal(validateCanvasNodeInputs(savedCanvas, node, { entities: saved.entities, locale: 'en-US' }), null);
    }

    const calls: string[][] = [];
    const prompts: string[] = [];
    const providers = {
      async generateText() { throw new Error('unexpected'); },
      async generateImage(input) {
        prompts.push(input.prompt);
        calls.push((input.consistencyImagePaths ?? []).map(file => path.basename(file)).sort());
        return { outputs: [], model: 'image' };
      },
      async generateVideo() { throw new Error('unexpected'); },
      async generateAudio() { throw new Error('unexpected'); },
    } satisfies ProviderGatewayLike;
    const executor = new WorkflowExecutor(new ProjectStore(root), providers);
    await executor.runNode(projectId, canvasId, 'shot', { guarded: true });
    await executor.runNode(projectId, canvasId, 'second', { guarded: true });
    assert.deepEqual(calls, [['nora.png', 'sam.png'], ['mira.png', 'nora.png']]);
    assert.deepEqual(prompts.map(prompt => cast.filter(item => prompt.includes(item.visualPrompt)).map(item => item.name).sort()),
      [['Nora', 'Sam'], ['Mira', 'Nora']]);
  });
}

for (const reversed of [false, true]) {
  test(`independent shots within and across canvases (reversed=${reversed})`, async t => {
    const cast = reversed ? duplicateCast.slice().reverse() : duplicateCast;
    const { root, store, ids } = await setup(t, cast);
    const [projectId, canvasId] = ids;
    await store.addNode(...ids, { id: 'second', type: 'image', data: { label: 'Mira', prompt: 'rain' } });
    const other = await store.createCanvas(projectId, { nodes: (await store.getCanvas(...ids)).nodes.slice(0, 1) });
    await store.updateCanvas(projectId, other.id, { consistencyLock: { locked: true, characterIds: ['c1', 'c2'] } });
    await mkdir(path.join(root, projectId, 'assets', 'refs'), { recursive: true });
    for (const e of cast) await writeFile(path.join(root, projectId, e.refAssetPath!), VALID_PNG_BUFFER);
    const choose = await recoveryClient(t, store, projectId);
    assert.equal(await choose(canvasId, 'shot', 'Sam'), true);
    const calls: string[][] = [];
    const prompts: string[] = [];
    const providers: ProviderGatewayLike = {
      async generateImage(input) {
        prompts.push(input.prompt);
        calls.push((input.consistencyImagePaths ?? []).map(file => path.basename(file)).sort());
        return { outputs: [], model: 'image' };
      },
      async generateText() { throw new Error('unexpected'); },
      async generateVideo() { throw new Error('unexpected'); },
      async generateAudio() { throw new Error('unexpected'); },
    };
    const run = (id: string, node: string) =>
      new WorkflowExecutor(new ProjectStore(root), providers).runNode(projectId, id, node, { guarded: true });
    for (const [id, node] of [[canvasId, 'second'], [other.id, 'shot']]) {
      await assert.rejects(run(id, node), { code: 'consistency_character_ambiguous' });
      const current = await new ProjectStore(root).getProject(projectId);
      // The other canvas can still have its original cast snapshot open.
      assert.equal(await choose(id, node, 'Mira', id === canvasId ? current.entities : cast), true);
    }
    assert.deepEqual(calls, []);
    await run(canvasId, 'shot');
    await run(canvasId, 'second');
    await run(other.id, 'shot');
    assert.deepEqual(calls, [['nora.png', 'sam.png'], ['mira.png', 'nora.png'], ['mira.png', 'nora.png']]);
    assert.deepEqual(prompts.map(prompt => cast.filter(e => prompt.includes(e.visualPrompt)).map(e => e.name).sort()),
      [['Nora', 'Sam'], ['Mira', 'Nora'], ['Mira', 'Nora']]);
    const saved = (await new ProjectStore(root).getProject(projectId)).entities!;
    assert.equal(saved.length, cast.length);
    for (const [index, original] of cast.entries()) {
      for (const [key, value] of Object.entries(original)) {
        if (key !== 'id' || original.id === 'c2') assert.equal(saved[index][key as keyof StoryEntity], value);
      }
    }
  });
}

function sameVisualVoiceCast(voiceA: string | null = 'Zephyr', voiceB: string | null = 'Puck'): StoryEntity[] {
  const shared: Omit<StoryEntity, 'voiceId'> = {
    id: 'c1',
    name: 'Sam',
    kind: 'character',
    description: 'Navigator with a secret',
    visualPrompt: 'curly dark hair, blue scarf',
    refAssetPath: 'assets/refs/Sam.png',
    refNodeId: 'sheet-sam',
  };
  return [
    { ...shared, ...(voiceA !== null ? { voiceId: voiceA } : {}) },
    { ...shared, ...(voiceB !== null ? { voiceId: voiceB } : {}) },
    entity('c2', 'Nora', 'Station chief', 'long braid, green coat'),
  ];
}

test('duplicate characters differing only in voice are distinguished in picker, validation, and Agent', async t => {
  for (const reversed of [false, true]) {
    await t.test(reversed ? 'reversed cast' : 'original cast', async t => {
      const cast = reversed ? sameVisualVoiceCast().reverse() : sameVisualVoiceCast();
      const { root, store, ids } = await setup(t, cast);
      const diskProject = await store.getProject(ids[0]);
      const diskCanvas = await store.getCanvas(...ids);
      const node = diskCanvas.nodes.find(item => item.id === 'shot')!;

      const issueEn = validateCanvasNodeInputs(diskCanvas, node, { entities: diskProject.entities, locale: 'en-US' });
      assert.equal(issueEn?.code, 'consistency_character_ambiguous');
      assert.match(issueEn!.message, /Sam \(voice: Puck\), Sam \(voice: Zephyr\)/);
      const issueZh = validateCanvasNodeInputs(diskCanvas, node, { entities: diskProject.entities, locale: 'zh-CN' });
      assert.match(issueZh!.message, /Sam（音色：Puck）、Sam（音色：Zephyr）/);

      const runtime = runtimeFor(root, new ProjectStore(root));
      const mention = await runtime.resolveMentions(ids[0], ids[1], '@entity:c1');
      assert.match(mention.contextLines[0], /Sam（音色：Puck）、Sam（音色：Zephyr）/);
      const turnContext = buildTurnContext({
        project: diskProject, canvas: diskCanvas, mode: 'plan', references: [], query: 'use Sam',
      });
      const projectContext = JSON.parse(turnContext.match(/<project_context>(.*?)<\/project_context>/)![1]);
      assert.deepEqual(projectContext.consistencyLock.characters[0], {
        id: 'c1', ambiguous: true, candidates: ['Sam (voice: Puck)', 'Sam (voice: Zephyr)'],
      });

      const { useAppStore, server } = await loadCanvasStore(t);
      t.mock.method(React, 'useSyncExternalStore', (_sub: unknown, read: () => unknown) => read());
      const { CharacterLockAmbiguity } = await server.ssrLoadModule('/src/components/canvas/CharacterLockAmbiguity.tsx');
      for (const [locale, expectedA, expectedB] of [
        ['en-US', 'Sam (voice: Puck)', 'Sam (voice: Zephyr)'],
        ['zh-CN', 'Sam（音色：Puck）', 'Sam（音色：Zephyr）'],
      ] as const) {
        useAppStore.setState({
          locale, activeProjectId: ids[0], activeCanvasId: ids[1],
          projects: [diskProject], canvases: { [`${ids[0]}:${ids[1]}`]: diskCanvas },
          pushToast: () => {},
        });
        const html = renderToStaticMarkup(React.createElement(CharacterLockAmbiguity, {
          canvas: diskCanvas, node, entities: diskProject.entities,
        }));
        assert.ok(html.includes(`>${expectedA}<`), html);
        assert.ok(html.includes(`>${expectedB}<`), html);
        assert.ok(html.indexOf(expectedA) < html.indexOf(expectedB), html);
      }

      // Also verify one character with no voice vs one with a voice.
      const noVoiceCast = sameVisualVoiceCast(null, 'Puck');
      useAppStore.setState({ locale: 'en-US', projects: [{ ...diskProject, entities: noVoiceCast }] });
      const noVoiceHtml = renderToStaticMarkup(React.createElement(CharacterLockAmbiguity, {
        canvas: diskCanvas, node, entities: noVoiceCast,
      }));
      assert.ok(noVoiceHtml.includes('>Sam (no voice)<'), noVoiceHtml);
      assert.ok(noVoiceHtml.includes('>Sam (voice: Puck)<'), noVoiceHtml);
    });
  }
});

for (const scope of ['shot', 'project'] as const) {
  for (const chosenVoice of ['Zephyr', 'Puck'] as const) {
    test(`voice-only duplicate Sam accepts ${chosenVoice} (${scope} scope), survives reversed cast reopen and generates`, async t => {
      const otherVoice = chosenVoice === 'Zephyr' ? 'Puck' : 'Zephyr';
      const cast = sameVisualVoiceCast('Zephyr', 'Puck');
      const { root, store, ids } = await setup(t, cast);
      const [projectId, canvasId] = ids;
      await store.addNode(...ids, { id: 'second', type: 'image', data: { label: 'Second', prompt: 'rooftop' } });
      await mkdir(path.join(root, projectId, 'assets', 'refs'), { recursive: true });
      await writeFile(path.join(root, projectId, 'assets/refs/Sam.png'), VALID_PNG_BUFFER);
      await writeFile(path.join(root, projectId, 'assets/refs/nora.png'), VALID_PNG_BUFFER);

      const { useAppStore, api, server } = await loadCanvasStore(t);
      const initialProject = await store.getProject(projectId);
      useAppStore.setState({ projects: [initialProject], activeProjectId: projectId, pushToast: () => {} });
      api.updateProject = (id: string, patch: ProjectPatchObject) => applyProjectUpdate(store, id, patch);
      const { recoverAmbiguousCharacterLock } = await server.ssrLoadModule('/src/store/characterLockRecovery.ts');

      const chooseVoice = (
        nodeId: string,
        voice: string | undefined,
        entities: StoryEntity[],
        confirmProject?: () => Promise<boolean>,
      ) => recoverAmbiguousCharacterLock({
        projectId, canvasId, nodeId, characterId: 'c1', entities,
        selected: entities.find(item => item.name === 'Sam' && item.voiceId === voice),
        confirmProject,
        updateProject: useAppStore.getState().updateProject,
      });

      if (scope === 'project') {
        const declined = t.mock.fn(async () => false);
        assert.equal(await chooseVoice('shot', chosenVoice, initialProject.entities!, declined), false);
        assert.equal(declined.mock.callCount(), 1);
        assert.deepEqual((await new ProjectStore(root).getProject(projectId)).entities, initialProject.entities);
        const accepted = t.mock.fn(async () => true);
        assert.equal(await chooseVoice('shot', chosenVoice, initialProject.entities!, accepted), true);
        assert.equal(accepted.mock.callCount(), 1);
      } else {
        assert.equal(await chooseVoice('shot', chosenVoice, initialProject.entities!), true);
        // Assign the second shot to the OTHER Sam voice to verify independent shot assignments stay intact.
        const midProject = await new ProjectStore(root).getProject(projectId);
        assert.equal(await chooseVoice('second', otherVoice, midProject.entities!), true);
      }

      // Reverse the saved cast order on disk and reopen from a fresh store.
      const beforeReverse = await new ProjectStore(root).getProject(projectId);
      await store.updateProject(projectId, { entities: [...beforeReverse.entities!].reverse() });

      const reopened = new ProjectStore(root);
      const reopenedProject = await reopened.getProject(projectId);
      const reopenedCanvas = await reopened.getCanvas(...ids);
      assert.equal(reopenedProject.entities!.length, 3);
      assert.equal(new Set(reopenedProject.entities!.map(item => item.id)).size, 3);
      for (const nodeId of ['shot', 'second']) {
        const node = reopenedCanvas.nodes.find(item => item.id === nodeId)!;
        assert.equal(validateCanvasNodeInputs(reopenedCanvas, node, {
          entities: reopenedProject.entities, locale: 'en-US',
        }), null);
      }

      const shotResolved = entitiesForId(reopenedProject.entities, 'c1', canvasId, 'shot');
      assert.equal(shotResolved.length, 1);
      assert.equal(shotResolved[0].entity.voiceId, chosenVoice);
      assert.equal(shotResolved[0].entity.refAssetPath, 'assets/refs/Sam.png');

      const secondResolved = entitiesForId(reopenedProject.entities, 'c1', canvasId, 'second');
      assert.equal(secondResolved.length, 1);
      assert.equal(secondResolved[0].entity.voiceId, scope === 'shot' ? otherVoice : chosenVoice);

      const capturedRefs: string[][] = [];
      const capturedPrompts: string[] = [];
      const providers: ProviderGatewayLike = {
        async generateImage(input) {
          capturedPrompts.push(input.prompt);
          capturedRefs.push((input.consistencyImagePaths ?? []).map(file => path.basename(file)).sort());
          return { outputs: [], model: 'image' };
        },
        async generateText() { throw new Error('unexpected'); },
        async generateVideo() { throw new Error('unexpected'); },
        async generateAudio() { throw new Error('unexpected'); },
      };
      const executor = new WorkflowExecutor(reopened, providers);
      await executor.runNode(projectId, canvasId, 'shot', { guarded: true });
      await executor.runNode(projectId, canvasId, 'second', { guarded: true });
      assert.deepEqual(capturedRefs, [['Sam.png', 'nora.png'], ['Sam.png', 'nora.png']]);
      for (const prompt of capturedPrompts) {
        assert.equal(prompt.split('curly dark hair, blue scarf').length - 1, 1);
      }
    });
  }
}

for (const scope of ['shot', 'project'] as const) {
  for (const reversed of [false, true]) {
    test(`voice swap requires a fresh choice before ID allocation (${scope}, reversed=${reversed})`, async t => {
      const cast = sameVisualVoiceCast();
      if (reversed) cast.reverse();
      const { root, store, ids } = await setup(t, cast);
      const [projectId, canvasId] = ids;
      await store.addNode(...ids, { id: 'second', type: 'image', data: { label: 'Second', prompt: 'roof' } });
      const asset = path.join(root, projectId, 'assets/refs/Sam.png');
      await mkdir(path.dirname(asset), { recursive: true });
      await writeFile(asset, VALID_PNG_BUFFER);

      const { useAppStore, api, server } = await loadCanvasStore(t);
      const project = await store.getProject(projectId);
      useAppStore.setState({ projects: [project], activeProjectId: projectId, pushToast: () => {} });
      api.updateProject = (id: string, patch: ProjectPatchObject) => applyProjectUpdate(store, id, patch);
      api.listProjects = async () => ({ projects: [await store.getProject(projectId)], issues: [] });
      const { recoverAmbiguousCharacterLock } = await server.ssrLoadModule('/src/store/characterLockRecovery.ts');
      const confirm = t.mock.fn(async () => true);
      const choose = (voice: string) => {
        const { projects, updateProject } = useAppStore.getState();
        const entities: StoryEntity[] = projects[0].entities!;
        return recoverAmbiguousCharacterLock({
          projectId, canvasId, nodeId: 'shot', characterId: 'c1', entities, updateProject,
          selected: entities.find(item => item.voiceId === voice),
          confirmProject: scope === 'project' ? confirm : undefined,
        });
      };

      const edited = sameVisualVoiceCast('Puck', 'Zephyr');
      if (reversed) edited.reverse();
      await store.updateProject(projectId, { entities: edited });
      assert.equal(await choose('Zephyr'), false);
      assert.deepEqual((await new ProjectStore(root).getProject(projectId)).entities, edited);
      assert.deepEqual(useAppStore.getState().projects[0].entities, edited);
      assert.equal(await choose('Puck'), true);
      assert.equal(confirm.mock.callCount(), scope === 'project' ? 2 : 0);

      const saved = (await new ProjectStore(root).getProject(projectId)).entities!;
      assert.deepEqual(saved.map(e => e.voiceId), edited.map(e => e.voiceId));
      assert.deepEqual(entitiesForId(saved, 'c1', canvasId, 'shot').map(m => m.entity.voiceId), ['Puck']);
      assert.equal(entitiesForId(saved, 'c1', canvasId, 'second').length, scope === 'shot' ? 2 : 1);
      assert.deepEqual(entitiesForId(saved, 'c2', canvasId, 'second').map(m => m.entity), cast.filter(e => e.id === 'c2'));
      assert.deepEqual(await readFile(asset), VALID_PNG_BUFFER);
    });
  }

  for (const mode of ['swap-and-reorder', 'voice-reassignment'] as const) {
    for (const reversed of [false, true]) {
      test(`${mode} requires a fresh choice before ID allocation (${scope}, reversed=${reversed})`, async t => {
        const cast = sameVisualVoiceCast();
        if (reversed) cast.reverse();
        const { root, store, ids } = await setup(t, cast);
        const [projectId, canvasId] = ids;
        await store.addNode(...ids, { id: 'second', type: 'image', data: { label: 'Second', prompt: 'roof' } });
        const asset = path.join(root, projectId, 'assets/refs/Sam.png');
        await mkdir(path.dirname(asset), { recursive: true });
        await writeFile(asset, VALID_PNG_BUFFER);

        const { useAppStore, api, server } = await loadCanvasStore(t);
        const project = await store.getProject(projectId);
        useAppStore.setState({ projects: [project], activeProjectId: projectId, pushToast: () => {} });
        api.updateProject = (id: string, patch: ProjectPatchObject) => applyProjectUpdate(store, id, patch);
        api.listProjects = async () => ({ projects: [await store.getProject(projectId)], issues: [] });
        const { recoverAmbiguousCharacterLock } = await server.ssrLoadModule('/src/store/characterLockRecovery.ts');
        const confirm = t.mock.fn(async () => true);
        const choose = (voice: string) => {
          const { projects, updateProject } = useAppStore.getState();
          const entities: StoryEntity[] = projects[0].entities!;
          return recoverAmbiguousCharacterLock({
            projectId, canvasId, nodeId: 'shot', characterId: 'c1', entities, updateProject,
            selected: entities.find(item => item.voiceId === voice),
            confirmProject: scope === 'project' ? confirm : undefined,
          });
        };

        let edited: StoryEntity[];
        if (mode === 'swap-and-reorder') {
          // Swap the Sams' voices and move Nora from last to first (or first to last when reversed).
          const swapped = sameVisualVoiceCast('Puck', 'Zephyr');
          const nora = swapped.find(item => item.id === 'c2')!;
          const sams = swapped.filter(item => item.id === 'c1');
          if (reversed) sams.reverse();
          edited = reversed ? [...sams, nora] : [nora, ...sams];
        } else {
          // Change Sam A's voice (Zephyr -> Puck) and Sam B's voice (Puck -> Kore).
          edited = sameVisualVoiceCast('Puck', 'Kore');
          if (reversed) edited.reverse();
        }
        await store.updateProject(projectId, { entities: edited });
        assert.equal(await choose('Zephyr'), false);
        assert.deepEqual((await new ProjectStore(root).getProject(projectId)).entities, edited);
        assert.deepEqual(useAppStore.getState().projects[0].entities, edited);
        assert.equal(await choose('Puck'), true);
        assert.equal(confirm.mock.callCount(), scope === 'project' ? 2 : 0);

        const reopened = (await new ProjectStore(root).getProject(projectId)).entities!;
        assert.deepEqual(reopened.map(e => e.voiceId), edited.map(e => e.voiceId));
        assert.deepEqual(entitiesForId(reopened, 'c1', canvasId, 'shot').map(m => m.entity.voiceId), ['Puck']);
        assert.equal(entitiesForId(reopened, 'c1', canvasId, 'second').length, scope === 'shot' ? 2 : 1);
        assert.deepEqual(entitiesForId(reopened, 'c2', canvasId, 'second').map(m => m.entity), cast.filter(e => e.id === 'c2'));
        assert.deepEqual(await readFile(asset), VALID_PNG_BUFFER);
      });
    }
  }

  for (const voice of ['Puck', null]) {
    test(`rejects a selected voice changed to ${voice ?? 'no voice'} on both Sams (${scope})`, async t => {
      const cast = sameVisualVoiceCast('Zephyr', voice);
      const { root, store, ids } = await setup(t, cast);
      const [projectId, canvasId] = ids;
      const choose = await recoveryClient(t, store, projectId);
      const confirm = t.mock.fn(async () => true);
      const edited = sameVisualVoiceCast(voice, voice);
      await store.updateProject(projectId, { entities: edited.reverse() });
      assert.equal(await choose(canvasId, 'shot', cast[0], cast, scope === 'project' ? confirm : undefined), false);
      assert.equal(confirm.mock.callCount(), scope === 'project' ? 1 : 0);
      assert.deepEqual((await new ProjectStore(root).getProject(projectId)).entities, edited);
    });
  }
}

for (const voiceId of ['Puck', undefined]) {
  for (const index of [0, 1]) {
    test(`second shot rejects Sam ${index + 1} when both have ${voiceId ?? 'no voice'} at picker opening`, async t => {
      const cast = sameVisualVoiceCast();
      const { root, store, ids } = await setup(t, cast);
      const [projectId, canvasId] = ids;
      await store.addNode(...ids, { id: 'second', type: 'image', data: { label: 'Second', prompt: 'rooftop' } });
      const choose = await recoveryClient(t, store, projectId);
      assert.equal(await choose(canvasId, 'shot', cast[1], cast), true);

      const distinct = (await store.getProject(projectId)).entities!;
      const edited = distinct.map(item => item.name === 'Sam' ? { ...item, voiceId } : item);
      await store.updateProject(projectId, { entities: edited });
      const opened = (await store.getProject(projectId)).entities!;
      const choices = entitiesForId(opened, 'c1', canvasId, 'second');
      assert.notEqual(choices[0].entity.id, choices[1].entity.id);
      assert.equal(await choose(canvasId, 'second', choices[index].entity, opened), false);

      const reopened = (await new ProjectStore(root).getProject(projectId)).entities!;
      assert.equal(entitiesForId(reopened, 'c1', canvasId, 'second').length, 2);
      const restored = reopened.map(item => ({ ...item, voiceId: distinct.find(e => e.id === item.id)!.voiceId }));
      await store.updateProject(projectId, { entities: restored });
      const selected = restored.find(item => item.voiceId === 'Zephyr')!;
      assert.equal(await choose(canvasId, 'second', selected, restored), true);
      const saved = (await store.getProject(projectId)).entities!;
      assert.deepEqual(entitiesForId(saved, 'c1', canvasId, 'second').map(m => m.entity.id), [selected.id]);
    });
  }
}

test('a second shot follows the selected Sam ID when the first Sam takes its voice', async t => {
  const cast = sameVisualVoiceCast();
  const { root, store, ids } = await setup(t, cast);
  const [projectId, canvasId] = ids;
  await store.addNode(...ids, { id: 'second', type: 'image', data: { label: 'Second', prompt: 'rooftop' } });
  const choose = await recoveryClient(t, store, projectId);
  assert.equal(await choose(canvasId, 'shot', cast[1], cast), true);
  const before = (await store.getProject(projectId)).entities!;
  const selected = before.find(item => item.voiceId === 'Zephyr')!;
  const edited = before.slice().reverse().map(item => {
    if (item.voiceId === 'Zephyr') return { ...item, voiceId: 'Kore' };
    if (item.voiceId === 'Puck') return { ...item, voiceId: 'Zephyr' };
    return item;
  });
  await store.updateProject(projectId, { entities: edited });
  assert.equal(await choose(canvasId, 'second', selected, before), true);

  const saved = (await new ProjectStore(root).getProject(projectId)).entities!;
  assert.deepEqual(entitiesForId(saved, 'c1', canvasId, 'second').map(m => m.entity.id), [selected.id]);
  assert.deepEqual(entitiesForId(saved, 'c1', canvasId, 'shot').map(m => m.entity), [edited.find(e => e.voiceId === 'Zephyr')]);
  assert.equal(saved.find(e => e.id === selected.id)?.voiceId, 'Kore');
});

test('voice-only duplicate recovery preserves concurrent voice edits and rejects ambiguous voice collisions', async t => {
  for (const mode of ['other-character', 'other-sam', 'selected-sam'] as const) {
    await t.test(`preserves concurrent edit (${mode})`, async t => {
      const cast = sameVisualVoiceCast('Zephyr', 'Puck');
      const { root, store, ids } = await setup(t, cast);
      const [projectId, canvasId] = ids;
      const { useAppStore, api, server } = await loadCanvasStore(t);
      const initial = await store.getProject(projectId);
      useAppStore.setState({ projects: [initial], activeProjectId: projectId, pushToast: () => {} });
      api.updateProject = (id: string, patch: ProjectPatchObject) => applyProjectUpdate(store, id, patch);
      const { recoverAmbiguousCharacterLock } = await server.ssrLoadModule('/src/store/characterLockRecovery.ts');

      const edited = initial.entities!.map(item => {
        if (mode === 'other-character' && item.name === 'Nora') return { ...item, voiceId: 'Kore' };
        if (mode === 'other-sam' && item.name === 'Sam' && item.voiceId === 'Puck') return { ...item, voiceId: 'Fenrir' };
        if (mode === 'selected-sam' && item.name === 'Sam' && item.voiceId === 'Zephyr') return { ...item, voiceId: 'Fenrir' };
        return item;
      });
      const [, ok] = await Promise.all([
        store.updateProject(projectId, { entities: edited }),
        recoverAmbiguousCharacterLock({
          projectId, canvasId, nodeId: 'shot', characterId: 'c1',
          entities: initial.entities,
          selected: initial.entities!.find(item => item.name === 'Sam' && item.voiceId === 'Zephyr'),
          updateProject: useAppStore.getState().updateProject,
        }),
      ]);
      assert.equal(ok, true);

      const saved = (await new ProjectStore(root).getProject(projectId)).entities!;
      assert.deepEqual(saved.map(item => [item.name, item.voiceId]), edited.map(item => [item.name, item.voiceId]));
      const resolved = entitiesForId(saved, 'c1', canvasId, 'shot');
      assert.equal(resolved.length, 1);
      assert.equal(resolved[0].entity.voiceId, mode === 'selected-sam' ? 'Fenrir' : 'Zephyr');
    });
  }

  for (const mode of ['both-edited', 'collapsed-same-voice'] as const) {
    await t.test(`rejects stale choice when ${mode}`, async t => {
      const cast = sameVisualVoiceCast('Zephyr', 'Puck');
      const { root, store, ids } = await setup(t, cast);
      const [projectId, canvasId] = ids;
      const { useAppStore, api, server } = await loadCanvasStore(t);
      const initial = await store.getProject(projectId);
      useAppStore.setState({ projects: [initial], activeProjectId: projectId, pushToast: () => {} });
      api.updateProject = (id: string, patch: ProjectPatchObject) => applyProjectUpdate(store, id, patch);
      const { recoverAmbiguousCharacterLock } = await server.ssrLoadModule('/src/store/characterLockRecovery.ts');

      const mutated = initial.entities!.map(item => {
        if (item.name !== 'Sam') return item;
        if (mode === 'both-edited') {
          return { ...item, voiceId: item.voiceId === 'Zephyr' ? 'Kore' : 'Fenrir' };
        }
        return { ...item, voiceId: 'Zephyr' };
      });
      await store.updateProject(projectId, { entities: mutated });
      const ok = await recoverAmbiguousCharacterLock({
        projectId, canvasId, nodeId: 'shot', characterId: 'c1',
        entities: initial.entities,
        selected: initial.entities!.find(item => item.name === 'Sam' && item.voiceId === 'Zephyr'),
        updateProject: useAppStore.getState().updateProject,
      });
      assert.equal(ok, false);
      assert.deepEqual((await new ProjectStore(root).getProject(projectId)).entities, mutated);
    });
  }

  await t.test('accepts choosing a no-voice duplicate Sam and preserves concurrent voice assignment', async t => {
    const cast = sameVisualVoiceCast(null, 'Puck');
    const { root, store, ids } = await setup(t, cast);
    const [projectId, canvasId] = ids;
    const { useAppStore, api, server } = await loadCanvasStore(t);
    const initial = await store.getProject(projectId);
    useAppStore.setState({ projects: [initial], activeProjectId: projectId, pushToast: () => {} });
    api.updateProject = (id: string, patch: ProjectPatchObject) => applyProjectUpdate(store, id, patch);
    const { recoverAmbiguousCharacterLock } = await server.ssrLoadModule('/src/store/characterLockRecovery.ts');

    const edited = initial.entities!.map(item =>
      item.name === 'Sam' && item.voiceId === undefined ? { ...item, voiceId: 'Zephyr' } : item);
    const [, ok] = await Promise.all([
      store.updateProject(projectId, { entities: edited }),
      recoverAmbiguousCharacterLock({
        projectId, canvasId, nodeId: 'shot', characterId: 'c1',
        entities: initial.entities,
        selected: initial.entities!.find(item => item.name === 'Sam' && item.voiceId === undefined),
        updateProject: useAppStore.getState().updateProject,
      }),
    ]);
    assert.equal(ok, true);
    const saved = (await new ProjectStore(root).getProject(projectId)).entities!;
    const resolved = entitiesForId(saved, 'c1', canvasId, 'shot');
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].entity.voiceId, 'Zephyr');
  });
});
