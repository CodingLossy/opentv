import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { makeValidPng } from './fixtures/media.ts';
import { resolveChromeBinary } from './helpers/browser.ts';
import { createTv104Fixture } from './helpers/opendesign-workspace-fixture.ts';
import { reloadSavedCanvas } from './opendesign-fixture.ts';

const executablePath = resolveChromeBinary();
const skip = !executablePath || !existsSync('web/dist/index.html') ? 'Requires web build and browser' : false;
const removeButton = '.otv-dock-ref-slots [data-testid="dock-ref-remove-btn"]';

async function openDock(t: TestContext, withOtherCanvas = false) {
  const { home, runtime, studio, url } = await createTv104Fixture(t);
  const { store } = studio;
  const { project, canvas } = await store.createProject({ name: 'Reference uploads' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'image', position: { x: 160, y: 100 }, data: { mode: 'text-to-image' },
  });
  const other = withOtherCanvas ? await store.createCanvas(project.id, {
    name: 'Other', activate: false, nodes: [{ ...node, data: { ...node.data, label: 'Other shot' } }],
  }) : undefined;
  const browser = await runtime.launchBrowser({ executablePath: executablePath!, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  const selector = `.react-flow__node[data-id="${node.id}"]`;
  const selectNode = async () => {
    await page.waitForSelector(selector);
    await page.$eval(selector, el => (el as HTMLElement).click());
    const picker = await page.waitForSelector('.otv-param-dock > input[type=file]');
    return picker!.toElement('input');
  };
  const input = await selectNode();
  const first = join(home, 'first.png');
  await writeFile(first, makeValidPng());
  const broken = join(home, 'broken.png');
  await writeFile(broken, ''); // The upload endpoint rejects empty files.
  const referencesAfter = (filename: string) => t.waitFor(async () => {
    const saved = await store.getCanvas(project.id, canvas.id);
    const names = saved.nodes[0].data.inputAssets?.map(a => a.name) ?? [];
    assert.ok(names.includes(filename));
    return names;
  }, { timeout: 10_000 });
  return { page, input, first, broken, home, store, project, other, selectNode, referencesAfter };
}

test('the dock clears the file input so a removed reference can be selected again', { skip }, async t => {
  const { page, input, first } = await openDock(t);
  await input.uploadFile(first);
  // Automation can force a change event even if the native picker would suppress it.
  assert.equal(await input.evaluate(el => el.value), '');
  await page.waitForSelector(removeButton);
  await page.$eval(removeButton, el => (el as HTMLElement).click());
  await page.waitForSelector(removeButton, { hidden: true });
  await input.uploadFile(first);
  await page.waitForSelector(removeButton);
  assert.equal((await page.$$(removeButton)).length, 1);
});

function pauseNextUpload(t: TestContext, store: Awaited<ReturnType<typeof openDock>>['store']) {
  const release = Promise.withResolvers<void>();
  const save = store.saveAssetBuffer.bind(store);
  const pending = t.mock.method(store, 'saveAssetBuffer', async (...args: Parameters<typeof save>) => {
    await release.promise;
    return save(...args);
  }, { times: 1 });
  return {
    started: () => t.waitFor(() => assert.equal(pending.mock.callCount(), 1), { timeout: 10_000 }),
    resume: release.resolve,
  };
}

test('overlapping dock uploads retain both references when the second finishes first', { skip }, async t => {
  const { input, first, home, store, referencesAfter } = await openDock(t);
  const second = join(home, 'second.png');
  await writeFile(second, makeValidPng(0, 0, 255));
  const pending = pauseNextUpload(t, store);
  try {
    await input.uploadFile(first);
    await pending.started();
    await input.uploadFile(second);
    assert.deepEqual(await referencesAfter('second.png'), ['second.png']);
  } finally {
    pending.resume();
  }
  assert.deepEqual((await referencesAfter('first.png')).sort(), ['first.png', 'second.png']);
});

test('a failed dock upload names the file and keeps successful references across reload and retry', { skip }, async t => {
  const { input, page, home, first, broken, selectNode, referencesAfter } = await openDock(t);
  const last = join(home, 'last.png');
  await writeFile(last, makeValidPng(0, 0, 255));
  await input.uploadFile(first, broken, last);
  await page.waitForSelector('.otv-toast ::-p-text(broken.png)');
  assert.deepEqual(await referencesAfter('last.png'), ['first.png', 'last.png']);

  await reloadSavedCanvas(page);
  const retry = await selectNode();
  assert.equal((await page.$$(removeButton)).length, 2);
  await writeFile(broken, makeValidPng(0, 255, 0));
  await retry.uploadFile(broken);
  assert.deepEqual(await referencesAfter('broken.png'), ['first.png', 'last.png', 'broken.png']);
});

for (const filename of ['ComfyUI_00001_.png', 'openai.png', 'timeout.png']) {
  test(`the dock preserves the upload error and attached count for ${filename}`, { skip }, async t => {
    const { input, page, home, first, referencesAfter } = await openDock(t);
    const invalid = join(home, filename);
    const last = join(home, 'last.png');
    await writeFile(invalid, '');
    await writeFile(last, makeValidPng(0, 0, 255));
    await input.uploadFile(first, invalid, last);
    await page.waitForSelector('.otv-toast');
    const message = await page.$eval('.otv-toast', el => el.textContent ?? '');
    assert.match(message, /50\s*MB/);
    assert.ok(message.includes(filename), message);
    assert.match(message, /\b2\b/);
    assert.deepEqual(await referencesAfter('last.png'), ['first.png', 'last.png']);
  });
}

test('the dock identifies every failed file when the entire batch fails', { skip }, async t => {
  const { input, page, home, broken } = await openDock(t);
  const empty = join(home, 'empty.png');
  await writeFile(empty, '');
  await input.uploadFile(broken, empty);
  await page.waitForSelector('.otv-toast ::-p-text(empty.png)');
  assert.match(await page.$eval('.otv-toast', el => el.textContent ?? ''), /broken\.png/);
  assert.equal(await page.$(removeButton), null);
});

test('a partially failed batch respects references removed and added while pending', { skip }, async t => {
  const { input, page, home, first, broken, store, referencesAfter } = await openDock(t);
  const pendingFile = join(home, 'pending.png');
  const added = join(home, 'added.png');
  await writeFile(pendingFile, makeValidPng(0, 0, 255));
  await writeFile(added, makeValidPng(0, 255, 0));
  await input.uploadFile(first);
  await page.waitForSelector(removeButton);
  const pending = pauseNextUpload(t, store);
  try {
    await input.uploadFile(pendingFile, broken);
    await pending.started();
    await page.$eval(removeButton, el => (el as HTMLElement).click());
    await input.uploadFile(added);
    assert.deepEqual(await referencesAfter('added.png'), ['added.png']);
  } finally {
    pending.resume();
  }
  assert.deepEqual(await referencesAfter('pending.png'), ['added.png', 'pending.png']);
});

test('a partially failed batch cannot attach to the same node ID on another canvas', { skip }, async t => {
  const { input, page, first, broken, store, project, other, selectNode } = await openDock(t, true);
  assert.ok(other);
  const pending = pauseNextUpload(t, store);
  let rejected;
  try {
    await input.uploadFile(first, broken);
    await pending.started();
    await page.click('[data-testid="canvas-switcher-btn"]');
    await page.locator(`[data-testid="canvas-menu-item-${other.id}"]`).click();
    await page.waitForSelector('.otv-node-eyebrow-title[title="Other shot"]');
    await selectNode();
    rejected = page.waitForResponse(r => r.url().endsWith('/assets') && r.status() === 400);
  } finally {
    pending.resume();
  }
  await rejected;
  await page.waitForNetworkIdle();
  assert.equal(await page.$(removeButton), null);
  assert.deepEqual((await store.getCanvas(project.id, other.id)).nodes[0].data.inputAssets ?? [], []);
});
