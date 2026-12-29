import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { collectWorkflowConsumedMediaRefs, type CanvasValidationReport } from '../server/mcp/canvas-validate.ts';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import type { AssetRef, CanvasNode, ModelDescriptor } from '../shared/types.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';

const edit: ModelDescriptor = {
  id: 'studio-v1', name: 'Studio', displayName: 'Studio', aliases: ['SnowCut'],
  providerId: 'edit-studio', providerKind: 'openai-compatible', modality: 'video',
  categories: [], costTier: 'standard', available: true,
  compatible: { source: 'catalog', protocol: 'openai-videos', declared: {} },
  supportedModes: ['video-to-video'], capabilities: { maxInputVideos: 1 },
};
const mixed: ModelDescriptor = { ...edit, id: 'mixed-v1', aliases: [], supportedModes: ['video-to-video', 'image-to-video'] };
const other: ModelDescriptor = {
  ...edit, providerId: 'other-studio', aliases: [], supportedModes: ['text-to-video'], capabilities: {},
};
const models = [other, edit, mixed];
const missing: AssetRef = { id: 'clip', name: 'clip.mp4', kind: 'video', relativePath: 'assets/clip.mp4', createdAt: '' };

async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-edit-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const deps = createDefaultMcpDeps({ projectsRoot: path.join(root, 'projects'), configPath: path.join(root, 'config.json') });
  deps.skipToolCallTracking = true;
  t.mock.method(deps.providers, 'listModelsWithWarnings', async () => ({ models, warnings: [] }));
  const store = deps.projectStore;
  const { project, canvas } = await store.createProject({ name: 'Video edit' });
  const ids = [project.id, canvas.id] as const;
  const node: CanvasNode = {
    id: 'edit', type: 'video', position: { x: 0, y: 0 },
    data: { label: 'Edit', nodeType: 'video', status: 'idle', prompt: 'Make it snow', providerId: edit.providerId, model: edit.id },
  };
  async function validate(nodeIds?: string[]) {
    const result = await callOpenTvMcpTool('opentv_validate_canvas', { projectId: project.id, canvasId: canvas.id, nodeIds }, deps);
    assert.equal(result.isError, undefined);
    return result.structuredContent as Pick<CanvasValidationReport, 'valid' | 'issues'>;
  }
  return { deps, store, project, ids, node, validate };
}

test('MCP checks missing and valid video sources for implicit and explicit edits', async t => {
  const { store, ids, node, validate } = await setup(t);
  node.data.inputAssets = [missing];
  for (const mode of [undefined, 'video-to-video']) {
    node.data.mode = mode;
    await store.updateCanvas(...ids, { nodes: [node] });
    const report = await validate();
    assert.equal(report.valid, false);
    assert.deepEqual(report.issues.map(issue => [issue.nodeId, issue.code]), [[node.id, 'media_input_missing']]);
  }

  delete node.data.mode;
  const clip = await store.saveAssetBuffer(ids[0], { kind: 'video', filename: 'clip.mp4', buffer: VALID_MP4_BUFFER });
  node.data.inputAssets = [clip];
  const canvas = await store.updateCanvas(...ids, { nodes: [node] });
  assert.deepEqual(collectWorkflowConsumedMediaRefs(canvas, { models }).map(ref => ref.relativePath), [clip.relativePath]);
  assert.equal((await validate()).valid, true);
});

test('implicit edits validate the authorized source MP4 even when a corrupt local file shadows it', async t => {
  const { deps, store, project, ids, node, validate } = await setup(t);
  const { project: source } = await store.createProject({ name: 'Source' });
  deps.canAccessProject = id => id === project.id || id === source.id;
  const clip = await store.saveAssetBuffer(source.id, { kind: 'video', filename: 'clip.mp4', buffer: VALID_MP4_BUFFER });
  node.data.inputAssets = [{ ...clip, sourceProjectId: source.id }];
  await store.updateCanvas(...ids, { nodes: [node] });
  assert.equal((await validate()).valid, true);

  const local = path.join(project.rootDir, clip.relativePath);
  await mkdir(path.dirname(local), { recursive: true });
  await writeFile(local, 'corrupt');
  assert.equal((await validate()).valid, true);

  await rm(path.join(source.rootDir, clip.relativePath));
  const report = await validate();
  assert.equal(report.valid, false);
  assert.deepEqual(report.issues.map(issue => [issue.nodeId, issue.code]), [[node.id, 'media_input_missing']]);
});

test('MCP resolves edit aliases and mixed modes within the selected provider', async t => {
  const { store, ids, node } = await setup(t);
  node.data.inputAssets = [missing];
  for (const [model, providerId, consumesVideo] of [
    ['SnowCut', edit.providerId, true],
    [mixed.id, mixed.providerId, true],
    [edit.id, edit.providerId, true],
    [edit.id, other.providerId, false],
    [edit.id, undefined, false],
  ] as const) {
    const data = { ...node.data, model, providerId };
    const canvas = await store.updateCanvas(...ids, { nodes: [{ ...node, data }] });
    const refs = collectWorkflowConsumedMediaRefs(canvas, { models });
    assert.deepEqual(refs.map(ref => ref.relativePath), consumesVideo ? [missing.relativePath] : [], JSON.stringify({ model, providerId }));
  }
});

test('MCP skips a missing upstream video only when the workflow will regenerate it', async t => {
  const { store, ids, node, validate } = await setup(t);
  const source: CanvasNode = {
    id: 'source', type: 'video', position: { x: -300, y: 0 },
    data: { label: 'Source', nodeType: 'video', status: 'completed', prompt: 'Ocean', mode: 'text-to-video', outputAssets: [missing] },
  };
  await store.updateCanvas(...ids, {
    nodes: [source, node], edges: [{ id: 'wire', source: source.id, target: node.id }],
  });
  assert.equal((await validate()).valid, true);
  const report = await validate([node.id]);
  assert.equal(report.valid, false);
  assert.deepEqual(report.issues.map(issue => [issue.nodeId, issue.code]), [[node.id, 'media_input_missing']]);
});
