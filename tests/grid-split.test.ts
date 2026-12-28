import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import fs, { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PNG } from 'pngjs';
import { GridSplitValidationError, splitGridImage } from '../server/media/grid-split.ts';
import { splitCanvasImageNodeGrid } from '../server/projects/grid-split.ts';
import { inLibrary } from '../server/projects/library-scope.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createServer } from './fixtures/server.ts';

function makeColoredGridPng(
  rows: number,
  cols: number,
  cellSize: number,
  marginPx = 0,
  gutterPx = 0,
): { buffer: Buffer; colors: Array<[number, number, number]> } {
  const width = marginPx * 2 + cols * cellSize + (cols - 1) * gutterPx;
  const height = marginPx * 2 + rows * cellSize + (rows - 1) * gutterPx;
  const png = new PNG({ width, height });
  const colors: Array<[number, number, number]> = [];

  for (let i = 0; i < width * height * 4; i += 4) {
    png.data[i] = 0;
    png.data[i + 1] = 0;
    png.data[i + 2] = 0;
    png.data[i + 3] = 255;
  }

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const idx = r * cols + c;
      const color: [number, number, number] = [
        (40 + idx * 25) % 256,
        (90 + idx * 35) % 256,
        (140 + idx * 20) % 256,
      ];
      colors.push(color);
      const startX = marginPx + c * (cellSize + gutterPx);
      const startY = marginPx + r * (cellSize + gutterPx);
      for (let y = startY; y < startY + cellSize; y += 1) {
        for (let x = startX; x < startX + cellSize; x += 1) {
          const offset = (y * width + x) * 4;
          png.data[offset] = color[0];
          png.data[offset + 1] = color[1];
          png.data[offset + 2] = color[2];
          png.data[offset + 3] = 255;
        }
      }
    }
  }

  return { buffer: PNG.sync.write(png), colors };
}

function centerPixelRgb(buffer: Buffer): [number, number, number] {
  const decoded = PNG.sync.read(buffer);
  const cx = Math.floor(decoded.width / 2);
  const cy = Math.floor(decoded.height / 2);
  const offset = (cy * decoded.width + cx) * 4;
  return [decoded.data[offset], decoded.data[offset + 1], decoded.data[offset + 2]];
}

describe('Multi-grid image splitting (#788)', () => {
  async function gridFixture() {
    const projectStore = new ProjectStore(await makeTempDir('opentv-grid-store-'));
    const { project, canvas } = await projectStore.createProject({ name: 'Grid', kind: 'short-drama' });
    const source = await projectStore.saveAssetBuffer(project.id, {
      filename: 'portrait.png', buffer: makeColoredGridPng(8, 2, 16).buffer, kind: 'image',
    });
    const { node } = await projectStore.addNode(project.id, canvas.id, {
      type: 'image', position: { x: 100, y: 120 },
      data: { label: 'Grid', status: 'completed', outputAssets: [{ ...source, kind: 'image' }] },
    });
    await projectStore.updateProject(project.id, { coverAssetPath: undefined });
    return { projectStore, projectId: project.id, canvasId: canvas.id, nodeId: node.id, rows: 2, cols: 2 };
  }

  it('leaves room for the source, adjacent tiles and tall portrait stages with headers', async () => {
    const opts = await gridFixture();
    const { createdNodes, assets } = await splitCanvasImageNodeGrid(opts);
    assert.deepEqual(createdNodes[0].position, { x: 520, y: 120 });
    assert.equal(createdNodes[1].position.x - createdNodes[0].position.x, 420);
    assert.ok(createdNodes[2].position.y - createdNodes[0].position.y >= 560 + 36);
    assert.equal((await opts.projectStore.getProject(opts.projectId)).coverAssetPath, assets[0].relativePath);
  });

  it('does not leave a deleted tile as cover when the canvas write fails', async (t) => {
    const opts = await gridFixture();
    t.mock.method(opts.projectStore, 'mutateCanvas', async () => { throw new Error('write failed'); });
    await assert.rejects(splitCanvasImageNodeGrid(opts), /write failed/);
    assert.equal((await opts.projectStore.listAssets(opts.projectId)).length, 1);
    assert.equal((await opts.projectStore.getProject(opts.projectId)).coverAssetPath, undefined);
  });

  for (const stage of ['canvas', 'metadata'] as const) {
    it('keeps exactly the referenced images after a failed ' + stage + ' write', async t => {
      const opts = await gridFixture();
      const { projectStore, projectId, canvasId } = opts;
      const project = await projectStore.getProject(projectId);
      const before = await projectStore.getCanvas(projectId, canvasId);
      const canvasFile = path.join(project.rootDir, project.canvases[0].file);
      const failure = Object.assign(new Error('write failed'), { code: 'ENOSPC' });
      const rename = fs.rename;
      let committed = false;
      t.mock.method(fs, 'rename', async (from: string, to: string) => {
        if (stage === 'canvas' && to === canvasFile) throw failure;
        if (stage === 'metadata' && committed && to === path.join(project.rootDir, 'project.json')) throw failure;
        await rename(from, to);
        if (to === canvasFile) committed = true;
      });
      await assert.rejects(splitCanvasImageNodeGrid({ ...opts, expectedRevision: before.revision }), error => error === failure);
      const reopened = new ProjectStore(projectStore.projectsRoot);
      const saved = await reopened.getCanvas(projectId, canvasId);
      const files = await reopened.listProjectAssets(projectId);
      const refs = saved.nodes.flatMap(node => node.data.outputAssets ?? []);
      assert.equal(saved.nodes.length, stage === 'canvas' ? 1 : 5);
      assert.equal(refs.length, saved.nodes.length);
      assert.deepEqual(files.map(file => file.relativePath).sort(), refs.map(ref => ref.relativePath).sort());
      for (const ref of refs) PNG.sync.read(await fs.readFile(path.join(project.rootDir, ref.relativePath)));
    });
  }

  it('preserves a cover set between the automatic cover check and metadata write', async (t) => {
    const opts = await gridFixture();
    const { projectStore, projectId } = opts;
    const [source] = await projectStore.listAssets(projectId);
    const update = projectStore.updateProject.bind(projectStore);
    t.mock.method(projectStore, 'updateProject', async (...args: Parameters<typeof update>) => {
      await update(projectId, { coverAssetPath: source.relativePath });
      return update(...args);
    });
    await splitCanvasImageNodeGrid(opts);
    assert.equal((await projectStore.getProject(projectId)).coverAssetPath, source.relativePath);
  });

  it('publishes the first tile after an assets-only split', async () => {
    const opts = await gridFixture();
    const { assets } = await splitCanvasImageNodeGrid({ ...opts, createNodes: false });
    assert.equal((await opts.projectStore.getProject(opts.projectId)).coverAssetPath, assets[0].relativePath);
  });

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

  it('cleans temporary tiles even when the library is replaced after FFmpeg writes them', async t => {
    const dir = await makeTempDir('opentv-grid-cleanup-');
    const library = path.join(dir, 'library');
    mkdirSync(library);
    const store = new ProjectStore(library);
    const inputPath = path.join(dir, 'grid.png');
    await writeFile(inputPath, makeColoredGridPng(2, 2, 16).buffer);
    t.mock.method(os, 'tmpdir', () => dir);
    const scratch = () => readdirSync(dir).filter(name => name.startsWith('opentv-grid-split-'));
    const signal = new AbortController().signal;
    // The first cancellation checkpoint after FFmpeg is before the tiles are read.
    t.mock.method(signal, 'throwIfAborted', () => {
      if (existsSync(library + '.old') || !scratch().some(name => existsSync(path.join(dir, name, 'tile-04.png')))) return;
      renameSync(library, library + '.old');
      mkdirSync(library);
    });
    const result = await inLibrary(store.library, () => splitGridImage({ inputPath, rows: 2, cols: 2, signal }));
    assert.throws(() => store.library.assertCurrent(), { code: 'library_replaced' });
    assert.equal(result.tiles.length, 4);
    assert.deepEqual(scratch(), []);
  });

  it('splits a 2x2 grid image accurately in reading order', async () => {
    const dir = await makeTempDir('opentv-grid-2x2-');
    const { buffer, colors } = makeColoredGridPng(2, 2, 16);
    const inputPath = path.join(dir, 'grid-2x2.png');
    await writeFile(inputPath, buffer);

    const result = await splitGridImage({ inputPath, rows: 2, cols: 2 });
    assert.equal(result.sourceWidth, 32);
    assert.equal(result.sourceHeight, 32);
    assert.equal(result.tileWidth, 16);
    assert.equal(result.tileHeight, 16);
    assert.equal(result.tiles.length, 4);

    for (let i = 0; i < 4; i += 1) {
      const tile = result.tiles[i];
      const decoded = PNG.sync.read(tile.buffer);
      assert.equal(decoded.width, 16);
      assert.equal(decoded.height, 16);
      assert.deepEqual(centerPixelRgb(tile.buffer), colors[i]);
    }
  });

  it('splits a 3x3 grid image with outer margin and internal gutter', async () => {
    const dir = await makeTempDir('opentv-grid-3x3-');
    const { buffer, colors } = makeColoredGridPng(3, 3, 12, 4, 2);
    const inputPath = path.join(dir, 'grid-3x3.png');
    await writeFile(inputPath, buffer);

    const result = await splitGridImage({
      inputPath,
      rows: 3,
      cols: 3,
      marginPx: 4,
      gutterPx: 2,
    });
    assert.equal(result.tileWidth, 12);
    assert.equal(result.tileHeight, 12);
    assert.equal(result.tiles.length, 9);

    for (let i = 0; i < 9; i += 1) {
      assert.deepEqual(centerPixelRgb(result.tiles[i].buffer), colors[i]);
    }
  });

  it('rejects invalid grid dimensions and oversized padding', async () => {
    const dir = await makeTempDir('opentv-grid-invalid-');
    const { buffer } = makeColoredGridPng(2, 2, 4);
    const inputPath = path.join(dir, 'small.png');
    await writeFile(inputPath, buffer);

    await assert.rejects(
      () => splitGridImage({ inputPath, rows: 1, cols: 1 }),
      GridSplitValidationError,
    );
    await assert.rejects(
      () => splitGridImage({ inputPath, rows: 7, cols: 2 }),
      GridSplitValidationError,
    );
    await assert.rejects(
      () => splitGridImage({ inputPath, rows: 2, cols: 2, marginPx: 10 }),
      GridSplitValidationError,
    );
  });

  it('exposes POST /api/projects/:id/canvases/:cid/nodes/:nid/split-grid and creates canvas image nodes', async () => {
    const dir = await makeTempDir('opentv-grid-http-');
    const handle = await createServer({
      projectsDir: path.join(dir, 'projects'),
      configPath: path.join(dir, 'config.json'),
      enableWatcher: false,
    });
    try {
      const { project, canvas } = await handle.store.createProject({
        name: 'Grid Split Project',
        kind: 'short-drama',
      });
      const { buffer } = makeColoredGridPng(2, 2, 16);
      const savedAsset = await handle.store.saveAssetBuffer(project.id, {
        filename: 'storyboard-2x2.png',
        buffer,
        kind: 'image',
        category: 'image',
        canvasId: canvas.id,
        width: 32,
        height: 32,
      });
      const added = await handle.store.addNode(project.id, canvas.id, {
        type: 'image',
        position: { x: 100, y: 120 },
        data: {
          label: 'Storyboard Grid',
          status: 'completed',
          outputAssets: [
            {
              id: savedAsset.id,
              kind: 'image',
              name: savedAsset.name,
              relativePath: savedAsset.relativePath,
              width: 32,
              height: 32,
              createdAt: savedAsset.createdAt,
            },
          ],
        },
      });

      const routePath = `/api/projects/${encodeURIComponent(project.id)}/canvases/${encodeURIComponent(canvas.id)}/nodes/${encodeURIComponent(added.node.id)}/split-grid`;

      const conflictRes = await handle.app.request(routePath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: 2,
          cols: 2,
          expectedRevision: '0'.repeat(64),
        }),
      });
      assert.equal(conflictRes.status, 409);
      const assetsAfterConflict = await handle.store.listAssets(project.id);
      assert.equal(assetsAfterConflict.length, 1);

      // Verify hosted /api/opentv mount rewrites returned asset URLs
      const hostedPath = `/api/opentv/projects/${encodeURIComponent(project.id)}/canvases/${encodeURIComponent(canvas.id)}/nodes/${encodeURIComponent(added.node.id)}/split-grid`;
      const hostedRes = await handle.app.request(hostedPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: 2,
          cols: 2,
          createNodes: false,
        }),
      });
      assert.equal(hostedRes.status, 200);
      const hostedBody = (await hostedRes.json()) as {
        assets: Array<{ url?: string }>;
        createdNodes: unknown[];
      };
      assert.equal(hostedBody.createdNodes.length, 0);
      assert.equal(hostedBody.assets.length, 4);
      assert.ok(hostedBody.assets.every((a) => a.url?.startsWith('/api/opentv/projects/')));

      const res = await handle.app.request(routePath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: 2,
          cols: 2,
          createNodes: true,
          expectedRevision: added.canvas.revision,
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        rows: number;
        cols: number;
        tileWidth: number;
        tileHeight: number;
        assets: Array<{ relativePath: string }>;
        createdNodes: Array<{ id: string; type: string; data: { status: string; outputAssets?: Array<{ relativePath: string }> } }>;
        canvas: { nodes: Array<{ id: string }> };
      };
      assert.equal(body.ok, true);
      assert.equal(body.rows, 2);
      assert.equal(body.cols, 2);
      assert.equal(body.tileWidth, 16);
      assert.equal(body.tileHeight, 16);
      assert.equal(body.assets.length, 4);
      assert.equal(body.createdNodes.length, 4);
      assert.equal(body.canvas.nodes.length, 5);

      for (const asset of body.assets) {
        const abs = await handle.store.resolveAssetAbsolutePath(project.id, asset.relativePath);
        assert.equal(existsSync(abs), true);
      }

      // Corrupt non-image bytes must return HTTP 400 rather than 500
      const badAsset = await handle.store.saveAssetBuffer(project.id, {
        filename: 'corrupt.png',
        buffer: Buffer.from('not-a-valid-png-payload'),
        kind: 'image',
        category: 'image',
        canvasId: canvas.id,
      });
      const badNode = await handle.store.addNode(project.id, canvas.id, {
        type: 'image',
        position: { x: 100, y: 500 },
        data: {
          label: 'Corrupt Image',
          status: 'completed',
          outputAssets: [
            {
              id: badAsset.id,
              kind: 'image',
              name: badAsset.name,
              relativePath: badAsset.relativePath,
              createdAt: badAsset.createdAt,
            },
          ],
        },
      });
      const badPath = `/api/projects/${encodeURIComponent(project.id)}/canvases/${encodeURIComponent(canvas.id)}/nodes/${encodeURIComponent(badNode.node.id)}/split-grid`;
      const badRes = await handle.app.request(badPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows: 2, cols: 2 }),
      });
      assert.equal(badRes.status, 400);
    } finally {
      await handle.close();
    }
  });
});
