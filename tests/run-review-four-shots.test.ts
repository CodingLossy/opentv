import { existsSync } from 'node:fs';
import { launchBrowser } from './helpers/browser.ts';
import { buildWorkspacePath } from '../web/src/router/paths.ts';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer } from './fixtures/server.ts';
import type { ImageGenerationRequest, VideoGenerationRequest } from '../server/providers/store.ts';
import { findCuratedModel } from '../shared/model-presets.ts';
import type { RunReview } from '../shared/run-review.ts';
import type { CanvasNode, ModelDescriptor } from '../shared/types.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';

const image = 'google/nano-banana-3/text-to-image';
const editor = 'google/nano-banana-3/edit';
const video = 'minimax/h3-developer/text-to-video';
const providerId = 'atlascloud';

async function fourShots(t: TestContext, afterReferenceRead?: (path: string) => Promise<void>) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-four-shots-'));
  const env = t.mock.property(process, 'env');
  env.env = {
    PATH: env.env.PATH, SystemRoot: env.env.SystemRoot, NODE_TEST_CONTEXT: env.env.NODE_TEST_CONTEXT,
    HOME: home, USERPROFILE: home, AMR_HOME: path.join(home, '.amr'),
    OPENTV_HOME: home, OPENTV_TELEMETRY: '0', OPENTV_PRISM_ENV: 'off',
  };
  const studio = await createServer({
    webDistDir: path.resolve('web/dist'),
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  t.after(async () => {
    await studio.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });

  const { app, providers, store } = studio;
  const models: ModelDescriptor[] = [
    { ...findCuratedModel(video)!, capabilities: { durations: [5, 10], resolutions: ['720p'] } },
    { ...findCuratedModel(image)! }, { ...findCuratedModel(editor)! },
  ];
  const provider = { id: providerId, kind: providerId, name: 'Mock AtlasCloud', enabled: true, hasApiKey: true };
  t.mock.method(providers, 'listProviders', async () => [provider]);
  t.mock.method(providers, 'resolveModel', async (id: string) => {
    const model = models.find(item => item.id === id);
    assert.ok(model, 'Unexpected model: ' + id);
    return { model, provider };
  });
  t.mock.method(providers, 'listModelsWithWarnings', async () => ({ models, warnings: [] }));
  const imageCalls: ImageGenerationRequest[] = [];
  const videoCalls: VideoGenerationRequest[] = [];
  t.mock.method(providers, 'generateImage', async (request: ImageGenerationRequest) => {
    await request.beforeDispatch?.();
    imageCalls.push(request);
    if (typeof request.referenceImages?.[0] === 'string') await afterReferenceRead?.(request.referenceImages[0]);
    return {
      modelId: request.model!, providerId, estimatedCostUsd: 0,
      outputs: [{ buffer: makeValidPng(20, 40, imageCalls.length), mimeType: 'image/png' }],
    };
  });
  t.mock.method(providers, 'generateVideo', async (request: VideoGenerationRequest) => {
    await request.beforeDispatch?.();
    videoCalls.push(request);
    return {
      modelId: request.model!, providerId, estimatedCostUsd: 0,
      outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }],
    };
  });

  const { project, canvas } = await store.createProject({ name: '四镜修复' });
  const reference = await store.saveAssetBuffer(project.id, {
    filename: 'reference.png', buffer: makeValidPng(50, 90, 120),
    kind: 'image', role: 'reference', mimeType: 'image/png', source: 'uploaded',
  });
  const referencePath = await store.resolveAssetAbsolutePath(project.id, reference.relativePath);
  const nodes: CanvasNode[] = ['01', '02', '03', '04'].map((id, index) => {
    const type = id === '02' ? 'video' : 'image';
    return {
      id, type, position: { x: index * 350, y: 0 },
      data: {
        label: '镜头 ' + id, nodeType: type, status: 'idle', prompt: 'shot ' + id, providerId,
        model: type === 'video' ? video : image, mode: type === 'video' ? 'text-to-video' : 'text-to-image',
        ...(id === '02' ? { durationSec: 8, resolution: '1080p' } : {}),
        ...(id === '03' ? { inputAssets: [reference] } : {}),
        ...(id === '04' ? { aspectRatio: '16:9', resolution: '2K', seed: 42 } : {}),
      },
    };
  });
  await store.updateCanvas(project.id, canvas.id, { nodes });
  const read = () => store.getCanvas(project.id, canvas.id);
  const post = (route: string, body: object) => app.request(`/api/projects/${project.id}/canvases/${canvas.id}/${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  // Generate the reusable take through the same executor and file store used by a regular single-node run.
  const first = await post('nodes/01/run?wait=1', { expectedRevision: (await read()).revision });
  assert.equal(first.status, 200, await first.text());
  const original = await read();
  assert.equal(original.nodes[0].data.status, 'completed');
  assert.ok(original.nodes[0].data.takeHistory?.[0].inputFingerprint);
  assert.deepEqual(imageCalls.map(call => call.prompt), ['shot 01']);
  const reusablePath = await store.resolveAssetAbsolutePath(project.id, original.nodes[0].data.outputAssets![0].relativePath);
  imageCalls.length = 0;
  const jobsBeforeReview = studio.executor.listJobs(project.id).map(job => job.id);
  const scope = { all: true, expectedRevision: original.revision };
  const review = async () => {
    const response = await post('run-review', scope);
    const result = await response.json() as RunReview;
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const plan = await review();
  assert.deepEqual(plan.rows.map(row => [row.id, row.state, row.reason]), [
    ['01', 'reuse', undefined], ['02', 'blocked', 'spec'], ['03', 'blocked', 'reference'], ['04', 'run', undefined],
  ]);
  const selections = {
    '02': plan.rows[1].choices.findIndex(choice => choice.durationSec === 5 && choice.resolution === '720p'),
    '03': plan.rows[2].choices.findIndex(choice => choice.model === editor && choice.mode === 'image-to-image'),
  };
  assert.ok(selections['02'] >= 0 && selections['03'] >= 0);
  const run = (picks: Record<string, number> = selections) => post('run?wait=1', {
    ...scope, confirmation: { signature: plan.signature, selections: picks },
  });
  const zeroDispatch = () => {
    assert.equal(imageCalls.length + videoCalls.length, 0);
    assert.deepEqual(studio.executor.listJobs(project.id).map(job => job.id), jobsBeforeReview);
  };
  return { studio, original, read, review, run, plan, post, selections, imageCalls, videoCalls, referencePath, zeroDispatch,
    models, reusablePath, editPrompt: () => store.updateNode(project.id, canvas.id, '04', { data: { prompt: 'revised shot 04' } }) };
}

test('four-shot review blocks partial repairs, reuses 01 and sends only the three approved requests without rewriting the graph', async t => {
  const { original, read, run, selections, imageCalls, videoCalls, referencePath, zeroDispatch } = await fourShots(t);
  for (const id of ['02', '03'] as const) {
    const response = await run({ [id]: selections[id] });
    assert.equal(response.status, 400, await response.text());
    zeroDispatch();
    assert.deepEqual(await read(), original);
  }

  const result = await run();
  assert.equal(result.status, 200, await result.text());
  assert.equal(imageCalls.length, 2);
  assert.equal(videoCalls.length, 1);
  const [clip] = videoCalls;
  assert.deepEqual([clip.prompt, clip.providerId, clip.model, clip.mode, clip.duration, clip.resolution],
    ['shot 02', providerId, video, 'text-to-video', 5, '720p']);
  const repaired = imageCalls.find(call => call.prompt === 'shot 03')!;
  assert.deepEqual([repaired.providerId, repaired.model, repaired.mode, repaired.referenceImages],
    [providerId, editor, 'image-to-image', [referencePath]]);
  const untouched = imageCalls.find(call => call.prompt === 'shot 04')!;
  assert.deepEqual([untouched.providerId, untouched.model, untouched.mode, untouched.referenceImages],
    [providerId, image, 'text-to-image', []]);

  assert.deepEqual([untouched.aspectRatio, untouched.resolution, untouched.extraParams?.seed], ['16:9', '2K', 42]);

  const saved = await read();
  assert.deepEqual(saved.nodes[0], original.nodes[0]);
  assert.deepEqual(saved.edges, original.edges);
  assert.deepEqual(await readFile(referencePath), makeValidPng(50, 90, 120));
  for (const [i, node] of saved.nodes.entries()) {
    const { data } = node;
    assert.equal(data.status, 'completed');
    assert.equal(data.takeHistory?.length, 1);
    for (const key of ['model', 'mode', 'providerId', 'prompt', 'inputAssets', 'durationSec', 'resolution', 'aspectRatio', 'seed'] as const) {
      assert.deepEqual(data[key], original.nodes[i].data[key], node.id + ' · ' + key);
    }
  }
  const clipTake = saved.nodes[1].data.takeHistory![0];
  assert.deepEqual([clipTake.durationSec, clipTake.resolution], [5, '720p']);
  const editTake = saved.nodes[2].data.takeHistory![0];
  assert.deepEqual([editTake.modelId, editTake.mode], [editor, 'image-to-image']);
});

test('four-shot review requires fresh confirmation after same-path reference replacement, catalog change or a concurrent edit', async t => {
  const { read, review, run, plan, referencePath, models, original, editPrompt, zeroDispatch } = await fourShots(t);
  const source = await readFile(referencePath);
  await writeFile(referencePath, makeValidPng(99, 90, 120));
  assert.notEqual((await review()).signature, plan.signature);
  assert.equal((await run()).status, 400);
  zeroDispatch();
  await writeFile(referencePath, source);
  assert.equal((await review()).signature, plan.signature);

  const edit = models.find(model => model.id === editor)!;
  edit.available = false;
  const changed = await review();
  assert.notEqual(changed.signature, plan.signature);
  assert.deepEqual(changed.rows[2].choices, []);
  assert.equal((await run()).status, 400);
  zeroDispatch();
  delete edit.available;
  assert.equal((await review()).signature, plan.signature);
  assert.deepEqual(await read(), original);

  await editPrompt();
  const current = await read();
  assert.notEqual(current.revision, original.revision);
  assert.equal((await run()).status, 409);
  assert.deepEqual(await read(), current);
  zeroDispatch();
});

test('four-shot review never silently adds a fourth request when the reusable take changes on disk', async t => {
  const { review, plan, run, reusablePath, zeroDispatch } = await fourShots(t);
  // Both images decode successfully. An existence or decodability check alone cannot establish reuse.
  await writeFile(reusablePath, makeValidPng(70, 80, 90));
  const changed = await review();
  assert.equal(changed.rows[0].state, 'run');
  assert.notEqual(changed.signature, plan.signature);
  assert.equal((await run()).status, 400);
  zeroDispatch();
});

test('OPEND-7349: focusing an invalid video preserves saved specs for the next run review', async t => {
  const executablePath = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!existsSync(executablePath) || !existsSync('web/dist/index.html')) return t.skip('Requires Chrome and built web/dist');
  const { studio, original, zeroDispatch, read } = await fourShots(t);
  await studio.store.updateNode(original.projectId, original.id, '02', { data: { prompt: '' } });
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath, args: ['--no-sandbox'] });
  {
    const page = await browser.newPage();
    page.setDefaultTimeout(5500);
    await page.goto(url + buildWorkspacePath(original.projectId, 'canvas', original.id), { waitUntil: 'networkidle2' });
    await page.click('.otv-bar-run-btn');
    await page.waitForSelector('.react-flow__node.selected[data-id="02"]');
    await page.focus('.otv-dock-prompt-input');
    await page.keyboard.sendCharacter('Sunset');
    await page.click('.otv-bar-run-btn');
    await page.waitForSelector('[data-testid="run-review"]');
    const saved = (await read()).nodes[1].data;
    assert.equal(saved.prompt, 'Sunset');
    assert.deepEqual([saved.durationSec, saved.resolution], [8, '1080p']);
    assert.ok(await page.$('[data-testid="review-choice-02"]'));
    zeroDispatch();
  }
});

test('OPEND-7140 browser walks through all four shots and can cancel and recheck', async t => {
  const executablePath = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!existsSync(executablePath) || !existsSync('web/dist/index.html')) return t.skip('Requires Chrome and built web/dist');
  const { studio, original, imageCalls, videoCalls, zeroDispatch, read } = await fourShots(t);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath, args: ['--no-sandbox'] });
  {
    const page = await browser.newPage();
    const extraDialogs: string[] = [];
    page.on('dialog', async dialog => {
      extraDialogs.push(dialog.message());
      await dialog.dismiss();
    });
    let submitted: Record<string, { durationSec: number; resolution: string }> | undefined;
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/canvases/' + original.id + '/run')) {
        submitted = JSON.parse(request.postData() ?? '{}').expectedVideoSpecs;
      }
    });
    page.setDefaultTimeout(5500);
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(url + buildWorkspacePath(original.projectId, 'canvas', original.id));
    const click = (selector: string) => page.locator(selector).click();
    const open = async () => {
      await click('.otv-bar-run-btn');
      await page.waitForSelector('[data-testid="run-review"]', { visible: true });
    };
    const choose = async (id: string, text: string) => {
      await click('[data-testid="review-choice-' + id + '"]');
      const options = '[data-testid^="review-choice-' + id + '-option-"]';
      await page.waitForSelector(options, { visible: true });
      const choice = await page.$$eval(options, (items, label) =>
        items.find(item => item.textContent?.includes(label))?.getAttribute('data-testid'), text);
      assert.ok(choice, 'Expected ' + text + ' in the open menu');
      await click('[data-testid="' + choice + '"]');
    };
    const submit = '[data-testid="review-run"]';
    const disabled = () => page.$eval(submit, el => (el as HTMLButtonElement).disabled);
    await open();
    assert.equal(await disabled(), true);
    await choose('02', '720p');
    assert.equal(await disabled(), true);
    zeroDispatch();
    await click('[data-testid="review-cancel"]');
    await page.waitForSelector(submit, {hidden: true});
    zeroDispatch();
    await open();
    assert.equal(await page.$$eval('.otv-run-row[data-state="blocked"]', el => el.length), 2);
    await choose('02', '10');
    await choose('03', '/edit');
    assert.equal(await disabled(), false);
    await click(submit);
    await page.waitForFunction(() => !document.querySelector('[data-testid="run-review"]'));
    // Dispatch precedes file probing and persistence. Wait for the terminal workflow before teardown.
    const completed = () => studio.executor.listJobs(original.projectId)
      .some(job => job.kind === 'workflow' && job.status === 'completed');
    for (let i = 0; i < 120 && !completed(); i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(completed());
    assert.deepEqual(extraDialogs, []);
    assert.deepEqual(submitted?.['02'], { durationSec: 10, resolution: '720p' });
    assert.equal(videoCalls[0].duration, 10);
    assert.ok((await read()).nodes.every(n => n.data.status === 'completed'));
    assert.equal(imageCalls.length, 2);
    assert.equal(videoCalls.length, 1);
  }
});

test('single shot uses only its reviewed choice and rejects additional unreviewed fields', async t => {
  const { studio, original, videoCalls, zeroDispatch, read } = await fourShots(t);
  const prefix = `/api/projects/${original.projectId}/canvases/${original.id}/`;
  const post = (route: string, patch: object) => studio.app.request(prefix + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedRevision: original.revision, ...patch }),
  });
  const review = await (await post('run-review', { nodeIds: ['02'] })).json() as RunReview;
  const confirmation = { signature: review.signature, selections: { '02': 0 } };
  const endpoint = 'nodes/02/run?wait=1';
  assert.equal((await post(endpoint, { confirmation, prompt: 'changed' })).status, 400);
  zeroDispatch();
  const res = await post(endpoint, { confirmation });
  assert.equal(res.status, 200, await res.text());
  assert.equal(videoCalls.length, 1);
  assert.equal(videoCalls[0].duration, 5);
  assert.equal(videoCalls[0].resolution, '720p');
  const saved = (await read()).nodes[1];
  assert.equal(saved.data.durationSec, 8);
  assert.equal(saved.data.resolution, '1080p');
});

test('review uses the last verified take when a legacy selection has no index', async t => {
  const { studio, original, read } = await fourShots(t);
  const nodes = structuredClone(original.nodes);
  delete nodes[0].data.activeTakeIndex;
  await studio.store.updateCanvas(original.projectId, original.id, { nodes });
  const res = await studio.app.request(`/api/projects/${original.projectId}/canvases/${original.id}/run-review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ all: true, expectedRevision: (await read()).revision }),
  });
  const review = await res.json() as RunReview;
  assert.equal(review.rows[0].state, 'reuse');
});

test('a missing upstream output is only required when its owner is outside the run', async t => {
  const { studio, original, read, reusablePath, zeroDispatch } = await fourShots(t);
  await studio.store.updateCanvas(original.projectId, original.id, {
    edges: [{ id: 'ref', source: '01', target: '03' }],
  });
  await rm(reusablePath);
  const url = `/api/projects/${original.projectId}/canvases/${original.id}/run-review`;
  const expectedRevision = (await read()).revision;
  const check = (scope: object) => studio.app.request(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...scope, expectedRevision }),
  });
  const all = await check({ all: true });
  assert.equal(all.status, 200);
  assert.equal(((await all.json()) as RunReview).rows[0].state, 'run');
  assert.equal((await check({ nodeIds: ['03'] })).status, 400);
  zeroDispatch();
});

test('a same-path replacement during generation cannot become the input of the completed take', async t => {
  const replacement = makeValidPng(64, 32, 4);
  const { studio, original, read, referencePath } = await fourShots(t, path => writeFile(path, replacement));
  const initial = await readFile(referencePath);
  await studio.store.updateNode(original.projectId, original.id, '03', { data: { model: editor, mode: 'image-to-image' } });
  await studio.executor.runNode(original.projectId, original.id, '03');
  assert.deepEqual(await readFile(referencePath), replacement);
  const expectedRevision = (await read()).revision;
  const review = async () => {
    const res = await studio.app.request(`/api/projects/${original.projectId}/canvases/${original.id}/run-review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeIds: ['03'], expectedRevision }),
    });
    assert.equal(res.status, 200);
    return (await res.json() as RunReview).rows[0].state;
  };
  assert.equal(await review(), 'run');
  await writeFile(referencePath, initial);
  assert.equal(await review(), 'reuse');
});

test('a legacy reference is checked and dispatched from its owner even with a same-path local file', async t => {
  const { studio, original, read, referencePath, imageCalls, zeroDispatch } = await fourShots(t);
  const { project: source } = await studio.store.createProject({ name: 'Library' });
  const nodes = structuredClone(original.nodes);
  const asset = nodes[2].data.inputAssets![0];
  asset.sourceProjectId = source.id;
  const ownerPath = await studio.store.resolveAssetAbsolutePath(source.id, asset.relativePath);
  await writeFile(ownerPath, makeValidPng(90, 50, 4));
  await studio.store.updateCanvas(original.projectId, original.id, { nodes });
  const expectedRevision = (await read()).revision;
  const post = (route: string, body: object) => studio.app.request(
    `/api/projects/${original.projectId}/canvases/${original.id}/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, expectedRevision }),
    });
  const check = async () => await (await post('run-review', { nodeIds: ['03'] })).json() as RunReview;
  const plan = await check();
  await writeFile(referencePath, makeValidPng(32, 64, 4));
  assert.equal((await check()).signature, plan.signature);
  await writeFile(ownerPath, makeValidPng(64, 32, 4));
  const updated = await check();
  assert.notEqual(updated.signature, plan.signature);
  const run = (signature: string) => post('nodes/03/run?wait=1', { confirmation: { signature, selections: { '03': 0 } } });
  assert.equal((await run(plan.signature)).status, 400);
  zeroDispatch();
  const result = await run(updated.signature);
  assert.equal(result.status, 200, await result.text());
  assert.deepEqual(imageCalls[0].referenceImages, [ownerPath]);
});

test('mixed HTTP confirmation preserves the compatible image policy from the review', async t => {
  const { studio, original, post, models } = await fourShots(t);
  const { store, providers, executor } = studio;
  const channel = { id: 'studio', kind: 'openai-compatible', name: 'Studio', enabled: true, baseUrl: 'https://studio.invalid/v1' };
  t.mock.method(providers, 'listProviders', async () => [channel]);
  models.push({ ...models[1], id: 'scene', providerId: channel.id, providerKind: 'openai-compatible',
    supportedModes: ['text-to-image'], categories: ['TEXT-TO-IMAGE'], supportsReferenceImages: false });
  await store.updateProject(original.projectId, { entities: [{ id: 'hero', kind: 'character', name: 'Hero', description: '',
    visualPrompt: 'red coat', refAssetPath: 'https://example.invalid/ignored.png' }] });
  const shot = original.nodes[3];
  Object.assign(shot.data, { model: 'scene', providerId: channel.id });
  const canvas = await store.updateCanvas(original.projectId, original.id, {
    nodes: [original.nodes[1], shot], consistencyLock: { locked: true, characterIds: ['hero'] },
  });
  const scope = { all: true, expectedRevision: canvas.revision };
  const response = await post('run-review', scope);
  const result = await response.json() as RunReview;
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.deepEqual(result.rows.map(row => row.state), ['blocked', 'run']);
  assert.ok(result.rows[0].choices.length);
  const dispatch = t.mock.method(executor, 'runWorkflow', async () => ({ canvas }));
  const confirmed = await post('run?wait=1', { ...scope, confirmation: { signature: result.signature, selections: { '02': 0 } } });
  assert.equal(confirmed.status, 200, await confirmed.text());
  assert.equal(dispatch.mock.callCount(), 1);
});
