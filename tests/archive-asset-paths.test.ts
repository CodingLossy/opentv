import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import JSZip from 'jszip';
import { makeValidPng } from './fixtures/media.ts';
import { attachmentOnly } from '../server/agents/turn-language.ts';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import { captureFirstEditImages, lightweightAssets, rewriteCanvasEditSources } from '../server/projects/archive-output.ts';
import { parseStoredSession } from '../server/projects/session-files.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { resolveEditInputs } from '../server/workflows/image-inputs.ts';
import { NodeValidationError } from '../shared/node-validation.ts';
import type { CanvasDocument, CanvasEdge, CanvasNode } from '../shared/types.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'archive-paths-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'References' });
  return { store, project, canvas };
}

const entity = (refAssetPath: string) => ({
  id: 'hero', kind: 'character' as const, name: 'Hero', description: '', visualPrompt: '', refAssetPath,
});

for (const [name, prefix, suffix, literal, sibling] of [
  ['surrounding padding', '  ', '  ', false, false],
  ['trailing ASCII padding', '', ' ', false, false],
  ['trailing Unicode padding', '', '\u3000', false, false],
  ['literal non-breaking space', '', '\u00a0', true, false],
  ['literal ideographic space with a shorter sibling', '', '\u3000', true, true],
] as const) {
  test(`lightweight references round-trip with ${name}`, async t => {
    const { store, project, canvas } = await fixture(t);
    const expected = new Map<string, Buffer>();
    async function image(label: string) {
      const base = `assets/${label}.png`;
      const relativePath = literal ? base + suffix : base;
      const png = makeValidPng(expected.size * 60, 128, 0);
      expected.set(relativePath, png);
      await writeFile(path.join(project.rootDir, relativePath), png);
      if (sibling) await writeFile(path.join(project.rootDir, base), makeValidPng(0, 0, 255));
      const item = {
        id: label, name: label, kind: 'image' as const, relativePath, createdAt: project.createdAt,
        projectId: project.id, projectName: project.name, source: 'local' as const,
      };
      await store.updateAssetIndex(project, index => {
        index[relativePath] = item;
        if (sibling) index[base] = { ...item, id: label + '-other', relativePath: base };
      });
      return { ...item, relativePath: prefix + base + suffix };
    }
    await store.updateProject(project.id, {
      coverAssetPath: (await image('cover')).relativePath,
      entities: [entity((await image('entity')).relativePath)],
    });
    await store.updateCanvas(project.id, canvas.id, { nodes: [{
      id: 'image', type: 'image', position: { x: 0, y: 0 },
      data: { label: 'Image', nodeType: 'image', status: 'completed', outputAssets: [await image('canvas')] },
    }] });
    const story = 'interactive/story.json';
    await mkdir(path.join(project.rootDir, 'interactive'), { recursive: true });
    await writeFile(path.join(project.rootDir, story), JSON.stringify({
      startNodeId: 'start', nodes: [{ id: 'start', media: { assetPath: (await image('interactive')).relativePath } }],
    }));

    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    const zip = await JSZip.loadAsync(buffer);
    const root = zip.file(/\/project\.json$/)[0].name.slice(0, -'project.json'.length);
    const index = JSON.parse(await zip.file(root + 'assets-index.json')!.async('string'));
    assert.deepEqual(Object.keys(index).filter(key => key.startsWith('assets/')).sort(), [...expected.keys()].sort());
    assert.equal(zip.file(/\/assets\//).length, expected.size);
    const imported = await importProjectZip(store, buffer);
    const importedStory = JSON.parse(await readFile(path.join(imported.project.rootDir, story), 'utf8'));
    const paths = [
      imported.project.coverAssetPath, imported.project.entities?.[0].refAssetPath,
      imported.canvas.nodes[0].data.outputAssets?.[0].relativePath, importedStory.nodes[0].media.assetPath,
    ];
    assert.deepEqual(paths, [...expected.keys()]);
    for (const rel of paths) {
      assert.equal(index[rel].relativePath, rel);
      assert.deepEqual(await zip.file(root + rel)?.async('nodebuffer'), expected.get(rel));
      const file = await store.resolveAssetAbsolutePath(imported.project.id, rel);
      assert.deepEqual(await readFile(file), expected.get(rel));
    }
  });
}

test('a successful trailing-space lookup still requires the literal directory entry', async t => {
  const { store, project } = await fixture(t);
  const rel = 'assets/cover.png';
  await writeFile(path.join(project.rootDir, rel), 'cover');
  await store.updateProject(project.id, { coverAssetPath: rel + ' ' });
  // Simulate a Windows lookup accepting the padded spelling for the shorter file.
  const resolve = store.resolveAssetAbsolutePath.bind(store);
  t.mock.method(store, 'resolveAssetAbsolutePath', (id: string, value: string) => resolve(id, value.trimEnd()));
  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
  const zip = await JSZip.loadAsync(buffer);
  assert.equal(await zip.file(/\/cover\.png$/)[0].async('string'), 'cover');
});

for (const suffix of ['\u3000', ' ']) {
  test('lightweight shared media preserves ' + (suffix === ' ' ? 'a padded source' : 'a literal ideographic space'), async t => {
    const { store, project, canvas } = await fixture(t);
    const { project: source } = await store.createProject({ name: 'Source' });
    const base = 'assets/hero.png';
    const relativePath = base + suffix;
    const expected = suffix === ' ' ? base : relativePath;
    const png = makeValidPng(255, 0, 0);
    if (expected !== base) await writeFile(path.join(source.rootDir, base), makeValidPng(0, 0, 255));
    await writeFile(path.join(source.rootDir, expected), png);
    const ref = {
      id: 'hero', name: 'Hero', kind: 'image' as const, createdAt: source.createdAt,
      relativePath, sourceProjectId: source.id,
    };
    await store.updateCanvas(project.id, canvas.id, { nodes: [{
      id: 'edit', type: 'editor', position: { x: 0, y: 0 },
      data: {
        label: 'Edit', nodeType: 'editor', status: 'completed', outputAssets: [ref],
        inputAssets: [{ ...ref, relativePath: suffix === ' ' ? ' ' + relativePath : relativePath }],
        editorTimeline: {
          aspectRatio: '16:9', fps: 24, resolution: '720p', subtitles: [],
          clips: [{
            id: 'shot', label: 'Shot', track: 'video', kind: 'image', assetPath: relativePath,
            sourceProjectId: source.id, startSec: 0, durationSec: 2,
          }],
        },
      },
    }] });

    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    await rm(source.rootDir, { recursive: true });
    const zip = await JSZip.loadAsync(buffer);
    const files = zip.file(/\/assets\/shared\//);
    assert.equal(files.length, 1);
    const rel = files[0].name.slice(files[0].name.indexOf('assets/shared/'));
    assert.equal(path.basename(rel), path.basename(expected));
    assert.deepEqual(await files[0].async('nodebuffer'), png);
    const index = JSON.parse(await zip.file(/assets-index\.json$/)[0].async('string'));
    assert.deepEqual(Object.keys(index).filter(key => key.startsWith('assets/')), [rel]);
    assert.equal(index[rel].relativePath, rel);
    const imported = await importProjectZip(store, buffer);
    const data = imported.canvas.nodes[0].data;
    for (const asset of [data.inputAssets![0], data.outputAssets![0], data.editorTimeline!.clips[0]]) {
      assert.equal(asset.sourceProjectId, undefined);
      assert.equal('assetPath' in asset ? asset.assetPath : asset.relativePath, rel);
    }
    assert.deepEqual(await readFile(await store.resolveAssetAbsolutePath(imported.project.id, rel)), png);
  });
}

for (const shared of [false, true]) {
  test(`renamed ${shared ? 'shared' : 'local'} assets stay directly under their root`, async t => {
    const { store, project } = await fixture(t);
    const assets = lightweightAssets(store, project.id);
    const targetRoot = shared ? 'assets/shared/source/snapshot' : 'assets';
    const parents = ['batch-1', 'batch-2', 'deep/'.repeat(800) + 'last', '__MACOSX/'.repeat(110) + 'images'];
    const refs = parents.map(parent => ({ relativePath: `${targetRoot}/${parent}/__MACOSX/x.png` }));
    for (const ref of refs) assets.add(ref, 'relativePath');
    const files = refs.map(ref => ({ targetRoot, targetRelPath: ref.relativePath }));
    await assets.resolve(shared ? files : []);

    const paths = refs.map(ref => ref.relativePath);
    assert.equal(new Set(paths).size, refs.length);
    for (const p of paths) assert.equal(path.posix.dirname(p), targetRoot);
    if (shared) assert.deepEqual(files.map(file => file.targetRelPath), paths);
  });
}

test('missing lightweight images keep their original path on retry', async t => {
  const { store, project, canvas } = await fixture(t);
  const relativePath = 'assets/desktop.ini';
  const ref = { id: 'hero', name: 'Hero', kind: 'image' as const, relativePath, createdAt: project.createdAt };
  await store.updateCanvas(project.id, canvas.id, { nodes: [{
    id: 'image', type: 'image', position: { x: 0, y: 0 },
    data: { label: 'Image', nodeType: 'image', status: 'completed', inputAssets: [ref] },
  }] });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(exportProjectZip(store, project.id, { mode: 'lightweight' }), {
      missingAssets: [{ canvasId: canvas.id, canvasName: canvas.name, nodeId: 'image', nodeLabel: 'Image', relativePath }],
    });
  }
});

for (const shared of [false, true]) {
  for (const names of [
    ['hero.', 'hero'],
    ['desktop.ini', '__MACOSX/p.png', 'ok.png'],
    ['__MACOSX/hero/p.png', 'hero'],
    ['__MACOSX/p.' + 'x'.repeat(219), '__MACOSX/p.' + '界'.repeat(73)],
  ]) {
    test(`lightweight ${shared ? 'shared' : 'local'} media survives two exports: ${names.join(', ')}`, async t => {
      const { store, project, canvas } = await fixture(t);
      const source = shared ? (await store.createProject({ name: 'Source' })).project : project;
      const images = names.map((_, i) => makeValidPng(80 * i, 64, 0));
      const refs = [];
      for (const [i, name] of names.entries()) {
        const relativePath = 'assets/' + name;
        const file = path.join(source.rootDir, relativePath);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, images[i]);
        const item = {
          id: String(i), name, kind: 'image' as const, relativePath, createdAt: source.createdAt,
          projectId: source.id, projectName: source.name, source: 'local' as const,
        };
        await store.updateAssetIndex(source, index => { index[relativePath] = item; });
        refs.push({ ...item, sourceProjectId: shared ? source.id : undefined,
          relativePath: i === names.length - 1 ? relativePath : ' ' + relativePath + ' ' });
      }
      await store.updateCanvas(project.id, canvas.id, { nodes: [{
        id: 'image', type: 'image', position: { x: 0, y: 0 },
        data: { label: 'Image', nodeType: 'image', status: 'completed', outputAssets: refs },
      }] });

      let current = project;
      for (let round = 0; round < 2; round++) {
        const { buffer } = await exportProjectZip(store, current.id, { mode: 'lightweight' });
        if (shared && !round) await rm(source.rootDir, { recursive: true });
        await rm(current.rootDir, { recursive: true });
        const zip = await JSZip.loadAsync(buffer);
        const root = zip.file(/\/project\.json$/)[0].name.slice(0, -'project.json'.length);
        const index = JSON.parse(await zip.file(root + 'assets-index.json')!.async('string'));
        const imported = await importProjectZip(store, buffer);
        const saved = imported.canvas.nodes[0].data.outputAssets!;
        assert.equal(saved.length, names.length);
        assert.equal(zip.file(/\/assets\//).length, names.length);
        for (const [i, ref] of saved.entries()) {
          const rel = ref.relativePath;
          assert.equal(ref.sourceProjectId, undefined);
          assert.ok(Buffer.byteLength(path.posix.basename(rel)) <= 255);
          assert.equal(index[rel].relativePath, rel);
          assert.deepEqual(await zip.file(root + rel)?.async('nodebuffer'), images[i]);
          assert.deepEqual(await readFile(path.join(imported.project.rootDir, rel)), images[i]);
        }
        current = imported.project;
      }
    });
  }
}

for (const filename of ['12:34.png', 'old..', 'legacy.']) {
  test('lightweight fallback follows archive filename rules for ' + filename, { skip: process.platform === 'win32' }, async t => {
    const { store, project, canvas } = await fixture(t);
    const relativePath = 'assets/' + filename;
    const padded = ' ' + relativePath + ' ';
    const valid = 'assets/ok.png';
    const png = makeValidPng(0, 255, 0);
    const { project: source } = await store.createProject({ name: 'Source' });
    await writeFile(path.join(source.rootDir, relativePath), png);
    await writeFile(path.join(project.rootDir, valid), png);
    await writeFile(path.join(project.rootDir, relativePath), png);
    const item = {
      id: 'image', name: filename, kind: 'image' as const, relativePath, createdAt: project.createdAt,
      projectId: project.id, source: 'local' as const,
    };
    await store.updateAssetIndex(project, index => { index[relativePath] = item; });
    await store.updateProject(project.id, { coverAssetPath: padded, entities: [entity(padded)] });
    await store.updateCanvas(project.id, canvas.id, { nodes: [{
      id: 'image', type: 'image', position: { x: 0, y: 0 },
      data: { label: 'Image', nodeType: 'image', status: 'completed',
        inputAssets: [{ ...item, relativePath: padded }],
        outputAssets: [{ ...item, relativePath: valid }, { ...item, relativePath: padded, sourceProjectId: source.id }] },
    }] });
    await mkdir(path.join(project.rootDir, 'interactive'), { recursive: true });
    await writeFile(path.join(project.rootDir, 'interactive/story.json'), JSON.stringify({
      startNodeId: 'start', nodes: [{ id: 'start', media: { previousMedia: { posterPath: padded } } }],
    }));
    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    await rm(source.rootDir, { recursive: true });
    const imported = await importProjectZip(store, buffer);
    assert.deepEqual(await readFile(path.join(imported.project.rootDir, valid)), png);
    const zip = await JSZip.loadAsync(buffer);
    const index = JSON.parse(await zip.file(/assets-index\.json$/)[0].async('string'));
    const supported = filename === 'legacy.';
    assert.equal(zip.file(/\/assets\/shared\//).length, supported ? 1 : 0);
    assert.equal(zip.file(/\/assets\//).some(file => file.name.endsWith('/' + relativePath)), supported);
    assert.equal(relativePath in index, supported);
    if (supported) {
      assert.equal(imported.project.coverAssetPath, relativePath);
      assert.deepEqual(await readFile(path.join(imported.project.rootDir, relativePath)), png);
      const shared = imported.canvas.nodes[0].data.outputAssets![1].relativePath;
      assert.equal(index[shared].relativePath, shared);
      assert.deepEqual(await readFile(path.join(imported.project.rootDir, shared)), png);
    }
  });
}

test('padding cannot bring unsafe paths into the lightweight index', async t => {
  const { store, project } = await fixture(t);
  const unsafe = ['assets/../project.json', 'assets/./file.png', '/assets/file.png', 'assets/dir\\file.png'];
  await store.updateProject(project.id, {
    entities: unsafe.map((rel, i) => ({ ...entity('  ' + rel + '  '), id: String(i) })),
  });
  await store.updateAssetIndex(project, index => {
    for (const relativePath of unsafe) {
      index[relativePath] = {
        id: relativePath, relativePath, name: 'Image', kind: 'image', createdAt: project.createdAt,
        projectId: project.id, source: 'local',
      };
    }
  });
  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
  const zip = await JSZip.loadAsync(buffer);
  const index = JSON.parse(await zip.file(/assets-index\.json$/)[0].async('string'));
  for (const rel of unsafe) assert.equal(rel in index, false);
});

for (const length of [254, 255, 256]) {
  test(`lightweight export tolerates padding on a ${length}-byte filename`, async t => {
    const { store, project } = await fixture(t);
    const rel = 'assets/' + 'a'.repeat(length - 4) + '.png';
    if (length <= 255) await writeFile(path.join(project.rootDir, rel), 'image');
    await store.updateProject(project.id, { entities: [entity(rel + ' ')] });
    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    const zip = await JSZip.loadAsync(buffer);
    if (length > 255) {
      assert.equal(zip.file(/\.png$/).length, 0);
      return;
    }
    assert.equal(await zip.file(/\.png$/)[0].async('string'), 'image');
    const imported = await importProjectZip(store, buffer);
    assert.equal(imported.project.entities?.[0].refAssetPath, rel);
    assert.equal(await readFile(path.join(imported.project.rootDir, rel), 'utf8'), 'image');
  });
}

test('a stale entity path below a regular file does not abort lightweight export', async t => {
  const { store, project } = await fixture(t);
  await writeFile(path.join(project.rootDir, 'assets/cover.png'), 'cover');
  await store.updateProject(project.id, {
    coverAssetPath: 'assets/cover.png', entities: [entity('assets/cover.png/gone.png ')],
  });
  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
  const zip = await JSZip.loadAsync(buffer);
  assert.equal(await zip.file(/\/cover\.png$/)[0].async('string'), 'cover');
});

for (const scenario of [
  { label: 'padded local path', shared: false, file: 'assets/padded.png', refPath: ' assets/padded.png ' },
  { label: 'local metadata filename', shared: false, file: 'assets/desktop.ini', refPath: 'assets/desktop.ini' },
  { label: 'local colliding trailing dot', shared: false, file: 'assets/hero.', refPath: 'assets/hero.', sibling: 'assets/hero' },
  { label: 'padded local metadata filename', shared: false, file: 'assets/__MACOSX/p.png', refPath: ' assets/__MACOSX/p.png ' },
  { label: 'padded shared image', shared: true, file: 'assets/shared.png', refPath: ' assets/shared.png ' },
  { label: 'shared colliding trailing dot', shared: true, file: 'assets/hero.', refPath: ' assets/hero. ', sibling: 'assets/hero' },
  { label: 'shared metadata filename', shared: true, file: 'assets/desktop.ini', refPath: 'assets/desktop.ini' },
]) {
  test(`lightweight round-trips preserve mask and expansion inputs for ${scenario.label}`, async t => {
    const { store, project, canvas } = await fixture(t);
    const sourceProject = scenario.shared ? (await store.createProject({ name: 'Shared Source' })).project : project;
    const sourcePng = makeValidPng(20, 140, 220);
    const maskPng = makeValidPng(240, 240, 240);
    const siblingPng = makeValidPng(220, 40, 40);
    const writeAsset = async (rootDir: string, rel: string, data: Buffer) => {
      const abs = path.join(rootDir, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, data);
    };
    await writeAsset(sourceProject.rootDir, scenario.file, sourcePng);
    if (scenario.sibling) await writeAsset(sourceProject.rootDir, scenario.sibling, siblingPng);
    const maskRel = 'assets/mask.png';
    await writeAsset(project.rootDir, maskRel, maskPng);

    const firstInput = {
      id: 'first', name: path.posix.basename(scenario.file), kind: 'image' as const,
      relativePath: scenario.refPath, createdAt: sourceProject.createdAt,
      ...(scenario.shared ? { sourceProjectId: sourceProject.id } : {}),
    };
    const siblingRef = scenario.sibling
      ? {
          id: 'sib', name: path.posix.basename(scenario.sibling), kind: 'image' as const,
          relativePath: scenario.sibling, createdAt: sourceProject.createdAt,
          ...(scenario.shared ? { sourceProjectId: sourceProject.id } : {}),
        }
      : undefined;
    const expandPicture = { x: 40, y: 10, width: 120, height: 80 };
    const expandCrop = { x: 10, y: 0, width: 180, height: 100 };

    const nodes = [
      {
        id: 'masked', type: 'image' as const, position: { x: 0, y: 0 },
        data: {
          label: 'Masked', nodeType: 'image' as const, status: 'idle' as const,
          providerId: 'openai-compatible', model: 'gpt-image-1', mode: 'image-to-image' as const,
          inputAssets: [firstInput],
          imageMask: {
            relativePath: maskRel, source: scenario.refPath, imageCount: 1, route: 'private-route',
            ...(scenario.shared ? { sourceProjectId: sourceProject.id } : {}),
          },
        },
      },
      ...(!scenario.shared
        ? [{
            id: 'expanded', type: 'image' as const, position: { x: 200, y: 0 },
            data: {
              label: 'Expanded', nodeType: 'image' as const, status: 'idle' as const,
              providerId: 'opendesign-account', model: 'fixture', mode: 'image-to-image' as const,
              inputAssets: [firstInput],
              imageExpand: { source: scenario.refPath, picture: expandPicture, crop: expandCrop },
            },
          }]
        : []),
      ...(siblingRef
        ? [{
            id: 'sibling-holder', type: 'image' as const, position: { x: 400, y: 0 },
            data: { label: 'Sibling', nodeType: 'image' as const, status: 'completed' as const, outputAssets: [siblingRef] },
          }]
        : []),
    ];
    await store.updateCanvas(project.id, canvas.id, { nodes });

    let current = project;
    for (let round = 0; round < 2; round++) {
      const { buffer } = await exportProjectZip(store, current.id, { mode: 'lightweight' });
      if (scenario.shared && round === 0) await rm(sourceProject.rootDir, { recursive: true, force: true });
      await rm(current.rootDir, { recursive: true, force: true });

      const imported = await importProjectZip(store, buffer);
      const maskedNode = imported.canvas.nodes.find(n => n.id === 'masked')!;
      const maskedInput = maskedNode.data.inputAssets![0];
      assert.equal(maskedInput.sourceProjectId, undefined);
      assert.equal(maskedNode.data.imageMask?.sourceProjectId, undefined);
      assert.equal(maskedNode.data.imageMask?.route, '');
      assert.equal(maskedNode.data.imageMask?.imageCount, 1);
      assert.equal(maskedNode.data.imageMask?.source, maskedInput.relativePath);
      const maskedAbs = await store.resolveAssetAbsolutePath(imported.project.id, maskedInput.relativePath);
      assert.deepEqual(await readFile(maskedAbs), sourcePng);
      const maskedWithRoute = {
        ...maskedNode,
        data: { ...maskedNode.data, imageMask: { ...maskedNode.data.imageMask!, route: 'rebound-route' } },
      };
      const maskInputs = await resolveEditInputs(
        store, imported.project.id, maskedWithRoute,
        { path: maskedAbs, ref: maskedInput }, new Set([maskedAbs]),
      );
      assert.ok(maskInputs.resolvedMask);
      assert.equal(maskInputs.resolvedMask.route, 'rebound-route');
      assert.deepEqual(await readFile(maskInputs.resolvedMask.path), maskPng);

      if (!scenario.shared) {
        const expandedNode = imported.canvas.nodes.find(n => n.id === 'expanded')!;
        const expandedInput = expandedNode.data.inputAssets![0];
        assert.equal(expandedNode.data.imageExpand?.source, expandedInput.relativePath);
        assert.deepEqual(expandedNode.data.imageExpand?.picture, expandPicture);
        assert.deepEqual(expandedNode.data.imageExpand?.crop, expandCrop);
        const expandedAbs = await store.resolveAssetAbsolutePath(imported.project.id, expandedInput.relativePath);
        assert.deepEqual(await readFile(expandedAbs), sourcePng);
        const expandInputs = await resolveEditInputs(
          store, imported.project.id, expandedNode,
          { path: expandedAbs, ref: expandedInput }, new Set([expandedAbs]),
        );
        assert.ok(expandInputs.expandInput);
        assert.equal(expandInputs.expandInput.path, expandedAbs);
        assert.deepEqual(expandInputs.expandInput.expand.picture, expandPicture);
        assert.deepEqual(expandInputs.expandInput.expand.crop, expandCrop);
      }
      current = imported.project;
    }
  });
}

test('lightweight export keeps mismatched mask and expansion sources rejected without packing unreferenced files', async t => {
  const { store, project, canvas } = await fixture(t);
  const { project: shared } = await store.createProject({ name: 'Shared' });
  const aPng = makeValidPng(10, 20, 30);
  const bPng = makeValidPng(40, 50, 60);
  const maskPng = makeValidPng(255, 255, 255);
  await writeFile(path.join(project.rootDir, 'assets/desktop.ini'), aPng);
  await writeFile(path.join(project.rootDir, 'assets/unreferenced.png'), bPng);
  await writeFile(path.join(project.rootDir, 'assets/mask.png'), maskPng);
  await writeFile(path.join(shared.rootDir, 'assets/shared.png'), aPng);

  const localInput = {
    id: 'local', name: 'desktop.ini', kind: 'image' as const,
    relativePath: 'assets/desktop.ini', createdAt: project.createdAt,
  };
  const sharedInput = {
    id: 'shared', name: 'shared.png', kind: 'image' as const,
    relativePath: ' assets/shared.png ', sourceProjectId: shared.id, createdAt: shared.createdAt,
  };
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      {
        id: 'bad-local-mask', type: 'image', position: { x: 0, y: 0 },
        data: {
          label: 'Bad local mask', nodeType: 'image', status: 'idle',
          providerId: 'openai-compatible', model: 'gpt-image-1', mode: 'image-to-image',
          inputAssets: [localInput],
          imageMask: { relativePath: 'assets/mask.png', source: 'assets/unreferenced.png', imageCount: 1, route: 'r' },
        },
      },
      {
        id: 'bad-shared-mask', type: 'image', position: { x: 100, y: 0 },
        data: {
          label: 'Bad shared mask', nodeType: 'image', status: 'idle',
          providerId: 'openai-compatible', model: 'gpt-image-1', mode: 'image-to-image',
          inputAssets: [sharedInput],
          // Missing sourceProjectId means this mask never belonged to the shared project's asset.
          imageMask: { relativePath: 'assets/mask.png', source: ' assets/shared.png ', imageCount: 1, route: 'r' },
        },
      },
      {
        id: 'bad-local-expand', type: 'image', position: { x: 200, y: 0 },
        data: {
          label: 'Bad local expand', nodeType: 'image', status: 'idle',
          providerId: 'opendesign-account', model: 'fixture', mode: 'image-to-image',
          inputAssets: [localInput],
          imageExpand: { source: 'assets/unreferenced.png', picture: { x: 0, y: 0, width: 10, height: 10 } },
        },
      },
      {
        id: 'bad-shared-expand', type: 'image', position: { x: 300, y: 0 },
        data: {
          label: 'Bad shared expand', nodeType: 'image', status: 'idle',
          providerId: 'opendesign-account', model: 'fixture', mode: 'image-to-image',
          inputAssets: [sharedInput],
          imageExpand: { source: ' assets/shared.png ', picture: { x: 0, y: 0, width: 10, height: 10 } },
        },
      },
    ],
  });

  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
  const zip = await JSZip.loadAsync(buffer);
  assert.equal(zip.file(/unreferenced\.png$/).length, 0);
  await rm(shared.rootDir, { recursive: true, force: true });
  await rm(project.rootDir, { recursive: true, force: true });

  const imported = await importProjectZip(store, buffer);
  for (const id of ['bad-local-mask', 'bad-shared-mask']) {
    const node = imported.canvas.nodes.find(n => n.id === id)!;
    const ref = node.data.inputAssets![0];
    const abs = await store.resolveAssetAbsolutePath(imported.project.id, ref.relativePath);
    const withRoute = { ...node, data: { ...node.data, imageMask: { ...node.data.imageMask!, route: 'rebound-route' } } };
    await assert.rejects(
      resolveEditInputs(store, imported.project.id, withRoute, { path: abs, ref }, new Set([abs])),
      NodeValidationError,
    );
  }
  for (const id of ['bad-local-expand', 'bad-shared-expand']) {
    const node = imported.canvas.nodes.find(n => n.id === id)!;
    const ref = node.data.inputAssets![0];
    const abs = await store.resolveAssetAbsolutePath(imported.project.id, ref.relativePath);
    const inputs = await resolveEditInputs(store, imported.project.id, node, { path: abs, ref }, new Set([abs]));
    assert.equal(inputs.expandInput, undefined);
  }
});

test('lightweight export keeps obsolete masks and expansions inactive when another node triggers a padded rewrite', async t => {
  const { store, project, canvas } = await fixture(t);
  const { project: shared } = await store.createProject({ name: 'Shared' });
  const localPng = makeValidPng(12, 34, 56);
  const sharedPng = makeValidPng(78, 90, 12);
  const maskPng = makeValidPng(255, 255, 255);
  await writeFile(path.join(project.rootDir, 'assets/current.png'), localPng);
  await writeFile(path.join(project.rootDir, 'assets/mask.png'), maskPng);
  await writeFile(path.join(shared.rootDir, 'assets/shared.png'), sharedPng);

  const paddedLocal = 'assets/current.png\u2003';
  const paddedShared = 'assets/shared.png\u2003';
  const localRef = {
    id: 'local-current', name: 'current.png', kind: 'image' as const,
    relativePath: 'assets/current.png', createdAt: project.createdAt,
  };
  const paddedLocalRef = {
    id: 'local-padded', name: 'current.png', kind: 'image' as const,
    relativePath: paddedLocal, createdAt: project.createdAt,
  };
  const sharedRef = {
    id: 'shared-current', name: 'shared.png', kind: 'image' as const,
    relativePath: 'assets/shared.png', sourceProjectId: shared.id, createdAt: shared.createdAt,
  };
  const paddedSharedRef = {
    id: 'shared-padded', name: 'shared.png', kind: 'image' as const,
    relativePath: paddedShared, sourceProjectId: shared.id, createdAt: shared.createdAt,
  };
  const expandPicture = { x: 0, y: 0, width: 128, height: 128 };
  const expandCrop = { x: 16, y: 16, width: 96, height: 96 };

  await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      {
        id: 'trigger-local', type: 'image', position: { x: 0, y: 0 },
        data: { label: 'Trigger local rewrite', nodeType: 'image', status: 'idle', inputAssets: [paddedLocalRef] },
      },
      {
        id: 'trigger-shared', type: 'image', position: { x: 100, y: 0 },
        data: { label: 'Trigger shared rewrite', nodeType: 'image', status: 'idle', inputAssets: [paddedSharedRef] },
      },
      {
        id: 'stale-local-mask', type: 'image', position: { x: 0, y: 100 },
        data: {
          label: 'Stale local mask', nodeType: 'image', status: 'idle',
          providerId: 'openai-compatible', model: 'gpt-image-1', mode: 'image-to-image',
          inputAssets: [localRef],
          imageMask: { relativePath: 'assets/mask.png', source: paddedLocal, imageCount: 1, route: 'r' },
        },
      },
      {
        id: 'stale-local-expand', type: 'image', position: { x: 100, y: 100 },
        data: {
          label: 'Stale local expand', nodeType: 'image', status: 'idle',
          providerId: 'opendesign-account', model: 'fixture', mode: 'image-to-image',
          inputAssets: [localRef],
          imageExpand: { source: paddedLocal, picture: expandPicture, crop: expandCrop },
        },
      },
      {
        id: 'stale-shared-mask', type: 'image', position: { x: 200, y: 100 },
        data: {
          label: 'Stale shared mask', nodeType: 'image', status: 'idle',
          providerId: 'openai-compatible', model: 'gpt-image-1', mode: 'image-to-image',
          inputAssets: [sharedRef],
          imageMask: {
            relativePath: 'assets/mask.png', source: paddedShared,
            sourceProjectId: shared.id, imageCount: 1, route: 'r',
          },
        },
      },
      {
        id: 'stale-cross-project-mask', type: 'image', position: { x: 300, y: 100 },
        data: {
          label: 'Stale cross-project mask', nodeType: 'image', status: 'idle',
          providerId: 'openai-compatible', model: 'gpt-image-1', mode: 'image-to-image',
          inputAssets: [localRef],
          imageMask: {
            relativePath: 'assets/mask.png', source: 'assets/current.png',
            sourceProjectId: shared.id, imageCount: 1, route: 'r',
          },
        },
      },
      {
        id: 'stale-reverse-padded-mask', type: 'image', position: { x: 400, y: 100 },
        data: {
          label: 'Stale reverse padded mask', nodeType: 'image', status: 'idle',
          providerId: 'openai-compatible', model: 'gpt-image-1', mode: 'image-to-image',
          inputAssets: [paddedLocalRef],
          imageMask: { relativePath: 'assets/mask.png', source: 'assets/current.png', imageCount: 1, route: 'r' },
        },
      },
      {
        id: 'stale-reverse-padded-expand', type: 'image', position: { x: 500, y: 100 },
        data: {
          label: 'Stale reverse padded expand', nodeType: 'image', status: 'idle',
          providerId: 'opendesign-account', model: 'fixture', mode: 'image-to-image',
          inputAssets: [paddedLocalRef],
          imageExpand: { source: 'assets/current.png', picture: expandPicture, crop: expandCrop },
        },
      },
      {
        id: 'valid-local-mask', type: 'image', position: { x: 0, y: 200 },
        data: {
          label: 'Valid local mask', nodeType: 'image', status: 'idle',
          providerId: 'openai-compatible', model: 'gpt-image-1', mode: 'image-to-image',
          inputAssets: [paddedLocalRef],
          imageMask: { relativePath: 'assets/mask.png', source: paddedLocal, imageCount: 1, route: 'r' },
        },
      },
      {
        id: 'valid-local-expand', type: 'image', position: { x: 100, y: 200 },
        data: {
          label: 'Valid local expand', nodeType: 'image', status: 'idle',
          providerId: 'opendesign-account', model: 'fixture', mode: 'image-to-image',
          inputAssets: [paddedLocalRef],
          imageExpand: { source: paddedLocal, picture: expandPicture, crop: expandCrop },
        },
      },
      {
        id: 'valid-shared-mask', type: 'image', position: { x: 200, y: 200 },
        data: {
          label: 'Valid shared mask', nodeType: 'image', status: 'idle',
          providerId: 'openai-compatible', model: 'gpt-image-1', mode: 'image-to-image',
          inputAssets: [paddedSharedRef],
          imageMask: {
            relativePath: 'assets/mask.png', source: paddedShared,
            sourceProjectId: shared.id, imageCount: 1, route: 'r',
          },
        },
      },
      {
        id: 'upstream-padded', type: 'image', position: { x: 300, y: 200 },
        data: { label: 'Upstream padded', nodeType: 'image', status: 'completed', outputAssets: [paddedLocalRef] },
      },
      {
        id: 'valid-upstream-mask', type: 'image', position: { x: 400, y: 200 },
        data: {
          label: 'Valid upstream mask', nodeType: 'image', status: 'idle',
          providerId: 'openai-compatible', model: 'gpt-image-1', mode: 'image-to-image',
          imageMask: { relativePath: 'assets/mask.png', source: paddedLocal, imageCount: 1, route: 'r' },
        },
      },
      {
        id: 'upstream-current', type: 'image', position: { x: 500, y: 200 },
        data: { label: 'Upstream current', nodeType: 'image', status: 'completed', outputAssets: [localRef] },
      },
      {
        id: 'stale-upstream-mask', type: 'image', position: { x: 600, y: 200 },
        data: {
          label: 'Stale upstream mask', nodeType: 'image', status: 'idle',
          providerId: 'openai-compatible', model: 'gpt-image-1', mode: 'image-to-image',
          imageMask: { relativePath: 'assets/mask.png', source: paddedLocal, imageCount: 1, route: 'r' },
        },
      },
    ],
    edges: [
      { id: 'e-valid-up', source: 'upstream-padded', target: 'valid-upstream-mask' },
      { id: 'e-stale-up', source: 'upstream-current', target: 'stale-upstream-mask' },
    ],
  });

  let current = project;
  for (let round = 0; round < 2; round++) {
    const { buffer } = await exportProjectZip(store, current.id, { mode: 'lightweight' });
    if (round === 0) await rm(shared.rootDir, { recursive: true, force: true });
    await rm(current.rootDir, { recursive: true, force: true });
    const imported = await importProjectZip(store, buffer);

    for (const id of ['stale-local-mask', 'stale-shared-mask', 'stale-cross-project-mask', 'stale-reverse-padded-mask']) {
      const node = imported.canvas.nodes.find(n => n.id === id)!;
      const ref = node.data.inputAssets![0];
      const abs = await store.resolveAssetAbsolutePath(imported.project.id, ref.relativePath);
      const withRoute = { ...node, data: { ...node.data, imageMask: { ...node.data.imageMask!, route: 'rebound-route' } } };
      await assert.rejects(
        resolveEditInputs(store, imported.project.id, withRoute, { path: abs, ref }, new Set([abs])),
        NodeValidationError,
        `${id} should stay rejected on round ${round + 1}`,
      );
    }

    for (const id of ['stale-local-expand', 'stale-reverse-padded-expand']) {
      const node = imported.canvas.nodes.find(n => n.id === id)!;
      const ref = node.data.inputAssets![0];
      const abs = await store.resolveAssetAbsolutePath(imported.project.id, ref.relativePath);
      const inputs = await resolveEditInputs(store, imported.project.id, node, { path: abs, ref }, new Set([abs]));
      assert.equal(inputs.expandInput, undefined, `${id} should stay ignored on round ${round + 1}`);
    }

    for (const [id, expectedBytes] of [['valid-local-mask', localPng], ['valid-shared-mask', sharedPng]] as const) {
      const node = imported.canvas.nodes.find(n => n.id === id)!;
      const ref = node.data.inputAssets![0];
      const abs = await store.resolveAssetAbsolutePath(imported.project.id, ref.relativePath);
      assert.deepEqual(await readFile(abs), expectedBytes);
      const withRoute = { ...node, data: { ...node.data, imageMask: { ...node.data.imageMask!, route: 'rebound-route' } } };
      const inputs = await resolveEditInputs(store, imported.project.id, withRoute, { path: abs, ref }, new Set([abs]));
      assert.ok(inputs.resolvedMask, `${id} should stay valid on round ${round + 1}`);
      assert.deepEqual(await readFile(inputs.resolvedMask.path), maskPng);
    }

    const validExpand = imported.canvas.nodes.find(n => n.id === 'valid-local-expand')!;
    const validExpandRef = validExpand.data.inputAssets![0];
    const validExpandAbs = await store.resolveAssetAbsolutePath(imported.project.id, validExpandRef.relativePath);
    const validExpandInputs = await resolveEditInputs(
      store, imported.project.id, validExpand,
      { path: validExpandAbs, ref: validExpandRef }, new Set([validExpandAbs]),
    );
    assert.ok(validExpandInputs.expandInput, `valid-local-expand should stay valid on round ${round + 1}`);
    assert.deepEqual(validExpandInputs.expandInput.expand.crop, expandCrop);

    const validUpNode = imported.canvas.nodes.find(n => n.id === 'valid-upstream-mask')!;
    const validUpRef = imported.canvas.nodes.find(n => n.id === 'upstream-padded')!.data.outputAssets![0];
    const validUpAbs = await store.resolveAssetAbsolutePath(imported.project.id, validUpRef.relativePath);
    const validUpInputs = await resolveEditInputs(
      store, imported.project.id,
      { ...validUpNode, data: { ...validUpNode.data, imageMask: { ...validUpNode.data.imageMask!, route: 'rebound-route' } } },
      { path: validUpAbs, ref: validUpRef }, new Set([validUpAbs]),
    );
    assert.ok(validUpInputs.resolvedMask, `valid-upstream-mask should stay valid on round ${round + 1}`);

    const staleUpNode = imported.canvas.nodes.find(n => n.id === 'stale-upstream-mask')!;
    const staleUpRef = imported.canvas.nodes.find(n => n.id === 'upstream-current')!.data.outputAssets![0];
    const staleUpAbs = await store.resolveAssetAbsolutePath(imported.project.id, staleUpRef.relativePath);
    await assert.rejects(
      resolveEditInputs(
        store, imported.project.id,
        { ...staleUpNode, data: { ...staleUpNode.data, imageMask: { ...staleUpNode.data.imageMask!, route: 'rebound-route' } } },
        { path: staleUpAbs, ref: staleUpRef }, new Set([staleUpAbs]),
      ),
      NodeValidationError,
      `stale-upstream-mask should stay rejected on round ${round + 1}`,
    );

    current = imported.project;
  }
});

test('edit sources follow the first connected image and read each edge a fixed number of times', () => {
  const createdAt = '2026-01-01T00:00:00.000Z';
  const count = 200;
  const image = (id: string, data: Partial<CanvasNode['data']>): CanvasNode => ({
    id, type: 'image', position: { x: 0, y: 0 }, data: { label: id, nodeType: 'image', status: 'idle', ...data },
  });
  const picture = { x: 0, y: 0, width: 1, height: 1 };
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  let reads = 0;
  const connect = (source: string, target: string) => edges.push({
    id: `${source}-${target}`, source, get target() { reads++; return target; },
  });
  for (let i = 0; i < count; i++) {
    for (const input of ['first', 'second']) {
      const relativePath = `assets/${input}-${i}.png`;
      nodes.push(image(`${input}-${i}`, {
        outputAssets: [{ id: relativePath, name: relativePath, kind: 'image', relativePath, createdAt }],
      }));
    }
    nodes.push(image(`edited-${i}`, { imageExpand: { source: `assets/first-${i}.png`, picture, crop: picture } }));
    // Node order decides which input is first, not edge order.
    connect(`second-${i}`, `edited-${i}`);
    connect('missing', `edited-${i}`);
    connect(`first-${i}`, `edited-${i}`);
  }
  const canvas: CanvasDocument = { id: 'c', projectId: 'p', name: 'Canvas', nodes, edges, createdAt, updatedAt: createdAt };

  const originals = captureFirstEditImages(canvas);
  assert.deepEqual(originals.filter(Boolean).map(ref => ref!.relativePath),
    Array.from({ length: count }, (_, i) => `assets/first-${i}.png`));
  for (const node of nodes) for (const ref of node.data.outputAssets ?? []) ref.relativePath = `renamed/${ref.id}`;
  rewriteCanvasEditSources(canvas, originals);
  assert.deepEqual(nodes.flatMap(node => node.data.imageExpand?.source ?? []),
    Array.from({ length: count }, (_, i) => `renamed/assets/first-${i}.png`));
  assert.ok(reads <= edges.length * 6, `${reads} reads for ${edges.length} edges`);
});

test('full export preserves referenced metadata-named images, index entries, and companion sources across two cycles (#1157)', async t => {
  const { store, project, canvas } = await fixture(t);
  const files = [
    ['assets/desktop.ini', makeValidPng(220, 40, 20)],
    ['assets/__MACOSX/p.png', makeValidPng(20, 180, 60)],
    ['assets/ok.png', makeValidPng(40, 80, 240)],
    ['assets/sub/desktop.ini', makeValidPng(180, 120, 30)],
    ['assets/mask.png', makeValidPng(10, 10, 10)],
    ['assets/extra.png', makeValidPng(90, 90, 90)],
  ] as const;
  for (const [rel, png] of files) {
    const abs = path.join(project.rootDir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, png);
  }
  // Unreferenced genuine OS metadata on disk must not become a permanent project asset (#521).
  await writeFile(path.join(project.rootDir, 'assets/Thumbs.db'), 'explorer-cache');
  await writeFile(path.join(project.rootDir, 'assets/__MACOSX/._p.png'), 'resource-fork');

  const indexed = files.slice(0, 5);
  const refs = indexed.map(([relativePath], i) => ({
    id: `img-${i}`, name: path.posix.basename(relativePath), kind: 'image' as const,
    relativePath, createdAt: project.createdAt, projectId: project.id, projectName: project.name, source: 'local' as const,
  }));
  await store.updateAssetIndex(project, index => {
    for (const ref of refs) index[ref.relativePath] = ref;
  });
  await store.updateProject(project.id, {
    coverAssetPath: 'assets/desktop.ini',
    entities: [entity('assets/__MACOSX/p.png')],
  });
  await store.updateCanvas(project.id, canvas.id, { nodes: [{
    id: 'image', type: 'image', position: { x: 0, y: 0 },
    data: {
      label: 'Image', nodeType: 'image', status: 'completed',
      inputAssets: [refs[0], refs[1]],
      outputAssets: [refs[0], refs[1], refs[2]],
      takeHistory: [{ id: 'take-1', createdAt: project.createdAt, prompt: '', outputAssets: [refs[1]] }],
      imageMask: { relativePath: refs[4].relativePath, source: refs[0].relativePath, imageCount: 2, route: 'test' },
      imageExpand: { source: refs[0].relativePath, picture: { x: 0, y: 0, width: 1, height: 1 } },
    },
  }] });
  const storyRel = 'interactive/story.json';
  await mkdir(path.join(project.rootDir, 'interactive'), { recursive: true });
  await writeFile(path.join(project.rootDir, storyRel), JSON.stringify({
    startNodeId: 'start',
    nodes: [{ id: 'start', media: { assetPath: 'assets/__MACOSX/p.png', posterPath: 'assets/desktop.ini' } }],
  }));

  // Snapshot the original project files to verify export never mutates the source project.
  const originalProjectJson = await readFile(path.join(project.rootDir, 'project.json'), 'utf8');
  const originalCanvasJson = await readFile(path.join(project.rootDir, project.canvases[0].file), 'utf8');
  const originalIndexJson = await readFile(path.join(project.rootDir, 'assets-index.json'), 'utf8');

  let current = project;
  for (let round = 0; round < 2; round++) {
    const { buffer } = await exportProjectZip(store, current.id);
    if (round === 0) {
      assert.equal(await readFile(path.join(project.rootDir, 'project.json'), 'utf8'), originalProjectJson);
      assert.equal(await readFile(path.join(project.rootDir, project.canvases[0].file), 'utf8'), originalCanvasJson);
      assert.equal(await readFile(path.join(project.rootDir, 'assets-index.json'), 'utf8'), originalIndexJson);
      for (const [rel, png] of files) assert.deepEqual(await readFile(path.join(project.rootDir, rel)), png);
    }
    await rm(current.rootDir, { recursive: true });

    const imported = await importProjectZip(store, buffer);
    assert.equal(imported.missingAssets, undefined);
    const index = await store.readAssetIndex(imported.project.rootDir);
    const data = imported.canvas.nodes[0].data;
    const saved = data.outputAssets!;
    assert.equal(saved.length, 3);
    const [desktopRel, macRel, okRel] = saved.map(ref => ref.relativePath);
    assert.equal(okRel, 'assets/ok.png');
    assert.equal(imported.project.coverAssetPath, desktopRel);
    assert.equal(imported.project.entities?.[0].refAssetPath, macRel);
    assert.equal(data.inputAssets?.[0].relativePath, desktopRel);
    assert.equal(data.inputAssets?.[1].relativePath, macRel);
    assert.equal(data.takeHistory?.[0].outputAssets?.[0].relativePath, macRel);
    assert.equal(data.imageMask?.source, desktopRel);
    assert.equal(data.imageExpand?.source, desktopRel);
    const story = JSON.parse(await readFile(path.join(imported.project.rootDir, storyRel), 'utf8'));
    assert.equal(story.nodes[0].media.assetPath, macRel);
    assert.equal(story.nodes[0].media.posterPath, desktopRel);

    // Every referenced and indexed asset resolves to the exact intended bytes.
    assert.equal(Object.keys(index).length, 5);
    const unplacedKey = Object.entries(index).find(([, item]) => item.id === 'img-3')?.[0];
    assert.ok(unplacedKey);
    for (const [rel, expectedBytes] of [
      [desktopRel, files[0][1]],
      [macRel, files[1][1]],
      [okRel, files[2][1]],
      [unplacedKey, files[3][1]],
      ['assets/mask.png', files[4][1]],
    ] as const) {
      assert.equal(index[rel]?.relativePath, rel);
      assert.deepEqual(await readFile(path.join(imported.project.rootDir, rel)), expectedBytes);
    }
    // Unreferenced ordinary asset is preserved in full export, while genuine OS metadata is dropped.
    assert.deepEqual(await readFile(path.join(imported.project.rootDir, 'assets/extra.png')), files[5][1]);
    await assert.rejects(readFile(path.join(imported.project.rootDir, 'assets/Thumbs.db')), { code: 'ENOENT' });
    await assert.rejects(readFile(path.join(imported.project.rootDir, 'assets/__MACOSX/._p.png')), { code: 'ENOENT' });
    current = imported.project;
  }
});

for (const shared of [false, true]) {
  for (const names of [
    ['hero.', 'hero'],
    ['desktop.ini', '__MACOSX/p.png', 'ok.png'],
    ['__MACOSX/hero/p.png', 'hero'],
    ['__MACOSX/p.' + 'x'.repeat(219), '__MACOSX/p.' + '界'.repeat(73)],
  ]) {
    test(`full ${shared ? 'shared' : 'local'} media survives two exports: ${names.join(', ')}`, async t => {
      const { store, project, canvas } = await fixture(t);
      const source = shared ? (await store.createProject({ name: 'Source' })).project : project;
      const images = names.map((_, i) => makeValidPng(80 * i, 64, 0));
      const refs = [];
      for (const [i, name] of names.entries()) {
        const relativePath = 'assets/' + name;
        const file = path.join(source.rootDir, relativePath);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, images[i]);
        const item = {
          id: String(i), name, kind: 'image' as const, relativePath, createdAt: source.createdAt,
          projectId: source.id, projectName: source.name, source: 'local' as const,
        };
        await store.updateAssetIndex(source, index => { index[relativePath] = item; });
        refs.push({ ...item, sourceProjectId: shared ? source.id : undefined });
      }
      await store.updateCanvas(project.id, canvas.id, { nodes: [{
        id: 'image', type: 'image', position: { x: 0, y: 0 },
        data: { label: 'Image', nodeType: 'image', status: 'completed', outputAssets: refs },
      }] });

      let current = project;
      for (let round = 0; round < 2; round++) {
        const { buffer } = await exportProjectZip(store, current.id);
        if (shared && !round) await rm(source.rootDir, { recursive: true });
        await rm(current.rootDir, { recursive: true });
        const zip = await JSZip.loadAsync(buffer);
        const root = zip.file(/\/project\.json$/)[0].name.slice(0, -'project.json'.length);
        const index = JSON.parse(await zip.file(root + 'assets-index.json')!.async('string'));
        const imported = await importProjectZip(store, buffer);
        assert.equal(imported.missingAssets, undefined);
        const saved = imported.canvas.nodes[0].data.outputAssets!;
        assert.equal(saved.length, names.length);
        for (const [i, ref] of saved.entries()) {
          const rel = ref.relativePath;
          assert.equal(ref.sourceProjectId, undefined);
          assert.ok(Buffer.byteLength(path.posix.basename(rel)) <= 255);
          assert.equal(index[rel].relativePath, rel);
          assert.deepEqual(await zip.file(root + rel)?.async('nodebuffer'), images[i]);
          assert.deepEqual(await readFile(path.join(imported.project.rootDir, rel)), images[i]);
        }
        current = imported.project;
      }
    });
  }
}

test('full export preserves a lone legacy trailing-dot asset and avoids collision with an unreferenced sibling', async t => {
  const { store, project, canvas } = await fixture(t);
  const legacyPng = makeValidPng(15, 200, 100);
  const collidingPng = makeValidPng(200, 15, 100);
  const siblingPng = makeValidPng(100, 15, 200);
  await writeFile(path.join(project.rootDir, 'assets/legacy.'), legacyPng);
  await writeFile(path.join(project.rootDir, 'assets/hero.'), collidingPng);
  await writeFile(path.join(project.rootDir, 'assets/hero'), siblingPng);
  const refs = [
    { id: 'legacy', name: 'legacy.', kind: 'image' as const, relativePath: 'assets/legacy.', createdAt: project.createdAt,
      projectId: project.id, projectName: project.name, source: 'local' as const },
    { id: 'hero-dot', name: 'hero.', kind: 'image' as const, relativePath: 'assets/hero.', createdAt: project.createdAt,
      projectId: project.id, projectName: project.name, source: 'local' as const },
  ];
  await store.updateAssetIndex(project, index => {
    for (const ref of refs) index[ref.relativePath] = ref;
  });
  await store.updateCanvas(project.id, canvas.id, { nodes: [{
    id: 'image', type: 'image', position: { x: 0, y: 0 },
    data: { label: 'Image', nodeType: 'image', status: 'completed', outputAssets: refs },
  }] });

  const { buffer } = await exportProjectZip(store, project.id);
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  assert.equal(imported.missingAssets, undefined);
  const [legacyRef, heroDotRef] = imported.canvas.nodes[0].data.outputAssets!;
  assert.equal(legacyRef.relativePath, 'assets/legacy.');
  assert.notEqual(heroDotRef.relativePath, 'assets/hero.');
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, legacyRef.relativePath)), legacyPng);
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, heroDotRef.relativePath)), collidingPng);
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, 'assets/hero')), siblingPng);
});

test('missing full-export metadata images keep their original path on retry', async t => {
  const { store, project, canvas } = await fixture(t);
  const relativePath = 'assets/desktop.ini';
  const ref = { id: 'hero', name: 'Hero', kind: 'image' as const, relativePath, createdAt: project.createdAt };
  await store.updateCanvas(project.id, canvas.id, { nodes: [{
    id: 'image', type: 'image', position: { x: 0, y: 0 },
    data: { label: 'Image', nodeType: 'image', status: 'completed', inputAssets: [ref] },
  }] });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(exportProjectZip(store, project.id), {
      missingAssets: [{ canvasId: canvas.id, canvasName: canvas.name, nodeId: 'image', nodeLabel: 'Image', relativePath }],
    });
  }
});

test('full backup-with-sessions updates session attachment paths for renamed metadata assets', async t => {
  const { store, project, canvas } = await fixture(t);
  const png = makeValidPng(10, 120, 200);
  await writeFile(path.join(project.rootDir, 'assets/desktop.ini'), png);
  const ref = {
    id: 'a1', name: 'desktop.ini', kind: 'image' as const, relativePath: 'assets/desktop.ini',
    createdAt: project.createdAt, projectId: project.id, projectName: project.name, source: 'local' as const,
  };
  await store.updateAssetIndex(project, index => { index[ref.relativePath] = ref; });
  await store.updateCanvas(project.id, canvas.id, { nodes: [{
    id: 'image', type: 'image', position: { x: 0, y: 0 },
    data: { label: 'Image', nodeType: 'image', status: 'completed', outputAssets: [ref] },
  }] });
  await writeFile(path.join(project.rootDir, 'sessions/s1.json'), JSON.stringify({
    id: 's1', projectId: project.id, messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: project.createdAt, attachments: [ref] }],
  }));

  const { buffer } = await exportProjectZip(store, project.id, 'backup-with-sessions');
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  const renamed = imported.canvas.nodes[0].data.outputAssets![0].relativePath;
  const session = JSON.parse(await readFile(path.join(imported.project.rootDir, 'sessions/s1.json'), 'utf8'));
  assert.equal(session.messages[0].attachments[0].relativePath, renamed);
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, renamed)), png);
});

async function writeSessionLayouts(
  rootDir: string, projectId: string, createdAt: string, messages: unknown[], queuedMessages?: unknown[],
) {
  const body = (id: string) => JSON.stringify({
    id, projectId,
    messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt, attachments: messages }],
    ...(queuedMessages && {
      queuedMessages: [{ id: 'qm1', requestId: 'req-1', content: 'q', createdAt: 1, updatedAt: 1, attachments: queuedMessages }],
    }),
  });
  await writeFile(path.join(rootDir, 'sessions/portable.json'), body('portable'));
  await mkdir(path.join(rootDir, 'agent/sessions'), { recursive: true });
  await writeFile(path.join(rootDir, 'agent/sessions/runtime.json'), body('runtime'));
}

for (const missingPath of ['assets/desktop.ini', 'assets/__MACOSX/x.png'] as const) {
  test(`full backup keeps absent local ${missingPath} at its original path so restoring it repairs all references`, async t => {
    const { store, project } = await fixture(t);
    const presentPng = makeValidPng(45, 190, 90);
    const recoveredPng = makeValidPng(210, 30, 120);
    await mkdir(path.join(project.rootDir, 'assets/sub'), { recursive: true });
    await writeFile(path.join(project.rootDir, 'assets/sub/desktop.ini'), presentPng);
    const base = { kind: 'image' as const, createdAt: project.createdAt, projectId: project.id, projectName: project.name, source: 'local' as const };
    const missingRef = { ...base, id: 'missing', name: path.posix.basename(missingPath), relativePath: missingPath };
    const presentRef = { ...base, id: 'present', name: 'desktop.ini', relativePath: 'assets/sub/desktop.ini' };
    await store.updateAssetIndex(project, index => { index[missingPath] = missingRef; index[presentRef.relativePath] = presentRef; });
    await store.updateProject(project.id, { coverAssetPath: missingPath, entities: [entity(missingPath)] });
    const storyRel = 'interactive/story.json';
    await mkdir(path.join(project.rootDir, 'interactive'), { recursive: true });
    await writeFile(path.join(project.rootDir, storyRel), JSON.stringify({ startNodeId: 'start', nodes: [{ id: 'start', media: { assetPath: missingPath } }] }));
    await writeSessionLayouts(project.rootDir, project.id, project.createdAt, [missingRef]);

    const { buffer } = await exportProjectZip(store, project.id, 'backup-with-sessions');
    await rm(project.rootDir, { recursive: true });
    const imported = await importProjectZip(store, buffer);
    assert.equal(imported.missingAssets, undefined);
    const restoredAbs = path.join(imported.project.rootDir, missingPath);
    await mkdir(path.dirname(restoredAbs), { recursive: true });
    await writeFile(restoredAbs, recoveredPng);

    const index = await store.readAssetIndex(imported.project.rootDir);
    const story = JSON.parse(await readFile(path.join(imported.project.rootDir, storyRel), 'utf8'));
    const portable = JSON.parse(await readFile(path.join(imported.project.rootDir, 'sessions/portable.json'), 'utf8'));
    const runtime = JSON.parse(await readFile(path.join(imported.project.rootDir, 'sessions/runtime.json'), 'utf8'));
    const refs = [
      imported.project.coverAssetPath, imported.project.entities?.[0].refAssetPath, story.nodes[0].media.assetPath,
      index[missingPath]?.relativePath, portable.messages[0].attachments[0].relativePath, runtime.messages[0].attachments[0].relativePath,
    ];
    for (const rel of refs) {
      assert.equal(rel, missingPath);
      assert.deepEqual(await readFile(path.join(imported.project.rootDir, rel)), recoveredPng);
    }
    const presentKey = Object.entries(index).find(([, item]) => item.id === 'present')?.[0];
    assert.ok(presentKey && presentKey !== 'assets/sub/desktop.ini');
    assert.deepEqual(await readFile(path.join(imported.project.rootDir, presentKey)), presentPng);
  });
}

for (const mode of ['full', 'lightweight'] as const) {
  test(`${mode} export preserves incomplete imageMask and imageExpand records without throwing`, async t => {
    const { store, project, canvas } = await fixture(t);
    await writeFile(path.join(project.rootDir, 'assets/mask.png'), makeValidPng(15, 25, 35));
    const picture = { x: 0, y: 0, width: 1, height: 1 };
    type Mask = NonNullable<typeof canvas.nodes[number]['data']['imageMask']>;
    type Expand = NonNullable<typeof canvas.nodes[number]['data']['imageExpand']>;
    await store.updateCanvas(project.id, canvas.id, { nodes: [
      { id: 'missing-source', type: 'image', position: { x: 0, y: 0 }, data: {
        label: 'Missing source', nodeType: 'image', status: 'idle',
        imageMask: { relativePath: 'assets/mask.png', imageCount: 1, route: 'test' } as unknown as Mask,
        imageExpand: { picture } as unknown as Expand,
      } },
      { id: 'non-string-source', type: 'image', position: { x: 20, y: 0 }, data: {
        label: 'Non-string source', nodeType: 'image', status: 'idle',
        imageMask: { relativePath: 'assets/mask.png', source: 42, imageCount: 1, route: 'test' } as unknown as Mask,
        imageExpand: { source: null, picture } as unknown as Expand,
      } },
    ] });
    const { buffer } = await exportProjectZip(store, project.id, { mode });
    await rm(project.rootDir, { recursive: true });
    const imported = await importProjectZip(store, buffer);
    assert.equal(imported.missingAssets, undefined);
    const [first, second] = imported.canvas.nodes;
    assert.equal(first.data.imageMask?.relativePath, 'assets/mask.png');
    assert.equal(first.data.imageMask?.source, undefined);
    assert.deepEqual(first.data.imageExpand, { picture });
    assert.equal(second.data.imageMask?.source as unknown, 42);
    assert.equal(second.data.imageExpand?.source as unknown, null);
  });
}

test('full backup-with-sessions keeps foreign attachments tied to their owner across portable and runtime sessions', async t => {
  const { store, project } = await fixture(t);
  const foreign = (await store.createProject({ name: 'Foreign' })).project;
  const localPng = makeValidPng(200, 10, 10);
  const foreignPng = makeValidPng(10, 10, 200);
  await writeFile(path.join(project.rootDir, 'assets/desktop.ini'), localPng);
  await writeFile(path.join(foreign.rootDir, 'assets/desktop.ini'), foreignPng);

  const localRef = {
    id: 'local', name: 'desktop.ini', kind: 'image' as const, relativePath: 'assets/desktop.ini',
    createdAt: project.createdAt, projectId: project.id, projectName: project.name, source: 'local' as const,
  };
  const foreignRef = {
    id: 'foreign', name: 'desktop.ini', kind: 'image' as const, relativePath: 'assets/desktop.ini',
    sourceProjectId: foreign.id, createdAt: foreign.createdAt,
  };
  await store.updateAssetIndex(project, index => { index[localRef.relativePath] = localRef; });
  await writeSessionLayouts(project.rootDir, project.id, project.createdAt, [localRef, foreignRef]);

  const { buffer } = await exportProjectZip(store, project.id, 'backup-with-sessions');
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  const index = await store.readAssetIndex(imported.project.rootDir);
  const renamedLocal = Object.keys(index)[0];
  assert.ok(renamedLocal && renamedLocal !== 'assets/desktop.ini');

  for (const rel of ['sessions/portable.json', 'sessions/runtime.json']) {
    const session = JSON.parse(await readFile(path.join(imported.project.rootDir, rel), 'utf8'));
    const [restoredLocal, restoredForeign] = session.messages[0].attachments;
    assert.equal(restoredLocal.relativePath, renamedLocal);
    assert.equal(restoredLocal.sourceProjectId, undefined);
    assert.deepEqual(await readFile(path.join(imported.project.rootDir, restoredLocal.relativePath)), localPng);
    assert.equal(restoredForeign.sourceProjectId, foreign.id);
    assert.equal(restoredForeign.relativePath, 'assets/desktop.ini');
    const foreignAbs = await store.resolveAssetAbsolutePath(restoredForeign.sourceProjectId, restoredForeign.relativePath);
    assert.deepEqual(await readFile(foreignAbs), foreignPng);
  }
});

test('full backup-with-sessions retains unindexed session-only metadata assets in both session layouts', async t => {
  const { store, project } = await fixture(t);
  const portablePng = makeValidPng(30, 160, 210);
  const runtimePng = makeValidPng(210, 160, 30);
  await mkdir(path.join(project.rootDir, 'assets/__MACOSX'), { recursive: true });
  await writeFile(path.join(project.rootDir, 'assets/desktop.ini'), portablePng);
  await writeFile(path.join(project.rootDir, 'assets/__MACOSX/chat.png'), runtimePng);

  await writeFile(path.join(project.rootDir, 'sessions/portable.json'), JSON.stringify({
    id: 'portable', projectId: project.id,
    messages: [{ id: 'm1', role: 'user', content: 'portable', createdAt: project.createdAt,
      attachments: [{ id: 'p1', name: 'desktop.ini', kind: 'image', relativePath: 'assets/desktop.ini', createdAt: project.createdAt }] }],
  }));
  await mkdir(path.join(project.rootDir, 'agent/sessions'), { recursive: true });
  await writeFile(path.join(project.rootDir, 'agent/sessions/runtime.json'), JSON.stringify({
    id: 'runtime', projectId: project.id,
    messages: [{ id: 'm2', role: 'user', content: 'runtime', createdAt: project.createdAt,
      attachments: [{ id: 'r1', name: 'chat.png', kind: 'image', relativePath: 'assets/__MACOSX/chat.png', createdAt: project.createdAt }] }],
  }));

  const { buffer } = await exportProjectZip(store, project.id, 'backup-with-sessions');
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);

  const portable = JSON.parse(await readFile(path.join(imported.project.rootDir, 'sessions/portable.json'), 'utf8'));
  const runtime = JSON.parse(await readFile(path.join(imported.project.rootDir, 'sessions/runtime.json'), 'utf8'));
  const portableRel = portable.messages[0].attachments[0].relativePath;
  const runtimeRel = runtime.messages[0].attachments[0].relativePath;
  assert.notEqual(portableRel, 'assets/desktop.ini');
  assert.notEqual(runtimeRel, 'assets/__MACOSX/chat.png');
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, portableRel)), portablePng);
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, runtimeRel)), runtimePng);
});

test('full backup-with-sessions updates queued message attachments alongside regular messages in both session layouts', async t => {
  const { store, project } = await fixture(t);
  const png = makeValidPng(90, 40, 180);
  await writeFile(path.join(project.rootDir, 'assets/desktop.ini'), png);
  const ref = {
    id: 'q1', name: 'desktop.ini', kind: 'image' as const, relativePath: 'assets/desktop.ini',
    createdAt: project.createdAt, projectId: project.id, projectName: project.name, source: 'local' as const,
  };
  await store.updateAssetIndex(project, index => { index[ref.relativePath] = ref; });
  await writeSessionLayouts(project.rootDir, project.id, project.createdAt, [ref], [ref]);

  const { buffer } = await exportProjectZip(store, project.id, 'backup-with-sessions');
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  const index = await store.readAssetIndex(imported.project.rootDir);
  const renamed = Object.keys(index)[0];
  assert.ok(renamed && renamed !== 'assets/desktop.ini');

  for (const rel of ['sessions/portable.json', 'sessions/runtime.json']) {
    const session = JSON.parse(await readFile(path.join(imported.project.rootDir, rel), 'utf8'));
    assert.equal(session.messages[0].attachments[0].relativePath, renamed);
    assert.equal(session.queuedMessages[0].attachments[0].relativePath, renamed);
    assert.deepEqual(await readFile(path.join(imported.project.rootDir, renamed)), png);
  }
});

test('full export reports missing local trailing-Unicode-whitespace image across canvas inputs, outputs, and historical takes instead of substituting shorter sibling', async t => {
  const { store, project, canvas } = await fixture(t);
  const shorterPng = makeValidPng(0, 0, 255);
  const longerPng = makeValidPng(255, 0, 0);
  const shorterPath = 'assets/hero.png';
  const longerPath = 'assets/hero.png\u3000';
  await writeFile(path.join(project.rootDir, shorterPath), shorterPng);
  await writeFile(path.join(project.rootDir, longerPath), longerPng);
  const longerRef = {
    id: 'longer', name: 'hero.png\u3000', kind: 'image' as const, relativePath: longerPath,
    createdAt: project.createdAt, projectId: project.id, projectName: project.name, source: 'local' as const,
  };
  await store.updateAssetIndex(project, index => {
    index[longerPath] = longerRef;
    index[shorterPath] = { ...longerRef, id: 'shorter', name: 'hero.png', relativePath: shorterPath };
  });

  // When both distinct files exist, full export preserves both without confusing them.
  const take = { id: 'take-1', prompt: '', createdAt: project.createdAt, outputAssets: [longerRef] };
  await store.updateCanvas(project.id, canvas.id, { nodes: [{
    id: 'image', type: 'image', position: { x: 0, y: 0 },
    data: { label: 'Image', nodeType: 'image', status: 'completed', inputAssets: [longerRef], outputAssets: [longerRef], takeHistory: [take] },
  }] });
  const importedBoth = await importProjectZip(store, (await exportProjectZip(store, project.id)).buffer);
  assert.equal(importedBoth.missingAssets, undefined);
  assert.equal(importedBoth.canvas.nodes[0].data.inputAssets?.[0].relativePath, longerPath);
  assert.equal(importedBoth.canvas.nodes[0].data.outputAssets?.[0].relativePath, longerPath);
  assert.equal(importedBoth.canvas.nodes[0].data.takeHistory?.[0].outputAssets?.[0].relativePath, longerPath);
  assert.deepEqual(await readFile(path.join(importedBoth.project.rootDir, longerPath)), longerPng);
  assert.deepEqual(await readFile(path.join(importedBoth.project.rootDir, shorterPath)), shorterPng);

  // Removing the longer file while leaving the shorter sibling must report the missing file, never substitute.
  await rm(path.join(project.rootDir, longerPath));
  const missingCases: Array<[string, Partial<typeof canvas.nodes[number]['data']>]> = [
    ['input', { inputAssets: [longerRef] }],
    ['output', { outputAssets: [longerRef] }],
    ['take', { takeHistory: [take] }],
  ];
  for (const [name, fields] of missingCases) {
    await store.updateCanvas(project.id, canvas.id, { nodes: [{
      id: `node-${name}`, type: 'image', position: { x: 0, y: 0 },
      data: { label: `Node ${name}`, nodeType: 'image', status: 'completed', ...fields },
    }] });
    await assert.rejects(exportProjectZip(store, project.id), {
      missingAssets: [{ canvasId: canvas.id, canvasName: canvas.name, nodeId: `node-${name}`, nodeLabel: `Node ${name}`, relativePath: longerPath }],
    });
  }

  // Restoring the original file repairs export and yields the original image bytes.
  await writeFile(path.join(project.rootDir, longerPath), longerPng);
  const importedRestored = await importProjectZip(store, (await exportProjectZip(store, project.id)).buffer);
  assert.equal(importedRestored.canvas.nodes[0].data.takeHistory?.[0].outputAssets?.[0].relativePath, longerPath);
  assert.deepEqual(await readFile(path.join(importedRestored.project.rootDir, longerPath)), longerPng);
});

test('full backup-with-sessions keeps missing local trailing-Unicode-whitespace asset recoverable across metadata, index, and both session layouts', async t => {
  const { store, project } = await fixture(t);
  const shorterPng = makeValidPng(0, 0, 255);
  const longerPng = makeValidPng(255, 0, 0);
  const metaShorterPng = makeValidPng(0, 200, 50);
  const metaLongerPng = makeValidPng(200, 50, 0);
  const shorterPath = 'assets/hero.png';
  const longerPath = 'assets/hero.png\u3000';
  const metaShorterPath = 'assets/__MACOSX/x.png';
  const metaLongerPath = 'assets/__MACOSX/x.png\u3000';

  await mkdir(path.join(project.rootDir, 'assets/__MACOSX'), { recursive: true });
  await writeFile(path.join(project.rootDir, shorterPath), shorterPng);
  await writeFile(path.join(project.rootDir, metaShorterPath), metaShorterPng);
  const base = { kind: 'image' as const, createdAt: project.createdAt, projectId: project.id, projectName: project.name, source: 'local' as const };
  const longerRef = { ...base, id: 'longer', name: 'hero.png\u3000', relativePath: longerPath };
  const metaLongerRef = { ...base, id: 'meta-longer', name: 'x.png\u3000', relativePath: metaLongerPath };
  await store.updateAssetIndex(project, index => {
    index[longerPath] = longerRef;
    index[shorterPath] = { ...base, id: 'shorter', name: 'hero.png', relativePath: shorterPath };
    index[metaLongerPath] = metaLongerRef;
    index[metaShorterPath] = { ...base, id: 'meta-shorter', name: 'x.png', relativePath: metaShorterPath };
  });
  await store.updateProject(project.id, { coverAssetPath: longerPath, entities: [entity(longerPath)] });
  const storyRel = 'interactive/story.json';
  await mkdir(path.join(project.rootDir, 'interactive'), { recursive: true });
  await writeFile(path.join(project.rootDir, storyRel), JSON.stringify({ startNodeId: 'start', nodes: [{ id: 'start', media: { assetPath: longerPath } }] }));
  await writeSessionLayouts(project.rootDir, project.id, project.createdAt, [longerRef, metaLongerRef], [longerRef, metaLongerRef]);

  const { buffer } = await exportProjectZip(store, project.id, 'backup-with-sessions');
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  const index = await store.readAssetIndex(imported.project.rootDir);
  const story = JSON.parse(await readFile(path.join(imported.project.rootDir, storyRel), 'utf8'));
  assert.equal(imported.project.coverAssetPath, longerPath);
  assert.equal(imported.project.entities?.[0].refAssetPath, longerPath);
  assert.equal(story.nodes[0].media.assetPath, longerPath);
  assert.equal(index[longerPath]?.relativePath, longerPath);
  assert.equal(index[metaLongerPath]?.relativePath, metaLongerPath);

  await writeFile(path.join(imported.project.rootDir, longerPath), longerPng);
  await mkdir(path.join(imported.project.rootDir, 'assets/__MACOSX'), { recursive: true });
  await writeFile(path.join(imported.project.rootDir, metaLongerPath), metaLongerPng);
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, imported.project.coverAssetPath!)), longerPng);
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, imported.project.entities![0].refAssetPath!)), longerPng);
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, story.nodes[0].media.assetPath as string)), longerPng);
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, shorterPath)), shorterPng);
  const renamedMetaShorter = Object.entries(index).find(([, item]) => item.id === 'meta-shorter')?.[0];
  assert.ok(renamedMetaShorter && renamedMetaShorter !== metaShorterPath);
  assert.deepEqual(await readFile(path.join(imported.project.rootDir, renamedMetaShorter)), metaShorterPng);
  for (const rel of ['sessions/portable.json', 'sessions/runtime.json']) {
    const session = JSON.parse(await readFile(path.join(imported.project.rootDir, rel), 'utf8'));
    for (const msg of [session.messages[0], session.queuedMessages[0]]) {
      assert.equal(msg.attachments[0].relativePath, longerPath);
      assert.equal(msg.attachments[1].relativePath, metaLongerPath);
      assert.deepEqual(await readFile(path.join(imported.project.rootDir, msg.attachments[0].relativePath)), longerPng);
      assert.deepEqual(await readFile(path.join(imported.project.rootDir, msg.attachments[1].relativePath)), metaLongerPng);
    }
  }
});

test('full backup-with-sessions preserves missing shared trailing-Unicode-whitespace references instead of substituting shorter sibling', async t => {
  const { store, project, canvas } = await fixture(t);
  const { project: source } = await store.createProject({ name: 'Source' });
  const shorterPng = makeValidPng(0, 0, 255);
  const longerPng = makeValidPng(255, 0, 0);
  const shorterPath = 'assets/hero.png';
  const longerPath = 'assets/hero.png\u3000';
  await writeFile(path.join(source.rootDir, shorterPath), shorterPng);
  await writeFile(path.join(source.rootDir, longerPath), longerPng);
  const sharedRef = {
    id: 'shared-longer', name: 'hero.png\u3000', kind: 'image' as const,
    relativePath: longerPath, sourceProjectId: source.id, createdAt: source.createdAt,
  };
  await store.updateCanvas(project.id, canvas.id, { nodes: [{
    id: 'image', type: 'image', position: { x: 0, y: 0 },
    data: {
      label: 'Image', nodeType: 'image', status: 'completed',
      inputAssets: [sharedRef], outputAssets: [sharedRef],
      takeHistory: [{ id: 'take-1', prompt: '', createdAt: source.createdAt, outputAssets: [sharedRef] }],
    },
  }] });
  await writeSessionLayouts(project.rootDir, project.id, project.createdAt, [sharedRef], [sharedRef]);

  // When both shared files exist, full export inlines the exact longer image.
  const importedPresent = await importProjectZip(store, (await exportProjectZip(store, project.id, 'backup-with-sessions')).buffer);
  const inlined = importedPresent.canvas.nodes[0].data.outputAssets![0];
  assert.equal(inlined.sourceProjectId, undefined);
  assert.deepEqual(await readFile(path.join(importedPresent.project.rootDir, inlined.relativePath)), longerPng);

  // Removing the longer shared file while leaving the shorter one must not substitute the shorter image.
  await rm(path.join(source.rootDir, longerPath));
  const missingExport = await exportProjectZip(store, project.id, 'backup-with-sessions');
  assert.equal((await JSZip.loadAsync(missingExport.buffer)).file(/\/assets\/shared\//).length, 0);
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, missingExport.buffer);
  const nodeData = imported.canvas.nodes[0].data;
  const canvasRefs = [nodeData.inputAssets![0], nodeData.outputAssets![0], nodeData.takeHistory![0].outputAssets![0]];
  for (const ref of canvasRefs) {
    assert.equal(ref.sourceProjectId, source.id);
    assert.equal(ref.relativePath, longerPath);
  }
  await writeFile(path.join(source.rootDir, longerPath), longerPng);
  for (const ref of canvasRefs) {
    assert.deepEqual(await readFile(await store.resolveAssetAbsolutePath(ref.sourceProjectId!, ref.relativePath)), longerPng);
  }
  for (const rel of ['sessions/portable.json', 'sessions/runtime.json']) {
    const session = JSON.parse(await readFile(path.join(imported.project.rootDir, rel), 'utf8'));
    for (const msg of [session.messages[0], session.queuedMessages[0]]) {
      assert.equal(msg.attachments[0].sourceProjectId, source.id);
      assert.equal(msg.attachments[0].relativePath, longerPath);
      assert.deepEqual(await readFile(await store.resolveAssetAbsolutePath(msg.attachments[0].sourceProjectId, msg.attachments[0].relativePath)), longerPng);
    }
  }
  assert.deepEqual(await readFile(path.join(source.rootDir, shorterPath)), shorterPng);
});

test('lightweight backup with sessions keeps missing assets/desktop.ini recoverable across regular and queued messages', async t => {
  const { store, project } = await fixture(t);
  const presentPng = makeValidPng(45, 190, 90);
  const recoveredPng = makeValidPng(210, 30, 120);
  await mkdir(path.join(project.rootDir, 'assets/sub'), { recursive: true });
  await writeFile(path.join(project.rootDir, 'assets/sub/desktop.ini'), presentPng);
  const base = { kind: 'image' as const, createdAt: project.createdAt, projectId: project.id, projectName: project.name, source: 'local' as const };
  const missingRef = { ...base, id: 'missing', name: 'desktop.ini', relativePath: 'assets/desktop.ini' };
  const presentRef = { ...base, id: 'present', name: 'desktop.ini', relativePath: 'assets/sub/desktop.ini' };
  await store.updateAssetIndex(project, index => { index[missingRef.relativePath] = missingRef; index[presentRef.relativePath] = presentRef; });
  await writeSessionLayouts(project.rootDir, project.id, project.createdAt, [missingRef, presentRef], [missingRef, presentRef]);

  const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight', includeSessions: true });
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  await writeFile(path.join(imported.project.rootDir, 'assets/desktop.ini'), recoveredPng);
  const index = await store.readAssetIndex(imported.project.rootDir);
  const renamedPresent = Object.entries(index).find(([, item]) => item.id === 'present')?.[0];
  assert.ok(renamedPresent && renamedPresent !== 'assets/sub/desktop.ini');
  for (const rel of ['sessions/portable.json', 'sessions/runtime.json']) {
    const session = parseStoredSession(await readFile(path.join(imported.project.rootDir, rel), 'utf8'));
    for (const msg of [session.messages[0], session.queuedMessages![0]]) {
      assert.equal(msg.attachments?.[0].relativePath, 'assets/desktop.ini');
      assert.equal(msg.attachments?.[1].relativePath, renamedPresent);
      assert.deepEqual(await readFile(path.join(imported.project.rootDir, msg.attachments![0].relativePath)), recoveredPng);
      assert.deepEqual(await readFile(path.join(imported.project.rootDir, msg.attachments![1].relativePath)), presentPng);
    }
  }
});

test('full backup-with-sessions filters malformed null queued attachments while preserving valid attachments in both session layouts', async t => {
  const { store, project } = await fixture(t);
  const metaPng = makeValidPng(70, 140, 210);
  const regularPng = makeValidPng(210, 140, 70);
  await writeFile(path.join(project.rootDir, 'assets/desktop.ini'), metaPng);
  await writeFile(path.join(project.rootDir, 'assets/ok.png'), regularPng);
  const base = { kind: 'image' as const, createdAt: project.createdAt, projectId: project.id, projectName: project.name, source: 'local' as const };
  const metaRef = { ...base, id: 'meta', name: 'desktop.ini', relativePath: 'assets/desktop.ini' };
  const regularRef = { ...base, id: 'ok', name: 'ok.png', relativePath: 'assets/ok.png' };
  await store.updateAssetIndex(project, index => { index[metaRef.relativePath] = metaRef; index[regularRef.relativePath] = regularRef; });
  await writeSessionLayouts(project.rootDir, project.id, project.createdAt, [null, regularRef], [null, 'bad', [], metaRef, regularRef]);

  const { buffer } = await exportProjectZip(store, project.id, 'backup-with-sessions');
  await rm(project.rootDir, { recursive: true });
  const imported = await importProjectZip(store, buffer);
  const index = await store.readAssetIndex(imported.project.rootDir);
  const renamedMeta = Object.entries(index).find(([, item]) => item.id === 'meta')?.[0];
  assert.ok(renamedMeta && renamedMeta !== 'assets/desktop.ini');
  for (const rel of ['sessions/portable.json', 'sessions/runtime.json']) {
    const session = parseStoredSession(await readFile(path.join(imported.project.rootDir, rel), 'utf8'));
    assert.deepEqual(session.messages[0].attachments?.map(a => a.id), ['ok']);
    assert.deepEqual(session.queuedMessages?.[0].attachments?.map(a => a.id), ['meta', 'ok']);
    assert.equal(attachmentOnly(session.queuedMessages![0]), false);
    assert.equal(attachmentOnly({ content: '', attachments: session.queuedMessages![0].attachments }), true);
    assert.deepEqual(session.queuedMessages![0].attachments!.map(a => a.name), ['desktop.ini', 'ok.png']);
    assert.equal(session.queuedMessages![0].attachments![0].relativePath, renamedMeta);
    assert.equal(session.queuedMessages![0].attachments![1].relativePath, 'assets/ok.png');
    assert.deepEqual(await readFile(path.join(imported.project.rootDir, renamedMeta)), metaPng);
    assert.deepEqual(await readFile(path.join(imported.project.rootDir, 'assets/ok.png')), regularPng);
  }
});

for (const filename of ['12:34.png', 'old..']) {
  test('full export preserves #451 archive filename restrictions for ' + filename, { skip: process.platform === 'win32' }, async t => {
    const { store, project, canvas } = await fixture(t);
    const relativePath = 'assets/' + filename;
    await writeFile(path.join(project.rootDir, relativePath), makeValidPng(1, 2, 3));
    const ref = { id: 'bad', name: filename, kind: 'image' as const, relativePath, createdAt: project.createdAt };
    await store.updateCanvas(project.id, canvas.id, { nodes: [{
      id: 'image', type: 'image', position: { x: 0, y: 0 },
      data: { label: 'Image', nodeType: 'image', status: 'completed', outputAssets: [ref] },
    }] });
    const { buffer } = await exportProjectZip(store, project.id);
    await assert.rejects(importProjectZip(store, buffer), /Unsafe path in archive/);
  });
}
