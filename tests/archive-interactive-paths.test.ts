import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeValidPng } from './fixtures/media.ts';
import { exportInteractiveStory } from '../server/interactive/exporter.ts';
import { InteractiveStoryService } from '../server/interactive/service.ts';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { INTERACTIVE_SCHEMA_VERSION, type InteractiveStoryDocument } from '../shared/interactive-types.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'archive-interactive-paths-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project } = await store.createProject({ name: 'Interactive Posters' });
  return { store, project, service: new InteractiveStoryService(store) };
}

function makeStory(projectId: string, id: string, posterPath: string, extraPosterPath?: string): InteractiveStoryDocument {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    schemaVersion: INTERACTIVE_SCHEMA_VERSION,
    storyVersion: 1,
    id,
    projectId,
    title: 'Poster Transfer Story',
    description: 'Verifies hidden interactive posters across archive transfers.',
    aspectRatio: '16:9',
    coverAssetPath: posterPath,
    startNodeId: 'start',
    variables: [],
    cast: [],
    nodes: [
      {
        id: 'start',
        code: '01',
        title: 'Opening',
        role: 'main',
        position: { x: 0, y: 0 },
        media: {
          kind: 'image',
          assetPath: extraPosterPath ?? posterPath,
          posterPath,
          durationMs: 3000,
          previousMedia: { kind: 'image', assetPath: posterPath, posterPath, durationMs: 3000 },
        },
        nextNodeId: 'finale',
        choices: [],
        events: [],
      },
      {
        id: 'finale',
        code: '02',
        title: 'Finale',
        role: 'ending',
        position: { x: 320, y: 0 },
        media: { kind: 'image', assetPath: posterPath, posterPath, durationMs: 3000 },
        choices: [],
        events: [],
        ending: { id: 'end-1', title: 'End', kind: 'good' },
      },
    ],
    createdAt: now,
    updatedAt: now,
  };
}

test('saved interactive story retains a valid #555 dot-prefixed poster under assets/interactive/__MACOSX/ across two full ZIP transfers while skipping unreferenced metadata', async t => {
  const { store, project, service } = await fixture(t);
  const macPosterPath = 'assets/interactive/__MACOSX/.intro-poster.png';
  const normalPosterPath = 'assets/interactive/story-normal/.normal-poster.png';
  const macPosterPng = makeValidPng(220, 40, 20);
  const normalPosterPng = makeValidPng(20, 180, 90);

  await mkdir(path.join(project.rootDir, 'assets/interactive/__MACOSX'), { recursive: true });
  await mkdir(path.join(project.rootDir, 'assets/interactive/story-normal'), { recursive: true });
  await mkdir(path.join(project.rootDir, 'assets/__MACOSX'), { recursive: true });
  await writeFile(path.join(project.rootDir, macPosterPath), macPosterPng);
  await writeFile(path.join(project.rootDir, normalPosterPath), normalPosterPng);
  // Unreferenced OS metadata and unreferenced hidden files must remain excluded.
  await writeFile(path.join(project.rootDir, 'assets/__MACOSX/._p.png'), 'resource-fork');
  await writeFile(path.join(project.rootDir, 'assets/interactive/__MACOSX/.DS_Store'), 'finder-meta');
  await writeFile(path.join(project.rootDir, 'assets/interactive/__MACOSX/.unused-poster.png'), makeValidPng(1, 2, 3));
  await writeFile(path.join(project.rootDir, 'assets/Thumbs.db'), 'explorer-cache');

  await service.saveStory(project.id, makeStory(project.id, '__MACOSX', macPosterPath, normalPosterPath));

  let current = project;
  for (let round = 0; round < 2; round++) {
    const { buffer } = await exportProjectZip(store, current.id);
    await rm(current.rootDir, { recursive: true });
    const imported = await importProjectZip(store, buffer);
    assert.equal(imported.missingAssets, undefined);

    const { story: restored } = await service.getStory(imported.project.id, '__MACOSX');
    const restoredMacPath = restored.nodes[0].media.posterPath;
    assert.ok(restoredMacPath && !restoredMacPath.includes('__MACOSX'), `round ${round + 1}: expected safe poster path, got ${restoredMacPath}`);
    assert.equal(restored.coverAssetPath, restoredMacPath);
    assert.equal(restored.nodes[0].media.previousMedia?.posterPath, restoredMacPath);
    assert.equal(restored.nodes[0].media.assetPath, normalPosterPath);

    assert.deepEqual(await readFile(path.join(imported.project.rootDir, restoredMacPath)), macPosterPng);
    assert.deepEqual(await readFile(path.join(imported.project.rootDir, normalPosterPath)), normalPosterPng);

    // Offline HTML export must read the restored hidden posters with the prior project unavailable.
    const htmlExport = await exportInteractiveStory(store, restored, { format: 'html' });
    assert.ok(htmlExport.buffer.length > 0);

    for (const skipped of [
      'assets/__MACOSX/._p.png',
      'assets/interactive/__MACOSX/.DS_Store',
      'assets/interactive/__MACOSX/.unused-poster.png',
      'assets/Thumbs.db',
    ]) {
      await assert.rejects(readFile(path.join(imported.project.rootDir, skipped)), { code: 'ENOENT' });
    }
    current = imported.project;
  }
});

test('lightweight export also retains a valid #555 dot-prefixed poster under assets/interactive/__MACOSX/', async t => {
  const { store, project, service } = await fixture(t);
  const macPosterPath = 'assets/interactive/__MACOSX/.intro-poster.png';
  const macPosterPng = makeValidPng(180, 90, 200);
  await mkdir(path.join(project.rootDir, 'assets/interactive/__MACOSX'), { recursive: true });
  await writeFile(path.join(project.rootDir, macPosterPath), macPosterPng);
  await service.saveStory(project.id, makeStory(project.id, '__MACOSX', macPosterPath));

  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  const { story: restored } = await service.getStory(imported.project.id, '__MACOSX');
  const restoredPath = restored.nodes[0].media.posterPath;
  assert.ok(restoredPath && !restoredPath.includes('__MACOSX'));
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, restoredPath)), macPosterPng);
});

test('missing dot-prefixed poster under assets/interactive/__MACOSX/ keeps its original path recoverable', async t => {
  const { store, project, service } = await fixture(t);
  const missingPosterPath = 'assets/interactive/__MACOSX/.missing-poster.png';
  await service.saveStory(project.id, makeStory(project.id, '__MACOSX', missingPosterPath));

  const { buffer } = await exportProjectZip(store, project.id);
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  const { story: restored } = await service.getStory(imported.project.id, '__MACOSX');
  assert.equal(restored.coverAssetPath, missingPosterPath);
  assert.equal(restored.nodes[0].media.posterPath, missingPosterPath);
});

test('dot-prefixed files outside assets/interactive/ stay excluded by hidden-file boundary', async t => {
  const { store, project, service } = await fixture(t);
  const outsideDotPath = 'assets/__MACOSX/.poster.png';
  await mkdir(path.join(project.rootDir, 'assets/__MACOSX'), { recursive: true });
  await writeFile(path.join(project.rootDir, outsideDotPath), makeValidPng(40, 40, 40));
  await service.saveStory(project.id, makeStory(project.id, 'story-outside', outsideDotPath));

  const { buffer } = await exportProjectZip(store, project.id);
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  const { story: restored } = await service.getStory(imported.project.id, 'story-outside');
  assert.equal(restored.nodes[0].media.posterPath, outsideDotPath);
  await assert.rejects(readFile(path.join(imported.project.rootDir, outsideDotPath)), { code: 'ENOENT' });
});

for (const [label, posterDir, paddedRef, expectRenamed] of [
  ['surrounding ASCII spaces', 'story', ' assets/interactive/story/.intro-poster.png ', false],
  ['trailing ASCII space', 'story', 'assets/interactive/story/.intro-poster.png ', false],
  ['trailing Unicode whitespace', 'story', 'assets/interactive/story/.intro-poster.png\u3000', false],
  ['padded __MACOSX hidden poster', '__MACOSX', ' assets/interactive/__MACOSX/.intro-poster.png ', true],
] as const) {
  test(`lightweight export preserves hidden interactive poster referenced with ${label} and supports HTML export`, async t => {
    const { store, project, service } = await fixture(t);
    const mainPath = 'assets/main.png';
    const posterPath = `assets/interactive/${posterDir}/.intro-poster.png`;
    const mainPng = makeValidPng(30, 140, 220);
    const posterPng = makeValidPng(220, 140, 30);

    await mkdir(path.join(project.rootDir, `assets/interactive/${posterDir}`), { recursive: true });
    await writeFile(path.join(project.rootDir, mainPath), mainPng);
    await writeFile(path.join(project.rootDir, posterPath), posterPng);

    const story = makeStory(project.id, posterDir, paddedRef, mainPath);
    story.nodes[1].media.assetPath = mainPath;
    await service.saveStory(project.id, story);

    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    await rm(project.rootDir, { recursive: true });
    const imported = await importProjectZip(store, buffer);
    const { story: restored } = await service.getStory(imported.project.id, posterDir);
    const restoredPoster = restored.nodes[0].media.posterPath;
    assert.ok(restoredPoster);
    if (expectRenamed) {
      assert.equal(restoredPoster.includes('__MACOSX'), false);
    } else {
      assert.equal(restoredPoster, posterPath);
    }
    assert.equal(restored.coverAssetPath, restoredPoster);
    assert.deepEqual(await readFile(path.join(imported.project.rootDir, restoredPoster)), posterPng);
    assert.deepEqual(await readFile(path.join(imported.project.rootDir, mainPath)), mainPng);

    const htmlExport = await exportInteractiveStory(store, restored, { format: 'html' });
    assert.ok(htmlExport.buffer.length > 0);
  });
}

test('lightweight export prefers literal trailing-Unicode-whitespace hidden poster over shorter sibling (#1136)', async t => {
  const { store, project, service } = await fixture(t);
  const mainPath = 'assets/main.png';
  const shorterPath = 'assets/interactive/story/.intro-poster.png';
  const longerPath = 'assets/interactive/story/.intro-poster.png\u3000';
  const shorterPng = makeValidPng(0, 0, 255);
  const longerPng = makeValidPng(255, 0, 0);

  await mkdir(path.join(project.rootDir, 'assets/interactive/story'), { recursive: true });
  await writeFile(path.join(project.rootDir, mainPath), makeValidPng(10, 20, 30));
  await writeFile(path.join(project.rootDir, shorterPath), shorterPng);
  await writeFile(path.join(project.rootDir, longerPath), longerPng);
  await service.saveStory(project.id, makeStory(project.id, 'story', longerPath, mainPath));

  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  const { story: restored } = await service.getStory(imported.project.id, 'story');
  assert.equal(restored.nodes[0].media.posterPath, longerPath);
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, longerPath)), longerPng);
  await assert.rejects(readFile(path.join(imported.project.rootDir, shorterPath)), { code: 'ENOENT' });
});

test('full export keeps missing trailing-Unicode-whitespace hidden poster recoverable instead of substituting shorter sibling', async t => {
  const { store, project, service } = await fixture(t);
  const mainPath = 'assets/main.png';
  const shorterPath = 'assets/interactive/story/.intro-poster.png';
  const longerPath = 'assets/interactive/story/.intro-poster.png\u3000';
  const shorterPng = makeValidPng(0, 0, 255);
  const longerPng = makeValidPng(255, 0, 0);

  await mkdir(path.join(project.rootDir, 'assets/interactive/story'), { recursive: true });
  await writeFile(path.join(project.rootDir, mainPath), makeValidPng(10, 20, 30));
  await writeFile(path.join(project.rootDir, shorterPath), shorterPng);
  await service.saveStory(project.id, makeStory(project.id, 'story', longerPath, mainPath));

  const { buffer } = await exportProjectZip(store, project.id);
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  const { story: restored } = await service.getStory(imported.project.id, 'story');
  assert.equal(restored.nodes[0].media.posterPath, longerPath);
  assert.equal(restored.coverAssetPath, longerPath);
  await mkdir(path.join(imported.project.rootDir, 'assets/interactive/story'), { recursive: true });
  await writeFile(path.join(imported.project.rootDir, longerPath), longerPng);
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, restored.nodes[0].media.posterPath!)), longerPng);
});
