import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { imageLedger, readImageBatches } from '../server/workflows/image-batches.ts';
import { entries, setup } from './fixtures/media-retry.ts';

async function reopenCharged(t: TestContext, kind: 'image' | 'video', count: number) {
  const f = await setup(t, kind, count);
  const { state } = f;
  const slot = count === 1 ? 0 : 2;
  state.imageFailureCost = 0.26;
  state.onImageSubmitted = () => { if (state.imageTasks === slot + 1) state.imageTerminal = 'failed'; };
  state.pollHandler = () => state.requests.length === slot + 1 ? { status: 'failed', actual_cost_usd: 0.26 } : undefined;
  const child = fork(new URL('./fixtures/charged-process.ts', import.meta.url), [path.dirname(f.project.rootDir), f.url],
    { execArgv: ['--experimental-strip-types'], signal: t.signal });
  assert.deepEqual(await once(child, 'exit'), [0, null]);
  assert.equal(f.keys().length, slot + 1);
  return f;
}

for (const kind of ['image', 'video'] as const) for (const count of [1, 4]) {
  test(kind + ' charged failure stays charged after process exit with count ' + count, async t => {
    const f = await reopenCharged(t, kind, count);
    const before = f.keys();
    const lookups = [...f.state.imageLookups];
    assert.equal((await f.view())?.state, 'charged');
    for (const action of ['fill', 'recover'] as const) {
      assert.equal((await f.submit(await f.choose(action))).status, 409);
    }
    for (const run of Object.values(await entries(f))) await assert.rejects(run(), /on the node/);
    assert.deepEqual(f.keys(), before);
    assert.deepEqual(f.state.imageLookups, lookups);
  });
}

for (const count of [1, 4]) {
  test('legacy submitted image without charge information only looks up its original task, count ' + count, async t => {
    const f = await reopenCharged(t, 'image', count);
    const file = imageLedger(f.project.rootDir, f.args[1], f.args[2]);
    const slot = count === 1 ? 0 : 2;
    const db = new DatabaseSync(file);
    try {
      assert.equal(db.prepare('UPDATE batches SET data=json_remove(data, ?)').run('$.items[' + slot + '].chargeReported').changes, 1);
    } finally { db.close(); }
    const before = f.keys();
    const lookups = [...f.state.imageLookups];
    const item = readImageBatches(file)[0].items[slot];
    assert.equal(item.status, 'submitted');
    assert.ok(item.taskId);
    const routes = await entries(f);
    for (const name of ['all', 'stale', 'from', 'mcpNode', 'mcpWorkflow', 'agentNode', 'agentWorkflow'] as const) {
      await assert.rejects(routes[name](), /on the node/);
    }
    if (count > 1) {
      assert.equal((await f.view())?.state, 'lookup');
      for (const action of ['fill', 'all'] as const) assert.equal((await f.submit(await f.choose(action))).status, 409);
    }
    assert.deepEqual(f.state.imageLookups, lookups);
    assert.ok(!(await f.submit(count === 1 ? undefined : await f.choose('recover'))).ok);
    assert.deepEqual(f.state.imageLookups, [...lookups, item.taskId]);
    assert.deepEqual(f.keys(), before);
    assert.equal((await f.view())?.state, 'charged');
  });
}

test('a failed charge marker write leaves the submitted image available for lookup only', async t => {
  const f = await setup(t, 'image', 2);
  const file = imageLedger(f.project.rootDir, f.args[1], f.args[2]);
  const sql = (statement: string) => {
    const db = new DatabaseSync(file);
    try { db.exec(statement); } finally { db.close(); }
  };
  f.state.imageTerminal = 'failed';
  f.state.imageFailureCost = 0.26;
  f.state.onImageSubmitted = () => sql(`CREATE TRIGGER full BEFORE UPDATE ON batches
    WHEN json_extract(NEW.data, '$.items[0].chargeReported') BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  await assert.rejects(f.reopen().runNode(...f.args), /disk full/);
  assert.equal((await f.view())?.state, 'lookup');
  assert.equal((await f.submit(await f.choose('fill'))).status, 409);
  sql('DROP TRIGGER full');
  assert.ok(!(await f.submit(await f.choose('recover'))).ok);
  assert.equal((await f.view())?.state, 'charged');
  assert.deepEqual(f.state.imageLookups, ['img-1', 'img-1']);
  assert.equal(f.keys().length, 1);
});
