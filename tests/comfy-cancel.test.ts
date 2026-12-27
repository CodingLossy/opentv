import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { generateLocalImage, generateLocalVideo } from '../server/providers/local-video.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';

const baseUrl = 'http://127.0.0.1:8188/comfy';
const options = { baseUrl, apiKey: 'fixture', notes: 'engine=comfyui', model: 'local-h3', prompt: 'test' };

function backend(t: TestContext, reply: (path: string, init: RequestInit) => Response | Promise<Response>) {
  const env = t.mock.property(process, 'env');
  env.env = { ...env.env, OPENTV_LOCAL_H3_WORKFLOW: '', OPENTV_LOCAL_H3_IMAGE_WORKFLOW: '' };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.ok(url.startsWith(baseUrl + '/'));
    const path = url.slice(baseUrl.length);
    if (path === '/object_info') return Response.json({ MiniMaxH3Loader: {}, MiniMaxH3Sampler: {}, SaveVideo: {} });
    calls.push(path);
    return reply(path, init);
  });
  return calls;
}

for (const [engine, generate] of [['comfyui', generateLocalVideo], ['freevideo', generateLocalImage]] as const) {
  test(engine + ' cancels only the accepted prompt when the history request is aborted', async t => {
    const controller = new AbortController();
    const reason = new Error('cancelled by user');
    let cleanup: RequestInit | undefined;
    const calls = backend(t, (path, init) => {
      if (path === '/prompt') return Response.json({ prompt_id: 'job 1' });
      if (path === '/history/job%201') {
        controller.abort(reason);
        init.signal?.throwIfAborted();
      }
      cleanup = init;
      return Response.json({ cancelled: true });
    });
    await assert.rejects(generate({ ...options, notes: 'engine=' + engine, signal: controller.signal }), err => err === reason);
    assert.deepEqual(calls, ['/prompt', '/history/job%201', '/api/jobs/job%201/cancel']);
    assert.equal(cleanup?.method, 'POST');
    assert.equal(cleanup?.redirect, 'error');
    assert.equal(new Headers(cleanup?.headers).get('authorization'), 'Bearer fixture');
    assert.equal(cleanup?.signal?.aborted, false);
  });
}

test('the overall deadline removes just the expired prompt from a legacy queue', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let deletion: unknown;
  const calls = backend(t, (path, init) => {
    if (path === '/prompt') return Response.json({ prompt_id: 'slow' });
    if (path === '/history/slow') now += 15 * 60_000;
    if (path === '/api/jobs/slow/cancel') return new Response(null, { status: 404 });
    if (path === '/queue') deletion = JSON.parse(String(init.body));
    return Response.json({});
  });
  await assert.rejects(generateLocalVideo(options), /Local generation timed out waiting for job slow/);
  assert.deepEqual(calls, ['/prompt', '/history/slow', '/api/jobs/slow/cancel', '/queue']);
  assert.deepEqual(deletion, { delete: ['slow'] });
});

function firstHistoryTimer(t: TestContext) {
  const timer = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 15_000 && !timer.signal.aborted ? timer.signal : timeout(ms));
  return timer;
}

test('a terminal history timeout cancels the prompt and preserves the original error', async t => {
  const timer = firstHistoryTimer(t);
  const reason = new DOMException('history timed out', 'TimeoutError');
  const calls = backend(t, (path, init) => {
    if (path === '/prompt') return Response.json({ prompt_id: 'image' });
    if (path === '/history/image') {
      timer.abort(reason);
      init.signal?.throwIfAborted();
    }
    throw new Error('cleanup unavailable');
  });
  await assert.rejects(generateLocalImage({ ...options, notes: 'engine=freevideo' }), error => error === reason);
  assert.deepEqual(calls, ['/prompt', '/history/image', '/api/jobs/image/cancel']);
});

test('a timed-out history body can still be retried to completion', async t => {
  const timer = firstHistoryTimer(t);
  const calls = backend(t, (path, init) => {
    if (path === '/prompt') return Response.json({ prompt_id: 'retry' });
    if (path === '/history/retry' && !timer.signal.aborted) {
      return new Response(new ReadableStream({
        pull(stream) {
          timer.abort(new DOMException('body timed out', 'TimeoutError'));
          stream.error(init.signal?.reason);
        },
      }));
    }
    if (path === '/history/retry') return Response.json({ retry: {
      status: { completed: true }, outputs: { 1: { videos: [{ filename: 'clip.mp4' }] } },
    } });
    return new Response(new Uint8Array(VALID_MP4_BUFFER));
  });
  await generateLocalVideo(options);
  assert.deepEqual(calls.map(path => path.split('?')[0]), ['/prompt', '/history/retry', '/history/retry', '/view']);
});

test('aborting a history body read stops progress before the next poll', async t => {
  const controller = new AbortController();
  const progress: string[] = [];
  const calls = backend(t, path => {
    if (path === '/prompt') return Response.json({ prompt_id: 'reading' });
    if (path !== '/history/reading') return new Response(null);
    return new Response(new ReadableStream({
      pull(stream) {
        controller.abort();
        stream.error(controller.signal.reason);
      },
    }));
  });
  await assert.rejects(generateLocalImage({ ...options, signal: controller.signal,
    onProgress: message => { progress.push(message); },
  }), error => error === controller.signal.reason);
  assert.equal(progress.some(message => message.startsWith('Generating locally')), false);
  assert.deepEqual(calls, ['/prompt', '/history/reading', '/api/jobs/reading/cancel']);
});

test('cancelling between history polls preserves the abort reason even if cleanup fails', async t => {
  const controller = new AbortController();
  const reason = new Error('workflow stopped');
  const calls = backend(t, path => {
    if (path === '/prompt') return Response.json({ prompt_id: 'waiting' });
    if (path === '/history/waiting') return Response.json({});
    throw new Error('cleanup unavailable');
  });
  await assert.rejects(generateLocalVideo({ ...options, signal: controller.signal,
    onProgress: message => {
      if (message.startsWith('Generating locally')) setImmediate(() => controller.abort(reason));
    },
  }), error => error === reason);
  assert.deepEqual(calls, ['/prompt', '/history/waiting', '/api/jobs/waiting/cancel']);
});

for (const status of [404, 405, 403, 500]) {
  test('ComfyUI cancellation handles HTTP ' + status + ' without interrupting another job', async t => {
    const controller = new AbortController();
    let deletion: unknown;
    const calls = backend(t, (path, init) => {
      if (path === '/prompt') return Response.json({ prompt_id: 'mine' });
      if (path === '/history/mine') return Response.json({});
      if (path === '/queue') deletion = JSON.parse(String(init.body));
      return new Response(null, { status });
    });
    await assert.rejects(generateLocalVideo({ ...options, signal: controller.signal,
      onProgress: message => { if (message.startsWith('Generating locally')) controller.abort(); },
    }), /cancel|abort/i);
    const fallback = status === 404 || status === 405;
    assert.deepEqual(calls, ['/prompt', '/history/mine', '/api/jobs/mine/cancel', ...(fallback ? ['/queue'] : [])]);
    assert.deepEqual(deletion, fallback ? { delete: ['mine'] } : undefined);
  });
}

test('image cancellation can still remove a queued prompt on a legacy server', async t => {
  const controller = new AbortController();
  const reason = new Error('cancelled after acceptance');
  let deletion: unknown;
  const calls = backend(t, (path, init) => {
    if (path === '/prompt') return Response.json({ prompt_id: 'image' });
    if (path === '/queue') deletion = JSON.parse(String(init.body));
    return new Response(null, { status: path === '/queue' ? 200 : 404 });
  });
  await assert.rejects(generateLocalImage({ ...options, signal: controller.signal,
    onProgress: message => {
      if (message.startsWith('Queued local job')) {
        controller.abort(reason);
        throw reason;
      }
    },
  }), error => error === reason);
  assert.deepEqual(calls, ['/prompt', '/api/jobs/image/cancel', '/queue']);
  assert.deepEqual(deletion, { delete: ['image'] });
});

test('aborting submission without an accepted ID never requests cancellation', async t => {
  const controller = new AbortController();
  const calls = backend(t, (_path, init) => {
    controller.abort();
    init.signal?.throwIfAborted();
    return new Response(null);
  });
  await assert.rejects(generateLocalVideo({ ...options, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(calls, ['/prompt']);
});

test('cancelling just after submission survives an unreachable cancellation endpoint', async t => {
  const controller = new AbortController();
  const calls = backend(t, path => {
    if (path === '/prompt') return Response.json({ prompt_id: 'mine' });
    throw new Error('cleanup unavailable');
  });
  await assert.rejects(generateLocalVideo({ ...options, signal: controller.signal,
    onProgress: message => { if (message.startsWith('Queued local job')) controller.abort(); },
  }), /cancel|abort/i);
  assert.deepEqual(calls, ['/prompt', '/api/jobs/mine/cancel']);
});

test('a history error or a late abort after completion never cancels the backend prompt', async t => {
  const controller = new AbortController();
  let failed = true;
  const calls = backend(t, path => {
    if (path === '/prompt') return Response.json({ prompt_id: 'job' });
    if (path === '/history/job') return Response.json({ job: failed ? { status: { status_str: 'error' } } : {
      status: { completed: true }, outputs: { 1: { images: [{ filename: 'clip.mp4' }] } },
    } });
    return new Response(new Uint8Array(VALID_MP4_BUFFER));
  });
  const run = () => generateLocalVideo({ ...options, signal: controller.signal });
  await assert.rejects(run(), /Local generation failed/);
  failed = false;
  await run();
  controller.abort();
  assert.deepEqual(calls.map(path => path.split('?')[0]), ['/prompt', '/history/job', '/prompt', '/history/job', '/view']);
});

test('cancelling a media download leaves the completed prompt alone', async t => {
  const controller = new AbortController();
  const calls = backend(t, (path, init) => {
    if (path === '/prompt') return Response.json({ prompt_id: 'done' });
    if (path === '/history/done') return Response.json({ done: {
      status: { completed: true }, outputs: { 1: { videos: [{ filename: 'clip.mp4' }] } },
    } });
    controller.abort();
    init.signal?.throwIfAborted();
    return new Response(null);
  });
  await assert.rejects(generateLocalVideo({ ...options, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(calls.map(path => path.split('?')[0]), ['/prompt', '/history/done', '/view']);
});
