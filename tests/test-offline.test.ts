import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { childCompileCache } from './fixtures/compile-cache.ts';
import { liveCases } from '../scripts/test-live-exclusions.mjs';

function sandbox(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'offline-runner-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'tests/agents'), { recursive: true });
  const summary = join(cwd, 'summary');
  const env = { ...process.env, GITHUB_STEP_SUMMARY: summary, OPENTV_TEST_ARTIFACTS: join(cwd, 'artifacts') };
  for (const key of ['NODE_TEST_CONTEXT', 'OPENTV_SKIP_BROWSER_TESTS', 'OPENTV_SKIP_HEAVY_3D_TESTS',
    'OPENTV_TEST_CONCURRENCY', 'OPENTV_BROWSER_CONCURRENCY']) Reflect.deleteProperty(env, key);
  return {
    cwd, env, summary,
    fixture(name: string, body: string) {
      writeFileSync(join(cwd, 'tests/agents', name + '.test.ts'), `
        import { test } from 'node:test';
        import assert from 'node:assert/strict';
        import { appendFileSync, existsSync } from 'node:fs';
        test('${name}', () => {
          assert.equal(process.env.OPENTV_TEST_MODE, '1');
          const first = !existsSync('${name}');
          appendFileSync('${name}', 'x');
          ${body}
        });
      `);
    },
    attempts(name: string) {
      return readFileSync(join(cwd, name), 'utf8').length;
    },
    run(...args: string[]) {
      return spawnSync(process.execPath, [resolve('scripts/test-offline.mjs'), '--agents', ...args],
        { cwd, env, encoding: 'utf8' });
    },
  };
}

test('isolated child environments inherit only the offline compile cache setting', () => {
  const settings = { OPENTV_TEST_MODE: '1', NODE_COMPILE_CACHE: 'cache', HOME: 'private', NODE_OPTIONS: '--trace-warnings' };
  assert.deepEqual(childCompileCache(settings), { NODE_COMPILE_CACHE: 'cache' });
  assert.deepEqual(childCompileCache({ ...settings, OPENTV_TEST_MODE: '0' }), {});
  assert.deepEqual(childCompileCache({ ...settings, NODE_DISABLE_COMPILE_CACHE: '1' }), {});
  assert.deepEqual(childCompileCache({ ...settings, NODE_V8_COVERAGE: 'coverage' }), {});
});

test('the Node pool shares a temporary compile cache across files and removes it after a failure', t => {
  const box = sandbox(t);
  for (const key of ['NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE', 'NODE_V8_COVERAGE']) {
    Reflect.deleteProperty(box.env, key);
  }
  for (const name of ['one', 'two']) {
    box.fixture(name, `
      assert.ok(process.env.NODE_COMPILE_CACHE);
      assert.ok(existsSync(process.env.NODE_COMPILE_CACHE));
      appendFileSync('directories', process.env.NODE_COMPILE_CACHE + '\\n');
      if ('${name}' === 'two') assert.fail('exercising cleanup');
    `);
  }
  const result = box.run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /exercising cleanup/);
  const directories = readFileSync(join(box.cwd, 'directories'), 'utf8').trim().split('\n');
  assert.equal(directories.length, 2);
  assert.equal(directories[0], directories[1]);
  assert.equal(existsSync(directories[0]), false);
});

test('the offline runner preserves an explicit cache and respects opt-out and coverage runs', t => {
  const box = sandbox(t);
  for (const key of ['NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE', 'NODE_V8_COVERAGE']) {
    Reflect.deleteProperty(box.env, key);
  }
  const cache = join(box.cwd, 'explicit cache');
  mkdirSync(cache);
  Object.assign(box.env, { NODE_COMPILE_CACHE: cache });
  box.fixture('configured', `assert.equal(process.env.NODE_COMPILE_CACHE, ${JSON.stringify(cache)});`);
  const configured = box.run();
  assert.equal(configured.status, 0, configured.stdout + configured.stderr);
  assert.ok(existsSync(cache));
  Reflect.deleteProperty(box.env, 'NODE_COMPILE_CACHE');
  box.fixture('configured', 'assert.equal(process.env.NODE_COMPILE_CACHE, undefined);');
  for (const [key, value] of [['NODE_DISABLE_COMPILE_CACHE', '1'], ['NODE_V8_COVERAGE', join(box.cwd, 'coverage')]]) {
    Object.assign(box.env, { [key]: value });
    const result = box.run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    Reflect.deleteProperty(box.env, key);
  }
});

test('the Node pool starts listed long files first and never runs live cases', t => {
  const box = sandbox(t);
  Object.assign(box.env, { OPENTV_TEST_CONCURRENCY: '1' });
  mkdirSync(join(box.cwd, 'tests/agent-models'));
  const live = liveCases.map(pattern => pattern.slice(1) + ' fixture');
  for (const name of ['aaa', 'account-text']) {
    writeFileSync(join(box.cwd, 'tests/agent-models', name + '.test.ts'), `
      import { test } from 'node:test';
      import { appendFileSync } from 'node:fs';
      appendFileSync('order', '${name} ');
      for (const title of ${JSON.stringify(live)}) test(title, () => appendFileSync('live', title));
    `);
  }
  const result = box.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(join(box.cwd, 'order'), 'utf8'), 'account-text aaa ');
  assert.equal(existsSync(join(box.cwd, 'live')), false);
  assert.match(readFileSync(join(box.cwd, 'artifacts/node.tap'), 'utf8'), /^# fail 0$/m);
});

test('the Node pool flags a file that exits successfully without a summary', t => {
  const box = sandbox(t);
  box.fixture('complete', '');
  box.fixture('incomplete', 'process.exit(0);');
  const result = box.run();
  assert.equal(result.status, 0);
  assert.match(result.stderr, /::warning::Incomplete Node test report: tests\/agents\/incomplete\.test\.ts/);
  assert.doesNotMatch(result.stderr, /\/complete\.test\.ts/);
});

test('the Node pool reports completed cases and the last failure despite an open handle', t => {
  const box = sandbox(t);
  Object.assign(box.env, { OPENTV_TEST_FILE_TIMEOUT_MS: '10000' });
  writeFileSync(join(box.cwd, 'tests/agents/bulk.test.ts'), `
    import { test } from 'node:test';
    import { appendFileSync } from 'node:fs';
    setInterval(() => {}, 1000);
    for (let i = 1; i <= 4000; i++) {
      test('case-' + i, () => {
        appendFileSync('completed', i + '\\n');
        if (i === 4000) throw new Error('last case failed');
      });
    }
  `);
  const result = box.run();
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /Incomplete Node test report/);
  const completed = readFileSync(join(box.cwd, 'completed'), 'utf8').trim().split('\n');
  assert.equal(completed.length, 4000);
  const tap = readFileSync(join(box.cwd, 'artifacts/node.tap'), 'utf8');
  assert.match(tap, /^not ok \d+ - case-4000$/m);
  const reported = Array.from(tap.matchAll(/^(?:not )?ok \d+ - case-(\d+)$/gm), match => match[1]);
  assert.deepEqual(reported, completed);
});

test('a hung Node file is stopped and fails the run', t => {
  const box = sandbox(t);
  Object.assign(box.env, { OPENTV_TEST_FILE_TIMEOUT_MS: '2000' });
  writeFileSync(join(box.cwd, 'tests/agents/hung.test.ts'),
    `import { test } from 'node:test'; test('hung', () => new Promise(() => { setInterval(() => {}, 1000); }));`);
  const result = box.run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /timed out after 2000ms/);
});

test('browser files are excluded from Node and partitioned exactly once, including fixture launches', t => {
  const box = sandbox(t);
  box.fixture('node', '');
  box.fixture('foo', 'const launchBrowser = () => {}; launchBrowser();');
  box.fixture('bar', 'const launchBrowser = () => {}; launchBrowser();');
  Object.assign(box.env, { OPENTV_SKIP_BROWSER_TESTS: '1' });
  const node = box.run();
  assert.equal(node.status, 0, node.stdout + node.stderr);
  assert.match(node.stdout, /Running node \(1 files, concurrency 6\)/);
  Reflect.deleteProperty(box.env, 'OPENTV_SKIP_BROWSER_TESTS');
  for (const shard of [1, 2]) {
    const result = box.run('--browser-only', '--shard=' + shard + '/2');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Running browser \(1 files, concurrency 2\)/);
  }
  for (const name of ['node', 'foo', 'bar']) assert.equal(box.attempts(name), 1);
});

test('isolated retries report recovered files and never re-run healthy siblings', t => {
  const box = sandbox(t);
  // Windows runs the agent suite without an artifact directory.
  Reflect.deleteProperty(box.env, 'OPENTV_TEST_ARTIFACTS');
  box.fixture('crash', '/* launchBrowser */ if (first) throw new Error("Page crashed!");');
  box.fixture('healthy', '/* launchBrowser */');
  const result = box.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(box.attempts('crash'), 2);
  assert.equal(box.attempts('healthy'), 1);
  assert.match(readFileSync(box.summary, 'utf8'), /FLAKY tests\/agents\/crash.test.ts/);
});

test('a browser worker reports the last crash and every result on the isolated retry', t => {
  const box = sandbox(t);
  Object.assign(box.env, { OPENTV_TEST_FILE_TIMEOUT_MS: '10000' });
  writeFileSync(join(box.cwd, 'tests/agents/browser-bulk.test.ts'), `
    // launchBrowser
    import { test } from 'node:test';
    import { appendFileSync, existsSync } from 'node:fs';
    const first = !existsSync('browser-bulk');
    appendFileSync('browser-bulk', 'x');
    setInterval(() => {}, 1000);
    for (let i = 1; i <= 4000; i++) {
      test('case-' + i, () => {
        if (first && i === 4000) throw new Error('Page crashed!');
      });
    }
  `);
  const result = box.run();
  assert.equal(box.attempts('browser-bulk'), 2, 'the last failure should trigger one retry');
  assert.equal(result.status, 0, result.stderr);
  const expected = Array.from({ length: 4000 }, (_, index) => String(index + 1));
  for (const group of ['browser', 'retry-0']) {
    const tap = readFileSync(join(box.env.OPENTV_TEST_ARTIFACTS, group + '.tap'), 'utf8');
    const ids = Array.from(tap.matchAll(/^(?:not )?ok \d+ - case-(\d+)$/gm), match => match[1]);
    assert.deepEqual(ids, expected, group);
    if (group === 'browser') assert.match(tap, /^not ok \d+ - case-4000$/m);
    else assert.match(tap, /^ok \d+ - case-4000$/m);
  }
});

test('persistent startup failures stop after one retry, assertions and selector timeouts get none', t => {
  const box = sandbox(t);
  box.fixture('timeout', '/* launchBrowser */ throw Object.assign(new Error("Timed out after 30000 ms while waiting for the WS endpoint URL to appear in stdout!"), { name: "TimeoutError" });');
  box.fixture('assertion', '/* launchBrowser */ assert.fail("Page crashed!");');
  box.fixture('selector', '/* launchBrowser */ throw Object.assign(new Error("Waiting for selector failed"), { name: "TimeoutError" });');
  box.fixture('node', 'throw new Error("Page crashed!");');
  const result = box.run();
  assert.equal(result.status, 1);
  assert.equal(box.attempts('timeout'), 2, result.stdout + result.stderr);
  for (const name of ['assertion', 'selector', 'node']) assert.equal(box.attempts(name), 1);
});

test('the Node-only CI pool runs the guardrails and runner tests despite browser keywords', t => {
  const { cwd, env } = sandbox(t);
  writeFileSync(join(cwd, 'tests/reference-scenarios.test.ts'), liveCases.map(pattern => '// ' + pattern).join('\n'));
  for (const name of ['test-infrastructure', 'test-offline', 'browser-helper']) {
    writeFileSync(join(cwd, 'tests', name + '.test.ts'), '// puppeteer launchBrowser CHROME_PATH web/dist');
  }
  const result = spawnSync(process.execPath, [resolve('scripts/test-offline.mjs')], {
    cwd, env: { ...env, OPENTV_SKIP_BROWSER_TESTS: '1' }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /tests\/test-infrastructure\.test\.ts/);
  assert.match(result.stdout, /tests\/test-offline\.test\.ts/);
  assert.doesNotMatch(result.stdout, /browser-helper/);
});

test('offline artifacts distinguish recovered retries from persistent failures and include healthy runs', t => {
  const box = sandbox(t);
  box.fixture('node', '');
  box.fixture('healthy', '/* launchBrowser */');
  box.fixture('crash', '/* launchBrowser */ if (first) throw new Error("Page crashed!");');
  box.fixture('persistent', '/* launchBrowser */ throw new Error("Target crashed");');
  const result = box.run();
  assert.equal(result.status, 1);
  const report = () => JSON.parse(readFileSync(join(box.env.OPENTV_TEST_ARTIFACTS, 'flaky-events.json'), 'utf8'));
  const sample = report();
  assert.deepEqual(sample.files, ['tests/agents/crash.test.ts', 'tests/agents/healthy.test.ts', 'tests/agents/persistent.test.ts']);
  assert.deepEqual(sample.recovered, ['tests/agents/crash.test.ts']);
  assert.deepEqual(sample.persistent, ['tests/agents/persistent.test.ts']);
  assert.ok(sample.durationMs > 0);
  box.fixture('persistent', '/* launchBrowser */');
  assert.equal(box.run().status, 0);
  assert.deepEqual(report().recovered, []);
  assert.deepEqual(report().persistent, []);
});

for (const sibling of ['none', 'passing', 'crashing']) {
  for (const withArtifacts of [true, false]) {
    test(`a browser file that exits early on its first run fails the run (sibling: ${sibling}, artifacts: ${withArtifacts})`, t => {
      const box = sandbox(t);
      if (!withArtifacts) Reflect.deleteProperty(box.env, 'OPENTV_TEST_ARTIFACTS');
      box.fixture('early', '/* launchBrowser */ process.exit(0);');
      if (sibling === 'passing') box.fixture('sibling', '/* launchBrowser */');
      if (sibling === 'crashing') box.fixture('sibling', '/* launchBrowser */ if (first) throw new Error("Page crashed!");');
      const result = box.run();
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /^Incomplete browser report \(missing successful file summary\): tests\/agents\/early\.test\.ts$/m);
      assert.equal(box.attempts('early'), 1);
      if (sibling !== 'none') assert.equal(box.attempts('sibling'), sibling === 'crashing' ? 2 : 1);
    });
  }
}

test('a browser batch with only skipped cases in one file is complete', t => {
  const box = sandbox(t);
  box.fixture('healthy', '/* launchBrowser */');
  writeFileSync(join(box.cwd, 'tests/agents/skipped.test.ts'),
    `import { test } from 'node:test'; test('launchBrowser', { skip: true }, () => {});`);
  const result = box.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stderr, /Incomplete/);
});

test('an incomplete browser retry keeps the original failure visible with and without artifacts', t => {
  for (const withArtifacts of [true, false]) {
    const box = sandbox(t);
    if (!withArtifacts) Reflect.deleteProperty(box.env, 'OPENTV_TEST_ARTIFACTS');
    writeFileSync(join(box.cwd, 'tests/agents/incomplete-retry.test.ts'), `
      // launchBrowser
      import { test } from 'node:test';
      import { appendFileSync, existsSync } from 'node:fs';
      const first = !existsSync('incomplete-retry');
      appendFileSync('incomplete-retry', 'x');
      for (let i = 1; i <= 40; i++) {
        test('case-' + i, () => {
          if (first) {
            if (i === 40) throw new Error('Page crashed!');
            return;
          }
          if (i === 21) process.exit(0);
          appendFileSync('retry-completed', i + '\\n');
        });
      }
    `);
    const result = box.run();
    const completed = readFileSync(join(box.cwd, 'retry-completed'), 'utf8').trim().split('\n');
    assert.deepEqual(completed, Array.from({ length: 20 }, (_, i) => String(i + 1)));
    assert.equal(box.attempts('incomplete-retry'), 2, result.stdout + result.stderr);
    assert.equal(result.status, 1, `expected failure (withArtifacts=${withArtifacts}):\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /Page crashed!/);
    assert.match(result.stderr, /Incomplete retry-0 report.*tests\/agents\/incomplete-retry\.test\.ts/);
    if (existsSync(box.summary)) {
      assert.doesNotMatch(readFileSync(box.summary, 'utf8'), /FLAKY tests\/agents\/incomplete-retry\.test\.ts/);
    }
    if (withArtifacts) {
      const browserTap = readFileSync(join(box.env.OPENTV_TEST_ARTIFACTS, 'browser.tap'), 'utf8');
      assert.match(browserTap, /^not ok \d+ - case-40$/m);
      const flaky = JSON.parse(readFileSync(join(box.env.OPENTV_TEST_ARTIFACTS, 'flaky-events.json'), 'utf8'));
      assert.deepEqual(flaky.recovered, []);
      assert.deepEqual(flaky.persistent, ['tests/agents/incomplete-retry.test.ts']);
    }
  }
});

test('an async early-exit retry with streamed passes still fails and does not recover', t => {
  const box = sandbox(t);
  writeFileSync(join(box.cwd, 'tests/agents/async-early-exit.test.ts'), `
    // launchBrowser
    import { test } from 'node:test';
    import { appendFileSync, existsSync } from 'node:fs';
    const first = !existsSync('async-early-exit');
    appendFileSync('async-early-exit', 'x');
    for (let i = 1; i <= 40; i++) {
      test('case-' + i, async () => {
        if (first) {
          if (i === 40) throw new Error('Page crashed!');
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 5));
        if (i === 21) process.exit(0);
        appendFileSync('retry-completed', i + '\\n');
      });
    }
  `);
  const result = box.run();
  const completed = readFileSync(join(box.cwd, 'retry-completed'), 'utf8').trim().split('\n');
  assert.deepEqual(completed, Array.from({ length: 20 }, (_, i) => String(i + 1)));
  assert.equal(box.attempts('async-early-exit'), 2, result.stdout + result.stderr);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /Page crashed!/);
  assert.match(result.stderr, /Incomplete retry-0 report.*tests\/agents\/async-early-exit\.test\.ts/);
  if (existsSync(box.summary)) {
    assert.doesNotMatch(readFileSync(box.summary, 'utf8'), /FLAKY tests\/agents\/async-early-exit\.test\.ts/);
  }
  const flaky = JSON.parse(readFileSync(join(box.env.OPENTV_TEST_ARTIFACTS, 'flaky-events.json'), 'utf8'));
  assert.deepEqual(flaky.recovered, []);
  assert.deepEqual(flaky.persistent, ['tests/agents/async-early-exit.test.ts']);
});

test('a genuinely complete 40-case browser retry still recovers with and without artifacts', t => {
  for (const withArtifacts of [true, false]) {
    const box = sandbox(t);
    if (!withArtifacts) Reflect.deleteProperty(box.env, 'OPENTV_TEST_ARTIFACTS');
    writeFileSync(join(box.cwd, 'tests/agents/complete-retry.test.ts'), `
      // launchBrowser
      import { test } from 'node:test';
      import { appendFileSync, existsSync } from 'node:fs';
      const first = !existsSync('complete-retry');
      appendFileSync('complete-retry', 'x');
      setInterval(() => {}, 1000);
      for (let i = 1; i <= 40; i++) {
        test('case-' + i, () => {
          if (first && i === 40) throw new Error('Page crashed!');
          if (!first) appendFileSync('retry-completed', i + '\\n');
        });
      }
    `);
    const result = box.run();
    const expected = Array.from({ length: 40 }, (_, i) => String(i + 1));
    const completed = readFileSync(join(box.cwd, 'retry-completed'), 'utf8').trim().split('\n');
    assert.deepEqual(completed, expected);
    assert.equal(box.attempts('complete-retry'), 2, result.stdout + result.stderr);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stderr, /Incomplete retry-0 report/);
    assert.match(readFileSync(box.summary, 'utf8'), /FLAKY tests\/agents\/complete-retry\.test\.ts/);
    if (withArtifacts) {
      const retryTap = readFileSync(join(box.env.OPENTV_TEST_ARTIFACTS, 'retry-0.tap'), 'utf8');
      const reported = Array.from(retryTap.matchAll(/^ok \d+ - case-(\d+)$/gm), match => match[1]);
      assert.deepEqual(reported, expected);
      const flaky = JSON.parse(readFileSync(join(box.env.OPENTV_TEST_ARTIFACTS, 'flaky-events.json'), 'utf8'));
      assert.deepEqual(flaky.recovered, ['tests/agents/complete-retry.test.ts']);
      assert.deepEqual(flaky.persistent, []);
    }
  }
});

test('mixed retries mark only complete retries as recovered and keep incomplete retries persistent', t => {
  const box = sandbox(t);
  box.fixture('recovers', '/* launchBrowser */ if (first) throw new Error("Page crashed!");');
  writeFileSync(join(box.cwd, 'tests/agents/exits-early.test.ts'), `
    // launchBrowser
    import { test } from 'node:test';
    import { appendFileSync, existsSync } from 'node:fs';
    const first = !existsSync('exits-early');
    appendFileSync('exits-early', 'x');
    test('case-1', () => {
      if (first) throw new Error('Target crashed');
      process.exit(0);
    });
  `);
  const result = box.run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(box.attempts('recovers'), 2);
  assert.equal(box.attempts('exits-early'), 2);
  const summary = readFileSync(box.summary, 'utf8');
  assert.match(summary, /FLAKY tests\/agents\/recovers\.test\.ts/);
  assert.doesNotMatch(summary, /FLAKY tests\/agents\/exits-early\.test\.ts/);
  const flaky = JSON.parse(readFileSync(join(box.env.OPENTV_TEST_ARTIFACTS, 'flaky-events.json'), 'utf8'));
  assert.deepEqual(flaky.recovered, ['tests/agents/recovers.test.ts']);
  assert.deepEqual(flaky.persistent, ['tests/agents/exits-early.test.ts']);
});
