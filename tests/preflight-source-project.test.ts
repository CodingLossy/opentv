import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { TurnGuard } from '../server/agents/turn-guard.ts';
import type { CanvasValidationReport } from '../server/mcp/canvas-validate.ts';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { captureRunInputs } from '../server/workflows/run-review.ts';
import { NodeValidationError } from '../shared/node-validation.ts';
import { makeValidPng } from './fixtures/media.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'preflight-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const deps = createDefaultMcpDeps({
    projectsRoot: join(root, 'projects'), configPath: join(root, 'config.json'),
    templatesPath: join(root, 'templates.json'),
  });
  deps.skipToolCallTracking = true;
  t.mock.method(deps.providers, 'listModelsWithWarnings', async () => ({ models: [], warnings: [] }));
  t.mock.method(deps.providers, 'resolveModel', async () => { throw new Error('Offline catalog'); });
  const store = deps.projectStore;
  const { project, canvas } = await store.createProject({ name: 'Consumer' });
  const { project: source } = await store.createProject({ name: 'Source' });
  const relativePath = 'assets/images/frame.png';
  async function put(owner: typeof project, bytes = makeValidPng(64, 64, owner === project ? 1 : 2)) {
    const file = join(owner.rootDir, relativePath);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  async function addShot(sourceProjectId?: string) {
    const image = await store.addNode(project.id, canvas.id, {
      type: 'image', position: { x: 0, y: 0 },
      data: { status: 'completed', label: 'Frame', outputAssets: [{
        id: 'frame', kind: 'image', relativePath, name: 'frame.png', createdAt: canvas.createdAt,
        sourceProjectId,
      }] },
    });
    const video = await store.addNode(project.id, canvas.id, {
      type: 'video', position: { x: 400, y: 0 },
      data: { label: 'Video', mode: 'image-to-video', prompt: 'Slow zoom', status: 'idle' },
    });
    await store.connectNodes(project.id, canvas.id, {
      source: image.node.id, target: video.node.id, targetHandle: 'first_frame',
    });
    return video.node.id;
  }
  const read = () => store.getCanvas(project.id, canvas.id);
  async function validate(...nodeIds: string[]) {
    const before = await read();
    const result = await callOpenTvMcpTool('opentv_validate_canvas', {
      projectId: project.id, canvasId: canvas.id, nodeIds, checkModels: false,
    }, deps);
    assert.equal(result.isError, undefined);
    assert.deepEqual(await read(), before);
    assert.equal(deps.executor.listJobs(project.id).length, 0);
    assert.ok(Array.isArray(result.structuredContent?.issues));
    return result.structuredContent as Pick<CanvasValidationReport, 'valid' | 'issues'>;
  }
  return { deps, store, project, source, relativePath, put, addShot, validate, read };
}

for (const scenario of ['local', 'source only', 'same path', 'source missing', 'source deleted', 'access denied']) {
  test(`preflight and run review select the same image: ${scenario}`, async t => {
    const { deps, store, project, source, relativePath, put, addShot, validate, read } = await fixture(t);
    if (scenario !== 'source only') await put(project);
    if (scenario !== 'source missing') await put(source);
    const owner = scenario === 'local' ? project.id : source.id;
    const id = await addShot(scenario === 'local' ? undefined : owner);
    if (scenario === 'source deleted') await store.deleteProject(source.id);
    const saved = await read();
    const target = saved.nodes.find(n => n.id === id)!;
    const allowed = (key: string) => key === project.id || (key === source.id && scenario !== 'access denied');
    deps.canAccessProject = allowed;
    const trace = t.mock.method(store, 'resolveAssetAbsolutePath');
    const reads = () => trace.mock.calls.filter(c => c.arguments[1] === relativePath).map(c => c.arguments[0]);
    const report = await validate(id);
    const preflight = reads();
    trace.mock.resetCalls();
    let readable = false;
    try {
      const snapshot = await captureRunInputs(store, project, saved, target, allowed, new Set());
      assert.equal(snapshot.files.length, 1);
      readable = true;
    } catch (error) {
      if (!(error instanceof NodeValidationError && error.code === 'media_input_missing')) throw error;
    }
    assert.equal(readable, allowed(owner) && scenario !== 'source missing' && scenario !== 'source deleted');
    assert.deepEqual(reads(), allowed(owner) ? [owner] : []);
    assert.equal(report.valid, readable);
    assert.deepEqual(preflight, reads());
    if (!readable) assert.deepEqual(report.issues.map(i => i.code), ['media_input_missing']);
  });
}

for (const localFirst of [false, true]) {
  test(`same path, different owners: isolate the missing frame (local first: ${localFirst})`, async t => {
    const { source, put, addShot, validate } = await fixture(t);
    await put(source);
    const first = await addShot(localFirst ? undefined : source.id);
    const second = await addShot(localFirst ? source.id : undefined);
    const report = await validate(first, second);
    assert.deepEqual(report.issues.map(i => [i.nodeId, i.code]), [
      [localFirst ? first : second, 'media_input_missing'],
    ]);
  });
}

for (const scope of ['project', 'turn']) {
  test(`preflight rejects other projects without probing them in a single ${scope}`, async t => {
    const { deps, store, project, source, put, addShot, read, validate } = await fixture(t);
    await put(project);
    await put(source);
    const id = await addShot(source.id);
    const canvas = await read();
    deps.canAccessProject = () => true;
    if (scope === 'project') {
      deps.projectScope = { id: project.id, writeArchive: async () => '' };
    } else {
      deps.turn = new TurnGuard({
        projectId: project.id, canvasId: canvas.id, revision: canvas.revision!, mode: 'plan',
        selectedNodeIds: [], initialNodeIds: canvas.nodes.map(n => n.id), requiredProviderIds: {},
      }, 'preflight-source');
    }
    const trace = t.mock.method(store, 'resolveAssetAbsolutePath');
    const report = await validate(id);
    assert.deepEqual(report.issues.map(i => i.code), ['media_input_cross_project']);
    assert.equal(trace.mock.callCount(), 0);
  });
}

test('a valid local frame cannot mask an empty source frame on the same canvas', async t => {
  const { project, source, put, addShot, validate } = await fixture(t);
  await put(project);
  await put(source, Buffer.alloc(0));
  const local = await addShot();
  const foreign = await addShot(source.id);
  const report = await validate(local, foreign);
  assert.deepEqual(report.issues.map(i => [i.nodeId, i.code]), [[foreign, 'media_input_empty']]);
});

test('an invalid owner never falls back to the current project', async t => {
  const { deps, store, project, source, put, addShot, validate } = await fixture(t);
  await put(project);
  const id = await addShot(source.id + ' ');
  deps.canAccessProject = () => true;
  const trace = t.mock.method(store, 'resolveAssetAbsolutePath');
  const report = await validate(id);
  assert.deepEqual(report.issues.map(i => i.code), ['media_input_missing']);
  assert.equal(trace.mock.callCount(), 0);
});
