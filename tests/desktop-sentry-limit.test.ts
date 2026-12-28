import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createReporter } from '../desktop/src/sentry.ts';

async function fixture(t: TestContext, endpoint?: string) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 22, 23) });
  const dir = await mkdtemp(join(tmpdir(), 'error-limit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events: { level: string; tags: Record<string, string>; extra?: { suppressed_since_last_event: number } }[] = [];
  const sessions: { sid: string; init: boolean; status: string; errors: number }[] = [];
  let status = 200;
  let offline = false;
  let version = '1.0.0';
  let ready: Promise<void> | undefined;
  const order: string[] = [];
  const start = () => createReporter({
    dir, channel: 'stable', version, ids: {}, dsn: new URL('/1', 'https://example.invalid').href.replace('//', '//test@'),
    ready, allowed: () => true, hasDump: () => false,
    transport: async (_, init) => {
      if (endpoint) return fetch(endpoint, init);
      const item = JSON.parse(String(init.body).split('\n')[2]);
      if (offline) throw new Error('offline');
      order.push(item.level ?? item.status);
      if (item.event_id) events.push(item);
      else sessions.push(item);
      return new Response(null, { status: item.level === 'error' ? status : 200 });
    },
  });
  let reporter = start();
  return {
    events, sessions, order, outbox: join(dir, 'stable', 'outbox.json'), file: join(dir, 'stable', 'error-limit.json'),
    launch() { reporter = start(); },
    crashBeforeReady() {
      ready = new Promise<void>(() => {});
      reporter = start();
      reporter.capture('main', 'startup_failed', { name: 'Error', locations: [] }, 'ABCD-EFGH', true);
      ready = undefined;
    },
    async gpu() {
      reporter.capture('gpu', 'crashed', { name: 'Error', locations: [] }, 'ABCD-EFGH', true);
      await reporter.flush();
    },
    offline(value: boolean) { offline = value; },
    response(code: number) { status = code; },
    async restart(next = version) {
      version = next;
      reporter.end();
      reporter = start();
      reporter.sync();
      await reporter.flush();
    },
    async capture(line: number, fatal = false, localOnly = false, boundary = false) {
      const fault = { name: 'Error', locations: [{ file: 'main.js', line, column: 1 }] };
      reporter.capture(boundary ? 'renderer' : 'main', boundary ? 'route_boundary' : 'unhandled_rejection', fault, 'ABCD-EFGH', fatal, localOnly);
      await reporter.flush();
    },
  };
}

test('daily fingerprints survive a restart while release health counts all errors and crashes', async t => {
  const f = await fixture(t);
  await f.capture(1);
  assert.equal(f.events.length, 1);
  await f.capture(1);
  await f.capture(2, false, true);
  await f.restart();
  await f.capture(1);
  assert.equal(f.events.length, 1);
  await f.capture(2);
  assert.equal(f.events[1].extra?.suppressed_since_last_event, 2);
  for (let i = 3; i <= 14; i++) await f.capture(i);
  assert.equal(f.events.length, 12);
  await f.capture(1, true);
  await f.capture(1, true);
  assert.deepEqual(f.events.slice(12).map(e => e.level), ['fatal']);
  await f.restart();
  assert.deepEqual(f.sessions.map(s => [s.status, s.errors]), [
    ['ok', 0], ['exited', 3], ['ok', 0], ['crashed', 16], ['ok', 0],
  ]);
  await f.capture(1);
  assert.equal(f.events.length, 13);
  t.mock.timers.tick(3_600_000);
  await f.capture(1);
  assert.equal(f.events.length, 14);
  assert.equal(f.events.at(-1)?.extra?.suppressed_since_last_event, 2);
});

async function captureAll(f: Awaited<ReturnType<typeof fixture>>) {
  await f.capture(1, true);
  await f.capture(2);
  await f.capture(3, false, false, true);
}

test('corruption blocks all event groups through upgrades until the next UTC day', async t => {
  const f = await fixture(t);
  await f.capture(1, true);
  assert.equal(f.events.length, 1);
  const valid = JSON.parse(await readFile(f.file, 'utf8'));
  for (const record of ['{', 'null', '{}', JSON.stringify({ ...valid, day: 'bad' }),
    JSON.stringify({ ...valid, release: 'broken' }),
    JSON.stringify({ ...valid, ordinary: { seen: [null], attempts: 0 } }),
    JSON.stringify({ ...valid, fatal: { seen: [], attempts: -1 } }),
    JSON.stringify({ ...valid, boundary: null }), JSON.stringify({ ...valid, suppressed: -1 })]) {
    t.mock.timers.tick(61_000);
    await writeFile(f.file, record);
    await f.restart();
    await captureAll(f);
    assert.equal(JSON.parse(await readFile(f.file, 'utf8')).day, valid.day);
  }
  await f.restart('1.0.1');
  await captureAll(f);
  assert.equal(f.events.length, 1);
  assert.equal(f.sessions.filter(s => s.status === 'crashed').length, 10);
  t.mock.timers.tick(3_600_000);
  await f.restart();
  await captureAll(f);
  assert.deepEqual(f.events.map(item => item.level), ['fatal', 'fatal', 'error', 'error']);
});

test('repeated corruption before each launch never releases a crash loop', async t => {
  const f = await fixture(t);
  await f.restart();
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(61_000);
    await writeFile(f.file, '{');
    await f.restart();
    await f.capture(1, true);
  }
  assert.equal(f.events.length, 0);
});

for (const suffix of ['', '.tmp']) {
  test('a directory blocking the limit ' + (suffix ? 'write' : 'read') + ' prevents delivery', async t => {
    const f = await fixture(t);
    await f.restart();
    await mkdir(f.file + suffix);
    for (let i = 0; i < 8; i++) {
      t.mock.timers.tick(61_000);
      await f.restart();
      await captureAll(f);
    }
    assert.equal(f.events.length, 0);
    assert.equal(f.sessions.filter(s => s.status === 'crashed').length, 7);
  });
}

for (const failure of ['corrupt record', 'daily write', 'minute write']) {
  test('replay stops on a failed budget check: ' + failure, async t => {
    const f = await fixture(t);
    f.offline(true);
    await captureAll(f);
    const blocked = failure === 'daily write' ? f.file + '.tmp' : join(dirname(f.file), 'attempts.json.tmp');
    if (failure === 'corrupt record') await writeFile(f.file, '{');
    else await mkdir(blocked);
    f.offline(false);
    await f.restart();
    assert.equal(f.events.length, 0);
    assert.deepEqual(f.sessions.map(s => s.status), ['ok', 'crashed', 'ok']);
    if (failure === 'corrupt record') return;
    // More failed launches than the daily attempt ceiling must not use up the saved sample.
    for (let i = 0; i < 8; i++) {
      t.mock.timers.tick(61_000);
      await f.restart();
    }
    assert.equal(f.events.length, 0);
    await rm(blocked, { recursive: true });
    t.mock.timers.tick(61_000);
    await f.restart();
    assert.deepEqual(f.events.map(e => e.level), ['fatal']);
  });
}

test('a valid pre-fatal record keeps its ordinary fingerprints and allows the first crash', async t => {
  const f = await fixture(t);
  await f.capture(1);
  const legacy = JSON.parse(await readFile(f.file, 'utf8'));
  delete legacy.fatal;
  await writeFile(f.file, JSON.stringify(legacy));
  await f.restart();
  await f.capture(1);
  await f.capture(1, true);
  assert.deepEqual(f.events.map(e => e.level), ['error', 'fatal']);
});

test('a rate-limited error does not replay ahead of a crash or session', async t => {
  const f = await fixture(t);
  f.response(429);
  await f.capture(1);
  await f.restart();
  await f.capture(1, true);
  assert.deepEqual(f.events.map(e => e.level), ['error', 'fatal']);
  assert.equal(f.sessions.length, 3);
});

test('transient error replay is bounded across launches without dropping session envelopes', async t => {
  const f = await fixture(t);
  f.response(503);
  await f.capture(1);
  for (let i = 0; i < 26; i++) {
    t.mock.timers.tick(61_000);
    await f.restart();
  }
  assert.equal(f.events.filter(e => e.level === 'error').length, 24);
  assert.equal(f.events.filter(e => e.level === 'fatal').length, 0);
  assert.equal(f.sessions.length, 53);
});

async function exhaustOrdinary(t: TestContext) {
  const f = await fixture(t);
  f.response(503);
  for (let i = 1; i <= 12; i++) {
    await f.capture(i);
    t.mock.timers.tick(61_000);
  }
  f.response(200);
  await f.capture(1, true);
  assert.equal(f.events.filter(e => e.level === 'error').length, 24);
  t.mock.timers.tick(61_000);
  await f.capture(13);
  assert.equal(f.events.length, 25);
  return f;
}

test('upgrading resets both exhausted budgets and keeps the skipped count', async t => {
  const f = await exhaustOrdinary(t);
  await f.restart('1.0.1');
  await f.capture(1);
  assert.equal(f.events[25]?.extra?.suppressed_since_last_event, 1);
  await f.capture(13);
  assert.deepEqual(f.order.slice(-2), ['error', 'error']);
  assert.equal(f.events.length, 27);
});

test('route boundaries have their own bounded daily fingerprints and attempts', async t => {
  const f = await exhaustOrdinary(t);
  const boundary = (line: number) => f.capture(line, false, false, true);
  await boundary(1);
  assert.equal(f.events.length, 26);
  await f.restart();
  await boundary(1);
  assert.equal(f.events.length, 26);
  await boundary(2);
  await boundary(3);
  await boundary(4);
  assert.equal(f.events.length, 28);
  t.mock.timers.tick(86_400_000);
  f.response(503);
  await boundary(1);
  for (let i = 0; i < 7; i++) {
    t.mock.timers.tick(61_000);
    await f.restart();
  }
  assert.equal(f.events.slice(28).filter(e => e.level === 'error').length, 6);
});

test('one retained 503 cannot spend the shared minute on retries ahead of admitted crashes', async t => {
  const f = await fixture(t);
  f.response(503);
  await f.capture(1);
  for (let i = 0; i < 15; i++) await f.capture(i, true);
  assert.deepEqual(f.order, ['ok', 'error', ...Array(3).fill('fatal')]);
});

test('recovery sends sessions and crashes in order before one 429 from twelve pending errors', async t => {
  const f = await fixture(t);
  f.offline(true);
  for (let i = 0; i < 12; i++) await f.capture(i);
  await f.capture(1, true);
  t.mock.timers.tick(61_000);
  f.offline(false);
  f.response(429);
  await f.restart();
  assert.deepEqual(f.order, ['ok', 'fatal', 'crashed', 'ok', 'error']);
});

async function collector(t: TestContext, receive: (item: {
  level?: string; status?: string; event_id?: string; extra?: { suppressed_since_last_event: number };
}) => number) {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.writeHead(receive(JSON.parse(body.split('\n')[2]))).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return fixture(t, 'http://127.0.0.1:' + address.port);
}

for (const distinct of [1, 3]) {
  test('ten failed crash launches recover all original fatal samples for fingerprint count ' + distinct, async t => {
    let failures = 0;
    let online = false;
    let crashed = 0;
    const delivered: string[] = [];
    const f = await collector(t, item => {
      if (!online) { failures++; return 503; }
      if (item.level === 'fatal' && item.event_id) delivered.push(item.event_id);
      if (item.status === 'crashed') crashed++;
      return 200;
    });
    const ids = new Set<string>();
    for (let i = 0; i < 10; i++) {
      t.mock.timers.tick(61_000);
      f.launch();
      await f.capture(i % distinct + 1, true);
      const { queue } = JSON.parse(await readFile(f.outbox, 'utf8'));
      assert.ok(queue.length <= 20);
      for (const entry of queue) if (entry.payload.level === 'fatal') ids.add(entry.id);
    }
    assert.equal(failures, 10);
    assert.equal(ids.size, distinct);
    online = true;
    t.mock.timers.tick(61_000);
    await f.restart();
    // Each fatal sample displaces at most one matched start and ending.
    assert.equal(crashed, distinct === 1 ? 9 : 8);
    // A sample that already failed waits behind the queued sessions, so only the set is fixed.
    assert.deepEqual(delivered.toSorted(), [...ids].sort());
    await f.capture(1, true);
    assert.equal(delivered.length, ids.size);
  });
}

for (const crashes of [0, 1, 3]) {
  test('a long outage keeps matched session starts and endings with ' + crashes + ' fatal samples', async t => {
    const f = await fixture(t);
    f.offline(true);
    for (let i = 0; i < 20; i++) {
      t.mock.timers.tick(61_000);
      await f.restart();
      if (crashes) await f.capture(i % crashes + 1, true);
      const { queue } = JSON.parse(await readFile(f.outbox, 'utf8'));
      assert.ok(queue.length <= 20);
    }
    f.offline(false);
    t.mock.timers.tick(61_000);
    await f.restart();
    assert.equal(f.events.filter(e => e.level === 'fatal').length, crashes);
    const starts = f.sessions.filter(s => s.init).map(s => s.sid);
    const ends = f.sessions.filter(s => !s.init);
    // The launch after recovery is still running, so only it has no ending yet.
    assert.deepEqual(starts.slice(0, -1), ends.map(s => s.sid));
    assert.ok(ends.length >= 8, 'matched pairs: ' + ends.length);
    assert.ok(ends.every(s => s.status === (crashes ? 'crashed' : 'exited')));
  });
}

for (const [damage, payload] of [
  ['missing payload', undefined], ['null payload', null], ['payload without a session ID', { init: true, status: 'ok' }],
] as const) {
  test('a full outbox whose oldest session has a ' + damage + ' never blocks a launch', async t => {
    const f = await fixture(t);
    f.offline(true);
    await f.capture(1, true);
    for (let i = 0; i < 9; i++) {
      t.mock.timers.tick(61_000);
      await f.restart();
    }
    const saved = JSON.parse(await readFile(f.outbox, 'utf8'));
    assert.equal(saved.queue.length, 20);
    const damaged = saved.queue.find((item: { type: string }) => item.type === 'session');
    const { sid } = damaged.payload;
    damaged.payload = payload;
    await writeFile(f.outbox, JSON.stringify(saved));
    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(61_000);
      await f.restart();
      const { queue } = JSON.parse(await readFile(f.outbox, 'utf8'));
      assert.ok(queue.length <= 20);
      assert.ok(queue.every((item: { type: string; payload?: { sid?: string } }) => item.type === 'event' || item.payload?.sid));
    }
    f.offline(false);
    t.mock.timers.tick(61_000);
    await f.restart();
    assert.equal(f.events.filter(e => e.level === 'fatal').length, 1);
    // The other half of the damaged pair is still a valid record. Every other session keeps both halves.
    const sessions = f.sessions.filter(s => s.sid !== sid);
    const starts = sessions.filter(s => s.init).map(s => s.sid);
    const ends = sessions.filter(s => !s.init).map(s => s.sid);
    assert.deepEqual(starts.slice(0, -1), ends);
    assert.ok(ends.length >= 8, 'matched pairs: ' + ends.length);
  });
}

test('a pre-ready startup crash is saved synchronously and delivered on the next launch', async t => {
  const f = await fixture(t);
  f.crashBeforeReady();
  assert.deepEqual(f.order, []);
  await f.restart();
  assert.deepEqual(f.order, ['ok', 'fatal', 'crashed', 'ok']);
});

test('a repeated GPU crash retries the original sample after connectivity returns', async t => {
  const f = await fixture(t);
  f.offline(true);
  await f.gpu();
  f.offline(false);
  await f.gpu();
  assert.deepEqual(f.order, ['ok', 'fatal']);
});

test('an outbox write failure does not suppress a matching crash after storage recovers', async t => {
  const f = await fixture(t);
  await f.restart();
  await mkdir(f.outbox + '.tmp');
  f.offline(true);
  await f.gpu();
  await rm(f.outbox + '.tmp', { recursive: true });
  f.offline(false);
  await f.restart();
  await f.gpu();
  assert.equal(f.events.length, 1);
});

test('exhausted fatal attempts preserve suppressed counts for the next deliverable event', async t => {
  const counts: number[] = [];
  const f = await collector(t, item => {
    if (item.level === 'fatal') return 503;
    if (item.level === 'error') counts.push(item.extra?.suppressed_since_last_event ?? 0);
    return 200;
  });
  await f.capture(1, true);
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(61_000);
    await f.restart();
  }
  await f.capture(1, true);
  await f.capture(2, true);
  await f.capture(3);
  assert.deepEqual(counts, [3]);
});

test('loopback collector bounds crash loops across restarts and upgrades until UTC midnight', async t => {
  const levels: string[] = [];
  let fail = false;
  const f = await collector(t, item => {
    levels.push(item.level ?? item.status ?? '');
    return fail && item.level === 'fatal' ? 503 : 200;
  });
  const count = (level: string) => levels.filter(entry => entry === level).length;
  for (let i = 1; i <= 30; i++) await f.capture(i);
  for (let i = 1; i <= 10; i++) await f.capture(i, false, false, true);
  assert.equal(count('error'), 15);
  for (const line of [1, 1, 1, 2, 3, 4, 5]) {
    t.mock.timers.tick(61_000);
    await f.capture(line, true);
    if (line === 1) assert.equal(count('fatal'), 1);
    await f.restart();
  }
  assert.equal(count('crashed'), 7);
  assert.equal(count('fatal'), 3);
  await f.restart('1.0.1');
  await f.capture(6, true);
  assert.equal(count('fatal'), 3);
  t.mock.timers.tick(3_600_000);
  fail = true;
  await f.capture(1, true);
  assert.equal(count('fatal'), 4);
  for (let i = 0; i < 9; i++) {
    t.mock.timers.tick(61_000);
    await f.restart();
  }
  assert.equal(count('fatal'), 9);
  assert.equal(count('ok'), 18);
});

test('legacy outbox replay drops noise and labels retained events with their original version', async t => {
  const f = await fixture(t);
  f.offline(true);
  for (let line = 1; line <= 3; line++) await f.capture(line);
  const saved = JSON.parse(await readFile(f.outbox, 'utf8'));
  const reasons = ['event_loop_stall', 'window_error', 'window_error'];
  for (const item of saved.queue) {
    if (item.type !== 'event') continue;
    const error = item.payload.exception.values[0];
    error.value = reasons.shift();
    if (reasons.length) error.stacktrace.frames = [];
    delete item.payload.tags.app;
    delete item.payload.tags.product_domain;
  }
  await writeFile(f.outbox, JSON.stringify(saved));
  f.offline(false);
  await f.restart('1.0.1');
  assert.equal(f.events.length, 1);
  assert.partialDeepStrictEqual(f.events[0].tags, {
    app: 'desktop', product_domain: 'opentv', shell_version: '1.0.0',
  });
});
