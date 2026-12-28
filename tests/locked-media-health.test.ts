import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { inspectCanvasMediaHealth } from '../server/media/validate-media.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { collectConsumedNodeMediaRefs, validateCanvasNodeInputs } from '../shared/node-validation.ts';
import { makeValidPng } from './fixtures/media.ts';

for (const suffix of ['\u3000', '\u00a0']) {
  test('locked image health distinguishes a filename ending in U+' + suffix.codePointAt(0)?.toString(16), async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'locked-health-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Imported character' });
    const ids = [project.id, canvas.id] as const;
    const direct = await store.saveAssetBuffer(project.id, { buffer: makeValidPng(), filename: 'direct.png', kind: 'image' });
    const plain = 'assets/hero.png';
    const exact = plain + suffix;
    const entities = [{ id: 'hero', kind: 'character' as const, name: 'Hero', description: '', visualPrompt: '', refAssetPath: exact }];
    const saved = await store.updateProject(project.id, { entities });
    const { node } = await store.addNode(...ids, { type: 'image', data: {
      mode: 'image-to-image', prompt: 'Portrait', inputAssets: [direct],
    } });
    const locked = await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['hero'] } });
    const check = async (expected?: string, canvasDoc = locked, target = node) => {
      const consumed = collectConsumedNodeMediaRefs(canvasDoc, target, { entities });
      for (const assets of [undefined, consumed]) {
        const mediaHealth = await inspectCanvasMediaHealth(store, saved, canvasDoc, { assets });
        const issue = validateCanvasNodeInputs(canvasDoc, target, { entities, mediaHealth });
        assert.equal(issue?.code, expected);
      }
    };
    const file = path.join(project.rootDir, exact);
    await writeFile(file, makeValidPng(90));
    await check();
    await writeFile(path.join(project.rootDir, plain), makeValidPng(50));
    await writeFile(file, Buffer.alloc(0));
    const sibling = { ...node, data: { ...node.data, inputAssets: [{ ...direct, relativePath: plain }] } };
    await check('media_input_empty', { ...locked, nodes: [sibling] }, sibling);
    await rm(file);
    await check();
    await rm(path.join(project.rootDir, plain));
    await check('media_input_missing');
    await writeFile(file, makeValidPng(90));
    const unlocked = { ...node, data: { ...node.data, inputAssets: [{ ...direct, relativePath: exact }] } };
    await check('media_input_missing', { ...canvas, nodes: [unlocked] }, unlocked);
  });
}
