import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PNG } from 'pngjs';
import { createServer } from '../server/index.ts';
import { browserTestConfig } from './helpers/browser.ts';
import { manageOpenDesignFixture, reloadSavedCanvas } from './opendesign-fixture.ts';

async function setup(t: TestContext, extra = false) {
  const { executablePath } = browserTestConfig;
  if (!executablePath || !existsSync('web/dist/index.html')) {
    t.skip('Requires npm run build and CHROME_PATH');
    return;
  }
  const home = await mkdtemp(join(tmpdir(), 'grid-history-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, TEMP: home, TMP: home, PATH: browserTestConfig.path, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    projectsDir: join(home, 'projects'), configPath: join(home, 'config.json'),
    templatesPath: join(home, 'templates.json'), enableWatcher: false, tracking: { spmA: null },
  });
  fixture.trackStudio(studio);
  await studio.providers.updateUserSettings({ locale: 'en-US' });
  const { store } = studio;
  const { project, canvas } = await store.createProject({ name: 'Grid history' });
  const other = await store.createCanvas(project.id, { name: 'Other' });
  const png = new PNG({ width: 128, height: 128 });
  png.data.fill(255);
  const source = await store.saveAssetBuffer(project.id, {
    filename: 'grid.png', buffer: PNG.sync.write(png), kind: 'image',
  });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'image', position: { x: 150, y: 150 },
    data: { label: 'Grid', status: 'completed', outputAssets: [{ ...source, kind: 'image' }] },
  });
  const text = extra && (await store.addNode(project.id, canvas.id, {
    type: 'text', position: { x: 150, y: 530 }, data: { label: 'Note' },
  })).node;
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  await page.setViewport({ width: 1600, height: 1050 });
  const endpoint = `${url}/api/projects/${project.id}/canvases/${canvas.id}`;
  const selector = (id: string) => `.react-flow__node[data-id="${id}"] .otv-node-eyebrow-title`;
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  await page.waitForSelector(selector(node.id));
  // Let the initial animated fit finish before measuring drag coordinates.
  await page.waitForNetworkIdle();
  const read = async () => (await store.getCanvas(project.id, canvas.id)).nodes;
  const saved = () => page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'PUT' && r.ok());
  async function drag(id: string) {
    const box = await (await page.waitForSelector(selector(id)))!.boundingBox();
    assert.ok(box);
    const x = box.x + 10, y = box.y + 5;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 95, y + 45, { steps: 10 });
    await page.mouse.up();
  }
  async function split() {
    await page.click(selector(node.id), { button: 'right' });
    await page.locator('::-p-text(Split 2×2 Grid)').click();
  }
  const done = () => page.waitForSelector('::-p-text(Split into 4 image nodes)');
  async function pressHistory(redo = false) {
    await page.keyboard.down('Control');
    if (redo) await page.keyboard.down('Shift');
    await page.keyboard.press('z');
    if (redo) await page.keyboard.up('Shift');
    await page.keyboard.up('Control');
  }
  async function history(redo = false) {
    const ack = saved();
    await pressHistory(redo);
    await ack;
    return read();
  }
  return { node, text, other, page, canvas, endpoint, split, done, read, saved, drag, pressHistory, history, store, project };
}

test('grid split persists undo and redo with the same readable tiles', async t => {
  const f = await setup(t);
  if (!f) return;
  await f.split();
  await f.done();
  const split = await f.read();
  assert.equal(split.length, 5);
  assert.deepEqual((await f.history()).map(n => n.id), [f.node.id]);
  const restored = await f.history(true);
  const refs = (nodes: typeof split) => nodes.map(n => [n.id, n.data.outputAssets?.[0]?.relativePath]);
  assert.deepEqual(refs(restored), refs(split));
  for (const tile of restored.filter(n => n.id !== f.node.id)) {
    const path = await f.store.resolveAssetAbsolutePath(f.project.id, tile.data.outputAssets![0].relativePath);
    assert.equal(PNG.sync.read(await readFile(path)).width, 64);
  }
});

test('grid split and the preceding move have separate undo steps', async t => {
  const f = await setup(t);
  if (!f) return;
  await Promise.all([f.saved(), f.drag(f.node.id)]);
  const moved = (await f.read())[0].position;
  assert.notDeepEqual(moved, f.node.position);
  await f.split();
  await f.done();
  const undone = await f.history();
  assert.equal(undone.length, 1);
  assert.deepEqual(undone[0].position, moved);
  assert.deepEqual((await f.history())[0].position, f.node.position);
});

type Fixture = NonNullable<Awaited<ReturnType<typeof setup>>>;

async function pauseSplit(f: Fixture, stage: 'Request' | 'Response') {
  const session = await f.page.createCDPSession();
  const paused = Promise.withResolvers<string>();
  session.on('Fetch.requestPaused', event => paused.resolve(event.requestId));
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*/split-grid', requestStage: stage }] });
  await f.split();
  const requestId = await paused.promise;
  return async (fail = false) => {
    if (fail) await session.send('Fetch.fulfillRequest', { requestId, responseCode: 500, body: 'e30=' });
    else await session.send('Fetch.continueRequest', { requestId });
    await session.detach();
  };
}

async function roundTrip(f: Fixture) {
  for (const id of [f.other.id, f.canvas.id]) {
    await f.page.click('[data-testid="canvas-switcher-btn"]');
    await f.page.locator(`[data-testid="canvas-menu-item-${id}"]`).click();
    await f.page.waitForFunction(id => location.pathname.endsWith(id), {}, id);
  }
  await f.page.waitForSelector(`.react-flow__node[data-id="${f.node.id}"]`);
}

for (const stage of ['Request', 'Response'] as const) {
  test(`grid split preserves a concurrent drag during ${stage}`, { timeout: 45000 }, async t => {
    const f = await setup(t, true);
    if (!f) return;
    const { page, text, endpoint } = f;
    assert.ok(text);
    const release = await pauseSplit(f, stage);
    const writes: number[] = [];
    page.on('response', r => {
      if (r.url() === endpoint && r.request().method() === 'PUT') writes.push(r.status());
    });
    if (stage === 'Request') {
      // Hold the old revision until the split has committed on the real server.
      const session = await page.createCDPSession();
      const pending = Promise.withResolvers<string>();
      session.on('Fetch.requestPaused', event => {
        if (event.request.method === 'PUT') pending.resolve(event.requestId);
        else void session.send('Fetch.continueRequest', { requestId: event.requestId });
      });
      await session.send('Fetch.enable', { patterns: [{ urlPattern: endpoint }] });
      await f.drag(text.id);
      const requestId = await pending.promise;
      const response = page.waitForResponse(r => r.url().endsWith('/split-grid') && r.ok());
      await release();
      await response;
      const saved = f.saved();
      await session.send('Fetch.continueRequest', { requestId });
      await session.detach();
      await saved;
      assert.deepEqual(writes, [409, 200]);
    } else {
      const tile = (await f.read()).find(n => n.id !== f.node.id && n.id !== text.id)!;
      await page.waitForSelector(`.react-flow__node[data-id="${tile.id}"]`);
      await Promise.all([f.saved(), f.drag(text.id)]);
      await release();
    }
    await f.done();
    const merged = await f.read();
    assert.equal(merged.length, 6);
    assert.equal(new Set(merged.map(n => n.id)).size, 6);
    const position = (nodes: typeof merged) => nodes.find(n => n.id === text.id)!.position;
    assert.notDeepEqual(position(merged), text.position);
    const undone = await f.history();
    assert.equal(undone.length, stage === 'Response' ? 6 : 2);
    assert.deepEqual(position(undone), stage === 'Response' ? text.position : position(merged));
    const before = await f.history();
    assert.equal(before.length, 2);
    assert.deepEqual(position(before), text.position);
    await f.history(true);
    const restored = await f.history(true);
    assert.deepEqual(restored.map(n => n.id), merged.map(n => n.id));
    assert.deepEqual(position(restored), position(merged));
    await reloadSavedCanvas(page);
    await page.waitForSelector(`.react-flow__node[data-id="${text.id}"]`);
    await roundTrip(f);
    for (const n of merged) await page.waitForSelector(`.react-flow__node[data-id="${n.id}"]`);
    assert.deepEqual(await f.read(), restored);
  });
}

test('failed split leaves history empty', { timeout: 30000 }, async t => {
  const f = await setup(t);
  if (!f) return;
  const release = await pauseSplit(f, 'Request');
  await release(true);
  await f.page.waitForSelector('::-p-text(Failed to split grid image)');
  await f.page.waitForSelector('button[aria-label="Undo"]:disabled');
  assert.equal((await f.read()).length, 1);
});

test('a split response after switching away and back adds no undo step', { timeout: 30000 }, async t => {
  const f = await setup(t);
  if (!f) return;
  const release = await pauseSplit(f, 'Response');
  await roundTrip(f);
  const response = f.page.waitForResponse(r => r.url().endsWith('/split-grid'));
  await release();
  await (await response).json();
  await f.page.waitForNetworkIdle();
  assert.equal((await f.read()).length, 5);
  assert.equal(await f.page.$eval('button[aria-label="Undo"]', el => el.hasAttribute('disabled')), true);
});

test('grid undo and redo preserve remote edits received before each command', async t => {
  const f = await setup(t, true);
  if (!f || !f.text) return;
  const note = f.text;
  await f.split();
  await f.done();
  const tiles = (await f.read()).filter(n => n.id !== f.node.id && n.id !== note.id);
  assert.equal(tiles.length, 4);
  const readCanvas = () => f.store.getCanvas(f.project.id, f.canvas.id);
  const remote = async (id: string, x: number) => {
    const live = await readCanvas();
    const nodes = live.nodes.filter(n => n.type !== 'text').map(n => n.id === f.node.id
      ? { ...n, position: { ...n.position, x } } : n);
    nodes.push({ ...note, id });
    const edges = [{ id, source: f.node.id, target: id }];
    const nodeIds = [f.node.id];
    if (nodes.some(n => n.id === tiles[0].id)) {
      nodeIds.push(tiles[0].id);
      edges.push({ id: 'keep-link', source: tiles[0].id, target: tiles[1].id });
      edges.push({ id: 'tile-link', source: tiles[0].id, target: id });
    }
    const groups = [{ id: 'group-live', name: id, color: '#123456', nodeIds }];
    const response = await fetch(f.endpoint, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...live, expectedRevision: live.revision, nodes, edges, groups }),
    });
    assert.equal(response.status, 200, await response.text());
    await f.page.waitForSelector(`.react-flow__node[data-id="${id}"]`);
  };
  await remote('first', 200);
  const undone = await f.history();
  assert.deepEqual(undone.map(n => n.id), [f.node.id, 'first']);
  assert.equal(undone[0].position.x, 200);
  assert.deepEqual((await readCanvas()).edges.map(e => e.id), ['first']);
  await remote('second', 300);
  const restored = await f.history(true);
  assert.deepEqual(restored.map(n => n.id), [f.node.id, 'second', ...tiles.map(n => n.id)]);
  assert.equal(restored[0].position.x, 300);
  const saved = await readCanvas();
  assert.deepEqual(saved.edges.map(e => e.id), ['second', 'keep-link']);
  assert.equal(saved.groups?.[0].name, 'second');
  assert.deepEqual(saved.groups?.[0].nodeIds, [f.node.id, tiles[0].id]);
});

for (const redo of [false, true]) {
  test(`grid split preserves later remote work after a 409 saving ${redo ? 'Redo' : 'Undo'}`, { timeout: 45000 }, async t => {
    const f = await setup(t);
    if (!f) return;
    const { page, endpoint, node } = f;
    await f.split();
    await f.done();
    const split = (await f.read()).map(n => n.id);
    assert.equal(split.length, 5);
    if (redo) await f.history();

    // Hold the first PUT until another writer has advanced the server revision.
    const session = await page.createCDPSession();
    const pending = Promise.withResolvers<string>();
    session.on('Fetch.requestPaused', event => {
      if (event.request.method === 'PUT') pending.resolve(event.requestId);
      else void session.send('Fetch.continueRequest', { requestId: event.requestId });
    });
    await session.send('Fetch.enable', { patterns: [{ urlPattern: endpoint }] });
    const conflict = page.waitForResponse(r => r.url() === endpoint && r.status() === 409);
    const saved = f.history(redo);
    const requestId = await pending.promise;
    const createNote = (x: number) => f.store.addNode(f.project.id, f.canvas.id, {
      type: 'text', position: { x, y: 530 }, data: { label: 'Remote' },
    });
    const first = await createNote(150);
    await session.send('Fetch.continueRequest', { requestId });
    await session.detach();
    await conflict;
    const recovered = await saved;
    assert.deepEqual(recovered.map(n => n.id).sort(), [...(redo ? split : [node.id]), first.node.id].sort());

    const live = await f.store.getCanvas(f.project.id, f.canvas.id);
    const later = { ...first.node, id: 'later', position: { x: 500, y: 530 } };
    const response = await fetch(endpoint, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...live, expectedRevision: live.revision, nodes: [...live.nodes, later] }),
    });
    assert.equal(response.status, 200, await response.text());
    await page.waitForSelector(`.react-flow__node[data-id="${later.id}"]`);
    const undone = await f.history();
    assert.deepEqual(undone.map(n => n.id).sort(), [...(redo ? [node.id] : split), first.node.id, later.id].sort());
  });
}

async function addRemoteNote(f: Fixture) {
  const live = await f.store.getCanvas(f.project.id, f.canvas.id);
  const note = { id: 'remote-note', type: 'text', position: { x: 150, y: 530 }, data: { label: 'Remote' } };
  const response = await fetch(f.endpoint, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...live, expectedRevision: live.revision, nodes: [...live.nodes, note] }),
  });
  assert.equal(response.status, 200, await response.text());
  await f.page.waitForSelector('.react-flow__node[data-id="remote-note"]');
  return note.id;
}

async function reopen(f: Fixture, expected: string[]) {
  await reloadSavedCanvas(f.page);
  await f.page.waitForSelector('.react-flow__node[data-id="remote-note"]');
  assert.deepEqual((await f.read()).map(n => n.id).sort(), [...expected].sort());
}

test('undo an early tile drag before the split and preserve a later note through reload', { timeout: 45000 }, async t => {
  const f = await setup(t);
  if (!f) return;
  const release = await pauseSplit(f, 'Response');
  const tile = (await f.read()).find(n => n.id !== f.node.id)!;
  const writes: number[] = [];
  f.page.on('response', r => {
    if (r.url() === f.endpoint && r.request().method() === 'PUT') writes.push(r.status());
  });
  await Promise.all([f.saved(), f.drag(tile.id)]);
  await release();
  await f.done();
  const moved = (await f.read()).find(n => n.id === tile.id)!.position;
  assert.notDeepEqual(moved, tile.position);
  const first = await f.history();
  assert.equal(first.length, 5);
  assert.deepEqual(first.find(n => n.id === tile.id)?.position, tile.position);
  const note = await addRemoteNote(f);
  const expected = [f.node.id, note];
  assert.deepEqual((await f.history()).map(n => n.id), expected);
  await f.page.waitForSelector('[data-testid="undo-btn"]:disabled');
  assert.ok(!writes.includes(409));
  await reopen(f, expected);
});

async function pausePut(f: Fixture, stage: 'Request' | 'Response') {
  const session = await f.page.createCDPSession();
  const puts = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
  let count = 0;
  session.on('Fetch.requestPaused', event => {
    const pause = event.request.method === 'PUT' && puts[count++];
    if (pause) pause.resolve(event.requestId);
    else void session.send('Fetch.continueRequest', { requestId: event.requestId });
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: f.endpoint, requestStage: stage }] });
  return {
    wait: (i: number) => puts[i].promise,
    resume: async (i: number) => {
      await session.send('Fetch.continueRequest', { requestId: await puts[i].promise });
    },
    detach: () => session.detach(),
  };
}

for (const mode of ['pending undo', 'repeated undo', 'repeated redo'] as const) {
  test(`split history survives ${mode} conflicts through save and reopen`, { timeout: 45000 }, async t => {
    const f = await setup(t);
    if (!f) return;
    await f.split();
    await f.done();
    const split = (await f.read()).map(n => n.id);
    const redo = mode === 'repeated redo';
    if (redo) await f.history();
    const pending = mode === 'pending undo';
    if (pending) await Promise.all([f.saved(), f.drag(f.node.id)]);
    const statuses: number[] = [];
    f.page.on('response', r => {
      if (r.url() === f.endpoint && r.request().method() === 'PUT') statuses.push(r.status());
    });
    const notes: string[] = [];
    const conflict = async () => {
      const { node } = await f.store.addNode(f.project.id, f.canvas.id, {
        type: 'text', position: { x: 400 + notes.length * 150, y: 530 }, data: { label: 'Other' },
      });
      notes.push(node.id);
    };
    const release = await pausePut(f, pending ? 'Response' : 'Request');
    await f.pressHistory(redo);
    await release.wait(0);
    if (pending) await f.pressHistory();
    await conflict();
    const saved = f.page.waitForResponse(r => r.url() === f.endpoint && r.request().method() === 'PUT' &&
      r.ok() && statuses.includes(409));
    if (pending) {
      await release.resume(0);
      await release.detach();
    } else {
      await release.resume(0);
      await release.wait(1);
      await conflict();
      await release.resume(1);
      await release.detach();
    }
    await saved;
    assert.deepEqual(statuses, pending ? [200, 409, 200] : [409, 409, 409, 200]);
    notes.push(await addRemoteNote(f));
    const undone = [...(redo ? [f.node.id] : split), ...notes].sort();
    const redone = [...(redo ? split : [f.node.id]), ...notes].sort();
    assert.deepEqual((await f.history()).map(n => n.id).sort(), undone);
    assert.deepEqual((await f.history(true)).map(n => n.id).sort(), redone);
    await reopen(f, redone);
  });
}
