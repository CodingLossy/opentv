import { createHash } from 'node:crypto';
import { captureRunInputs, reviewRun, takeFingerprints } from '../server/workflows/run-review.ts';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { imageLedger, readImageBatches } from '../server/workflows/image-batches.ts';
import { test } from 'node:test';
import { setup } from './fixtures/media-retry.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';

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

async function useMainFingerprint({ args, store, project }: Awaited<ReturnType<typeof setup>>) {
  const ids = [args[0], args[1]] as const;
  // Main hashed direct wires only, in persisted edge order.
  const canvas = await store.getCanvas(...ids);
  const node = canvas.nodes[0];
  const { inputs, aspectRatio, entities, lock, files } = await captureRunInputs(store, project, canvas, node, undefined);
  const wires = canvas.edges.filter(edge => edge.target === node.id).map(edge => {
    const data = canvas.nodes.find(n => n.id === edge.source)!.data;
    return [edge, data.activeTakeIndex, data.outputText, data.outputAssets, data.prompt];
  });
  const legacy = createHash('sha256').update(JSON.stringify([...args, inputs, wires, aspectRatio, entities, lock, files])).digest('hex');
  const db = new DatabaseSync(imageLedger(project.rootDir, args[1], args[2]));
  try {
    db.prepare("UPDATE batches SET data=json_set(data,'$.inputFingerprint',?)").run(legacy);
  } finally { db.close(); }
  return legacy;
}

for (const scenario of ['partial batch', 'recovered take', 'legacy recovery', 'edit before legacy recovery']) {
  test(`rewiring character instructions invalidates reuse (${scenario})`, async t => {
    const recover = scenario !== 'partial batch';
    const editBeforeRecovery = scenario === 'edit before legacy recovery';
    const f = await setup(t, 'image', 2);
    const { store, args, state } = f;
    const ids = [args[0], args[1]] as const;
    const { node: script } = await store.addNode(...ids, { type: 'script', data: {
      mode: 'manual', prompt: 'Portrait', storyIdea: 'Story',
      scriptShots: [{ id: '1', index: 1, title: 'Arrival', durationSec: 5, scene: 'Station', visualPrompt: 'Train' }],
    } });
    await store.connectNodes(...ids, { source: script.id, target: args[2], targetHandle: 'prompt', sourceHandle: 'out_text' });
    const { node: character } = await store.addNode(...ids, { type: 'text', data: { prompt: 'Hero in a red coat' } });
    const review = async () => (await reviewRun(store, ...ids, { nodeIds: [args[2]] },
      (await store.getCanvas(...ids)).revision!, [], () => true, f.studio.providers)).rows[0].state;
    if (recover) state.onImageSubmitted = () => { state.imagePollUnauthorized = state.imageTasks === 2; };
    else f.fault(1);
    assert.ok(!(await f.submit()).ok);
    f.clear();
    state.imagePollUnauthorized = false;
    if (scenario.includes('legacy')) await useMainFingerprint(f);
    const choice = await f.choose(recover ? 'recover' : 'fill');
    if (recover && !editBeforeRecovery) {
      assert.equal((await f.submit(choice)).status, 200);
      assert.equal(await review(), 'reuse');
    } else if (!recover) assert.equal((await f.view())?.state, 'partial');
    const keys = f.keys();
    await store.connectNodes(...ids, { source: character.id, target: script.id, sourceHandle: 'out_text', targetHandle: 'prompt' });
    if (editBeforeRecovery) {
      assert.equal((await f.submit(choice)).status, 409);
      assert.equal((await f.submit(await f.choose('recover'))).status, 200);
    }
    if (recover) assert.equal(await review(), 'run');
    else {
      assert.equal((await f.view())?.state, 'changed');
      assert.equal((await f.submit(choice)).status, 409);
    }
    assert.deepEqual(f.keys(), keys);
  });
}

test('reordering character instructions invalidates a fill before dispatch', async t => {
  const f = await setup(t, 'image', 2);
  const { store, args } = f;
  const ids = [args[0], args[1]] as const;
  for (const prompt of ['Hero in red', 'Partner in blue']) {
    const { node } = await store.addNode(...ids, { type: 'text', data: { prompt } });
    await store.connectNodes(...ids, { source: node.id, target: args[2], sourceHandle: 'out_text', targetHandle: 'prompt' });
  }
  f.fault(1);
  assert.ok(!(await f.submit()).ok);
  f.clear();
  assert.match(f.state.requests[0].body, /Hero in red.*Partner in blue/s);
  const choice = await f.choose();
  const keys = f.keys();
  const canvas = await store.getCanvas(...ids);
  await store.updateCanvas(...ids, { nodes: canvas.nodes.reverse() });
  assert.equal((await f.view())?.state, 'changed');
  assert.equal((await f.submit(choice)).status, 409);
  assert.deepEqual(f.keys(), keys);
});

async function connectInstructions({ args, store }: Awaited<ReturnType<typeof setup>>, prompts: string[]) {
  const ids = [args[0], args[1]] as const;
  for (const prompt of prompts) {
    const { node } = await store.addNode(...ids, prompts.length === 1 ? { type: 'script', data: {
      mode: 'manual', prompt, storyIdea: 'Story',
      scriptShots: [{ id: '1', index: 1, title: 'Arrival', durationSec: 5, scene: 'Station', visualPrompt: 'Train' }],
    } } : { type: 'text', data: { prompt } });
    await store.connectNodes(...ids, { source: node.id, target: args[2], sourceHandle: 'out_text', targetHandle: 'prompt' });
  }
}

// First submissions recorded with main (975ae0f). The batch input key also
// includes random project and wire IDs, so useMainFingerprint rebuilds it.
for (const { prompts, requestFingerprint } of [
  { prompts: ['North', 'South'], requestFingerprint: 'ea3d7d120a81bc1a1f758bc087ba7a5337f2f844177dc587e9c3392a35d2931f' },
  { prompts: ['Storyboard'], requestFingerprint: '9f9d6324f6deef2634d95ef2833a6e0af60804f2142cdba575e4e5c9d3f2a6ac' },
]) {
  for (const scenario of ['single', 'batch', 'lookup', 'changed', 'missing fingerprint']) {
    test(`main first image recovery (${prompts}, ${scenario})`, async t => {
      const single = scenario === 'single';
      const lookup = scenario === 'lookup';
      const f = await setup(t, 'image', single ? 1 : 4);
      const { args, store, state } = f;
      const ids = [args[0], args[1]] as const;
      await connectInstructions(f, prompts);
      if (lookup) state.imagePollUnauthorized = true;
      else f.fault(0, true);
      assert.ok(!(await f.submit()).ok);
      f.clear();
      state.imagePollUnauthorized = false;
      await useMainFingerprint(f);
      const canvas = await store.getCanvas(...ids);
      assert.ok(!canvas.nodes[0].data.takeHistory?.length);
      assert.equal(state.requests.length, 1);
      const [first] = state.requests;
      const file = imageLedger(f.project.rootDir, args[1], args[2]);
      const original = readImageBatches(file)[0].items[0];
      assert.equal(original.requestFingerprint, requestFingerprint);
      assert.equal(original.key, first.key);
      if (scenario === 'changed' || scenario === 'missing fingerprint') {
        if (scenario === 'missing fingerprint') {
          const db = new DatabaseSync(file);
          try { db.exec("UPDATE batches SET data=json_remove(data,'$.items[0].requestFingerprint')"); }
          finally { db.close(); }
        } else if (prompts.length === 1) {
          const { node } = await store.addNode(...ids, { type: 'text', data: { prompt: 'New character' } });
          await store.connectNodes(...ids, { source: node.id, target: canvas.nodes[1].id, sourceHandle: 'out_text', targetHandle: 'prompt' });
        } else await store.updateCanvas(...ids, { nodes: canvas.nodes.reverse() });
        assert.equal((await f.view())?.state, 'check');
        assert.equal((await f.submit(await f.choose('recover'))).status, 409);
        assert.deepEqual(state.requests, [first]);
        return;
      }
      const recover = async () => single ? undefined : f.choose('recover');
      if (!lookup) {
        f.fault(0, true);
        await assert.rejects(f.reopen().runNode(...args, { mediaChoice: await recover() }));
        f.clear();
        assert.deepEqual(state.requests, [first, first]);
      }
      assert.equal((await f.submit(await recover())).status, 200);
      const attempts = lookup ? [first] : [first, first, first];
      assert.deepEqual(state.requests, attempts);
      assert.equal(readImageBatches(file)[0].items[0].firstSubmittedAt, original.firstSubmittedAt);
      if (single) return;
      assert.equal((await f.view())?.state, 'partial');
      assert.equal((await f.view())?.remaining, 3);
      const result = await f.reopen().runNode(...args, { mediaChoice: await f.choose() });
      assert.equal(result.node.data.outputAssets?.length, 4);
      assert.deepEqual(f.keys(), [...attempts.map(r => r.key),
        ...[1, 2, 3].map(i => first.key!.replace('-b0-', '-b' + i + '-'))]);
    });
  }
}

for (const prompts of [['North', 'South'], ['North', 'North'], ['Long'.repeat(1500), 'South'], ['Storyboard']]) {
  test(`main saves reusable instructions and fills one missing image (${prompts.map(p => p.slice(0, 8))})`, async t => {
    const f = await setup(t, 'image', 2);
    const { args, project, store } = f;
    const ids = [args[0], args[1]] as const;
    await connectInstructions(f, prompts);
    f.fault(1);
    assert.ok(!(await f.submit()).ok);
    f.clear();
    const legacy = await useMainFingerprint(f);
    const partial = (await store.getCanvas(...ids)).nodes[0].data.takeHistory!;
    const submitted = partial[0].prompt;
    for (const prompt of [' ', submitted.slice(0, -1)]) {
      await store.updateNode(...args, { data: { takeHistory: [{ ...partial[0], prompt }] } });
      assert.equal((await f.view())?.state, 'changed');
    }
    await store.updateNode(...args, { data: { takeHistory: partial } });
    const count = f.keys().length;
    assert.equal((await f.view())?.state, 'partial');
    assert.equal((await f.view())?.remaining, 1);
    await f.reopen().runNode(...args, { mediaChoice: await f.choose() });
    assert.equal(f.keys().length, count + 1);
    const data = (await store.getCanvas(...ids)).nodes[0].data;
    const takeHistory = data.takeHistory!;
    const take = takeHistory.at(-1)!;
    Object.assign(take, await takeFingerprints(store, project.id, legacy, data.outputAssets!, undefined));
    const review = async () => (await reviewRun(store, ...ids, { nodeIds: [args[2]] },
      (await store.getCanvas(...ids)).revision!, [], () => true, f.studio.providers)).rows[0].state;
    await store.updateNode(...args, { data: { takeHistory } });
    assert.equal(await review(), 'reuse');
    take.prompt = '';
    await store.updateNode(...args, { data: { takeHistory } });
    assert.equal(await review(), 'run');
  });
}

test('changing a repaired character selection invalidates a pending fill', async t => {
  const f = await setup(t, 'image', 2);
  const { args, store } = f;
  const select = (selected: string) => store.updateProject(args[0], { entities: ['Lee', 'Sam'].map(name => ({
    name, id: name, description: '', kind: 'character' as const, visualPrompt: 'red coat',
    lockRecovery: { legacyId: 'shared', shots: name === selected ? [{ canvasId: args[1], nodeId: args[2] }] : [] },
  })) });
  await select('Lee');
  await store.updateCanvas(args[0], args[1], { consistencyLock: { locked: true, characterIds: ['shared'] } });
  f.fault(1);
  assert.ok(!(await f.submit()).ok);
  f.clear();
  assert.match(f.state.requests[0].body, /Lee: red coat/);
  const choice = await f.choose();
  const keys = f.keys();
  await select('Sam');
  assert.equal((await f.view())?.state, 'changed');
  assert.equal((await f.submit(choice)).status, 409);
  assert.deepEqual(f.keys(), keys);
});

for (const scenario of ['fill', 'replay', 'missing prompt', 'changed text', 'wrong prompt', 'wrong endpoint']) {
  test(`main saved an empty prompt after looking up image one (${scenario})`, async t => {
    const f = await setup(t, 'image', 4);
    const { args, store, state } = f;
    const ids = [args[0], args[1]] as const;
    await connectInstructions(f, ['North', 'South']);
    state.imagePollUnauthorized = true;
    assert.ok(!(await f.submit()).ok);
    state.imagePollUnauthorized = false;
    assert.equal((await f.view())?.state, 'lookup');
    assert.equal((await f.submit(await f.choose('recover'))).status, 200);
    assert.equal(state.requests.length, 1);
    const [first] = state.requests;
    assert.ok(first.key);
    const canvas = await store.getCanvas(...ids);
    const [take] = canvas.nodes[0].data.takeHistory!;
    // Main skipped prompt composition during task lookup and saved an empty string.
    take.prompt = '';
    if (scenario === 'missing prompt') Reflect.deleteProperty(take, 'prompt');
    if (scenario === 'wrong prompt') take.prompt = 'other';
    await store.updateNode(...args, { data: { takeHistory: [take] } });
    if (scenario === 'replay') {
      state.imageFault = { status: 409, body: { code: 'request_state_unknown' } };
      assert.ok(!(await f.submit(await f.choose())).ok);
      f.clear();
      assert.equal(state.requests.length, 2);
    }
    await useMainFingerprint(f);
    // Reordering changes the composed text without changing main's direct wire key.
    if (scenario === 'changed text') await store.updateCanvas(...ids, { nodes: canvas.nodes.reverse() });
    if (scenario === 'wrong endpoint') {
      const db = new DatabaseSync(imageLedger(f.project.rootDir, args[1], args[2]));
      try { db.exec("UPDATE batches SET data=json_set(data,'$.items[0].endpoint','other')"); }
      finally { db.close(); }
    }
    if (scenario === 'replay') {
      const second = state.requests[1];
      assert.equal((await f.submit(await f.choose('recover'))).status, 200);
      assert.deepEqual(state.requests, [first, second, second]);
      assert.equal((await store.getCanvas(...ids)).nodes[0].data.takeHistory![1].prompt, JSON.parse(first.body).prompt);
    } else if (scenario !== 'fill') {
      assert.equal((await f.submit(await f.choose())).status, 409);
      assert.deepEqual(state.requests, [first]);
      return;
    }
    assert.equal((await f.submit(await f.choose())).status, 200);
    const slots = scenario === 'replay' ? [0, 1, 1, 2, 3] : [0, 1, 2, 3];
    assert.deepEqual(f.keys(), slots.map(i => first.key!.replace('-b0-', '-b' + i + '-')));
    assert.equal((await store.getCanvas(...ids)).nodes[0].data.outputAssets?.length, 4);
  });
}

for (const scenario of ['unchanged', 'reordered', 'missing prompt']) {
  test(`recovering image two of a main batch checks submitted instructions (${scenario})`, async t => {
    const f = await setup(t, 'image', 3);
    const { args, store, state } = f;
    const ids = [args[0], args[1]] as const;
    for (const prompt of ['North', 'South']) {
      const { node } = await store.addNode(...ids, { type: 'text', data: { prompt } });
      await store.connectNodes(...ids, { source: node.id, target: args[2], sourceHandle: 'out_text', targetHandle: 'prompt' });
    }
    state.onImageSubmitted = () => { state.imagePollUnauthorized = state.imageTasks === 2; };
    assert.ok(!(await f.submit()).ok);
    f.clear();
    state.imagePollUnauthorized = false;
    await useMainFingerprint(f);
    const canvas = await store.getCanvas(...ids);
    const [first] = canvas.nodes[0].data.takeHistory!;
    if (scenario === 'reordered') await store.updateCanvas(...ids, { nodes: canvas.nodes.reverse() });
    if (scenario === 'missing prompt') {
      Reflect.deleteProperty(first, 'prompt');
      await store.updateNode(...args, { data: { takeHistory: [first] } });
    }
    const keys = f.keys();
    assert.equal(keys.length, 2);
    assert.equal((await f.submit(await f.choose('recover'))).status, 200);
    assert.deepEqual(f.keys(), keys);
    const retry = await f.view();
    if (scenario !== 'unchanged') {
      assert.equal(retry?.state, 'changed');
      assert.equal((await f.submit(await f.choose())).status, 409);
      assert.deepEqual(f.keys(), keys);
      return;
    }
    assert.equal(retry?.state, 'partial');
    assert.equal(retry.remaining, 1);
    assert.equal((await store.getCanvas(...ids)).nodes[0].data.takeHistory![1].prompt, first.prompt);
    assert.equal((await f.submit(await f.choose())).status, 200);
    assert.deepEqual(f.keys(), [...keys, keys[0]!.replace('-b0-', '-b2-')]);
    assert.equal((await store.getCanvas(...ids)).nodes[0].data.outputAssets?.length, 3);
  });
}

for (const scenario of ['single', 'replay', 'lookup', 'saved', 'missing prompt']) {
  test(`main image edit with a blank script (${scenario})`, async t => {
    const single = scenario === 'single';
    const replay = single || scenario === 'replay';
    const f = await setup(t, 'image', single ? 1 : 4);
    const { args, store, state, project } = f;
    const ids = [args[0], args[1]] as const;
    const image = await store.saveAssetBuffer(project.id, {
      filename: 'source.png', kind: 'image', buffer: VALID_PNG_BUFFER,
    });
    await store.updateNode(...args, { data: { mode: 'image-to-image', prompt: '', inputAssets: [image] } });
    const { node } = await store.addNode(...ids, { type: 'script', data: { prompt: '' } });
    await store.connectNodes(...ids, { source: node.id, target: args[2], sourceHandle: 'out_text', targetHandle: 'prompt' });
    if (scenario === 'lookup') state.imagePollUnauthorized = true;
    else f.fault(replay ? 0 : 1, replay);
    assert.ok(!(await f.submit()).ok);
    f.clear();
    state.imagePollUnauthorized = false;
    await useMainFingerprint(f);
    const [first] = state.requests;
    assert.equal(first.url, '/api/v1/media/images/edits');
    assert.ok(first.key);
    assert.match(JSON.parse(first.body).prompt, /^refine and enhance the input image/);
    if (replay) {
      assert.equal((await f.submit(single ? undefined : await f.choose('recover'))).status, 200);
      assert.deepEqual(state.requests, [first, first]);
      if (single) return;
    } else if (scenario === 'lookup') {
      assert.equal((await f.submit(await f.choose('recover'))).status, 200);
      assert.deepEqual(state.requests, [first]);
    }
    const [take] = (await store.getCanvas(...ids)).nodes[0].data.takeHistory!;
    assert.equal(take.prompt, '');
    const before = f.keys();
    if (scenario === 'missing prompt') {
      Reflect.deleteProperty(take, 'prompt');
      await store.updateNode(...args, { data: { takeHistory: [take] } });
      assert.equal((await f.submit(await f.choose())).status, 409);
      assert.deepEqual(f.keys(), before);
      return;
    }
    assert.equal((await f.view())?.remaining, 3);
    assert.equal((await f.submit(await f.choose())).status, 200);
    const id = first.key.split('-b0-')[0];
    const second = scenario === 'saved' ? '-b1-r1' : '-b1-r0';
    assert.deepEqual(f.keys().slice(before.length), [second, '-b2-r0', '-b3-r0'].map(k => id + k));
    assert.equal((await store.getCanvas(...ids)).nodes[0].data.outputAssets?.length, 4);
  });
}

test('main batch with two text inputs fills all four images after a first-image HTTP 400', async t => {
  const f = await setup(t, 'image', 4);
  await connectInstructions(f, ['North', 'South']);
  f.fault(0);
  assert.ok(!(await f.submit()).ok);
  f.clear();
  await useMainFingerprint(f);
  const id = f.keys()[0]!.split('-b0-')[0];
  assert.equal((await f.view())?.state, 'partial');
  assert.equal((await f.submit(await f.choose())).status, 200);
  assert.deepEqual(f.keys(), ['-b0-r0', '-b0-r1', '-b1-r0', '-b2-r0', '-b3-r0'].map(k => id + k));
});
