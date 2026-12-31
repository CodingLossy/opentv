import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VideoRecoveryAccessError } from '../server/providers/errors.ts';
import { base, falQueue } from './fixtures/fal-queue.ts';

function redirected(url: URL, code = 302) {
  if (url.searchParams.has('hop')) return;
  return new Response(null, { status: code, headers: { Location: '?hop=1&signature=redirect-secret' } });
}

for (const code of [301, 302, 303, 307, 308]) {
  test('Fal follows same-origin HTTP ' + code + ' for status, result and download, not submission', async t => {
    const f = await falQueue(t);
    f.queue.redirect = url => redirected(url, code);
    const guarded = { guarded: true, externalMcp: true, idempotencyKey: 'redirected' };
    await f.executor.runNode(...f.args, guarded);
    assert.equal((await f.order()).status, 'saved');
    assert.equal((await f.selection()).takeHistory?.length, 1);
    assert.deepEqual([f.queue.posts, f.queue.polls, f.queue.results, f.queue.downloads.length], [1, 1, 1, 1]);
    assert.equal(f.queue.retrievals.length, 6);
    for (const hit of f.queue.retrievals) {
      assert.equal(hit.redirect, 'manual');
      assert.equal(new URL(hit.url).origin, base);
      assert.equal(hit.auth, new URL(hit.url).pathname.startsWith('/output/') ? null : 'Key fixture-key');
    }
    assert.doesNotMatch(await f.metadata(), /redirect-secret|fixture-key|hop=1/);
    await assert.rejects(f.open().runNode(...f.args, guarded), /already completed/);
    assert.equal(f.queue.posts, 1);
  });
}

for (const mode of ['signed', 'dotted', 'missing'] as const) {
  test('redirected live-only Fal receipt delivers: ' + mode, async t => {
    const f = await falQueue(t);
    if (mode === 'signed') f.queue.signedRoute = true;
    else f.queue.receiptId = mode === 'dotted' ? 'receipt.with.dot' : null;
    f.queue.redirect = url => redirected(url);
    await f.executor.runNode(...f.args);
    const order = await f.order();
    assert.equal(order.status, 'saved');
    assert.equal(order.fal?.route, undefined);
    assert.equal((await f.selection()).takeHistory?.length, 1);
    assert.equal(f.queue.posts, 1);
    assert.doesNotMatch(await f.metadata(), /queue-secret|redirect-secret|receipt\.with\.dot|fixture-key/);
  });
}

test('Fal durable receipt survives interrupted redirected lookup and reopened recovery', async t => {
  const f = await falQueue(t);
  f.queue.redirect = url => redirected(url);
  f.queue.pollFailure = true;
  await assert.rejects(f.executor.runNode(...f.args), /poll interrupted/);
  const receipt = await f.order();
  assert.ok(receipt.fal?.route);
  f.queue.pollFailure = false;
  const result = await f.recover();
  assert.equal(result.status, 'saved');
  assert.equal((await f.selection()).takeHistory?.[0].id, receipt.take.id);
  assert.equal(f.queue.posts, 1);
});

for (const location of ['https://foreign.invalid/status', 'http://queue.example.invalid/status',
  'https://user:password@queue.example.invalid/status', 'blob:https://queue.example.invalid/opaque',
  '#fragment', 'https://[invalid', '', '?loop=1']) {
  test('Fal refuses unsafe or looping retrieval redirect: ' + location, async t => {
    const f = await falQueue(t);
    f.queue.redirect = () => new Response(null, { status: 302, headers: { Location: location } });
    await assert.rejects(f.executor.runNode(...f.args), VideoRecoveryAccessError);
    assert.equal(f.queue.posts, 1);
    assert.ok(f.queue.retrievals.every(hit => new URL(hit.url).origin === base));
    assert.ok(f.queue.retrievals.length <= 2);
    assert.equal((await f.order()).status, 'pending');
    await assert.rejects(f.open().runNode(...f.args), VideoRecoveryAccessError);
    assert.equal(f.queue.posts, 1);
  });
}

test('Fal bounds a non-looping redirect chain', async t => {
  const f = await falQueue(t);
  f.queue.redirect = url => new Response(null, { status: 308, headers: { Location: '?hop=' + (Number(url.searchParams.get('hop')) + 1) } });
  await assert.rejects(f.executor.runNode(...f.args), VideoRecoveryAccessError);
  assert.equal(f.queue.retrievals.length, 6);
  assert.equal(f.queue.posts, 1);
  assert.equal((await f.order()).status, 'pending');
});

// The external-media helper's stricter default remains unchanged for other providers.
test('Fal external video allows same-origin redirect without credentials; other callers still refuse', async t => {
  const { externalVideo } = await import('../server/providers/upscale-media.ts');
  const { VALID_MP4_BUFFER } = await import('./fixtures/media.ts');
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/source')) {
      if (init?.redirect === 'error') throw new TypeError('redirect not allowed');
      return new Response(null, { status: 307, headers: { Location: '/clip?signature=private' } });
    }
    return new Response(VALID_MP4_BUFFER);
  });
  const signal = new AbortController().signal;
  await assert.rejects(externalVideo('https://cdn.example.invalid/source', signal), /Cannot download/);
  assert.equal(calls.length, 1);
  const media = await externalVideo('https://cdn.example.invalid/source', signal, undefined, true);
  assert.deepEqual(media, VALID_MP4_BUFFER);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => !new Headers(call.init?.headers).has('Authorization')));
  assert.equal(calls[1].init?.signal, calls[2].init?.signal);
  assert.ok(calls[1].init && 'dispatcher' in calls[1].init);
  assert.equal(calls[1].init?.credentials, 'omit');
});

for (const phase of ['result', 'download'] as const) {
  test('Fal refuses foreign ' + phase + ' redirect and reopens the original order safely', async t => {
    const f = await falQueue(t);
    f.queue.redirect = url => {
      const target = phase === 'download' ? url.pathname.startsWith('/output/') :
        url.pathname.includes('/requests/') && !url.pathname.endsWith('/status');
      if (target) return new Response(null, { status: 302, headers: { Location: 'https://foreign.invalid/clip' } });
    };
    await assert.rejects(f.executor.runNode(...f.args), VideoRecoveryAccessError);
    assert.equal((await f.order()).status, 'succeeded');
    assert.equal(f.queue.downloads.length, 0);
    assert.equal((await f.selection()).takeHistory?.length ?? 0, 0);
    f.queue.redirect = url => redirected(url);
    assert.equal((await f.recover()).status, 'saved');
    assert.equal(f.queue.posts, 1);
    assert.equal(f.queue.downloads.length, 1);
  });
}
