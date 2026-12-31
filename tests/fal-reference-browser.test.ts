import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer } from '../server/index.ts';
import { getTranslations } from '../web/src/i18n/index.ts';
import { locales } from '../web/src/i18n/locale.ts';
import { makeValidPng } from './fixtures/media.ts';
import { browserTestConfig, resolveChromeBinary } from './helpers/browser.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

test('selecting an ordinary canvas image explains the planned Fal reference without submitting', async t => {
  const executablePath = resolveChromeBinary();
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires web build and Chrome');
  const home = await mkdtemp(join(tmpdir(), 'fal-dock-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, USERPROFILE: home, PATH: browserTestConfig.path, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' });
  const endpoint = 'fixture/flux';
  const configPath = join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({ providers: [
    { id: 'fal', name: 'Fal', kind: 'fal', enabled: true, baseUrl: 'https://fal.invalid', apiKey: 'fixture' },
  ] }));
  const submissions: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit = {}) => {
    if (init.method === 'POST') submissions.push(new URL(input).pathname);
    return Response.json({ models: [{ endpoint_id: endpoint, metadata: { category: 'image-to-image' } }] });
  });
  const studio = await createServer({ projectsDir: join(home, 'projects'), configPath,
    templatesPath: join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false, tracking: { spmA: null } });
  fixture.trackStudio(studio);
  const { store } = studio;
  const { project, canvas } = await store.createProject({ name: 'Ferry' });
  const entities = await Promise.all(['Ada', 'Bo'].map(async (name, i) => {
    const ref = await store.saveAssetBuffer(project.id, { filename: name + '.png', kind: 'image', buffer: makeValidPng(50 * i) });
    return { id: name, name, kind: 'character' as const, description: '', visualPrompt: name, refAssetPath: ref.relativePath };
  }));
  await store.updateProject(project.id, { entities });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'image', data: { label: 'Ferry', model: 'fal:' + endpoint, providerId: 'fal', mode: 'text-to-image', prompt: 'Harbor' },
  });
  await store.updateCanvas(project.id, canvas.id, { consistencyLock: { locked: true, characterIds: ['Bo', 'Ada'] } });
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const hint = '.otv-param-dock [data-testid="dock-fal-reference-plan"]';
  const { screenshots } = browserTestConfig;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const messages = new Set<string>();
  for (const locale of locales) {
    await studio.providers.updateUserSettings({ locale });
    const page = await browser.newPage();
    await page.setViewport({ width: 960, height: 800 });
    await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id, { waitUntil: 'networkidle2' });
    const selector = '.react-flow__node[data-id="' + node.id + '"]';
    await page.waitForSelector(selector);
    assert.equal(await page.$(hint), null);
    await page.click(selector);
    await page.waitForSelector(hint, { visible: true, timeout: 10000 });
    const text = await page.$eval(hint, el => el.textContent?.trim());
    assert.equal(text, getTranslations(locale).falReferencePlan('Bo', 'Ada'));
    assert.match(text!, /Bo.*Ada/);
    messages.add(text!);
    assert.ok(await page.$('[data-testid="dock-run-btn"]:enabled'));
    if (screenshots) await page.screenshot({ path: join(screenshots, 'fal-' + locale + '.png') });
    await page.close();
  }
  assert.equal(messages.size, locales.length);
  assert.deepEqual(submissions, []);
});
