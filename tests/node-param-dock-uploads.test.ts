import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { makeValidPng } from './fixtures/media.ts';
import { resolveChromeBinary } from './helpers/browser.ts';
import { createTv104Fixture } from './helpers/opendesign-workspace-fixture.ts';

const executablePath = resolveChromeBinary();
const skip = !executablePath || !existsSync('web/dist/index.html') ? 'Requires web build and browser' : false;
const removeButton = '.otv-dock-ref-slots [data-testid="dock-ref-remove-btn"]';

async function openDock(t: TestContext) {
  const { home, runtime, studio, url } = await createTv104Fixture(t);
  const { store } = studio;
  const { project, canvas } = await store.createProject({ name: 'Reference uploads' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'image', position: { x: 160, y: 100 }, data: { mode: 'text-to-image' },
  });
  const browser = await runtime.launchBrowser({ executablePath: executablePath!, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  const selector = `.react-flow__node[data-id="${node.id}"]`;
  await page.waitForSelector(selector);
  await page.$eval(selector, el => (el as HTMLElement).click());
  const picker = await page.waitForSelector('.otv-param-dock > input[type=file]');
  const input = await picker!.toElement('input');
  const first = join(home, 'first.png');
  await writeFile(first, makeValidPng());
  return { page, input, first, home, store, project, canvas };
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

test('overlapping dock uploads retain both references when the second finishes first', { skip }, async t => {
  const { input, first, home, store, project, canvas } = await openDock(t);
  const second = join(home, 'second.png');
  await writeFile(second, makeValidPng(0, 0, 255));
  const release = Promise.withResolvers<void>();
  const save = store.saveAssetBuffer.bind(store);
  const pending = t.mock.method(store, 'saveAssetBuffer', async (...args: Parameters<typeof save>) => {
    await release.promise;
    return save(...args);
  }, { times: 1 });
  const referencesAfter = (filename: string) => t.waitFor(async () => {
    const saved = await store.getCanvas(project.id, canvas.id);
    const names = saved.nodes[0].data.inputAssets?.map(a => a.name) ?? [];
    assert.ok(names.includes(filename));
    return names.sort();
  }, { timeout: 10_000 });

  try {
    await input.uploadFile(first);
    await t.waitFor(() => assert.equal(pending.mock.callCount(), 1), { timeout: 10_000 });
    await input.uploadFile(second);
    assert.deepEqual(await referencesAfter('second.png'), ['second.png']);
  } finally {
    release.resolve();
  }
  assert.deepEqual(await referencesAfter('first.png'), ['first.png', 'second.png']);
});
