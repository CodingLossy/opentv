import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { generateWaveSpeedMedia } from '../server/providers/wavespeed.ts';

function startHangingServer(mode: 'submit' | 'poll') {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    if (mode === 'poll' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { id: 'task-1', status: 'processing' } }));
      return;
    }
    // Intentionally leave submit (mode === 'submit') or poll (mode === 'poll') hanging.
  });
  return new Promise<{ url: string; getRequests: () => number; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        getRequests: () => requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test('generateWaveSpeedMedia aborts promptly when caller signal fires during submit', async (t) => {
  const server = await startHangingServer('submit');
  t.after(() => server.close());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('user cancelled')), 50);
  t.after(() => clearTimeout(timer));
  const started = Date.now();
  await assert.rejects(() =>
    generateWaveSpeedMedia({
      apiKey: 'test-key',
      model: 'wavespeed:test/model',
      modality: 'image',
      prompt: 'hello',
      baseUrl: server.url,
      signal: controller.signal,
    }),
  );
  assert.ok(Date.now() - started < 5_000, 'should abort promptly on caller signal');
});

test('generateWaveSpeedMedia still honors request timeout when a live caller signal is passed', async (t) => {
  const originalTimeout = AbortSignal.timeout;
  const timeouts: number[] = [];
  AbortSignal.timeout = ((ms: number) => {
    timeouts.push(ms);
    return originalTimeout(Math.min(ms, 80));
  }) as typeof AbortSignal.timeout;
  t.after(() => { AbortSignal.timeout = originalTimeout; });

  const server = await startHangingServer('submit');
  t.after(() => server.close());
  const controller = new AbortController();
  await assert.rejects(() =>
    generateWaveSpeedMedia({
      apiKey: 'test-key',
      model: 'wavespeed:test/model',
      modality: 'image',
      prompt: 'hello',
      baseUrl: server.url,
      signal: controller.signal,
    }),
  );
  assert.ok(timeouts.includes(90_000), `expected 90s submit timeout, got ${timeouts}`);
  assert.equal(controller.signal.aborted, false);
});

test('generateWaveSpeedMedia preserves poll timeout when a live caller signal is passed', async (t) => {
  const originalTimeout = AbortSignal.timeout;
  const timeouts: number[] = [];
  AbortSignal.timeout = ((ms: number) => {
    timeouts.push(ms);
    return originalTimeout(Math.min(ms, 80));
  }) as typeof AbortSignal.timeout;
  t.after(() => { AbortSignal.timeout = originalTimeout; });

  const server = await startHangingServer('poll');
  t.after(() => server.close());
  const controller = new AbortController();
  await assert.rejects(() =>
    generateWaveSpeedMedia({
      apiKey: 'test-key',
      model: 'wavespeed:test/model',
      modality: 'image',
      prompt: 'hello',
      baseUrl: server.url,
      timeoutMs: 10_000,
      signal: controller.signal,
    }),
  );
  assert.ok(timeouts.includes(30_000), `expected 30s poll timeout, got ${timeouts}`);
  assert.equal(controller.signal.aborted, false);
});

test('generateWaveSpeedMedia succeeds normally with a live caller signal', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      code: 200,
      data: { id: 'task-ok', status: 'completed', outputs: ['https://example.com/out.png'] },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as { port: number };
  const controller = new AbortController();
  const result = await generateWaveSpeedMedia({
    apiKey: 'test-key',
    model: 'wavespeed:test/model',
    modality: 'image',
    prompt: 'hello',
    baseUrl: `http://127.0.0.1:${addr.port}`,
    signal: controller.signal,
  });
  assert.deepEqual(result, { urls: ['https://example.com/out.png'], predictionId: 'task-ok' });
});
