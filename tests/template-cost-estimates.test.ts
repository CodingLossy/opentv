import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUILTIN_WORKFLOW_TEMPLATES } from '../server/projects/templates.ts';
import { computeEstimatedCostUsd } from '../shared/model-presets.ts';
import type { CanvasNode, WorkflowTemplate } from '../shared/types.ts';
import { createServer } from './fixtures/server.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TARGET_TEMPLATES = [
  { id: 'tpl-comic-changan-16x9', expectedEstCost: '~$0.50' },
  { id: 'tpl-digital-human-lipsync', expectedEstCost: '~$0.11' },
] as const;

function sumDefaultGenerationCost(nodes: readonly CanvasNode[]): number {
  let total = 0;
  for (const node of nodes) {
    if (node.data.outputAssets?.length) continue;
    if (!node.data.model) continue;
    total += computeEstimatedCostUsd(node.data.model, node.data);
  }
  return total;
}

test('Chang’an comic and digital-human lip-sync templates match their default generation preset sum', async () => {
  for (const target of TARGET_TEMPLATES) {
    const file = path.join(REPO_ROOT, 'templates', 'workflows', target.id, 'template.json');
    const template = JSON.parse(await readFile(file, 'utf8')) as WorkflowTemplate;
    assert.equal(template.nodes.some((n) => Boolean(n.data.outputAssets?.length)), false);
    const rounded = `~$${sumDefaultGenerationCost(template.nodes).toFixed(2)}`;
    assert.equal(rounded, target.expectedEstCost);
    assert.equal(template.estCost, target.expectedEstCost);

    const builtin = BUILTIN_WORKFLOW_TEMPLATES.find((item) => item.id === target.id);
    assert.ok(builtin, `Expected built-in fallback for ${target.id}`);
    assert.equal(builtin.estCost, target.expectedEstCost);
    assert.equal(`~$${sumDefaultGenerationCost(builtin.nodes).toFixed(2)}`, target.expectedEstCost);
  }
});

test('Template catalog API and instantiated workflows expose accurate estCost in both zh-CN and en-US', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-tpl-cost-'));
  const server = await createServer({
    projectsDir: path.join(root, 'projects'),
    configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'),
    enableWatcher: false,
    prismCatalog: {
      repoRoot: REPO_ROOT,
      cacheDir: path.join(root, 'prism-cache'),
      env: 'off',
    },
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  for (const locale of ['zh-CN', 'en-US'] as const) {
    const res = await server.app.request(`/api/templates?locale=${locale}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { templates: WorkflowTemplate[] };
    for (const target of TARGET_TEMPLATES) {
      const card = body.templates.find((item) => item.id === target.id);
      assert.ok(card, `Expected ${target.id} in /api/templates for ${locale}`);
      assert.equal(card.estCost, target.expectedEstCost);

      const { canvas } = await server.templateStore.instantiateProject(server.store, target.id, { locale });
      assert.equal(canvas.nodes.some((n) => Boolean(n.data.outputAssets?.length)), false);
      assert.equal(`~$${sumDefaultGenerationCost(canvas.nodes).toFixed(2)}`, target.expectedEstCost);
    }
  }
});

test('Featured template cards keep fallback estCost aligned and prefer server estCost when present', async () => {
  const featuredCasesSource = await readFile(path.join(REPO_ROOT, 'web', 'src', 'data', 'featuredCases.ts'), 'utf8');
  for (const target of TARGET_TEMPLATES) {
    const escapedId = target.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const blockMatch = featuredCasesSource.match(new RegExp(`serverTemplateId:\\s*'${escapedId}'[\\s\\S]*?estCost:\\s*'([^']+)'`));
    assert.ok(blockMatch, `Expected featured case entry for ${target.id}`);
    assert.equal(blockMatch[1], target.expectedEstCost);
  }

  const wallSource = await readFile(path.join(REPO_ROOT, 'web', 'src', 'components', 'home', 'FeaturedTemplateWall.tsx'), 'utf8');
  assert.match(wallSource, /estCost:\s*matched\.estCost\s*\?\?\s*item\.estCost/);
});
