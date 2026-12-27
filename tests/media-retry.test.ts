import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { captureRunInputs, fingerprint } from '../server/workflows/run-review.ts';
import { imageLedger } from '../server/workflows/image-batches.ts';
import { test } from 'node:test';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';
import { setup } from './fixtures/media-retry.ts';

for (const kind of ['video', 'image'] as const) {
  for (const index of [0, 1, 2]) {
    test(kind + ' resumes after reopening at item ' + index + ' and charges only the displayed count', async t => {
      const { args, keys, fault, clear, submit, view, choose, reopen, state } = await setup(t, kind);
      fault(index);
      assert.ok(!(await submit()).ok);
      clear();
      const before = await view();
      assert.equal(before?.state, 'partial');
      assert.equal(before.remaining, 3 - index);
      const choice = await choose();
      const count = state.requests.length;
      const result = await reopen().runNode(...args, { mediaChoice: choice });
      assert.equal(result.node.data.outputAssets?.length, 3);
      assert.equal(state.requests.length - count, before.remaining);
      const id = keys()[0]!.split('-b0-')[0];
      const expected = [0, 1, 2].map(i => id + '-b' + i + '-r0');
      expected.splice(index + 1, 0, id + '-b' + index + '-r1');
      assert.equal((await submit(choice)).status, 409);
      assert.equal(await view(), null);
      assert.deepEqual(keys(), expected);
    });
  }

  test(kind + ' recovery replays only the unknown item with the same bytes', async t => {
    const { state, fault, clear, submit, choose, view, keys } = await setup(t, kind);
    fault(1, true);
    assert.ok(!(await submit()).ok);
    clear();
    assert.equal((await view())?.state, 'retry');
    assert.equal((await submit(await choose())).status, 409);
    assert.equal((await submit(await choose('recover'))).status, 200);
    assert.equal((await view())?.remaining, 1);
    assert.deepEqual(state.requests[1], state.requests[2]);
    assert.equal((await submit(await choose())).status, 200);
    const id = keys()[0]!.split('-b0-')[0];
    assert.deepEqual(keys(), ['-b0-r0', '-b1-r0', '-b1-r0', '-b2-r0'].map(k => id + k));
  });
}

for (const kind of ['video', 'image'] as const) {
  test(kind + ' will not reuse a stale choice after an edit, and preserves the earlier take', async t => {
    const { args, store, view, keys, fault, clear, submit, choose } = await setup(t, kind, 2);
    fault(1);
    assert.ok(!(await submit()).ok);
    clear();
    const first = keys()[0]!.split('-b0-')[0];
    const old = await choose();
    const [take] = (await store.getCanvas(args[0], args[1])).nodes[0].data.takeHistory!;
    for (const patch of [{ prompt: 'sunset' }, { batchCount: 3 }, { resolution: '720p' }, { model: 'another' }]) {
      const current = (await store.getCanvas(args[0], args[1])).nodes[0];
      await store.updateNode(...args, { data: patch });
      assert.equal((await view())?.state, 'changed');
      await store.updateNode(...args, { data: current.data });
    }
    await store.updateNode(...args, { data: { prompt: 'blue hour' } });
    assert.equal((await submit(old)).status, 409);
    assert.equal((await submit(await choose('all'))).status, 200);
    const next = keys()[2]!.split('-b0-')[0];
    assert.notEqual(first, next);
    assert.deepEqual(keys(), [first + '-b0-r0', first + '-b1-r0', next + '-b0-r0', next + '-b1-r0']);
    assert.equal((await store.getCanvas(args[0], args[1])).nodes[0].data.takeHistory![0].id, take.id);
  });

  test(kind + ' two windows, a second refusal and a cancelled fill never resubmit a saved slot', async t => {
    const { args, state, keys, fault, clear, submit, choose, view, reopen } = await setup(t, kind, 4);
    fault(1);
    assert.ok(!(await submit()).ok);
    clear();
    const stale = await choose();
    const before = keys()[0]!.split('-b0-')[0];
    const entered = Promise.withResolvers<void>();
    const controller = new AbortController();
    const accepted = () => { entered.resolve(); };
    state.onVideoAccepted = state.onImageSubmitted = accepted;
    const owner = reopen().runNode(...args, { mediaChoice: stale, signal: controller.signal });
    await Promise.race([entered.promise, owner.then(() => assert.fail('No request'))]);
    await assert.rejects(reopen().runNode(...args, { mediaChoice: stale }), /busy/i);
    controller.abort();
    await assert.rejects(owner);
    clear();
    assert.equal((await view())?.state, 'lookup');
    assert.equal((await submit(stale)).status, 409);
    assert.equal((await submit(await choose('recover'))).status, 200);
    assert.equal((await view())?.remaining, 2);
    state.faultHandler = ({ idempotencyKey }) => idempotencyKey?.endsWith('-b3-r0')
      ? { status: 422, body: { error: 'refused' } } : undefined;
    state.onImageSubmitted = () => { state.imageFault = { status: 429, body: { code: 'rate_limited' } }; };
    assert.ok(!(await submit(await choose())).ok);
    assert.equal((await view())?.remaining, 1);
    clear();
    assert.equal((await submit(await choose())).status, 200);
    assert.deepEqual(keys(), ['-b0-r0', '-b1-r0', '-b1-r1', '-b2-r0', '-b3-r0', '-b3-r1'].map(k => before + k));
  });

  test(kind + ' explicitly regenerating all items starts new keys even without an edit', async t => {
    const { keys, fault, clear, submit, choose } = await setup(t, kind, 2);
    fault(1);
    await submit();
    clear();
    assert.equal((await submit(await choose('all'))).status, 200);
    const [first, , next] = keys().map(key => key!.split('-b0-')[0]);
    assert.notEqual(first, next);
    assert.deepEqual(keys(), [first + '-b0-r0', first + '-b1-r0', next + '-b0-r0', next + '-b1-r0']);
  });
}

test('reading both ledgers for one node id never places an order or mixes the results', async t => {
  const { state, project, args, store, fault, clear, submit, view, choose, keys } = await setup(t, 'video', 2);
  fault(1);
  await submit();
  clear();
  const video = (await store.getCanvas(args[0], args[1])).nodes[0];
  const original = await choose();
  const image = { ...video, type: 'image' as const, data: {
    label: 'Image', nodeType: 'image' as const, status: 'idle' as const, model: 'opendesign:nano-banana-3',
    providerId: 'opendesign-account', prompt: 'original', mode: 'text-to-image', batchCount: 2,
  } };
  await store.updateCanvas(project.id, args[1], { nodes: [image] });
  assert.equal(await view(), null);
  fault(1);
  await submit();
  clear();
  const images = await choose();
  assert.equal((await submit(original)).status, 409);
  assert.equal((await submit(images)).status, 200);
  await store.updateCanvas(project.id, args[1], { nodes: [video] });
  assert.equal((await submit(images)).status, 409);
  assert.deepEqual(await choose(), original);
  assert.equal((await submit(original)).status, 200);
  const [v, , i] = keys().map(key => key!.split('-b0-')[0]);
  assert.notEqual(v, i);
  assert.deepEqual(keys(), [v + '-b0-r0', v + '-b1-r0', i + '-b0-r0', i + '-b1-r0', i + '-b1-r1', v + '-b1-r1']);
  assert.equal(state.imageTasks, 2);
});

test('a lost video connection never rotates a key after expiry or an account switch', async t => {
  const { project, state, submit, choose, view, keys } = await setup(t, 'video', 2);
  state.faultHandler = () => ({ status: 0, body: undefined });
  assert.ok(!(await submit()).ok);
  const original = await choose('recover');
  const file = path.join(project.rootDir, 'project.json');
  const disk = JSON.parse(await readFile(file, 'utf8'));
  const item = disk.videoOrders[0].batch;
  assert.equal((await view())?.state, 'retry');
  const time = item.firstSubmittedAt;
  item.firstSubmittedAt -= 86_400_000;
  await writeFile(file, JSON.stringify(disk));
  assert.equal((await view())?.state, 'expired');
  assert.equal((await submit(original)).status, 409);
  assert.equal((await submit(await choose('all'))).status, 409);
  item.firstSubmittedAt = time;
  await writeFile(file, JSON.stringify(disk));
  await state.switchAccount();
  assert.equal((await view())?.state, 'check');
  assert.ok(!(await submit(original)).ok);
  assert.deepEqual(keys(), [item.id + '-b0-r0']);
});

test('unknown images require the original workspace and cannot be filled after expiry', async t => {
  const { args, project, state, studio, submit, choose, view, keys, fault, clear } = await setup(t, 'image', 2);
  fault(0, true);
  assert.ok(!(await submit()).ok);
  clear();
  const original = await choose('recover');
  const db = new DatabaseSync(imageLedger(project.rootDir, args[1], args[2]));
  try {
    const { id } = db.prepare('SELECT id FROM batches').get()!;
    db.prepare("UPDATE batches SET data=json_set(data,'$.items[0].firstSubmittedAt',?)").run(Date.now() - 86_400_000);
    assert.equal((await view())?.state, 'expired');
    assert.equal((await submit(original)).status, 409);
    assert.equal((await submit(await choose())).status, 409);
    state.workspace = 'other';
    await studio.providers.getAccountStatus(true);
    assert.equal((await view())?.state, 'check');
    assert.equal((await submit(await choose('recover'))).status, 409);
    assert.deepEqual(keys(), [id + '-b0-r0']);
  } finally { db.close(); }
});

test('a charged video failure never permits regeneration under another account', async t => {
  const { state, submit, choose, view, keys } = await setup(t, 'video', 2);
  state.pollHandler = () => ({ status: 'failed', actual_cost_usd: 0.26 });
  assert.ok(!(await submit()).ok);
  await state.switchAccount();
  assert.equal((await view())?.state, 'check');
  assert.equal((await submit(await choose())).status, 409);
  assert.equal((await submit(await choose('all'))).status, 409);
  assert.equal(keys().length, 1);
  assert.match(keys()[0]!, /-b0-r0$/);
});

test('a legacy order without a proven total stays untouched and missing choices cannot charge', async t => {
  const { args, store, project, app, url, keys, view } = await setup(t, 'video', 2);
  const legacy = { id: 'order', taskId: 'task', status: 'saved' as const, canvasId: args[1], nodeId: args[2],
    accountHash: 'previous', take: { id: 'legacy', modelId: 'opendesign:magi-2', prompt: 'original', createdAt: '' } };
  await store.addProjectCost(args[0], 0, legacy);
  const file = path.join(project.rootDir, 'project.json');
  const before = await readFile(file, 'utf8');
  assert.equal(await view(), null);
  assert.equal(await readFile(file, 'utf8'), before);
  const bad = await app.request(url + '/run-media?wait=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(bad.status, 400);
  assert.deepEqual(keys(), []);
});

test('disabled server has no retry endpoint or capability flag', async t => {
  const { app, url, keys } = await setup(t, 'image', 2, false);
  const health = await (await app.request('/api/health?media=0')).json() as object;
  assert.equal('mediaBatches' in health, false);
  assert.equal((await app.request(url + '/media-retry')).status, 404);
  assert.equal((await app.request(url + '/run-media', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404);
  assert.deepEqual(keys(), []);
});

for (const legacy of [false, true]) test('locked text-only batch fills only missing images, legacy=' + legacy, async t => {
  const { args, studio, store, fault, clear, submit, view, choose, state } = await setup(t, 'image');
  const [projectId, canvasId] = args;
  const models = await studio.providers.listModels({ providerId: 'opendesign-account', modality: 'image' });
  t.mock.method(studio.providers, 'listModels', async () => models.map(m => ({ ...m, supportedModes: ['text-to-image'], categories: ['TEXT-TO-IMAGE'], supportsReferenceImages: false })));
  const asset = await store.saveAssetBuffer(projectId, { buffer: VALID_PNG_BUFFER, filename: 'hero.png', kind: 'image' });
  const hero = { id: 'hero', kind: 'character' as const, name: 'Hero', description: '', visualPrompt: 'red coat', refAssetPath: asset.relativePath };
  await store.updateProject(projectId, { entities: [hero] });
  await store.updateCanvas(projectId, canvasId, { consistencyLock: { locked: true, characterIds: ['hero'] } });
  const project = await store.getProject(projectId);
  const canvas = await store.getCanvas(projectId, canvasId);
  const original = fingerprint(await captureRunInputs(store, project, canvas, canvas.nodes[0], undefined));
  fault(1);
  assert.equal((await submit()).ok, false);
  clear();
  if (legacy) {
    const db = new DatabaseSync(imageLedger(project.rootDir, canvasId, args[2]));
    try {
      db.prepare("UPDATE batches SET data=json_set(json_remove(data,'$.imagePolicy'),'$.inputFingerprint',?)").run(original);
    } finally { db.close(); }
  } else {
    t.mock.method(studio.providers, 'listModels', async () => []);
  }
  assert.equal((await view())?.state, 'partial');
  const choice = await choose();
  const file = await store.resolveAssetAbsolutePath(projectId, asset.relativePath);
  await writeFile(file, Buffer.concat([VALID_PNG_BUFFER, Buffer.from('changed')]));
  assert.equal((await view())?.state, legacy ? 'changed' : 'partial');
  await writeFile(file, VALID_PNG_BUFFER);
  await store.updateProject(projectId, { entities: [{ ...hero, visualPrompt: 'blue coat' }] });
  assert.equal((await view())?.state, 'changed');
  assert.equal((await submit(choice)).status, 409);
  await store.updateProject(projectId, { entities: [hero] });
  const count = state.requests.length;
  assert.equal((await submit(await choose())).status, 200);
  assert.equal(state.requests.length - count, 2);
});

test('redo all with a confirmed editor rechecks both direct and locked images', async t => {
  const { args, store, fault, clear, submit, choose, app, url, state } = await setup(t, 'image', 3, true, true);
  const [projectId, canvasId] = args;
  const asset = (filename: string) => store.saveAssetBuffer(projectId, { buffer: VALID_PNG_BUFFER, filename, kind: 'image' });
  const locked = await asset('hero.png');
  await store.updateProject(projectId, { entities: [{ id: 'hero', kind: 'character', name: 'Hero', description: '',
    visualPrompt: 'red coat', refAssetPath: locked.relativePath }] });
  await store.updateCanvas(projectId, canvasId, { consistencyLock: { locked: true, characterIds: ['hero'] } });
  fault(1);
  assert.equal((await submit()).ok, false);
  clear();
  await store.updateNode(...args, { data: { inputAssets: [await asset('style.png')] } });
  const expectedRevision = (await store.getCanvas(projectId, canvasId)).revision;
  const post = (endpoint: string, body: object) => app.request(endpoint, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision, ...body }) });
  const response = await post(url.split('/nodes/')[0] + '/run-review', { nodeIds: ['shot'] });
  const review = await response.json() as import('../shared/run-review.ts').RunReview;
  assert.equal(review.rows[0].choices[0]?.model, 'opendesign:custom');
  const count = state.requests.length;
  const result = await post(url + '/run-media?wait=1', { mediaChoice: await choose('all'),
    confirmation: { signature: review.signature, selections: { shot: 0 } } });
  assert.equal(result.status, 200, await result.text());
  assert.equal(state.requests.length - count, 3);
  for (const request of state.requests.slice(count)) {
    assert.equal(request.url, '/api/v1/media/images/edits');
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'custom');
    assert.equal(body.images.length, 2);
  }
});
