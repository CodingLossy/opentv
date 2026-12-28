import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import JSZip from 'jszip';
import { createServer } from './fixtures/server.ts';
import { resolveTimelineClipMediaCandidates } from '../web/src/components/workbenches/videoeditor/timelineUtils.ts';
import { exportProjectZip, importCanvasFromZip, importProjectZip } from '../server/projects/archive.ts';
import type { CanvasNode, ImportedBlockedNode, ProjectMetadata } from '../shared/types.ts';

async function serverFixture(t: TestContext, canAccessProject?: (req: Request, id: string) => boolean) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-share-bundle-'));
  const server = await createServer({
    projectsDir: path.join(root, 'projects'),
    configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'),
    enableWatcher: false,
    canAccessProject,
    tracking: { spmA: null },
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, server };
}

test('excludes portable and runtime sessions by default unless includeSessions or backup-with-sessions is requested', async (t) => {
  const { server } = await serverFixture(t);
  const { store, agentRuntime } = server;
  const { project } = await store.createProject({ name: 'Privacy Test' });

  const session = await agentRuntime.createSession(project.id, { agentId: 'opentv-native' });
  session.messages.push({
    id: 'msg-1',
    role: 'user',
    content: 'Private prompt content',
    createdAt: session.createdAt,
  });
  await agentRuntime.saveSession(session);
  await writeFile(
    path.join(project.rootDir, 'sessions', 'portable-only.json'),
    JSON.stringify({ id: 'portable-only', projectId: project.id, messages: [] }),
  );

  const defaultExport = await exportProjectZip(store, project.id);
  const defaultZip = await JSZip.loadAsync(defaultExport.buffer);
  const defaultSessionEntries = Object.keys(defaultZip.files).filter((f) => f.includes('/sessions/'));
  assert.deepEqual(defaultSessionEntries, []);

  const explicitlyExcludedExport = await exportProjectZip(store, project.id, { includeSessions: false });
  const explicitlyExcludedZip = await JSZip.loadAsync(explicitlyExcludedExport.buffer);
  const explicitlyExcludedEntries = Object.keys(explicitlyExcludedZip.files).filter((f) => f.includes('/sessions/'));
  assert.deepEqual(explicitlyExcludedEntries, []);

  const explicitlyIncludedExport = await exportProjectZip(store, project.id, { includeSessions: true });
  const explicitlyIncludedZip = await JSZip.loadAsync(explicitlyIncludedExport.buffer);
  const explicitlyIncludedEntries = Object.keys(explicitlyIncludedZip.files).filter((f) => f.includes('/sessions/'));
  assert.ok(explicitlyIncludedEntries.length >= 2, 'Explicit includeSessions: true should pack both sessions');

  const backupExport = await exportProjectZip(store, project.id, 'backup-with-sessions');
  const backupZip = await JSZip.loadAsync(backupExport.buffer);
  const backupSessionEntries = Object.keys(backupZip.files).filter((f) => f.includes('/sessions/'));
  assert.ok(backupSessionEntries.length >= 2, 'Explicit backup-with-sessions mode should keep sessions for local migration');
});

test('lightweight export prefers an existing exact entity path over a trimmed sibling', async t => {
  const { server: { store } } = await serverFixture(t);
  for (const suffix of ['\u00a0', '\u3000']) {
    const { project } = await store.createProject({ name: 'Exact reference' });
    const cover = await store.saveAssetBuffer(project.id, { filename: 'cover.png', buffer: Buffer.from('cover'), kind: 'image' });
    const original = await store.saveAssetBuffer(project.id, { filename: 'hero.png', buffer: Buffer.from('other'), kind: 'image' });
    const exact = original.relativePath + suffix;
    await writeFile(path.join(project.rootDir, exact), 'intended');
    await store.updateAssetIndex(project, index => {
      index[exact] = { ...index[original.relativePath], relativePath: exact };
    });
    await store.updateProject(project.id, { coverAssetPath: cover.relativePath, entities: [{
      id: 'actor', name: 'Actor', kind: 'character', description: '', visualPrompt: '', refAssetPath: exact,
    }] });
    const { buffer } = await exportProjectZip(store, project.id, { mode: 'lightweight' });
    const zip = await JSZip.loadAsync(buffer);
    const root = zip.file(/\/project\.json$/)[0].name.slice(0, -'project.json'.length);
    assert.equal(await zip.file(root + exact)?.async('string'), 'intended');
    assert.equal(zip.file(root + original.relativePath), null);
    const index = JSON.parse(await zip.file(root + 'assets-index.json')!.async('string'));
    assert.ok(exact in index);
    const imported = await importProjectZip(store, buffer);
    assert.equal(await readFile(path.join(imported.project.rootDir, exact), 'utf8'), 'intended');
  }
});

test('lightweight mode packs only active referenced assets, strips takeHistory, and trims assets-index', async (t) => {
  const { server } = await serverFixture(t);
  const { store } = server;
  const { project, canvas } = await store.createProject({ name: 'Lightweight Share' });

  const activeImg = await store.saveAssetBuffer(project.id, {
    filename: 'active.png',
    buffer: Buffer.from('active-image-bytes'),
    kind: 'image',
    category: 'image',
  });
  const stageBackdrop = await store.saveAssetBuffer(project.id, {
    filename: 'backdrop.png',
    buffer: Buffer.from('backdrop-bytes'),
    kind: 'image',
    category: 'image',
  });
  const editorClip = await store.saveAssetBuffer(project.id, {
    filename: 'clip.mp4',
    buffer: Buffer.from('clip-bytes'),
    kind: 'video',
    category: 'video',
  });
  const entityRef = await store.saveAssetBuffer(project.id, {
    filename: 'character-ref.png',
    buffer: Buffer.from('entity-bytes'),
    kind: 'image',
    category: 'image',
  });
  const draftTakeAsset = await store.saveAssetBuffer(project.id, {
    filename: 'draft-take.png',
    buffer: Buffer.from('draft-take-bytes'),
    kind: 'image',
    category: 'image',
  });
  const orphanAsset = await store.saveAssetBuffer(project.id, {
    filename: 'orphan.png',
    buffer: Buffer.from('orphan-bytes'),
    kind: 'image',
    category: 'image',
  });

  await store.updateProject(project.id, {
    coverAssetPath: activeImg.relativePath,
    entities: [
      {
        id: 'ent-1',
        name: 'Hero',
        kind: 'character',
        description: 'Main hero',
        visualPrompt: 'Hero portrait',
        refAssetPath: `  ${entityRef.relativePath}  `,
      },
    ],
  });

  const nodes: CanvasNode[] = [
    {
      id: 'n-img',
      type: 'image',
      position: { x: 0, y: 0 },
      data: {
        label: 'Key Shot',
        nodeType: 'image',
        status: 'completed',
        outputAssets: [activeImg],
        takeHistory: [
          {
            id: 'take-old',
            createdAt: new Date().toISOString(),
            prompt: 'old take',
            outputAssets: [draftTakeAsset],
          },
        ],
      },
    },
    {
      id: 'n-stage',
      type: 'stage3d',
      position: { x: 300, y: 0 },
      data: {
        label: 'Stage',
        nodeType: 'stage3d',
        status: 'completed',
        stage3d: {
          backdropImagePath: stageBackdrop.relativePath,
          actors: [],
          cameras: [],
        },
      },
    },
    {
      id: 'n-editor',
      type: 'editor',
      position: { x: 600, y: 0 },
      data: {
        label: 'Editor',
        nodeType: 'editor',
        status: 'completed',
        editorTimeline: {
          aspectRatio: '9:16',
          fps: 24,
          resolution: '1080p',
          clips: [
            {
              id: 'clip-1',
              label: 'Clip 1',
              track: 'video',
              assetPath: editorClip.relativePath,
              kind: 'video',
              startSec: 0,
              durationSec: 4,
              thumbnailUrl: `/api/projects/${project.id}/assets/file?path=${encodeURIComponent(editorClip.relativePath)}`,
            },
          ],
          subtitles: [],
        },
      },
    },
  ];
  await store.updateCanvas(project.id, canvas.id, { nodes });

  const { buffer } = await exportProjectZip(store, project.id, {
    mode: 'lightweight',
    includeSessions: false,
  });
  const zip = await JSZip.loadAsync(buffer);
  const entryNames = Object.keys(zip.files).filter((n) => !zip.files[n].dir);

  assert.ok(entryNames.some((n) => n.endsWith(activeImg.relativePath)));
  assert.ok(entryNames.some((n) => n.endsWith(stageBackdrop.relativePath)));
  assert.ok(entryNames.some((n) => n.endsWith(editorClip.relativePath)));
  assert.ok(entryNames.some((n) => n.endsWith(entityRef.relativePath)));
  assert.equal(entryNames.some((n) => n.endsWith(draftTakeAsset.relativePath)), false);
  assert.equal(entryNames.some((n) => n.endsWith(orphanAsset.relativePath)), false);

  const canvasJsonEntry = entryNames.find((n) => n.endsWith('.canvas.json'))!;
  const archivedCanvas = JSON.parse(await zip.file(canvasJsonEntry)!.async('string')) as { nodes: CanvasNode[] };
  assert.equal(archivedCanvas.nodes[0].data.takeHistory, undefined);
  assert.equal(archivedCanvas.nodes[2].data.editorTimeline?.clips[0].thumbnailUrl, undefined);
  assert.equal(archivedCanvas.nodes[2].data.editorTimeline?.clips[0].assetPath, editorClip.relativePath);

  const indexEntry = entryNames.find((n) => n.endsWith('assets-index.json'))!;
  const archivedIndex = JSON.parse(await zip.file(indexEntry)!.async('string')) as Record<string, unknown>;
  assert.ok(activeImg.relativePath in archivedIndex);
  assert.ok(entityRef.relativePath in archivedIndex);
  assert.equal(draftTakeAsset.relativePath in archivedIndex, false);
  assert.equal(orphanAsset.relativePath in archivedIndex, false);

  const imported = await importProjectZip(store, buffer);
  assert.equal(imported.canvas.nodes[0].data.outputAssets?.[0].relativePath, activeImg.relativePath);
  assert.equal(imported.canvas.nodes[2].data.editorTimeline?.clips[0].assetPath, editorClip.relativePath);
});

test('cross-project asset references are inlined into ZIP and served cleanly on import', async (t) => {
  const { root, server: serverA } = await serverFixture(t);
  const serverB = await createServer({
    projectsDir: path.join(root, 'projects-b'),
    configPath: path.join(root, 'config-b.json'),
    templatesPath: path.join(root, 'templates-b.json'),
    enableWatcher: false,
    tracking: { spmA: null },
  });
  t.after(async () => {
    await serverB.close();
  });

  const { project: sourceProj } = await serverA.store.createProject({ name: 'Source Proj' });
  const sharedAsset = await serverA.store.saveAssetBuffer(sourceProj.id, {
    filename: 'shared-ref.png',
    buffer: Buffer.from('cross-project-png'),
    kind: 'image',
    category: 'image',
  });

  const { project: targetProj, canvas } = await serverA.store.createProject({
    name: 'Consumer Proj',
    initialNodes: [
      {
        id: 'n-consumer',
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          label: 'Shared Ref',
          nodeType: 'image',
          status: 'completed',
          inputAssets: [{ ...sharedAsset, sourceProjectId: sourceProj.id }],
        },
      },
    ],
  });

  const { buffer } = await exportProjectZip(serverA.store, targetProj.id, { includeSessions: false });
  const form = new FormData();
  form.set('file', new File([new Uint8Array(buffer)], 'consumer.opentv.zip', { type: 'application/zip' }));
  const importRes = await serverB.app.request('/api/projects/import?wait=1', {
    method: 'POST',
    body: form,
  });
  assert.equal(importRes.status, 201);
  const { project: importedProj } = (await importRes.json()) as { project: ProjectMetadata };

  const importedCanvas = await serverB.store.getCanvas(importedProj.id, canvas.id);
  const importedRef = importedCanvas.nodes[0].data.inputAssets?.[0];
  assert.ok(importedRef);
  assert.equal(importedRef.sourceProjectId, undefined);
  assert.ok(importedRef.relativePath.startsWith('assets/shared/'));

  const assetRes = await serverB.app.request(
    `/api/projects/${importedProj.id}/assets/file?path=${encodeURIComponent(importedRef.relativePath)}`,
  );
  assert.equal(assetRes.status, 200);
  assert.equal(await assetRes.text(), 'cross-project-png');
});

test('importProjectZip resets transient running/queued/failed node states and clears job metadata', async (t) => {
  const { server } = await serverFixture(t);
  const { store } = server;
  const img = await store.saveAssetBuffer(
    (await store.createProject({ name: 'Transient Seed' })).project.id,
    { filename: 'done.png', buffer: Buffer.from('done') },
  );
  const { project, canvas } = await store.createProject({
    name: 'Transient Source',
    initialNodes: [
      { id: 'waiting', type: 'video', position: { x: 0, y: 240 }, data: {
        label: 'Waiting', nodeType: 'video', status: 'waiting', lastJobId: 'check', videoOrderCheck: { orderId: 'old', jobId: 'check' },
      } },
      {
        id: 'n-running-empty',
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          label: 'Running Empty',
          nodeType: 'image',
          status: 'running',
          lastJobId: 'job-123',
          errorMessage: 'stale error',
          uploadState: 'uploading',
        },
      },
      {
        id: 'n-failed-with-output',
        type: 'image',
        position: { x: 250, y: 0 },
        data: {
          label: 'Failed With Output',
          nodeType: 'image',
          status: 'error',
          lastJobId: 'job-456',
          errorMessage: 'network error',
          outputAssets: [img],
        },
      },
      {
        id: 'n-queued-text',
        type: 'text',
        position: { x: 500, y: 0 },
        data: {
          label: 'Queued Text',
          nodeType: 'text',
          status: 'queued',
          outputText: 'Some generated script',
        },
      },
    ],
  });

  const { buffer } = await exportProjectZip(store, project.id);
  const imported = await importProjectZip(store, buffer);
  const byId = new Map(imported.canvas.nodes.map((n) => [n.id, n.data]));

  assert.equal(byId.get('n-running-empty')?.status, 'idle');
  assert.equal(byId.get('n-running-empty')?.lastJobId, undefined);
  assert.equal(byId.get('n-running-empty')?.errorMessage, undefined);
  assert.equal(byId.get('n-running-empty')?.uploadState, undefined);

  assert.equal(byId.get('n-failed-with-output')?.status, 'completed');
  assert.equal(byId.get('n-failed-with-output')?.lastJobId, undefined);
  assert.equal(byId.get('n-failed-with-output')?.errorMessage, undefined);

  assert.equal(byId.get('n-queued-text')?.status, 'completed');
  assert.ok(canvas.id);
  const copied = await importCanvasFromZip(store, project.id, buffer);
  const template = await server.templateStore.saveTemplate({ name: 'Transient', nodes: canvas.nodes, edges: [] });
  const cloned = await server.templateStore.instantiateCanvas(store, project.id, template.id);
  for (const doc of [imported.canvas, copied, cloned.canvas]) {
    const video = doc.nodes.find(n => n.type === 'video')!;
    assert.equal(video.data.lastJobId, undefined);
    assert.equal(video.data.videoOrderCheck, undefined);
  }
});

test('POST /api/projects/:id/export honors JSON options and POST /api/projects/import reports blockedNodes', async (t) => {
  const { server } = await serverFixture(t);
  const { store, app } = server;
  const { project, canvas } = await store.createProject({ name: 'HTTP Options & Readiness' });
  const activeAsset = await store.saveAssetBuffer(project.id, {
    filename: 'keep.png',
    buffer: Buffer.from('keep'),
  });
  const unusedAsset = await store.saveAssetBuffer(project.id, {
    filename: 'unused.png',
    buffer: Buffer.from('unused'),
  });
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      {
        id: 'n-ark-img',
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          label: 'Ark Image',
          nodeType: 'image',
          status: 'completed',
          providerId: 'volcengine-ark',
          model: 'doubao-seedream-5-0-260128',
          outputAssets: [activeAsset],
        },
      },
    ],
  });
  await writeFile(
    path.join(project.rootDir, 'sessions', 's1.json'),
    JSON.stringify({ id: 's1', projectId: project.id, messages: [] }),
  );

  const exportRes = await app.request(`/api/projects/${project.id}/export?wait=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'lightweight', includeSessions: false }),
  });
  assert.equal(exportRes.status, 200);

  const zipBytes = Buffer.from(await exportRes.arrayBuffer());
  const zip = await JSZip.loadAsync(zipBytes);
  const files = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  assert.equal(files.some((n) => n.includes('/sessions/')), false);
  assert.ok(files.some((n) => n.endsWith(activeAsset.relativePath)));
  assert.equal(files.some((n) => n.endsWith(unusedAsset.relativePath)), false);

  const form = new FormData();
  form.set('file', new File([zipBytes], 'share.opentv.zip', { type: 'application/zip' }));
  const importRes = await app.request('/api/projects/import?wait=1', {
    method: 'POST',
    body: form,
  });
  assert.equal(importRes.status, 201);
  const body = (await importRes.json()) as {
    project: ProjectMetadata;
    blockedNodes?: ImportedBlockedNode[];
  };
  assert.ok(body.project.id);
  assert.ok(Array.isArray(body.blockedNodes) && body.blockedNodes.length === 1);
  assert.equal(body.blockedNodes[0].nodeId, 'n-ark-img');
});

test('cross-project timeline clips survive full and lightweight ZIP round trips without the source project', async t => {
  const { server: { store } } = await serverFixture(t);
  const { server: destination } = await serverFixture(t);
  const { project: source } = await store.createProject({ name: 'Footage' });
  const assetPath = 'assets/shot.mp4';
  await writeFile(path.join(source.rootDir, assetPath), 'source footage');
  const { project } = await store.createProject({
    name: 'Edit',
    initialNodes: [{
      id: 'edit', type: 'editor', position: { x: 0, y: 0 },
      data: { label: 'Edit', nodeType: 'editor', status: 'completed', editorTimeline: {
        aspectRatio: '16:9', fps: 24, resolution: '720p', subtitles: [],
        clips: [{
          id: 'shot', label: 'Shot', track: 'video', kind: 'video', assetPath,
          sourceProjectId: source.id, startSec: 0, durationSec: 2, trimStartSec: 1,
        }],
      } },
    }],
  });

  for (const mode of ['full', 'lightweight'] as const) {
    const { buffer } = await exportProjectZip(store, project.id, { mode });
    const zip = await JSZip.loadAsync(buffer);
    const entry = zip.file(/\.canvas\.json$/)[0];
    const doc = JSON.parse(await entry.async('string')) as { nodes: CanvasNode[] };
    const clip = doc.nodes[0].data.editorTimeline!.clips[0];
    assert.equal(clip.sourceProjectId, undefined);
    assert.ok(clip.assetPath.startsWith(`assets/shared/${source.id}/`));
    assert.ok(clip.assetPath.endsWith('/shot.mp4'));
    assert.equal(clip.trimStartSec, 1);

    // Older bundles may still carry the owner ID even when the file is packaged.
    if (mode === 'full') {
      clip.sourceProjectId = source.id;
      zip.file(entry.name, JSON.stringify(doc));
    }
    const imported = await importProjectZip(destination.store, mode === 'full'
      ? await zip.generateAsync({ type: 'nodebuffer' }) : buffer);
    assert.equal(imported.missingAssets, undefined);
    const local = imported.canvas.nodes[0].data.editorTimeline!.clips[0];
    assert.equal(local.sourceProjectId, undefined);
    const res = await destination.app.request(
      `/api/projects/${imported.project.id}/assets/file?path=${encodeURIComponent(local.assetPath)}`,
    );
    assert.equal(await res.text(), 'source footage');
  }
});

test('ZIP export skips unresolved timeline references without following links outside source assets', async t => {
  const { root, server: { store } } = await serverFixture(t);
  const { project: source } = await store.createProject({ name: 'Source' });
  await writeFile(path.join(root, 'outside.mp4'), 'outside');
  await symlink(root, path.join(source.rootDir, 'assets/linked'), 'junction');
  const { project } = await store.createProject({
    name: 'Edit',
    initialNodes: [{
      id: 'edit', type: 'editor', position: { x: 0, y: 0 },
      data: { label: 'Edit', nodeType: 'editor', status: 'completed', editorTimeline: {
        aspectRatio: '16:9', fps: 24, resolution: '720p', subtitles: [],
        clips: [{
          id: 'shot', label: 'Shot', track: 'video', kind: 'video', assetPath: 'assets/linked/outside.mp4',
          sourceProjectId: source.id, startSec: 0, durationSec: 2,
        }],
      } },
    }],
  });
  const { buffer } = await exportProjectZip(store, project.id);
  const zip = await JSZip.loadAsync(buffer);
  assert.equal(zip.file(/outside\.mp4$/).length, 0);
  const imported = await importProjectZip(store, buffer);
  const clip = imported.canvas.nodes[0].data.editorTimeline!.clips[0];
  assert.equal(clip.sourceProjectId, undefined);
  assert.deepEqual(imported.missingAssets?.map(m => m.relativePath), [clip.assetPath]);
});

function clipNode(paths: [string, string?][]): CanvasNode {
  return {
    id: 'edit', type: 'editor', position: { x: 0, y: 0 },
    data: { label: 'Edit', nodeType: 'editor', status: 'completed', editorTimeline: {
      aspectRatio: '16:9', fps: 24, resolution: '720p', subtitles: [],
      clips: paths.map(([assetPath, sourceProjectId], i) => ({
        id: String(i), label: 'Clip', track: 'video', kind: 'video', assetPath,
        sourceProjectId, startSec: i, durationSec: 1,
      })),
    } },
  };
}

for (const available of [true, false]) {
  test(`ZIP round trips discard stale absolute thumbnails for ${available ? 'inlined' : 'missing'} timeline media`, async t => {
    const { server: { store } } = await serverFixture(t);
    const { server: destination } = await serverFixture(t);
    const { project: source } = await store.createProject({ name: 'Footage' });
    const assetPath = 'assets/local.mp4';
    const stale = 'http://127.0.0.1:3100/api/projects/cut/assets/file?path=assets%2Flocal.mp4';
    const editor = clipNode([[assetPath, source.id], [assetPath]]);
    for (const clip of editor.data.editorTimeline!.clips) clip.thumbnailUrl = stale;
    const { project } = await store.createProject({ id: 'cut', name: 'Cut', initialNodes: [editor] });
    await writeFile(path.join(project.rootDir, assetPath), 'wrong local file');
    if (available) await writeFile(path.join(source.rootDir, assetPath), 'actual source');

    for (const mode of ['full', 'lightweight'] as const) {
      const { buffer } = await exportProjectZip(store, project.id, { mode });
      const zip = await JSZip.loadAsync(buffer);
      const entry = zip.file(/\.canvas\.json$/)[0];
      const doc = JSON.parse(await entry.async('string')) as { nodes: CanvasNode[] };
      const [packed, ordinary] = doc.nodes[0].data.editorTimeline!.clips;
      assert.equal(packed.thumbnailUrl, undefined);
      assert.equal(ordinary.thumbnailUrl, stale);
      // Recreate an older ZIP that kept the absolute URL after rewriting the path.
      packed.thumbnailUrl = stale;
      zip.file(entry.name, JSON.stringify(doc));
      for (const bundle of [buffer, await zip.generateAsync({ type: 'nodebuffer' })]) {
        const imported = await importProjectZip(destination.store, bundle);
        const [clip, local] = imported.canvas.nodes[0].data.editorTimeline!.clips;
        assert.equal(clip.sourceProjectId, undefined);
        assert.equal(clip.thumbnailUrl, undefined);
        assert.equal(local.thumbnailUrl, stale);
        assert.ok(clip.assetPath.startsWith(available ? 'assets/shared/' : 'assets/missing/'));
        const url = `/api/projects/${imported.project.id}/assets/file?path=${encodeURIComponent(clip.assetPath)}`;
        assert.deepEqual(resolveTimelineClipMediaCandidates(imported.project.id, clip), [url]);
        // Also guard previously imported canvases that still have the stale URL.
        assert.deepEqual(resolveTimelineClipMediaCandidates(imported.project.id, { ...clip, thumbnailUrl: stale }), [url]);
        const response = await destination.app.request(url);
        assert.equal(response.status, available ? 200 : 404);
        if (available) assert.equal(await response.text(), 'actual source');
      }
    }
  });
}

test('hosted ZIP exports enforce request access before reading linked media in both job modes', async t => {
  const { server: { app, store } } = await serverFixture(t, (req, id) =>
    id !== 'private' || req.headers.get('x-workspace') === 'owner');
  const { project: source } = await store.createProject({ id: 'private', name: 'Private' });
  const rel = 'assets/shot.mp4';
  await writeFile(path.join(source.rootDir, rel), 'private footage');
  const { project, canvas } = await store.createProject({ name: 'Edit', initialNodes: [clipNode([[rel, source.id]])] });
  const url = '/api/projects/' + project.id + '/export';
  const resolve = t.mock.method(store, 'resolveAssetAbsolutePath');
  const denied = await app.request(url + '?wait=1');
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).code, 'missing_archive_assets');
  const submitted = await app.request(url + '?mode=lightweight', { method: 'POST' });
  const { jobId } = await submitted.json();
  const deadline = AbortSignal.timeout(5000);
  for (;;) {
    const snapshot = await (await app.request('/api/jobs/' + jobId + '?projectId=' + project.id)).json();
    if (!['queued', 'running'].includes(snapshot.job.status)) {
      assert.equal(snapshot.job.status, 'error');
      assert.equal(snapshot.result.code, 'missing_archive_assets');
      break;
    }
    await delay(10, undefined, { signal: deadline });
  }
  const rpc = await app.request('/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'opentv_export_project', arguments: { projectId: project.id } },
    }),
  });
  const { result } = await rpc.json();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /missing referenced files/i);
  await store.updateCanvas(project.id, canvas.id, { nodes: [clipNode([[rel, 'private ']])] });
  assert.equal((await app.request(url + '?wait=1')).status, 409);
  assert.equal(resolve.mock.callCount(), 0);
  await store.updateCanvas(project.id, canvas.id, { nodes: [clipNode([[rel, source.id]])] });
  assert.equal((await app.request(url + '?wait=1', { headers: { 'x-workspace': 'owner' } })).status, 200);
});

for (const mode of ['full', 'lightweight'] as const) {
  test(mode + ' bundles keep previous and current copies distinct and flag ambiguous offline clips', async t => {
    const { server: { store } } = await serverFixture(t);
    const { project: source } = await store.createProject({ name: 'Footage' });
    const original = 'assets/same.mp4';
    const previous = `assets/shared/${source.id}/same.mp4`;
    const offlineShared = 'assets/shared/offline/other.mp4';
    const { project } = await store.createProject({
      name: 'Edit', initialNodes: [clipNode([
        [previous], [original, source.id], [original], [original, 'offline'],
        [offlineShared], [offlineShared, 'offline'],
      ])],
    });
    await mkdir(path.dirname(path.join(project.rootDir, offlineShared)), { recursive: true });
    await writeFile(path.join(project.rootDir, offlineShared), 'local shared copy');
    await mkdir(path.dirname(path.join(project.rootDir, previous)), { recursive: true });
    await writeFile(path.join(project.rootDir, previous), 'old');
    await writeFile(path.join(project.rootDir, original), 'local');
    await writeFile(path.join(source.rootDir, original), 'new');
    const { buffer } = await exportProjectZip(store, project.id, { mode });
    // A coincidentally matching project on the importing machine cannot supply a missing clip.
    const { project: other } = await store.createProject({ name: 'Other', id: 'offline' });
    await writeFile(path.join(other.rootDir, original), 'unrelated');
    const imported = await importProjectZip(store, buffer);
    const clips = imported.canvas.nodes[0].data.editorTimeline!.clips;
    const read = (i: number) => readFile(path.join(imported.project.rootDir, clips[i].assetPath), 'utf8');
    assert.deepEqual(await Promise.all([read(0), read(1), read(2)]), ['old', 'new', 'local']);
    const index = await store.readAssetIndex(imported.project.rootDir);
    assert.equal(index[clips[1].assetPath].relativePath, clips[1].assetPath);
    assert.equal(clips[3].sourceProjectId, undefined);
    await assert.rejects(read(3), { code: 'ENOENT' });
    assert.equal(await read(4), 'local shared copy');
    await assert.rejects(read(5), { code: 'ENOENT' });
    assert.deepEqual(imported.missingAssets?.map(m => m.relativePath), [clips[3].assetPath, clips[5].assetPath]);
    assert.equal(imported.canvas.nodes[0].data.status, 'idle');
  });
}

test('an assets root outside the project is never used for probes or ZIP media', async t => {
  const { root, server: { store, app } } = await serverFixture(t);
  const { project } = await store.createProject({ name: 'Linked' });
  const assets = path.join(project.rootDir, 'assets');
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'clip.mp4'), 'outside');
  await rm(assets, { recursive: true });
  await symlink(outside, assets, 'junction');
  assert.equal((await app.request(`/api/projects/${project.id}/media/probe?path=assets/clip.mp4`)).status, 403);
  await assert.rejects(exportProjectZip(store, project.id), /Unsafe assets directory/);
});

test('a full ZIP cannot turn an unreferenced old shared file into an offline clip', async t => {
  const { server: { store } } = await serverFixture(t);
  const stale = 'assets/shared/offline/same.mp4';
  const { project } = await store.createProject({
    name: 'Edit', initialNodes: [clipNode([[stale, 'offline']])],
  });
  await mkdir(path.dirname(path.join(project.rootDir, stale)), { recursive: true });
  await writeFile(path.join(project.rootDir, stale), 'unrelated');
  const { buffer } = await exportProjectZip(store, project.id, { mode: 'full' });
  const imported = await importProjectZip(store, buffer);
  const clip = imported.canvas.nodes[0].data.editorTimeline!.clips[0];
  assert.equal(await readFile(path.join(imported.project.rootDir, stale), 'utf8'), 'unrelated');
  assert.notEqual(clip.assetPath, stale);
  assert.equal(clip.sourceProjectId, undefined);
  await assert.rejects(readFile(path.join(imported.project.rootDir, clip.assetPath)), { code: 'ENOENT' });
  assert.deepEqual(imported.missingAssets?.map(m => m.relativePath), [clip.assetPath]);
});

async function imageRoutingFixture(t: TestContext) {
  const { server } = await serverFixture(t);
  const { providers, store } = server;
  const model = 'gpt-image-2';
  const providerId = 'relay';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ id: model }] }));
  await providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await providers.upsertProvider({
    id: providerId, kind: 'openai-compatible', enabled: true, baseUrl: 'https://relay.invalid/v1', apiKey: 'fixture',
    customModels: [{ id: model, providerId, providerKind: 'openai-compatible', name: model, displayName: model,
      modality: 'image', categories: ['TEXT-TO-IMAGE'], costTier: 'standard', capabilities: {
        imageProfiles: [{ aspectRatio: '9:16', resolution: '1K' }, { aspectRatio: '16:9', resolution: '2K' }],
        imageEditProfiles: [{ aspectRatio: '16:9', resolution: '4K' }],
      } }],
  });
  const { project, canvas } = await store.createProject({ name: 'Landscape', aspectRatio: '16:9' });
  return { server, project, canvas, input: { model, providerId, resolution: '1K' as const } };
}

test('native image creation reports project framing and locked character edits', async t => {
  const { server: { agentRuntime, store }, project, canvas, input } = await imageRoutingFixture(t);
  const session = await agentRuntime.createSession(project.id, { canvasId: canvas.id, mode: 'auto' });
  const reason = async (tool: string, args: Record<string, unknown>) => {
    const report = await agentRuntime.executeNativeTool(session, tool, args) as { blockedNodes?: ImportedBlockedNode[] };
    return report.blockedNodes?.[0]?.reason ?? '';
  };
  const node = { type: 'image', ...input };
  const single = await reason('add_node', node);
  const batch = await reason('batch_build_workflow', { nodes: [node] });
  const ref = await store.saveAssetBuffer(project.id, { filename: 'actor.png', buffer: Buffer.from('actor') });
  await store.updateProject(project.id, { entities: [{
    id: 'actor', name: 'Actor', kind: 'character', description: '', visualPrompt: '', refAssetPath: ref.relativePath,
  }] });
  await store.updateCanvas(project.id, canvas.id, { consistencyLock: { locked: true, characterIds: ['actor'] } });
  const locked = await reason('create_canvas_node', { ...node, resolution: '2K' });
  assert.match(single, /16:9 1K/);
  assert.match(batch, /16:9 1K/);
  assert.match(locked, /16:9 2K/);
});

test('zip import reports unsupported image tiers using the imported project framing', async t => {
  const { server: { store, app }, project, canvas, input } = await imageRoutingFixture(t);
  await store.addNode(project.id, canvas.id, { type: 'image', data: input });
  const { buffer } = await exportProjectZip(store, project.id);
  const form = new FormData();
  form.set('file', new File([new Uint8Array(buffer)], 'landscape.opentv.zip', { type: 'application/zip' }));
  const response = await app.request('/api/projects/import?wait=1', { method: 'POST', body: form });
  assert.equal(response.status, 201);
  const { blockedNodes } = await response.json() as { blockedNodes?: ImportedBlockedNode[] };
  assert.match(blockedNodes?.[0]?.reason ?? '', /16:9 1K/);
});
