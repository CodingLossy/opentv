import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { clientProject } from '../server/projects/video-order.ts';
import { MediaNodeBusyError, VideoPendingError, VideoRecoveryAccessError } from '../server/providers/errors.ts';
import { releaseFalOrder } from '../server/workflows/fal-orders.ts';
import { base, falQueue, provider } from './fixtures/fal-queue.ts';

test('Fal reserves before transport and does not dispatch after a failed write', async t => {
  const f = await falQueue(t);
  t.mock.method(f.store, 'changeVideoOrders', async () => { throw new Error('disk full'); });
  await assert.rejects(f.executor.runNode(...f.args), /disk full/);
  assert.equal(f.queue.posts, 0);
  assert.equal((await f.read()).videoOrders?.length ?? 0, 0);
});

test('editing after replacement reservation consumes confirmation without sending a second POST', async t => {
  const f = await falQueue(t);
  f.queue.loseResponse = true;
  await assert.rejects(f.executor.runNode(...f.args), /lost response/);
  const confirmation = await f.confirm();
  const change = f.store.changeVideoOrders.bind(f.store);
  t.mock.method(f.store, 'changeVideoOrders', async (...args: Parameters<typeof change>) => {
    const result = await change(...args);
    if (result.videoOrders?.at(-1)?.fal?.replaces) {
      const { nodes } = await f.current();
      nodes[0].data.prompt = 'Newer edit';
      await f.store.updateCanvas(...f.ids, { nodes });
    }
    return result;
  });
  await assert.rejects(f.executor.runNode(...f.args, confirmation), /order changed/);
  const orders = (await f.read()).videoOrders!;
  assert.equal(orders.length, 1);
  assert.equal(orders[0].supersededBy, undefined);
  assert.equal(orders[0].fal?.confirmationVersion, confirmation.confirmedVideoOrderVersion + 1);
  assert.equal((await f.selection()).prompt, 'Newer edit');
  assert.equal(f.queue.posts, 1);
});

test('lost Fal submission retains the guarded receipt until one explicit replacement', async t => {
  const f = await falQueue(t);
  const guarded = { guarded: true, externalMcp: true, idempotencyKey: 'logical-run' };
  f.queue.loseResponse = true;
  await assert.rejects(f.executor.runNode(...f.args, guarded), /lost response/);
  const original = await f.order();
  assert.equal(original.taskId, '');
  assert.equal(await f.receipt().pendingJob(), original.id);
  assert.equal((await f.recover() as { delivery?: string }).delivery, 'needs_review');
  await assert.rejects(f.open().runNode(...f.args, guarded), VideoPendingError);
  await assert.rejects(f.open().runNode(...f.args, { confirmedVideoOrderId: original.id }));
  const confirmation = await f.confirm();
  await assert.rejects(f.open().runNode(...f.args, { ...guarded, ...confirmation }));
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results], [1, 0, 0]);
  f.queue.loseResponse = false;
  const result = await f.open().runNode(...f.args, confirmation);
  const [old, replacement] = (await f.read()).videoOrders!;
  assert.equal(old.supersededBy, replacement.id);
  assert.equal(replacement.fal?.replaces, original.id);
  assert.equal(replacement.status, 'saved');
  assert.equal(result.job.totalCostUsd, undefined);
  assert.equal(result.node.data.takeHistory?.at(-1)?.costUsd, undefined);
  assert.equal(await f.receipt().pendingJob(), undefined);
  await assert.rejects(f.receipt(guarded.idempotencyKey).check(), /already completed/);
  await assert.rejects(f.open().runNode(...f.args, { ...confirmation, expectedRevision: (await f.current()).revision }));
  assert.equal(f.queue.posts, 2);
});

for (const code of [200, 202, 400] as const) {
  test('stopping a live Fal task preserves its receipt for later lookup after HTTP ' + code, async t => {
    const f = await falQueue(t);
    const jobId = 'job-live';
    const stops: boolean[] = [];
    f.queue.state = code === 200 ? 'IN_QUEUE' : 'IN_PROGRESS';
    f.queue.cancelCode = code;
    f.queue.onPoll = () => stops.push(f.executor.cancelJob(jobId), f.executor.cancelJob(jobId));
    await assert.rejects(f.executor.runNode(...f.args, { jobId, guarded: true, idempotencyKey: 'start' }));
    assert.deepEqual(stops, [true, false]);
    assert.equal(f.executor.getJob(jobId)?.status, 'cancelled');
    assert.match(f.executor.getJob(jobId)?.message ?? '', /Charges may still apply/);
    assert.deepEqual(f.queue.cancels, [{
      url: base + '/studio/clip/requests/req-1/cancel?token=live-only', authenticated: true, redirect: 'error', aborted: false,
    }]);
    const original = await f.order();
    assert.equal(original.taskId, 'req-1');
    assert.equal(original.status, 'pending');
    assert.equal(await f.receipt().pendingJob(), original.id);
    assert.doesNotMatch(await f.metadata(), /live-only|cancel_url|fixture-key/);

    f.queue.onPoll = undefined;
    f.queue.state = 'COMPLETED';
    if (code === 200) f.queue.statusCode = 404;
    const result = await f.recover();
    if (code === 200) {
      assert.ok('delivery' in result && result.delivery === 'needs_review');
      assert.equal((await f.order()).fal?.needsReview, 'result_missing');
      assert.equal(await f.receipt().pendingJob(), original.id);
      assert.equal(f.queue.downloads.length, 0);
    } else {
      assert.ok('delivery' in result && result.delivery === 'applied');
      assert.equal((await f.selection()).takeHistory?.[0].id, original.take.id);
      assert.equal(await f.receipt().pendingJob(), undefined);
      assert.equal(f.queue.downloads.length, 1);
    }
    assert.equal((await f.order()).id, original.id);
    assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.cancels.length], [1, 2, 1]);
  });
}

test('a user stop with no Fal receipt retains an unconfirmed order and never guesses a cancel URL', async t => {
  const f = await falQueue(t);
  f.queue.loseResponse = true;
  f.queue.accepted = () => { f.executor.cancelJob('job-submitting'); };
  await assert.rejects(f.executor.runNode(...f.args, { jobId: 'job-submitting' }));
  const job = f.executor.getJob('job-submitting');
  assert.equal(job?.status, 'cancelled');
  assert.equal(job?.dispatched, true);
  assert.match(job?.message ?? '', /Charges may still apply/);
  assert.equal((await f.order()).taskId, '');
  assert.equal((await f.order()).fal?.needsReview, 'submit_unknown');
  const result = await f.recover();
  assert.ok('delivery' in result && result.delivery === 'needs_review');
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.cancels.length], [1, 0, 0]);
});

test('stopping a Fal lookup does not cancel the original generation', async t => {
  const f = await falQueue(t);
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
  const original = await f.order();
  f.queue.pollFailure = false;
  const lookup = f.open();
  f.queue.onPoll = signal => {
    lookup.cancelJob('job-lookup');
    signal.throwIfAborted();
  };
  await assert.rejects(lookup.runNode(...f.args, { jobId: 'job-lookup' }));
  assert.equal(lookup.getJob('job-lookup')?.status, 'cancelled');
  assert.deepEqual(await f.order(), original);
  assert.deepEqual([f.queue.results, f.queue.cancels.length], [0, 0]);
  f.queue.onPoll = undefined;
  assert.equal((await f.recover()).status, 'saved');
  assert.deepEqual([f.queue.posts, f.queue.results, f.queue.cancels.length], [1, 1, 0]);
});

test('a live Fal completion racing a user stop is saved for recovery without cancellation', async t => {
  const f = await falQueue(t);
  f.queue.onPoll = () => { f.executor.cancelJob('job-complete'); };
  await assert.rejects(f.executor.runNode(...f.args, { jobId: 'job-complete' }));
  assert.equal(f.executor.getJob('job-complete')?.status, 'cancelled');
  assert.equal((await f.order()).status, 'succeeded');
  assert.deepEqual([f.queue.results, f.queue.cancels.length], [0, 0]);
  assert.equal((await f.recover()).status, 'saved');
  assert.deepEqual([f.queue.posts, f.queue.results, f.queue.cancels.length], [1, 1, 0]);
});

test('a live Fal stop refuses a cancel URL for a different task', async t => {
  const f = await falQueue(t);
  f.queue.cancelUrl = base + '/studio/clip/requests/other/cancel';
  f.queue.state = 'IN_PROGRESS';
  f.queue.onPoll = () => { f.executor.cancelJob('job-wrong-url'); };
  await assert.rejects(f.executor.runNode(...f.args, { jobId: 'job-wrong-url' }));
  assert.equal(f.executor.getJob('job-wrong-url')?.status, 'cancelled');
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.cancels.length], [1, 1, 0]);
  assert.equal((await f.order()).taskId, 'req-1');
});

for (const interrupt of ['poll', 'abort', 'close'] as const) {
  test('Fal resumes the bound ID across a restart after ' + interrupt, async t => {
    const f = await falQueue(t);
    const controller = new AbortController();
    if (interrupt === 'poll') f.queue.pollFailure = true;
    else f.queue.accepted = () => interrupt === 'abort' ? controller.abort() : f.executor.close();
    await assert.rejects(f.executor.runNode(...f.args, { signal: controller.signal }));
    const pending = await f.order();
    assert.deepEqual(f.queue.cancels, []);
    assert.equal(pending.taskId, 'req-1');
    assert.equal(pending.status, 'pending');
    assert.equal(pending.take.prompt, '');
    assert.doesNotMatch(await f.metadata(), /fixture-key|private fixture prompt|https:\/\/queue|signature=/);
    const visible = clientProject(await f.read()).videoOrders![0];
    assert.equal(visible.fal?.confirmationVersion, pending.fal!.confirmationVersion);
    assert.doesNotMatch(JSON.stringify(visible), /statusPath|resultPath|inputDigest|accountHash|completionDigest/);
    f.queue.pollFailure = false;
    f.queue.state = 'IN_PROGRESS';
    assert.equal((await f.recover()).status, 'pending');
    await assert.rejects(f.open().runNode(...f.args, await f.confirm()), MediaNodeBusyError);
    f.queue.state = 'COMPLETED';
    const { node } = await f.open().runNode(...f.args);
    assert.equal(node.data.takeHistory?.length, 1);
    assert.equal(node.data.takeHistory?.[0].prompt, '');
    assert.equal(node.data.takeHistory?.[0].id, pending.take.id);
    assert.equal((await f.order()).fal?.delivery, 'applied');
    assert.equal(f.queue.posts, 1);
  });
}

test('Fal keeps polling 202 queue states until a 200 completion', async t => {
  const f = await falQueue(t);
  const states = ['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED'];
  f.queue.onPoll = () => {
    f.queue.state = states[f.queue.polls - 1];
    f.queue.statusCode = f.queue.polls < 3 ? 202 : 200;
  };
  await f.executor.runNode(...f.args);
  assert.equal((await f.order()).status, 'saved');
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results, f.queue.downloads.length], [1, 3, 1, 1]);
});

test('a recovered Fal order reads a single 202 per lookup and keeps the original task', async t => {
  const f = await falQueue(t);
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
  const original = await f.order();
  f.queue.pollFailure = false;
  f.queue.statusCode = 202;
  for (const state of ['IN_QUEUE', 'IN_PROGRESS']) {
    f.queue.state = state;
    const polls = f.queue.polls;
    const result = await f.recover();
    assert.ok('delivery' in result && result.delivery === 'pending');
    assert.equal(f.queue.polls, polls + 1);
    assert.equal(f.queue.results, 0);
    assert.deepEqual(await f.order(), original);
  }
  f.queue.state = 'COMPLETED';
  await assert.rejects(f.recover(), /Unknown Fal task status/);
  assert.equal((await f.order()).status, 'pending');
  assert.equal(f.queue.results, 0);
  f.queue.statusCode = 200;
  assert.equal((await f.recover()).status, 'saved');
  assert.equal(f.queue.posts, 1);
});

for (const stage of ['result', 'download'] as const) {
  test('Fal never delivers a 202 ' + stage + ' body even if it contains valid data', async t => {
    const f = await falQueue(t);
    if (stage === 'result') f.queue.resultCode = 202;
    else f.queue.downloadCode = 202;
    await assert.rejects(f.executor.runNode(...f.args), /202/);
    await assert.rejects(f.recover(), /202/);
    assert.equal((await f.order()).status, 'succeeded');
    assert.equal((await f.selection()).takeHistory?.length ?? 0, 0);
    assert.equal(f.queue.downloads.length, stage === 'result' ? 0 : 2);
    f.queue.resultCode = f.queue.downloadCode = 200;
    assert.equal((await f.recover()).status, 'saved');
    assert.equal(f.queue.posts, 1);
  });
}

for (const [kind, reply] of [
  ['204', () => new Response(null, { status: 204 })],
  ['expired HTML', () => new Response('<html>expired</html>')],
  ['truncated JSON', () => new Response('{"outputs":[')],
  ['empty outputs', () => Response.json({ outputs: [] })],
  ['relative URL', () => Response.json({ outputs: [{ url: '/video.mp4' }] })],
] as const) {
  test('unusable completed Fal result requires explicit replacement: ' + kind, async t => {
    const f = await falQueue(t);
    f.queue.redirect = url => url.pathname.endsWith('/requests/req-1') ? reply() : undefined;
    await assert.rejects(f.executor.runNode(...f.args));
    assert.equal((await f.order()).status, 'succeeded');
    const lookup = await f.recover();
    assert.ok('delivery' in lookup && lookup.delivery === 'needs_review');
    await assert.rejects(f.open().runNode(...f.args));
    assert.equal(f.queue.posts, 1);
    const confirmation = await f.confirm();
    await assert.rejects(f.open().runNode(...f.args, { ...confirmation, confirmedVideoOrderVersion: -1 }));
    await assert.rejects(f.open().runNode(...f.args, { ...confirmation, expectedRevision: 'obsolete' }));
    assert.equal(f.queue.posts, 1);
    await f.open().runNode(...f.args, confirmation);
    assert.equal(f.queue.posts, 2);
    const [first, next] = (await f.read()).videoOrders!;
    assert.equal(first.supersededBy, next.id);
    assert.equal(next.status, 'saved');
  });
}

for (const [kind, reply] of [
  ['malformed', () => new Response('{"outputs":')],
  ['expired login', () => new Response('<html>Session expired. Sign in again.</html>')],
  ['denied after expiry', () => new Response(null, { status: 403 })],
  ['wrong ID', () => Response.json({ request_id: 'other', outputs: [] })],
  ['rate limit', () => new Response(null, { status: 429 })],
  ['mixed outputs', () => Response.json({ outputs: [base + '/video.mp4', {}] })],
  ['network', () => { throw new TypeError('network interrupted'); }],
  ['timeout', () => { throw new DOMException('timeout', 'TimeoutError'); }],
] as const) {
  test('original completed Fal result recovers after ' + kind, async t => {
    const f = await falQueue(t);
    f.queue.redirect = url => url.pathname.endsWith('/requests/req-1') ? reply() : undefined;
    await assert.rejects(f.executor.runNode(...f.args));
    if (kind === 'denied after expiry') {
      f.queue.redirect = url => url.pathname.endsWith('/requests/req-1') ? Response.json({ outputs: [] }) : undefined;
      await f.recover();
      assert.equal((await f.order()).fal?.needsReview, 'result_missing');
      f.queue.redirect = url => url.pathname.endsWith('/requests/req-1') ? reply() : undefined;
      await assert.rejects(f.recover(), VideoRecoveryAccessError);
    }
    if (kind !== 'malformed') {
      assert.equal((await f.order()).fal?.needsReview, undefined);
      await assert.rejects(f.open().runNode(...f.args, await f.confirm()), MediaNodeBusyError);
    }
    f.queue.redirect = undefined;
    assert.equal((await f.recover()).status, 'saved');
    assert.equal(f.queue.posts, 1);
  });
}

for (const [failure, status] of [['result', 500], ['result', 410], ['download', 404]] as const) {
  test('completed Fal task retries only retrieval after ' + failure + ' HTTP ' + status, async t => {
    const f = await falQueue(t);
    if (failure === 'result') f.queue.resultCode = status;
    else f.queue.downloadCode = status;
    await assert.rejects(f.executor.runNode(...f.args));
    assert.equal((await f.order()).status, 'succeeded');
    if (status !== 500) {
      assert.equal((await f.order()).fal?.needsReview, 'result_missing');
      const result = await f.recover();
      assert.ok('delivery' in result && result.delivery === 'needs_review');
    } else {
      await assert.rejects(f.open().runNode(...f.args, await f.confirm()), MediaNodeBusyError);
    }
    f.queue.resultCode = f.queue.downloadCode = 200;
    assert.equal((await f.recover()).status, 'saved');
    const { results, downloads } = f.queue;
    assert.ok(results >= 2);
    assert.equal((await f.recover()).status, 'saved');
    assert.equal(f.queue.results, results);
    assert.equal(downloads.length, failure === 'download' ? 3 : 1);
    assert.equal(f.queue.posts, 1);
    assert.equal((await f.selection()).takeHistory?.length, 1);
    assert.doesNotMatch(await f.metadata(), /signature=|private fixture prompt/);
  });
}

for (const batches of [false, true]) {
  for (const action of ['unlink', 'replace'] as const) {
    test(`Fal download 410 survives reopen and retry before ${action}, batches=${batches}`, async t => {
      const f = await falQueue(t, batches);
      const operation = { guarded: true, externalMcp: true, idempotencyKey: 'expired-download' };
      f.queue.state = 'COMPLETED';
      f.queue.downloadCode = 410;
      await assert.rejects(f.executor.runNode(...f.args, operation), /Fal video download failed \(410\)/);
      const original = await f.order();
      assert.equal(original.status, 'succeeded');
      assert.equal(original.fal?.needsReview, 'result_missing');
      assert.equal(original.taskId, 'req-1');
      assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results, f.queue.downloads.length], [1, 1, 1, 1]);
      f.executor.close();

      const store = f.disk();
      const reopened = f.open(store);
      const orders = async () => (await store.getProject(f.project.id)).videoOrders!;
      assert.deepEqual(await orders(), [original]);
      await assert.rejects(reopened.runNode(...f.args, operation), (error: unknown) =>
        error instanceof VideoPendingError && error.orderId === original.id && error.taskId === original.taskId);
      await assert.rejects(reopened.runNode(...f.args), VideoPendingError);
      const [pending] = await orders();
      assert.equal(pending.id, original.id);
      assert.equal(pending.status, 'succeeded');
      assert.equal(pending.fal?.needsReview, 'result_missing');
      assert.equal(pending.supersededBy, undefined);
      assert.equal(await f.receipt().pendingJob(), original.id);
      assert.equal((await f.selection()).takeHistory?.length ?? 0, 0);
      assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results], [1, 1, 3]);
      assert.deepEqual(f.queue.downloads, Array(3).fill('/output/req-1-0.mp4'));

      const confirmation = await f.confirm();
      if (action === 'unlink') {
        await releaseFalOrder(store, f.project.id, pending.id, confirmation.confirmedVideoOrderVersion,
          confirmation.expectedRevision!, id => id === f.project.id);
        const retained = await orders();
        assert.equal(retained.length, 1);
        assert.equal(retained[0].id, original.id);
        assert.ok(retained[0].supersededBy);
      } else {
        f.queue.downloadCode = 200;
        await reopened.runNode(...f.args, confirmation);
        const [old, replacement] = await orders();
        assert.equal(old.id, original.id);
        assert.equal(old.supersededBy, replacement.id);
        assert.equal(replacement.taskId, 'req-2');
        assert.equal(replacement.status, 'saved');
        assert.deepEqual((await f.selection()).takeHistory?.map(take => take.id), [replacement.take.id]);
      }
      assert.equal(await f.receipt().pendingJob(), undefined);
      await assert.rejects(f.open().runNode(...f.args, operation), /already completed/);
      assert.equal(f.queue.posts, action === 'unlink' ? 1 : 2);
    });
  }
}

test('two videos stay one take after the second asset write failed', async t => {
  const f = await falQueue(t);
  f.queue.outputs = 2;
  const save = f.store.saveAssetBuffer.bind(f.store);
  let writes = 0;
  t.mock.method(f.store, 'saveAssetBuffer', (...args: Parameters<typeof save>) => {
    if (++writes === 2) throw new Error('second file failed');
    return save(...args);
  });
  await assert.rejects(f.executor.runNode(...f.args), /second file/);
  assert.equal((await f.order()).fal?.expectedOutputCount, 2);
  assert.equal((await f.selection()).takeHistory?.length ?? 0, 0);
  f.queue.outputs = 1;
  await assert.rejects(f.recover(), /count changed/);
  f.queue.outputs = 2;
  assert.equal((await f.recover()).status, 'saved');
  assert.equal((await f.recover()).status, 'saved');
  const take = (await f.selection()).takeHistory!;
  assert.equal(take.length, 1);
  assert.equal(take[0].outputAssets?.length, 2);
  assert.deepEqual(f.queue.downloads, ['/output/req-1-0.mp4', '/output/req-1-1.mp4', '/output/req-1-0.mp4', '/output/req-1-1.mp4']);
  assert.equal(f.queue.posts, 1);
});

test('a guarded polling key cannot create a new order after another executor finishes the lookup', async t => {
  const f = await falQueue(t);
  const guarded = { guarded: true, externalMcp: true, idempotencyKey: 'poll-only' };
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
  f.queue.pollFailure = false;
  f.queue.state = 'IN_PROGRESS';
  for (let i = 0; i < 2; i++) await assert.rejects(f.open().runNode(...f.args, guarded), VideoPendingError);
  f.queue.state = 'COMPLETED';
  assert.equal((await f.recover()).status, 'saved');
  await assert.rejects(f.open().runNode(...f.args, guarded), /already completed/);
  assert.equal(f.queue.posts, 1);
});

test('a settled Fal order blocks replay even if the original pending marker went missing', async t => {
  const f = await falQueue(t);
  const guarded = { guarded: true, externalMcp: true, idempotencyKey: 'original-key' };
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args, guarded), /poll interrupted/);
  await f.receipt().clearIfPending((await f.order()).id);
  f.queue.pollFailure = false;
  assert.equal((await f.recover()).status, 'saved');
  await assert.rejects(f.open().runNode(...f.args, guarded), /already completed/);
  assert.equal(f.queue.posts, 1);
});

test('a restart after a recorded terminal failure closes only the failed job receipt', async t => {
  const f = await falQueue(t);
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args, { guarded: true, idempotencyKey: 'failed-job' }), /poll interrupted/);
  const original = await f.order();
  assert.equal(await f.receipt().pendingJob(), original.id);
  // Model a process exit after recording the provider failure but before receipt cleanup.
  await f.store.changeVideoOrders(f.project.id, project => { project.videoOrders![0].status = 'failed'; });
  assert.equal((await f.recover()).status, 'failed');
  assert.equal(await f.receipt().pendingJob(), undefined);
  await f.receipt('other-operation').claim('job-other');
  assert.equal((await f.recover()).status, 'failed');
  assert.equal(await f.receipt().pendingJob(), 'job-other');
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results], [1, 1, 0]);
});

test('restarts between attachment and settlement close the original receipt with no network', async t => {
  const f = await falQueue(t);
  f.queue.outputs = 2;
  const add = f.store.addProjectCost.bind(f.store);
  t.mock.method(f.store, 'addProjectCost', (...args: Parameters<typeof add>) => {
    if (args[2]?.status === 'saved') throw new Error('before settlement');
    return add(...args);
  });
  await assert.rejects(f.executor.runNode(...f.args, { guarded: true, idempotencyKey: 'one' }), /before settlement/);
  const original = await f.order();
  assert.equal(await f.receipt().pendingJob(), original.id);
  assert.equal(original.status, 'succeeded');
  assert.equal((await f.selection()).takeHistory?.length, 1);
  assert.equal((await f.recover()).status, 'saved');
  assert.equal(await f.receipt().pendingJob(), undefined);
  await assert.rejects(f.receipt('one').check(), /already completed/);
  await f.receipt().claim('job-unrelated');
  await f.recover();
  assert.equal(await f.receipt().pendingJob(), 'job-unrelated');
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results, f.queue.downloads.length], [1, 1, 1, 2]);
});

for (const receiptId of ['request.with.dot', 'x'.repeat(161), null]) {
  test('custom Fal delivers a live-only receipt and prevents replay: ' + (receiptId === null ? 'missing' : receiptId.length), async t => {
    const f = await falQueue(t);
    f.queue.receiptId = receiptId;
    const guarded = { guarded: true, externalMcp: true, idempotencyKey: 'live-only' };
    await f.executor.runNode(...f.args, guarded);
    const saved = await f.order();
    assert.equal(saved.status, 'saved');
    assert.equal(saved.taskId, '');
    assert.equal(saved.fal?.route, undefined);
    assert.equal(saved.fal?.needsReview, undefined);
    assert.equal(saved.fal?.delivery, 'applied');
    assert.equal((await f.selection()).takeHistory?.[0].id, saved.take.id);
    assert.equal(await f.receipt().pendingJob(), undefined);
    assert.doesNotMatch(await f.metadata(), /request\.with\.dot|x{161}|signature=|fixture-key/);
    await assert.rejects(f.open().runNode(...f.args, guarded), /already completed/);
    assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results, f.queue.downloads.length], [1, 1, 1, 1]);
    assert.equal((await f.recover()).status, 'saved');
    assert.equal(f.queue.posts, 1);
  });
}

test('interrupted live-only receipt stays blocked without persisting URLs or submitting again', async t => {
  const f = await falQueue(t);
  f.queue.receiptId = 'gateway.receipt';
  f.queue.pollFailure = true;
  const guarded = { guarded: true, externalMcp: true, idempotencyKey: 'live-only-failed' };
  await assert.rejects(f.executor.runNode(...f.args, guarded), /poll interrupted/);
  const pending = await f.order();
  assert.equal(pending.status, 'pending');
  assert.equal(pending.taskId, '');
  assert.equal(pending.fal?.needsReview, 'route_invalid');
  assert.equal(pending.fal?.route, undefined);
  assert.doesNotMatch(await f.metadata(), /gateway\.receipt|signature=|fixture-key/);
  await assert.rejects(f.open().runNode(...f.args, guarded));
  await assert.rejects(f.open().runNode(...f.args), VideoPendingError);
  assert.equal(await f.receipt().pendingJob(), pending.id);
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results], [1, 1, 0]);
});

test('live-only terminal failure releases only its own guarded receipt', async t => {
  const f = await falQueue(t);
  f.queue.receiptId = null;
  f.queue.failure = 'generation rejected';
  await assert.rejects(f.executor.runNode(...f.args, { guarded: true, idempotencyKey: 'live-only-terminal' }), /generation failed/);
  assert.equal((await f.order()).status, 'failed');
  assert.equal((await f.order()).waitTimedOut, undefined);
  assert.equal(await f.receipt().pendingJob(), undefined);
  await f.receipt('unrelated-operation').claim('job-unrelated');
  assert.equal((await f.recover()).status, 'failed');
  assert.equal(await f.receipt().pendingJob(), 'job-unrelated');
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results], [1, 1, 0]);
});

test('live-only receipt still rejects a different origin and a mismatched response ID', async t => {
  const f = await falQueue(t);
  f.queue.receiptId = 'gateway.receipt';
  f.queue.invalidRoute = true;
  await assert.rejects(f.executor.runNode(...f.args), VideoRecoveryAccessError);
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results], [1, 0, 0]);
  f.queue.invalidRoute = false;
  f.queue.replyId = 'other';
  await assert.rejects(f.open().runNode(...f.args, await f.confirm()), VideoRecoveryAccessError);
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results], [2, 1, 0]);
});

test('invalid queue receipts and changed access never send credentials to another destination', async t => {
  const f = await falQueue(t);
  f.queue.invalidRoute = true;
  await assert.rejects(f.executor.runNode(...f.args), VideoRecoveryAccessError);
  const original = await f.order();
  assert.equal(original.fal?.needsReview, 'route_invalid');
  assert.equal(original.fal?.route, undefined);
  const result = await f.recover();
  assert.ok('delivery' in result && result.delivery === 'needs_review');
  const first = await f.confirm();
  const release = (version: number, revision: string, allow = true) =>
    releaseFalOrder(f.store, f.project.id, original.id, version, revision, () => allow);
  await assert.rejects(release(first.confirmedVideoOrderVersion, first.expectedRevision!, false));
  await assert.rejects(release(first.confirmedVideoOrderVersion, 'stale'));
  await assert.rejects(release(first.confirmedVideoOrderVersion + 1, first.expectedRevision!));
  await release(first.confirmedVideoOrderVersion, first.expectedRevision!);
  await assert.rejects(release(first.confirmedVideoOrderVersion, first.expectedRevision!));
  assert.ok((await f.order()).supersededBy);
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results], [1, 0, 0]);
});

test('disabled provider, changed key or base, denied project and modified route stop before lookup', async t => {
  const f = await falQueue(t);
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
  const order = await f.order();
  const calls = f.queue.polls;
  await assert.rejects(f.open().recoverVideoOrder(f.project.id, order.id, () => false));
  for (const patch of [{ enabled: false }, { apiKey: 'changed' }, { baseUrl: 'https://other.invalid' }]) {
    await f.service.upsertProvider({ ...provider, ...patch });
    await assert.rejects(f.recover(), VideoRecoveryAccessError);
  }
  await f.service.upsertProvider(provider);
  await f.store.changeVideoOrders(f.project.id, project => {
    project.videoOrders![0].fal!.route!.statusPath = '/other/app/requests/req-1/status';
  });
  await assert.rejects(f.recover(), VideoRecoveryAccessError);
  assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results], [1, calls, 0]);
});

for (const batches of [false, true]) {
  for (const phase of ['before-id', 'after-id']) {
    test('competing Fal executors and a process exit ' + phase + ', batches=' + batches, { timeout: 45_000 }, async t => {
      const f = await falQueue(t, batches);
      const flag = batches ? '1' : '0';
      const owner = fork(new URL('./fixtures/fal-node-owner.ts', import.meta.url), [f.root, ...f.args, flag, phase], {
        cwd: f.root, execArgv: ['--experimental-strip-types'], signal: t.signal,
        env: { HOME: f.root, USERPROFILE: f.root, APPDATA: f.root, LOCALAPPDATA: f.root,
          OPENTV_HOME: f.root, OPENTV_MEDIA_BATCHES: flag, OPENTV_TELEMETRY: '0', DO_NOT_TRACK: '1' },
      });
      const exit = once(owner, 'exit');
      try {
        const [checkpoint] = await Promise.race([once(owner, 'message'), exit]);
        assert.deepEqual(checkpoint, { phase, posts: 1 });
        const original = await f.order();
        assert.equal(original.taskId, phase === 'before-id' ? '' : 'child-1');
        assert.equal(await f.receipt().pendingJob(), original.id);
        const before = await f.selection();
        const confirm = await f.confirm();
        await assert.rejects(f.open().runNode(...f.args), MediaNodeBusyError);
        await assert.rejects(f.open().runNode(...f.args, confirm), MediaNodeBusyError);
        await assert.rejects(f.recover(), MediaNodeBusyError);
        await assert.rejects(f.open().runWorkflow(...f.ids, { nodeIds: [f.node.id] }), /busy/i);
        assert.deepEqual(await f.selection(), before);
        assert.deepEqual(await f.order(), original);
        assert.equal(f.queue.posts, 0);
      } finally {
        if (owner.connected) owner.disconnect();
        await exit;
      }
      assert.equal(owner.exitCode, 42);
      const original = await f.order();
      const result = await f.recover();
      if (phase === 'before-id') {
        assert.ok('delivery' in result && result.delivery === 'needs_review');
        await assert.rejects(f.open().runNode(...f.args), VideoPendingError);
        assert.equal(await f.receipt().pendingJob(), original.id);
        assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results], [0, 0, 0]);
        await f.open().runNode(...f.args, await f.confirm());
        assert.equal((await f.order()).fal?.replaces, original.id);
        assert.equal(f.queue.posts, 1);
      } else {
        assert.ok('delivery' in result && result.delivery === 'applied');
        assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results], [0, 1, 1]);
        assert.equal((await f.order()).id, original.id);
      }
      assert.equal((await f.selection()).takeHistory?.length, 1);
      assert.equal(await f.receipt().pendingJob(), undefined);
      await assert.rejects(f.receipt('child-order').check(), /already completed/);
    });
  }
}
