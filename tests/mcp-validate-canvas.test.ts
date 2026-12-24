import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { validateCanvasWorkflow } from '../server/mcp/canvas-validate.ts';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import type { CanvasDocument, ModelDescriptor } from '../shared/types.ts';

export const validateCanvasTools = {
  opentv_validate_canvas: ['projectId'],
};

function makeCanvas(overrides: Partial<CanvasDocument> = {}): CanvasDocument {
  return {
    id: 'canvas-1',
    projectId: 'proj-1',
    name: 'Episode 1',
    nodes: [],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('opentv_validate_canvas', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('validates a clean DAG and returns topological execution levels', async () => {
    const canvas = makeCanvas({
      nodes: [
        {
          id: 'n-text',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { nodeType: 'text', label: 'Beat 1', status: 'idle', prompt: 'Rainy rooftop confrontation at night.' },
        },
        {
          id: 'n-img',
          type: 'image',
          position: { x: 300, y: 0 },
          data: { nodeType: 'image', label: 'Keyframe 1', status: 'idle', mode: 'text-to-image' },
        },
        {
          id: 'n-vid',
          type: 'video',
          position: { x: 600, y: 0 },
          data: { nodeType: 'video', label: 'Shot 1', status: 'idle', mode: 'image-to-video', prompt: 'Slow push-in.' },
        },
      ],
      edges: [
        { id: 'e-1', source: 'n-text', target: 'n-img' },
        { id: 'e-2', source: 'n-img', target: 'n-vid', targetHandle: 'first_frame' },
      ],
    });

    const report = await validateCanvasWorkflow({ canvas, locale: 'en-US' });
    assert.equal(report.valid, true);
    assert.equal(report.summary.errorCount, 0);
    assert.equal(report.summary.executableNodes, 3);
    assert.deepEqual(report.executionLevels, [['n-text'], ['n-img'], ['n-vid']]);
  });

  it('detects dependency cycles, dangling edges, and self-loops', async () => {
    const canvas = makeCanvas({
      nodes: [
        {
          id: 'n-a',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { nodeType: 'text', label: 'A', status: 'idle', prompt: 'Prompt A' },
        },
        {
          id: 'n-b',
          type: 'text',
          position: { x: 200, y: 0 },
          data: { nodeType: 'text', label: 'B', status: 'idle', prompt: 'Prompt B' },
        },
        {
          id: 'n-downstream',
          type: 'text',
          position: { x: 400, y: 0 },
          data: { nodeType: 'text', label: 'Downstream', status: 'idle', prompt: 'Prompt C' },
        },
      ],
      edges: [
        { id: 'e-ab', source: 'n-a', target: 'n-b' },
        { id: 'e-ba', source: 'n-b', target: 'n-a' },
        { id: 'e-bc', source: 'n-b', target: 'n-downstream' },
        { id: 'e-self', source: 'n-a', target: 'n-a' },
        { id: 'e-dangling', source: 'n-a', target: 'n-missing' },
      ],
    });

    const report = await validateCanvasWorkflow({ canvas, locale: 'en-US' });
    assert.equal(report.valid, false);
    const codes = new Set(report.issues.map((item) => item.code));
    assert.equal(codes.has('workflow_cycle'), true);
    assert.equal(codes.has('self_loop_edge'), true);
    assert.equal(codes.has('dangling_edge'), true);
    const cycleIssue = report.issues.find((item) => item.code === 'workflow_cycle');
    assert.deepEqual(cycleIssue?.nodeIds, ['n-a', 'n-b']);
    assert.deepEqual(report.executionLevels, []);
  });

  it('reports missing node inputs, missing local assets, and unavailable model warnings', async () => {
    const canvas = makeCanvas({
      nodes: [
        {
          id: 'n-img-empty',
          type: 'image',
          position: { x: 0, y: 0 },
          data: {
            nodeType: 'image',
            label: 'Empty Image',
            status: 'idle',
            mode: 'text-to-image',
            model: 'provider/unavailable-model',
          },
        },
        {
          id: 'n-vid-missing-asset',
          type: 'video',
          position: { x: 300, y: 0 },
          data: {
            nodeType: 'video',
            label: 'Missing Asset Shot',
            status: 'idle',
            mode: 'image-to-video',
            prompt: 'Pan left',
            inputAssets: [
              {
                id: 'asset-1',
                kind: 'image',
                name: 'missing.png',
                relativePath: 'assets/images/missing.png',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
        },
      ],
      edges: [],
    });

    const models: ModelDescriptor[] = [
      {
        id: 'provider/unavailable-model',
        name: 'Unavailable Model',
        displayName: 'Unavailable Model',
        providerId: 'provider',
        providerKind: 'openai-compatible',
        modality: 'image',
        categories: ['image'],
        costTier: 'standard',
        available: false,
      },
    ];

    const report = await validateCanvasWorkflow({
      canvas,
      locale: 'en-US',
      models,
      checkAssetExists: async () => false,
    });

    assert.equal(report.valid, false);
    assert.ok(report.issues.some((i) => i.nodeId === 'n-img-empty' && i.code === 'image_t2i_missing_prompt'));
    assert.ok(report.issues.some((i) => i.nodeId === 'n-vid-missing-asset' && i.code === 'media_input_missing'));
    assert.ok(report.warnings.some((w) => w.nodeId === 'n-img-empty' && w.code === 'model_unavailable'));

    const suppressed = await validateCanvasWorkflow({
      canvas,
      locale: 'en-US',
      models,
      checkModels: false,
      checkAssetExists: async () => false,
    });
    assert.equal(suppressed.warnings.length, 0);
    assert.ok(suppressed.issues.some((i) => i.nodeId === 'n-img-empty' && i.code === 'image_t2i_missing_prompt'));
  });

  it('skips template remote placeholders and passes sourceProjectId for cross-project assets', async () => {
    const seen: Array<{ rel: string; sourceProjectId?: string }> = [];
    const canvas = makeCanvas({
      nodes: [
        {
          id: 'n-vid-tpl',
          type: 'video',
          position: { x: 0, y: 0 },
          data: {
            nodeType: 'video',
            label: 'Template Shot',
            status: 'idle',
            mode: 'image-to-video',
            prompt: 'Slow pan',
            inputAssets: [
              {
                id: 'tpl-1',
                kind: 'image',
                name: 'frame.png',
                relativePath: 'remote/frame-01.png',
                url: 'https://files.tapnow.art/sample/frame-01.png',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
              {
                id: 'xproj-1',
                kind: 'image',
                name: 'ref.png',
                relativePath: 'assets/images/ref.png',
                sourceProjectId: 'proj-other',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
        },
      ],
    });

    const report = await validateCanvasWorkflow({
      canvas,
      locale: 'en-US',
      checkAssetExists: async (rel, sourceProjectId) => {
        seen.push({ rel, sourceProjectId });
        return sourceProjectId === 'proj-other';
      },
    });
    assert.equal(report.valid, true);
    assert.deepEqual(seen, [{ rel: 'assets/images/ref.png', sourceProjectId: 'proj-other' }]);
  });

  it('executes end-to-end via callOpenTvMcpTool in an isolated temp workspace', async () => {
    const tmpRoot = await makeTempDir('opentv-validate-mcp-');
    const deps = createDefaultMcpDeps({
      projectsRoot: path.join(tmpRoot, 'projects'),
      configPath: path.join(tmpRoot, 'config.json'),
    });
    deps.skipToolCallTracking = true;

    const created = await callOpenTvMcpTool(
      'opentv_create_project',
      { name: 'Validation Smoke', kind: 'short-drama' },
      deps,
    );
    assert.equal(created.isError, undefined);
    const createdBody = created.structuredContent as {
      project: { id: string };
      canvas: { id: string };
    };
    const projectId = createdBody.project.id;
    const canvasId = createdBody.canvas.id;

    const added = await callOpenTvMcpTool(
      'opentv_add_node',
      {
        projectId,
        canvasId,
        type: 'image',
        label: 'Promptless Image',
        position: { x: 100, y: 100 },
        mode: 'text-to-image',
      },
      deps,
    );
    assert.equal(added.isError, undefined);

    const validated = await callOpenTvMcpTool(
      'opentv_validate_canvas',
      { projectId, canvasId, checkModels: false },
      deps,
    );
    assert.equal(validated.isError, undefined);
    const report = validated.structuredContent as {
      valid: boolean;
      issues: Array<{ code: string }>;
      summary: { totalNodes: number; errorCount: number };
    };
    assert.equal(report.valid, false);
    assert.equal(report.summary.totalNodes, 1);
    assert.equal(report.summary.errorCount, 1);
    assert.equal(report.issues[0]?.code, 'image_t2i_missing_prompt');
  });
});
