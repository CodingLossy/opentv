import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { eventBus } from '../server/events.ts';
import { makeValidPng } from './fixtures/media.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { CancelledNodeRun, WorkflowExecutor } from '../server/workflows/executor.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { ImageBatch, imageLedger, ImageReservations, readImageBatches, reserveImage } from '../server/workflows/image-batches.ts';
import { mediaAction } from './fixtures/media-actions.ts';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';

async function fixture(t: TestContext, count = 1, enabled = true) {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { mediaBatches: enabled });
  const { project, canvas } = await studio.store.createProject({ name: 'images' });
  const node = createVideoNode('shot', 'Shot', 'test prompt');
  node.type = 'image';
  node.data = { label: 'Shot', status: 'idle', nodeType: 'image', model: 'opendesign:nano-banana-3',
    providerId: 'opendesign-account', prompt: 'test prompt', mode: 'text-to-image', batchCount: count };
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  const args = [project.id, canvas.id, node.id] as const;
  const file = imageLedger(project.rootDir, canvas.id, node.id);
  const reopen = () => new WorkflowExecutor(new ProjectStore(path.dirname(project.rootDir), {},
    { OPENTV_MEDIA_BATCHES: enabled ? '1' : '0' }), createWorkflowProviderAdapter(studio.providers));
  const run = () => reopen().runNode(...args);
  const batches = () => readImageBatches(file);
  const sql = (command: string) => {
    const db = new DatabaseSync(file);
    try { db.exec(command); } finally { db.close(); }
  };
  return { state, node, studio, project, canvas, file, args, batches, reopen, run, sql };
}

test('four image orders record exact request bytes and only committed canvas takes', async t => {
  const { run, state, batches, project } = await fixture(t, 4);
  const result = await run();
  const [batch] = batches();
  assert.equal(batch.total, 4);
  assert.equal(batch.workspaceId, 'ws_team');
  assert.match(batch.accountHash, /^[a-f0-9]{64}$/);
  assert.match(batch.inputFingerprint, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(batch), /test prompt|creator@test/);
  assert.equal(state.requests.length, 4);
  for (let i = 0; i < 4; ++i) {
    const item = batch.items[i];
    const request = state.requests[i];
    assert.equal(item.index, i);
    assert.equal(item.status, 'saved');
    assert.equal(item.key, batch.id + '-b' + i + '-r0');
    assert.equal(request.key, item.key);
    assert.equal(item.requestFingerprint, createHash('sha256').update(request.body).digest('hex'));
    assert.ok(item.firstSubmittedAt);
    assert.equal(item.outputs?.length, 1);
    assert.ok((await readFile(path.join(project.rootDir, item.outputs![0].relativePath))).length);
    assert.equal(item.taskId, 'img-' + (i + 1));
    assert.equal(result.node.data.outputAssets?.[i].id, item.outputs![0].id);
  }
});

test('an expired login and a different draft recover the accepted task before validation', async t => {
  const { run, state, batches, args, studio } = await fixture(t);
  state.imagePollUnauthorized = true;
  await assert.rejects(run());
  assert.equal(batches()[0].items[0].taskId, 'img-1');
  await studio.store.updateNode(...args, { data: { prompt: 'edited', model: 'invalid', batchCount: 4 } });
  state.imagePollUnauthorized = false;
  const result = await run();
  assert.equal(result.node.data.stale, true);
  assert.equal(result.node.data.outputAssets?.length, 1);
  assert.equal(batches()[0].items[0].status, 'saved');
  assert.equal(state.requests.length, 1);
});

test('legacy AtlasCloud without a key falls back to an account image', async t => {
  const { studio, args, state, batches, run } = await fixture(t);
  await studio.store.updateNode(...args, { data: { providerId: 'atlascloud', model: ' nano-banana-3' } });
  await run();
  assert.equal(state.requests[0].key, batches()[0].id + '-b0-r0');
});

test('default off matches the main POSTs and canvas fields without any ledger', async t => {
  const { studio, state, args, file, batches } = await fixture(t, 2, false);
  const { node } = await studio.executor.runNode(...args, { idempotencyKey: 'original' });
  assert.deepEqual(state.requests, ['original-b0', 'original-b1'].map(key => ({
    key, method: 'POST', url: '/api/v1/media/images/generations', workspace: 'ws_team', contentType: 'application/json',
    body: '{"model":"nano-banana-3","prompt":"test prompt","output":{"aspect_ratio":"16:9","resolution":"1K"}}',
  })));
  assert.deepEqual(Object.keys(node.data).sort(), [
    'activeTakeIndex', 'batchCount', 'batchWarning', 'errorCode', 'errorMessage', 'label', 'lastCostUsd', 'lastDurationMs',
    'lastJobId', 'mode', 'model', 'nodeType', 'outputAssets', 'prompt', 'providerId', 'rejectedImage', 'stale',
    'staleReason', 'staleSince', 'status', 'takeHistory',
  ]);
  assert.deepEqual(node.data.takeHistory?.map(take => Object.keys(take).sort()), [
    ['aspectRatio', 'costUsd', 'createdAt', 'id', 'modelId', 'outputAssets', 'prompt', 'providerId'],
    ['aspectRatio', 'costUsd', 'createdAt', 'durationMs', 'id', 'inputFingerprint', 'mode', 'modelId', 'outputAssets',
      'outputDigest', 'outputMetadataSource', 'outscale', 'prompt', 'providerId'],
  ]);
  assert.equal(node.data.outputAssets?.length, 2);
  assert.deepEqual(batches(), []);
  await assert.rejects(readFile(file + '.guard'), { code: 'ENOENT' });
});

test('two windows and a workflow cannot submit a whitespace-prefixed account model twice', async t => {
  const { studio, state, args, reopen, run } = await fixture(t);
  await studio.store.updateNode(...args, { data: { providerId: 'atlascloud', model: ' opendesign:nano-banana-3' } });
  const accepted = Promise.withResolvers<void>();
  state.onImageSubmitted = accepted.resolve;
  const first = run();
  await Promise.race([accepted.promise, first]);
  await assert.rejects(reopen().runNode(...args), /node busy/);
  await assert.rejects(reopen().runWorkflow(args[0], args[1], { all: true }), /on the node/);
  await first;
  assert.equal(state.requests.length, 1);
});

test('empty file and missing table are empty, corrupt storage is not busy', async t => {
  const { file, batches, run, state, sql } = await fixture(t);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '');
  assert.deepEqual(batches(), []);
  sql('CREATE TABLE unrelated (id TEXT)');
  assert.deepEqual(batches(), []);
  await writeFile(file + '.guard', 'invalid database'.repeat(100));
  await assert.rejects(run(), /not a database/);
  assert.deepEqual(state.requests, []);
});

for (const [errcode, message] of [[13, 'database or disk is full'], [8, 'readonly database']] as const) {
  test('reservation preserves ' + message, async t => {
    const { file } = await fixture(t);
    t.mock.method(DatabaseSync.prototype, 'exec', () => { throw Object.assign(new Error(message), { errcode }); });
    assert.throws(() => reserveImage(file), { message });
  });
}

test('repeat release and a sibling close failure leave no owned image nodes', async t => {
  const { file } = await fixture(t);
  const release = reserveImage(file);
  const group = new ImageReservations();
  const held = Reflect.get(group, 'held') as Map<string, () => void>;
  held.set('broken', () => { throw new Error('close failed'); });
  held.set('next', release);
  assert.throws(() => group.close(), AggregateError);
  assert.equal(held.size, 0);
  release();
  reserveImage(file)();
});

async function reservedFixture(t: TestContext) {
  // Windows requires the SQLite guard to close before fixture cleanup removes its directory.
  let release: (() => void) | undefined;
  t.after(() => release?.());
  const result = await fixture(t);
  release = reserveImage(result.file);
  return result;
}

test('a concurrent SQLite reader cannot lose the task ID', async t => {
  const { file, node, batches } = await reservedFixture(t);
  const batch = new ImageBatch(file, node, 1, 'input', true, 'job');
  const item = batch.item(0);
  item.prepare({ accountHash: 'a' }, 'fixture');
  item.dispatch('/image', '{}', []);
  const reader = spawn(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('BEGIN; SELECT * FROM batches');
    console.log('ready');
    setTimeout(() => db.close(), 200);
  `, file], { signal: t.signal });
  const exited = once(reader, 'exit');
  await once(reader.stdout, 'data');
  try { item.accepted('paid'); } finally { await exited; }
  assert.equal(batches()[0].items[0].taskId, 'paid');
});

test('failed write before dispatch prevents even the first POST', async t => {
  const { file, sql, run, state } = await fixture(t);
  await mkdir(path.dirname(file), { recursive: true });
  sql("CREATE TABLE batches (id TEXT PRIMARY KEY, data TEXT); CREATE TRIGGER fail BEFORE INSERT ON batches BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  await assert.rejects(run(), /disk full/);
  assert.deepEqual(state.requests, []);
});

for (const timing of ['receipt', 'canvas']) {
  test('a failed ' + timing + ' ledger write preserves the paid image on the canvas', async t => {
    const { run, state, sql, batches } = await fixture(t);
    const condition = timing === 'receipt' ? 'submitted' : 'saved';
    state.onImageSubmitted = () => sql("CREATE TRIGGER fail BEFORE UPDATE ON batches WHEN json_extract(NEW.data, '$.items[0].status')='" +
      condition + "' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const { node } = await run();
    assert.equal(node.data.status, 'completed');
    assert.equal(node.data.outputAssets?.length, 1);
    assert.equal(batches()[0].items[0].taskId, 'img-1');
    assert.equal(state.requests.length, 1);
  });
}

for (const code of ['request_state_unknown', 'idempotency_conflict', 'with-task']) {
  test('409 ' + code + ' only permits a lookup or byte-identical manual replay', async t => {
    const { state, run, args, reopen, batches } = await fixture(t);
    const body = code === 'with-task' ? { code: 'request_state_unknown', task_id: 'existing' } : { code };
    state.imageFault = { status: 409, body };
    if (code === 'with-task') {
      await run();
      assert.deepEqual(state.imageLookups, ['existing']);
      assert.equal(state.requests.length, 1);
    } else {
      await assert.rejects(run(), /charged/);
      await assert.rejects(reopen().runNode(...args, { guarded: true }), /on the node/);
      await assert.rejects(reopen().runWorkflow(args[0], args[1], { all: true }), /on the node/);
      assert.equal(state.requests.length, 1);
      const first = batches()[0].items[0].firstSubmittedAt;
      state.imageFault = undefined;
      await run();
      assert.deepEqual(state.requests, [state.requests[0], state.requests[0]]);
      assert.equal(batches()[0].items[0].firstSubmittedAt, first);
    }
    assert.equal(batches()[0].items[0].status, 'saved');
  });
}

test('unknown after 24 hours blocks old keys and requires a warning before a new draft order', async t => {
  const { state, run, sql, studio, args } = await fixture(t);
  state.imageFault = { status: 503, body: {} };
  await assert.rejects(run());
  state.imageFault = undefined;
  sql("UPDATE batches SET data=json_set(data, '$.items[0].firstSubmittedAt', 1)");
  await assert.rejects(run(), /24 hours/);
  await studio.store.updateNode(...args, { data: { prompt: 'new order' } });
  await assert.rejects(run(), /charged/);
  assert.equal(state.requests.length, 1);
  await run();
  assert.equal(state.requests.length, 2);
  assert.notEqual(state.requests[1].key, state.requests[0].key);
});

test('changed bytes, workspace and member cannot replay an unknown image key', async t => {
  const { state, run, sql, studio } = await fixture(t);
  state.imageFault = { status: 503, body: {} };
  await assert.rejects(run());
  state.imageFault = undefined;
  state.workspace = 'different';
  await studio.providers.getAccountStatus(true);
  await assert.rejects(run(), /original image account/);
  state.workspace = 'ws_team';
  await studio.providers.getAccountStatus(true);
  sql("UPDATE batches SET data=json_set(data, '$.items[0].requestFingerprint', 'other')");
  await assert.rejects(run(), /charged/);
  await state.switchAccount();
  await studio.providers.getAccountStatus(true);
  await assert.rejects(run(), /original image account/);
  assert.equal(state.requests.length, 1);
});

for (const interruption of ['cancel', 'timeout']) {
  test(interruption + ' during image polling survives restart and checks the same task after 24 hours', async t => {
    const { state, studio, args, sql, batches, run } = await fixture(t);
    const controller = new AbortController();
    const now = Date.now;
    let elapsed = 0;
    t.mock.method(Date, 'now', () => now() + elapsed);
    state.holdImageCompletion = Promise.resolve();
    state.onImagePoll = () => {
      if (interruption === 'cancel') controller.abort();
      else elapsed = 181_000;
    };
    await assert.rejects(studio.executor.runNode(...args, { signal: controller.signal }),
      interruption === 'cancel' ? /abort|cancel/i : /timed out/i);
    assert.equal(batches()[0].items[0].taskId, 'img-1');
    state.holdImageCompletion = state.onImagePoll = undefined;
    sql("UPDATE batches SET data=json_set(data, '$.items[0].firstSubmittedAt', 1)");
    state.workspace = 'other';
    await studio.providers.getAccountStatus(true);
    await assert.rejects(run(), /original image account/);
    assert.deepEqual(state.imageLookups, ['img-1']);
    state.workspace = 'ws_team';
    await studio.providers.getAccountStatus(true);
    assert.equal((await run()).node.data.outputAssets?.length, 1);
    assert.deepEqual(state.imageLookups, ['img-1', 'img-1']);
    assert.equal(state.requests.length, 1);
  });
}

for (const terminal of ['failed', 'expired'] as const) {
  test('remote success followed by disk failure and ' + terminal + ' lookup permits attempt r1', async t => {
    const { state, studio, args, batches, run } = await fixture(t);
    const disk = t.mock.method(studio.store, 'saveAssetBuffer', async () => { throw new Error('disk full'); });
    await assert.rejects(studio.executor.runNode(...args), /disk full/);
    disk.mock.restore();
    const [batch] = batches();
    assert.equal(batch.items[0].status, 'submitted');
    assert.equal(batch.items[0].outputs, undefined);
    state.imageTerminal = terminal;
    await assert.rejects(run());
    assert.equal(batches()[0].items[0].status, 'failed');
    assert.equal(state.requests.length, 1);
    state.imageTerminal = undefined;
    await run();
    assert.deepEqual(state.requests.map(r => r.key), [batch.id + '-b0-r0', batch.id + '-b0-r1']);
    assert.equal(batches()[0].items[0].previous[0].taskId, 'img-1');
  });
}

test('a confirmed refusal rotates only the failed item', async t => {
  const { state, run, batches, studio, args } = await fixture(t, 2);
  state.onImageSubmitted = () => { state.imageFault = { status: 429, body: { code: 'rate_limited' } }; };
  await assert.rejects(run());
  const [batch] = batches();
  state.imageFault = undefined;
  state.onImageSubmitted = undefined;
  await assert.rejects(run, /on the node/);
  await studio.executor.runNode(...args, await mediaAction(studio.store, args));
  assert.deepEqual(state.requests.map(r => r.key), ['-b0-r0', '-b1-r0', '-b1-r1'].map(k => batch.id + k));
});

test('the replay deadline is exclusive and is checked again immediately before POST', async t => {
  const { node, file } = await reservedFixture(t);
  let now = 123;
  t.mock.method(Date, 'now', () => now);
  const attempt = () => new ImageBatch(file, node, 1, 'input', true, 'job').item(0);
  const scope = { accountHash: 'member', workspaceId: 'team' };
  const first = attempt();
  const key = first.prepare(scope, 'model');
  first.dispatch('edits', '{"images":["original"]}', ['original']);
  now += 86_399_999;
  const retry = attempt();
  assert.equal(retry.prepare(scope, 'model'), key);
  assert.deepEqual(retry.uploaded, ['original']);
  retry.dispatch('edits', '{"images":["original"]}', ['original']);
  now++;
  assert.throws(() => retry.dispatch('edits', '{"images":["original"]}', ['original']), /24 hours/);
  assert.throws(() => attempt().prepare(scope, 'model'), /24 hours/);
});

test('three images are journaled before each POST and a completed batch starts fresh', async t => {
  const { state, run, batches } = await fixture(t, 3);
  const snapshots: string[][] = [];
  state.onImageSubmitted = () => snapshots.push(batches()[0].items.map(i => i.status));
  const first = await run();
  assert.deepEqual(snapshots, [
    ['unknown', 'unsubmitted', 'unsubmitted'],
    ['saved', 'unknown', 'unsubmitted'],
    ['saved', 'saved', 'unknown'],
  ]);
  const second = await run();
  const [later, earlier] = batches();
  assert.notEqual(earlier.id, later.id);
  assert.deepEqual(state.requests.map(r => r.key), [earlier, later].flatMap(b => b.items.map(i => i.key)));
  assert.equal(second.node.data.takeHistory?.length, 6);
  assert.deepEqual(second.node.data.takeHistory?.[2].outputAssets, JSON.parse(JSON.stringify(first.node.data.outputAssets)));
});

test('a guarded write failure releases the execution receipt for an unchanged retry', async t => {
  const { file, args, sql, reopen, state } = await fixture(t);
  await mkdir(path.dirname(file), { recursive: true });
  sql("CREATE TABLE batches (id TEXT PRIMARY KEY, data TEXT); CREATE TRIGGER fail BEFORE INSERT ON batches BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const run = () => reopen().runNode(...args, { guarded: true, idempotencyKey: 'one' });
  await assert.rejects(run(), /disk full/);
  assert.deepEqual(state.requests, []);
  sql('DROP TRIGGER fail');
  await run();
  await assert.rejects(run(), /already/);
  assert.equal(state.requests.length, 1);
});

test('a hot SQLite rollback journal recovers the paid task on the next run', async t => {
  const { state, file, run, batches } = await fixture(t);
  state.imagePollUnauthorized = true;
  await assert.rejects(run());
  const writer = spawn(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('PRAGMA cache_size=2; BEGIN IMMEDIATE; UPDATE batches SET data=zeroblob(1048576)');
    process.exit(42);
  `, file], { signal: t.signal });
  assert.deepEqual(await once(writer, 'exit'), [42, null]);
  const reader = new DatabaseSync(file, { readOnly: true });
  try { assert.throws(() => reader.exec('SELECT * FROM batches'), { errcode: 776 }); }
  finally { reader.close(); }
  state.imagePollUnauthorized = false;
  const result = await run();
  assert.equal(result.node.data.outputAssets?.length, 1);
  assert.equal(batches()[0].items[0].taskId, 'img-1');
  assert.equal(state.requests.length, 1);
});

test('account discovery respects prompt validation and isolates a failed model in a continuing workflow', async t => {
  const { args, studio, run, state } = await fixture(t);
  const [project, canvas] = args;
  await studio.store.updateNode(...args, { data: { model: 'broken', providerId: 'atlascloud', prompt: '' } });
  const resolve = studio.providers.resolveModel.bind(studio.providers);
  const probe = t.mock.method(studio.providers, 'resolveModel', async (...input: Parameters<typeof resolve>) => {
    if (input[0] === 'broken') throw new Error('catalog offline');
    return resolve(...input);
  });
  await assert.rejects(run(), { code: 'image_t2i_missing_prompt' });
  assert.equal(probe.mock.callCount(), 0);
  await studio.store.updateNode(...args, { data: { prompt: 'valid' } });
  await studio.store.addNode(project, canvas, { id: 'other', type: 'image', data: {
    label: 'other', model: 'opendesign:nano-banana-3', providerId: 'opendesign-account', prompt: 'valid',
  } });
  const tracker = new OpenTvTracker({ spmA: null });
  const finished = t.mock.method(tracker, 'trackGenerationFinished');
  const executor = new WorkflowExecutor(studio.store, createWorkflowProviderAdapter(studio.providers), {}, tracker);
  const result = await executor.runWorkflow(project, canvas, { all: true, stopOnError: false });
  assert.deepEqual(finished.mock.calls.map(call => call.arguments[0].outcome).sort(), ['failure', 'success']);
  assert.equal(result.job.status, 'error');
  assert.match(result.job.error!, /catalog offline/);
  assert.equal(result.canvas.nodes.find(n => n.id === 'other')?.data.status, 'completed');
  assert.equal(state.requests.length, 1);
});

test('external MCP retains the pending receipt when a terminal ledger update fails', async t => {
  const { state, args, reopen, sql, batches, project } = await fixture(t);
  const receipt = new ExecutionReceipt(project.rootDir, args[1], args[2]);
  const run = () => reopen().runNode(...args, { externalMcp: true, guarded: true, idempotencyKey: 'retry' });
  state.imageTerminal = 'failed';
  state.onImageSubmitted = () => sql("CREATE TRIGGER fail BEFORE UPDATE ON batches WHEN json_extract(NEW.data, '$.items[0].status')='failed' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  await assert.rejects(run(), /disk full/);
  const [batch] = batches();
  assert.equal(batch.items[0].status, 'submitted');
  assert.equal(await receipt.pendingJob(), batch.jobId);
  sql('DROP TRIGGER fail');
  await assert.rejects(run(), /on the node/);
  assert.equal(await receipt.pendingJob(), batch.jobId);
  await assert.rejects(reopen().runNode(...args));
  assert.equal(await receipt.pendingJob(), undefined);
  assert.equal(batches()[0].items[0].status, 'failed');
  state.imageTerminal = undefined;
  state.onImageSubmitted = undefined;
  await run();
  assert.deepEqual(state.requests.map(r => r.key), [batch.id + '-b0-r0', batch.id + '-b0-r1']);
});

test('external MCP wraps cancellation during image discovery and records it once', async t => {
  const { args, studio, state } = await fixture(t);
  await studio.store.updateNode(...args, { data: { providerId: 'atlascloud', model: 'legacy' } });
  const tracker = new OpenTvTracker({ spmA: null });
  const finished = t.mock.method(tracker, 'trackGenerationFinished');
  const controller = new AbortController();
  const adapter = createWorkflowProviderAdapter(studio.providers);
  const executor = new WorkflowExecutor(studio.store, adapter, {}, tracker);
  t.mock.method(studio.providers, 'resolveModel', async () => {
    controller.abort();
    throw new Error('catalog offline');
  });
  await assert.rejects(executor.runNode(...args, { signal: controller.signal, externalMcp: true, guarded: true }), CancelledNodeRun);
  assert.deepEqual(finished.mock.calls.map(call => call.arguments[0].outcome), ['cancelled']);
  assert.deepEqual(state.requests, []);
});

test('account discovery sees the same edit mode and direct references as image dispatch', async t => {
  const { run, args, studio } = await fixture(t);
  await run();
  const [project, canvas, source] = args;
  await studio.store.addNode(project, canvas, { id: 'edit', type: 'image', data: {
    label: 'edit', model: 'legacy/edit', providerId: 'atlascloud', prompt: 'edit',
  } });
  await studio.store.updateCanvas(project, canvas, { edges: [{ id: 'ref', source, target: 'edit' }] });
  const adapter = createWorkflowProviderAdapter(studio.providers);
  const resolve = studio.providers.resolveModel.bind(studio.providers);
  const probe = t.mock.method(studio.providers, 'resolveModel', async (...input: Parameters<typeof resolve>) => {
    const binding = await resolve('opendesign:nano-banana-3', 'image', 'opendesign-account', input[3]);
    return { ...binding, model: { ...binding.model, supportedModes: ['image-to-image'] } };
  });
  const executor = new WorkflowExecutor(studio.store, {
    ...adapter,
    async generateImage(input) {
      assert.ok(input.batchItem);
      assert.equal(input.mode, 'image-to-image');
      assert.equal(input.imagePaths?.length, 1);
      assert.deepEqual(probe.mock.calls.at(-1)?.arguments[4], { mode: input.mode, hasReferenceImages: true });
      throw new Error('verified edit request');
    },
  });
  await assert.rejects(executor.runNode(project, canvas, 'edit'), /verified edit request/);
  probe.mock.resetCalls();
  const workflow = await executor.runWorkflow(project, canvas, { nodeIds: ['edit'], stopOnError: false });
  assert.match(workflow.job.error!, /verified edit request/);
  assert.deepEqual(probe.mock.calls.at(-1)?.arguments[4], { mode: 'image-to-image', hasReferenceImages: true });
});

async function unboundImage(t: TestContext) {
  const f = await fixture(t);
  delete f.node.data.providerId;
  await f.studio.store.updateCanvas(f.project.id, f.canvas.id, { nodes: [f.node] });
  return f;
}

for (const route of ['agent to studio', 'studio to agent', 'explicit provider edit']) {
  test('image handoff after interrupted polling: ' + route, async t => {
    const { state, studio, args, reopen, batches, run } = await unboundImage(t);
    const agent = () => reopen().runNode(...args, { requiredProviderId: 'opendesign-account' });
    state.imagePollUnauthorized = true;
    await assert.rejects(route === 'studio to agent' ? run : agent);
    const key = batches()[0].items[0].key;
    assert.equal(batches()[0].items[0].status, 'submitted');
    if (route === 'explicit provider edit') await studio.store.updateNode(...args, { data: { providerId: 'opendesign-account' } });
    state.imagePollUnauthorized = false;
    if (route === 'studio to agent') await assert.rejects(agent, /on the node/);
    const result = await run();
    assert.equal(state.requests.length, 1);
    assert.equal(state.requests[0].key, key);
    assert.equal(batches().length, 1);
    assert.equal(batches()[0].items[0].key, key);
    assert.equal(batches()[0].items[0].status, 'saved');
    assert.equal(result.node.data.stale, route === 'explicit provider edit');
  });
}

test('unknown agent image handoff allows only byte-identical manual replay', async t => {
  const { state, args, reopen, run, batches } = await unboundImage(t);
  state.imageFault = { status: 409, body: { code: 'request_state_unknown' } };
  await assert.rejects(reopen().runNode(...args, { requiredProviderId: 'opendesign-account' }), /charged/);
  assert.equal(batches()[0].items[0].status, 'unknown');
  state.imageFault = undefined;
  await run();
  assert.deepEqual(state.requests, [state.requests[0], state.requests[0]]);
  assert.equal(batches().length, 1);
  assert.equal(batches()[0].items[0].status, 'saved');
});

test('workflow handoff to a custom provider leaves the unknown account order untouched', async t => {
  const { state, studio, args, run, batches } = await fixture(t);
  state.imageFault = { status: 409, body: { code: 'request_state_unknown' } };
  await assert.rejects(run, /charged/);
  const original = batches();
  await studio.store.updateNode(...args, { data: { providerId: 'custom', model: 'fixture' } });
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected provider'); };
  let calls = 0;
  const executor = new WorkflowExecutor(studio.store, {
    generateText: unexpected, generateVideo: unexpected, generateAudio: unexpected,
    async generateImage(input) {
      assert.equal(input.providerId, 'custom');
      assert.equal(input.batchItem, undefined);
      calls++;
      return { model: 'fixture', outputs: [{ buffer: makeValidPng(1), mimeType: 'image/png' }] };
    },
  });
  await assert.rejects(executor.runWorkflow(args[0], args[1], { all: true }), /on the node/);
  await assert.rejects(executor.runNode(...args), /on the node/);
  assert.equal(calls, 0);
  assert.equal(state.requests.length, 1);
  assert.deepEqual(batches(), original);
});

test('single image handoff commits the saved take on late cancellation', async t => {
  const { state, studio, args, reopen, batches } = await fixture(t);
  const controller = new AbortController();
  t.after(eventBus.subscribe(event => {
    if (event.canvasId === args[1] && event.type === 'assets:updated') controller.abort();
  }));
  await assert.rejects(reopen().runNode(...args, { signal: controller.signal }));
  assert.ok(controller.signal.aborted);
  const data = (await studio.store.getCanvas(args[0], args[1])).nodes.find(n => n.id === args[2])!.data;
  assert.equal(state.requests.length, 1);
  assert.equal(data.outputAssets?.length, 1);
  assert.deepEqual(data.takeHistory?.[data.activeTakeIndex!].outputAssets, data.outputAssets);
  const item = batches()[0].items[0];
  assert.equal(item.status, 'saved');
  assert.equal(item.outputs?.[0].id, data.outputAssets[0].id);
});

test('unknown studio image handoff blocks agent replay and requires a manual lookup after confirmation', async t => {
  const { state, args, reopen, run, batches } = await unboundImage(t);
  const agent = () => reopen().runNode(...args, { requiredProviderIds: { image: 'opendesign-account' } });
  state.imageFault = { status: 409, body: { code: 'request_state_unknown' } };
  await assert.rejects(run, /charged/);
  const original = batches()[0].items[0];
  assert.equal(original.status, 'unknown');
  await assert.rejects(agent, /on the node/);
  assert.equal(state.requests.length, 1);
  state.imageFault = undefined;
  state.imagePollUnauthorized = true;
  await assert.rejects(run);
  assert.deepEqual(state.requests, [state.requests[0], state.requests[0]]);
  state.imagePollUnauthorized = false;
  await assert.rejects(agent, /on the node/);
  const result = await run();
  assert.equal(state.requests.length, 2);
  assert.equal(batches().length, 1);
  assert.equal(batches()[0].items[0].key, original.key);
  assert.equal(result.node.data.stale, false);
});

for (const route of ['caller switches to custom', 'studio returns to custom']) {
  test('provider boundary stops workflow when ' + route, async t => {
    const { state, studio, args, reopen, batches } = await unboundImage(t);
    const customDraft = route === 'studio returns to custom';
    if (customDraft) await studio.store.updateNode(...args, { data: { providerId: 'custom' } });
    state.imagePollUnauthorized = true;
    await assert.rejects(reopen().runNode(...args, customDraft ? { requiredProviderId: 'opendesign-account' } : {}));
    const original = batches()[0].items[0];
    assert.equal(original.status, 'submitted');
    state.imagePollUnauthorized = false;
    const [result] = await Promise.allSettled([reopen().runWorkflow(args[0], args[1], {
      all: true, requiredProviderId: customDraft ? undefined : 'custom',
    })]);
    const data = (await studio.store.getCanvas(args[0], args[1])).nodes.find(n => n.id === args[2])!.data;
    assert.equal(state.requests.length, 1);
    assert.equal(batches()[0].items[0].key, original.key);
    assert.equal(batches()[0].items[0].status, 'submitted');
    assert.equal(data.outputAssets?.length ?? 0, 0);
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /on the node/);
  });
}

test('provider boundary keeps the same custom take fingerprint with batches off and on', async t => {
  const { studio, args, project, node, batches } = await unboundImage(t);
  const buffer = makeValidPng(1);
  // Take fingerprints include the output ID and path. Hold both constant across the two runs.
  const saved = await studio.store.saveAssetBuffer(project.id, { filename: 'same.png', kind: 'image', buffer });
  const run = async (flag: string) => {
    const store = new ProjectStore(path.dirname(project.rootDir), {}, { OPENTV_MEDIA_BATCHES: flag });
    await store.updateCanvas(args[0], args[1], { nodes: [node] });
    t.mock.method(store, 'saveAssetBuffer', async () => saved);
    const unexpected = async (): Promise<never> => { throw new Error('Unexpected provider'); };
    const executor = new WorkflowExecutor(store, {
      generateText: unexpected, generateVideo: unexpected, generateAudio: unexpected,
      async generateImage(input) {
        assert.equal(input.providerId, 'custom');
        assert.equal(input.batchItem, undefined);
        return { model: 'fixture', providerId: 'custom', outputs: [{ buffer, mimeType: 'image/png' }] };
      },
    });
    const { node: result } = await executor.runNode(...args, { requiredProviderId: 'custom' });
    const fingerprint = result.data.takeHistory?.[result.data.activeTakeIndex!].inputFingerprint;
    assert.ok(fingerprint);
    return fingerprint;
  };
  const baseline = await run('0');
  assert.equal(await run('1'), baseline);
  assert.deepEqual(batches(), []);
});

for (const providerId of ['atlascloud', 'opendesign']) {
  test('provider boundary for account recovery from ' + providerId, async t => {
    const { state, studio, args, run, reopen, batches } = await fixture(t);
    await studio.store.updateNode(...args, { data: { providerId, model: 'nano-banana-3' } });
    state.imagePollUnauthorized = true;
    const account = () => reopen().runNode(...args, { requiredProviderId: 'opendesign-account' });
    await assert.rejects(providerId === 'atlascloud' ? run : account);
    const original = batches()[0].items[0];
    assert.equal(original.status, 'submitted');
    state.imagePollUnauthorized = false;
    if (providerId === 'atlascloud') await assert.rejects(account, /on the node/);
    const result = await run();
    assert.equal(state.requests.length, 1);
    assert.equal(state.requests[0].key, original.key);
    assert.equal(result.node.data.stale, false);
  });
}

for (const [count, recover, saved] of [[1, false, 1], [1, true, 1], [3, false, 3], [3, true, 1]] as const) {
  test('guarded late image cancellation ' + (recover ? 'recovering ' : 'saving ') + saved + '/' + count, async t => {
    const { state, studio, args, project, batches, reopen } = await fixture(t, count);
    const options = { guarded: true, idempotencyKey: 'original' };
    const receipt = new ExecutionReceipt(project.rootDir, args[1], args[2], options.idempotencyKey);
    if (recover) {
      state.imagePollUnauthorized = true;
      await assert.rejects(reopen().runNode(...args, options));
      assert.equal(await receipt.pendingJob(), batches()[0].jobId);
      state.imagePollUnauthorized = false;
    }
    const controller = new AbortController();
    let files = 0;
    t.after(eventBus.subscribe(event => {
      if (event.projectId === project.id && event.type === 'assets:updated' && ++files === saved) controller.abort();
    }));
    const key = recover ? 'recovery' : options.idempotencyKey;
    if (recover) await assert.rejects(reopen().runNode(...args, options), /on the node/);
    const request = recover ? count === 1 ? {} : await mediaAction(studio.store, args) : options;
    await assert.rejects(reopen().runNode(...args, { ...request, signal: controller.signal }));
    assert.ok(controller.signal.aborted);
    const [batch] = batches();
    const data = (await studio.store.getCanvas(args[0], args[1])).nodes[0].data;
    assert.equal(data.status, 'completed');
    assert.equal(data.outputAssets?.length, saved);
    assert.equal(batch.items.filter(item => item.status === 'saved').length, saved);
    assert.equal(state.requests.length, saved);
    assert.equal(await receipt.pendingJob(), undefined);
    const current = new ExecutionReceipt(project.rootDir, args[1], args[2], key);
    if (saved < count) {
      await receipt.check();
      await current.check();
      assert.equal(data.stale, true);
      await assert.rejects(reopen().runNode(...args, options), /on the node/);
      await reopen().runNode(...args, await mediaAction(studio.store, args));
      assert.deepEqual(state.requests.map(r => r.key), batch.items.map(i => i.key));
      await assert.rejects(reopen().runNode(...args, options), /already recorded/);
      return;
    }
    assert.equal(data.stale, false);
    await assert.rejects(reopen().runNode(...args, options), /already (recorded|completed)/);
    assert.equal(state.requests.length, saved);
    await studio.store.updateNode(...args, { data: { providerId: 'custom', model: 'fixture' } });
    let customPosts = 0;
    const custom = new WorkflowExecutor(studio.store, {
      ...createWorkflowProviderAdapter(studio.providers),
      validateMediaBindings: async () => new Map(),
      async generateImage() {
        customPosts++;
        return { model: 'fixture', outputs: [{ buffer: makeValidPng(1), mimeType: 'image/png' }] };
      },
    });
    const retry = await custom.runNode(...args, options).catch(error => error);
    assert.equal(customPosts, 0);
    assert.match(String(retry), /already completed/);
    await assert.rejects(receipt.check(), /already completed/);
    if (!recover) await assert.rejects(current.check(), /already completed/);
    assert.equal(state.requests.length, saved);
  });
}
