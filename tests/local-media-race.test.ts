import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs, { link, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { withCrossProcessMediaLocks } from '../server/providers/local-media-locks.ts';
import { LocalMediaSaveError, saveLocalMedia } from '../server/providers/local-media-save.ts';
import { rawProcessEnv } from '../server/providers/store.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';

function batch(id: number) {
  const outputs = [id, id + 1].map(n => ({ buffer: makeValidPng(n), mimeType: 'image/png' }));
  return { modelId: 'local', providerId: 'local', outputs };
}

// Hold the directory until every output has taken its initial snapshot.
async function queuedSave(t: TestContext, dir: string, save: () => Promise<unknown>, change: () => Promise<void>, count = 2) {
  const blocker = join(dir, 'block.png');
  const stat = fs.stat;
  let queued: Promise<unknown> | undefined;
  const stage = t.mock.method(fs, 'mkdtemp', async (prefix: string) => {
    const ready = Promise.withResolvers<void>();
    let snapshots = 0;
    const observe = t.mock.method(fs, 'stat', async (path: string) => {
      const info = await stat(path);
      if (path === dir && ++snapshots === count) setImmediate(ready.resolve);
      return info;
    });
    syncBuiltinESMExports();
    try {
      queued = save();
      await ready.promise;
    } finally {
      observe.mock.restore();
      stage.mock.restore();
      syncBuiltinESMExports();
    }
    await change();
    return mkdtemp(prefix);
  });
  syncBuiltinESMExports();
  await saveLocalMedia(batch(5), blocker);
  assert.ok(queued);
  await queued;
}

for (const [kind, scenario] of [
  ['hard links across directories', 'publication'],
  ['hard links across directories', 'rollback'],
  ['queued replacements', 'publication'],
  ['queued replacements', 'rollback'],
  ['file mounts', 'rollback'],
  ['directory aliases', 'publication'],
  ['directory aliases', 'new files'],
  ['directory aliases', 'rollback'],
]) {
  test(`same-process ${kind} serialize ${scenario}`, async t => {
    const queued = kind === 'queued replacements';
    const rollback = scenario === 'rollback';
    const fresh = scenario === 'new files';
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'media race-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const alias = join(dir, 'alias');
    const first = join(dir, 'take.png'), second = join(dir, 'take-2.png');
    const other = join(alias, 'take.png');
    const original = makeValidPng(0);
    if (!fresh) await writeFile(first, original);
    if (!fresh && !rollback) await writeFile(second, original);
    if (kind === 'directory aliases') {
      // Simulate a bind mount: distinct real paths, same directory device and inode.
      await fs.symlink(dir, alias, 'junction');
      const resolve = fs.realpath;
      const mock = t.mock.method(fs, 'realpath', (path: string) => path === alias ? Promise.resolve(alias) : resolve(path));
      syncBuiltinESMExports();
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    } else {
      await fs.mkdir(alias);
      if (queued) {
        await writeFile(other, original);
        if (!rollback) await writeFile(join(alias, 'take-2.png'), original);
      } else {
        await link(first, other);
        if (!rollback) await link(second, join(alias, 'take-2.png'));
      }
      if (kind === 'file mounts') {
        // A bind mount of a single file shares its inode without increasing nlink.
        const lstat = fs.lstat;
        const mock = t.mock.method(fs, 'lstat', async (path: string) => {
          const info = await lstat(path);
          if (path === first || path === other) info.nlink = 1;
          return info;
        });
        syncBuiltinESMExports();
        t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
      }
    }

    const a = batch(1), b = batch(3);
    let competitor: Promise<unknown> | undefined;
    // Start B after A's last guard, just before publishing PNG 2 or restoring PNG 1.
    // A serialized B needs A to resume before it can finish.
    async function compete() {
      competitor = saveLocalMedia(b, other);
      await Promise.race([competitor, delay(100, undefined, { ref: false })]);
    }
    if (rollback || fresh) {
      const move = rename;
      const mock = t.mock.method(fs, 'rename', async (from: string, to: string) => {
        if (to === second) {
          if (rollback) throw Object.assign(new Error('publish failed'), { code: 'EIO' });
          await compete();
        }
        await move(from, to);
      });
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    }
    if (!fresh) {
      const sample = await fs.open(first);
      const proto = Object.getPrototypeOf(sample);
      await sample.close();
      const { write } = proto;
      t.mock.method(proto, 'write', async function(this: FileHandle, data: Buffer, ...args: number[]) {
        if (!competitor && (rollback ? data.equals(original) : data === a.outputs[1].buffer)) await compete();
        return write.call(this, data, ...args);
      });
    }

    for (let i = 0; i < (rollback || queued || kind === 'directory aliases' ? 1 : 10); i++) {
      competitor = undefined;
      const start = () => saveLocalMedia(a, first);
      const save = queued ? queuedSave(t, dir, start, async () => {
        for (const file of rollback ? [first] : [first, second]) {
          await rm(file);
          await link(join(alias, basename(file)), file);
        }
      }) : start();
      if (rollback) await assert.rejects(save, { code: 'EIO' });
      else await save;
      assert.ok(competitor);
      await competitor;
      assert.deepEqual(await readFile(first), b.outputs[0].buffer);
      assert.deepEqual(await readFile(join(alias, 'take-2.png')), b.outputs[1].buffer);
    }
  });
}

for (const kind of ['existing PNG', 'parent directory', 'second PNG']) {
  test(`queued save rejects a redirected symlink for the ${kind}`, async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'media redirect-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const other = join(dir, 'other');
    await fs.mkdir(other);
    const parent = kind === 'parent directory';
    const second = kind === 'second PNG';
    const linkPath = join(dir, parent ? 'alias' : second ? 'take-2.png' : 'take.png');
    const target = join(parent ? linkPath : dir, 'take.png');
    const original = join(dir, parent ? 'take.png' : 'original.png');
    const redirected = join(other, parent ? 'take.png' : 'other.png');
    await writeFile(original, makeValidPng(1));
    await writeFile(redirected, makeValidPng(2));
    if (second) await writeFile(target, makeValidPng(3));
    const type = parent ? 'junction' : 'file';
    await fs.symlink(parent ? dir : original, linkPath, type);
    const result = batch(4);
    if (!second) result.outputs.pop();
    let cleaned = false;
    const start = () => saveLocalMedia(result, target, async () => { cleaned = true; });
    const save = queuedSave(t, dir, start, async () => {
      await fs.unlink(linkPath);
      await fs.symlink(parent ? other : redirected, linkPath, type);
    }, result.outputs.length);
    let failure: LocalMediaSaveError | undefined;
    await assert.rejects(save, error => {
      if (!(error instanceof LocalMediaSaveError)) return false;
      failure = error;
      return true;
    });
    assert.equal(cleaned, false);
    assert.deepEqual(await readFile(original), makeValidPng(1));
    assert.deepEqual(await readFile(redirected), makeValidPng(2));
    if (second) assert.deepEqual(await readFile(target), makeValidPng(3));
    assert.ok(failure);
    await failure.retrySave();
    assert.equal(cleaned, true);
    assert.deepEqual(await readFile(redirected), result.outputs.at(-1)!.buffer);
  });
}

const competitor = `
  import { readFile } from 'node:fs/promises';
  import { saveLocalMedia } from './server/providers/local-media-save.ts';
  const [target, mimeType, ...files] = process.argv.slice(1);
  const outputs = await Promise.all(files.map(async file => ({ buffer: await readFile(file), mimeType })));
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
`;

const pauseBeforeSecondRename = `
  import fs, { readFile } from 'node:fs/promises';
  import { syncBuiltinESMExports } from 'node:module';
  import { saveLocalMedia } from './server/providers/local-media-save.ts';
  const [target, second, mimeType, ...files] = process.argv.slice(1);
  const move = fs.rename;
  fs.rename = async (from, to) => {
    if (to === second) {
      process.stdout.write('READY\\n');
      setInterval(() => {}, 10_000);
      await new Promise(() => {});
    }
    return move(from, to);
  };
  syncBuiltinESMExports();
  const outputs = await Promise.all(files.map(async file => ({ buffer: await readFile(file), mimeType })));
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
`;

const holdLockChild = `
  import { withCrossProcessMediaLocks } from './server/providers/local-media-locks.ts';
  const [key, backend, lockDir] = process.argv.slice(1);
  await withCrossProcessMediaLocks([key], performance.now() + 5000, async () => {
    process.stdin.resume();
    process.stdout.write('LOCKED\\n');
    await new Promise(resolve => process.stdin.once('end', resolve));
  }, { backend: backend || undefined, lockDir: lockDir || undefined });
`;

function waitForLine(stream: NodeJS.ReadableStream, expected: string) {
  return new Promise<void>((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer | string) => {
      buffer += String(chunk);
      if (buffer.includes(expected)) {
        stream.off('data', onData);
        stream.off('end', onEnd);
        resolve();
      }
    };
    const onEnd = () => reject(new Error(`Expected "${expected}" before stdout closed, got: ${buffer}`));
    stream.on('data', onData);
    stream.once('end', onEnd);
  });
}

function mediaBuffer(ext: 'png' | 'mp4', id: number) {
  return ext === 'png'
    ? makeValidPng(id)
    : Buffer.concat([VALID_MP4_BUFFER, Buffer.from('0000000966726565', 'hex'), Buffer.of(id)]);
}

for (const ext of ['png', 'mp4'] as const) {
  const mimeType = ext === 'png' ? 'image/png' : 'video/mp4';
  const media = (id: number) => mediaBuffer(ext, id);

  for (const existing of [false, true]) {
    const races = ['publication', 'numbered path failure', 'rollback'];
    if (existing) races.push('hard-linked publication');
    for (const race of races) {
      test(`concurrent ${ext} saves to ${existing ? 'existing' : 'new'} files during ${race}`, async t => {
        const fail = race === 'numbered path failure' || race === 'rollback';
        const dir = await realpath(await mkdtemp(join(tmpdir(), 'media race-')));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const first = join(dir, 'take.' + ext), second = join(dir, 'take-2.' + ext);
        const target = fail ? second : first;
        const last = fail ? join(dir, 'take-2-2.' + ext) : second;
        const inputs = [join(dir, 'a'), join(dir, 'b')];
        const other = [media(3), media(4)];
        await Promise.all(inputs.map((file, i) => writeFile(file, other[i])));
        if (existing) {
          await writeFile(first, media(5));
          await writeFile(second, media(6));
        }
        let competingTarget = first;
        if (race === 'hard-linked publication') {
          const alias = await mkdtemp(join(tmpdir(), 'linked media-'));
          t.after(() => rm(alias, { recursive: true, force: true }));
          competingTarget = join(alias, 'take.' + ext);
          await link(first, competingTarget);
          await link(second, join(alias, 'take-2.' + ext));
        }

        // Pause after the final guard on the shared path. Give the other process
        // time to finish, but let a serialized writer wait for us to release.
        let child: Promise<unknown> | undefined;
        async function compete() {
          child = promisify(execFile)(process.execPath, ['--experimental-strip-types', '--input-type=module',
            '-e', competitor, competingTarget, mimeType, ...inputs]);
          await Promise.race([child, delay(750, undefined, { ref: false })]);
        }
        const outputs = [media(1), media(2)].map(buffer => ({ buffer, mimeType }));
        if (existing) {
          const sample = await fs.open(second);
          const proto = Object.getPrototypeOf(sample);
          await sample.close();
          const { write } = proto;
          t.mock.method(proto, 'write', async function(this: FileHandle, data: Buffer, ...args: number[]) {
            const shared = race === 'rollback' ? data.equals(media(6)) : data === outputs[fail ? 0 : 1].buffer;
            if (shared && !child) await compete();
            return write.call(this, data, ...args);
          });
        }
        const move = rename;
        const mock = t.mock.method(fs, 'rename', async (from: string, to: string) => {
          if ((race === 'rollback' ? from : to) === second && !child) await compete();
          if (fail && to === last) throw Object.assign(new Error('publish failed'), { code: 'EIO' });
          await move(from, to);
        });
        syncBuiltinESMExports();
        t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });

        const save = saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
        if (fail) await assert.rejects(save, { code: 'EIO' });
        else await save;
        assert.ok(child);
        await child;
        assert.deepEqual((await readdir(dir)).sort(), ['a', 'b', 'take-2.' + ext, 'take.' + ext]);
        const actual = await Promise.all([readFile(first), readFile(second)]);
        const expected = !fail && actual[0].equals(outputs[0].buffer) ? outputs.map(o => o.buffer) : other;
        assert.ok(actual.every((bytes, i) => bytes.equals(expected[i])), 'completed batch was mixed or overwritten by rollback');
      });
    }
  }

  for (const mode of ['hard-linked', 'restricted-dir'] as const) {
    for (const race of ['publication', 'partial failure', 'rollback'] as const) {
      test(`concurrent ${ext} saves with distinct TMPDIR in ${mode} during ${race}`, {
        skip: mode === 'restricted-dir' && (process.platform === 'win32' || process.getuid?.() === 0),
      }, async t => {
        const fail = race === 'partial failure' || race === 'rollback';
        const dir = await realpath(await mkdtemp(join(tmpdir(), 'media cross-tmp-')));
        const childTmp = await realpath(await mkdtemp(join(tmpdir(), 'media child-tmp-')));
        const inputsDir = await realpath(await mkdtemp(join(tmpdir(), 'media inputs-')));
        t.after(async () => {
          if (mode === 'restricted-dir') await fs.chmod(dir, 0o700);
          await Promise.all([
            rm(dir, { recursive: true, force: true }),
            rm(childTmp, { recursive: true, force: true }),
            rm(inputsDir, { recursive: true, force: true }),
          ]);
        });
        const first = join(dir, 'take.' + ext), second = join(dir, 'take-2.' + ext);
        const inputs = [join(inputsDir, 'a'), join(inputsDir, 'b')];
        const other = [media(3), media(4)];
        await Promise.all(inputs.map((file, i) => writeFile(file, other[i])));
        await writeFile(first, media(5));
        await writeFile(second, media(6));
        let competingTarget = first;
        if (mode === 'hard-linked') {
          const alias = await realpath(await mkdtemp(join(tmpdir(), 'linked cross-tmp-')));
          t.after(() => rm(alias, { recursive: true, force: true }));
          competingTarget = join(alias, 'take.' + ext);
          await link(first, competingTarget);
          await link(second, join(alias, 'take-2.' + ext));
        } else {
          await fs.chmod(dir, 0o555);
        }

        let child: Promise<unknown> | undefined;
        async function compete() {
          child = promisify(execFile)(process.execPath, ['--experimental-strip-types', '--input-type=module',
            '-e', competitor, competingTarget, mimeType, ...inputs], {
            env: { ...rawProcessEnv(), TMPDIR: childTmp, TEMP: childTmp, TMP: childTmp },
          });
          await Promise.race([child, delay(1500, undefined, { ref: false })]);
        }

        const outputs = [media(1), media(2)].map(buffer => ({ buffer, mimeType }));
        const sample = await fs.open(second);
        const proto = Object.getPrototypeOf(sample);
        await sample.close();
        const { write } = proto;
        t.mock.method(proto, 'write', async function(this: FileHandle, data: Buffer, ...args: number[]) {
          const shared = race === 'rollback' ? data.equals(media(5)) : data === outputs[1].buffer;
          if (shared && !child) await compete();
          if (fail && data === outputs[1].buffer) {
            throw Object.assign(new Error('publish failed'), { code: 'EIO' });
          }
          return write.call(this, data, ...args);
        });

        const save = saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, first);
        if (fail) await assert.rejects(save, { code: 'EIO' });
        else await save;
        assert.ok(child);
        await child;
        assert.deepEqual((await readdir(dir)).sort(), ['take-2.' + ext, 'take.' + ext]);
        const actual = await Promise.all([readFile(first), readFile(second)]);
        const expected = !fail && actual[0].equals(outputs[0].buffer) ? outputs.map(o => o.buffer) : other;
        assert.ok(actual.every((bytes, i) => bytes.equals(expected[i])), 'completed batch was mixed or overwritten by rollback');
      });
    }
  }
}

for (const ext of ['png', 'mp4'] as const) {
  test(`fresh process saves both ${ext} files after killing a writer between writes`, async t => {
    const mimeType = ext === 'png' ? 'image/png' : 'video/mp4';
    const root = await realpath(await mkdtemp(join(tmpdir(), 'media crash-')));
    const dir = join(root, 'out');
    const movedDir = join(root, 'moved');
    const tmpA = join(root, 'tmp-a');
    const tmpB = join(root, 'tmp-b');
    await Promise.all([fs.mkdir(dir), fs.mkdir(tmpA), fs.mkdir(tmpB)]);
    t.after(() => rm(root, { recursive: true, force: true }));

    const first = join(dir, 'take.' + ext), second = join(dir, 'take-2.' + ext);
    const killedBatch = [mediaBuffer(ext, 1), mediaBuffer(ext, 2)];
    const freshBatch = [mediaBuffer(ext, 3), mediaBuffer(ext, 4)];
    const killedInputs = [join(root, 'k1'), join(root, 'k2')];
    const freshInputs = [join(root, 'f1'), join(root, 'f2')];
    await Promise.all([
      writeFile(killedInputs[0], killedBatch[0]),
      writeFile(killedInputs[1], killedBatch[1]),
      writeFile(freshInputs[0], freshBatch[0]),
      writeFile(freshInputs[1], freshBatch[1]),
    ]);

    const doomed = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module',
      '-e', pauseBeforeSecondRename, first, second, mimeType, ...killedInputs], {
      env: { ...rawProcessEnv(), TMPDIR: tmpA, TEMP: tmpA, TMP: tmpA },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise<void>(resolve => doomed.once('exit', () => resolve()));
    t.after(() => { if (doomed.exitCode === null && doomed.signalCode === null) doomed.kill('SIGKILL'); });
    await waitForLine(doomed.stdout, 'READY');
    doomed.kill('SIGKILL');
    await exited;

    assert.deepEqual(await readFile(first), killedBatch[0]);
    await assert.rejects(readFile(second), { code: 'ENOENT' });

    // A fresh process (even after moving the destination directory and with a different TMPDIR)
    // must immediately save both files byte-for-byte without manual cleanup.
    await rename(dir, movedDir);
    const movedFirst = join(movedDir, 'take.' + ext), movedSecond = join(movedDir, 'take-2.' + ext);
    await promisify(execFile)(process.execPath, ['--experimental-strip-types', '--input-type=module',
      '-e', competitor, movedFirst, mimeType, ...freshInputs], {
      env: { ...rawProcessEnv(), TMPDIR: tmpB, TEMP: tmpB, TMP: tmpB },
    });
    assert.deepEqual(await readFile(movedFirst), freshBatch[0]);
    assert.deepEqual(await readFile(movedSecond), freshBatch[1]);
  });
}

test('unrelated .opentv-media.lock entries in the destination directory are preserved untouched', async t => {
  for (const kind of ['file', 'directory'] as const) {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'media unrelated-lock-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const foreignLock = join(dir, '.opentv-media.lock');
    if (kind === 'file') {
      await writeFile(foreignLock, 'keep-me');
    } else {
      await fs.mkdir(foreignLock);
      await writeFile(join(foreignLock, '.t'), 'keep-me');
    }
    const target = join(dir, 'take.png');
    const result = batch(1);
    await saveLocalMedia(result, target);
    assert.deepEqual(await readFile(target), result.outputs[0].buffer);
    assert.deepEqual(await readFile(join(dir, 'take-2.png')), result.outputs[1].buffer);
    if (kind === 'file') {
      assert.equal(await readFile(foreignLock, 'utf8'), 'keep-me');
    } else {
      assert.equal(await readFile(join(foreignLock, '.t'), 'utf8'), 'keep-me');
    }
  }
});

for (const backend of ['ipc', 'sqlite'] as const) {
  test(`cross-process ${backend} lock returns EBUSY for a live holder and recovers immediately after SIGKILL`, {
    skip: backend === 'ipc' && process.platform !== 'linux' && process.platform !== 'win32',
  }, async t => {
    const lockDir = await realpath(await mkdtemp(join(tmpdir(), `media lock-${backend}-`)));
    t.after(() => rm(lockDir, { recursive: true, force: true }));
    const key = `dir:test:${process.pid}:${backend}:${Date.now()}`;

    const holder = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module',
      '-e', holdLockChild, key, backend, lockDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = new Promise<void>(resolve => holder.once('exit', () => resolve()));
    t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL'); });
    await waitForLine(holder.stdout, 'LOCKED');

    // Live writer must never be stolen; waiting past deadline fails with EBUSY.
    await assert.rejects(
      withCrossProcessMediaLocks([key], performance.now() + 150, async () => {}, { backend, lockDir }),
      { code: 'EBUSY' },
    );

    // Abruptly killing the holder releases the OS lock immediately without manual cleanup.
    holder.kill('SIGKILL');
    await exited;

    let entered = false;
    await withCrossProcessMediaLocks([key], performance.now() + 1000, async () => {
      entered = true;
    }, { backend, lockDir });
    assert.equal(entered, true);
  });
}

test('16 concurrent two-file saves succeed under ulimit -n 64', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media fd-limit-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childScript = `
    import assert from 'node:assert/strict';
    import { mkdir, readFile, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';
    import { makeValidPng } from './tests/fixtures/media.ts';

    const dir = process.argv[1];
    const batches = Array.from({ length: 16 }, (_, i) => {
      const subDir = join(dir, 'batch-' + i);
      return {
        subDir,
        target: join(subDir, 'take.png'),
        second: join(subDir, 'take-2.png'),
        result: {
          modelId: 'local',
          providerId: 'local',
          outputs: [
            { buffer: makeValidPng(i * 2 + 1), mimeType: 'image/png' },
            { buffer: makeValidPng(i * 2 + 2), mimeType: 'image/png' },
          ],
        },
      };
    });

    // Separate directories bypass the per-directory queue so saves contend on lock FDs directly.
    const original = makeValidPng(0);
    await Promise.all(batches.map(async b => {
      await mkdir(b.subDir);
      await Promise.all([writeFile(b.target, original), writeFile(b.second, original)]);
    }));

    await Promise.all(batches.map(b => saveLocalMedia(b.result, b.target)));

    for (const b of batches) {
      assert.deepEqual(await readFile(b.target), b.result.outputs[0].buffer);
      assert.deepEqual(await readFile(b.second), b.result.outputs[1].buffer);
    }
  `;
  const run = promisify(execFile);
  await run('sh', [
    '-c',
    'ulimit -n 64 && exec "$0" --experimental-strip-types --input-type=module -e "$1" "$2"',
    process.execPath,
    childScript,
    dir,
  ], { timeout: 30_000 });
});

test('second-write failure under ulimit -n 64 restores both originals and retry succeeds', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media fd-rollback-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childScript = `
    import assert from 'node:assert/strict';
    import fs, { readdir, readFile, writeFile } from 'node:fs/promises';
    import { mock } from 'node:test';
    import { join } from 'node:path';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';
    import { makeValidPng } from './tests/fixtures/media.ts';

    const dir = process.argv[1];
    const first = join(dir, 'take.png');
    const second = join(dir, 'take-2.png');
    const original = makeValidPng(0);
    const updated = {
      modelId: 'local',
      providerId: 'local',
      outputs: [
        { buffer: makeValidPng(1), mimeType: 'image/png' },
        { buffer: makeValidPng(2), mimeType: 'image/png' },
      ],
    };
    await writeFile(first, original);
    await writeFile(second, original);

    const sample = await fs.open(first);
    const proto = Object.getPrototypeOf(sample);
    await sample.close();
    const { write } = proto;
    let failedOnce = false;
    mock.method(proto, 'write', async function(data, ...args) {
      if (!failedOnce && Buffer.isBuffer(data) && data.equals(updated.outputs[1].buffer)) {
        failedOnce = true;
        throw Object.assign(new Error('write failed'), { code: 'EIO' });
      }
      return write.call(this, data, ...args);
    });

    let failure;
    await assert.rejects(
      saveLocalMedia(updated, first).catch(error => {
        failure = error;
        throw error;
      }),
      { code: 'EIO' },
    );
    assert.equal(failedOnce, true);
    assert.deepEqual(await readFile(first), original);
    assert.deepEqual(await readFile(second), original);
    assert.deepEqual((await readdir(dir)).sort(), ['take-2.png', 'take.png']);

    assert.ok(failure?.retrySave);
    await failure.retrySave();
    assert.deepEqual(await readFile(first), updated.outputs[0].buffer);
    assert.deepEqual(await readFile(second), updated.outputs[1].buffer);
    assert.deepEqual((await readdir(dir)).sort(), ['take-2.png', 'take.png']);
  `;
  const run = promisify(execFile);
  await run('sh', [
    '-c',
    'ulimit -n 64 && exec "$0" --experimental-strip-types --input-type=module -e "$1" "$2"',
    process.execPath,
    childScript,
    dir,
  ], { timeout: 30_000 });
});

test('overlapping processes under different descriptor availability keep batches mutually exclusive', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media fd-overlap-')));
  const inputsDir = await realpath(await mkdtemp(join(tmpdir(), 'media fd-inputs-')));
  t.after(() => Promise.all([
    rm(dir, { recursive: true, force: true }),
    rm(inputsDir, { recursive: true, force: true }),
  ]));
  const count = 7;
  const targets = Array.from({ length: count }, (_, i) => join(dir, i === 0 ? 'take.png' : `take-${i + 1}.png`));
  const originals = Array.from({ length: count }, (_, i) => makeValidPng(100 + i));
  const batchB = Array.from({ length: count }, (_, i) => makeValidPng(200 + i));
  const inputFiles = Array.from({ length: count }, (_, i) => join(inputsDir, `b-${i}.png`));
  await Promise.all([
    ...targets.map((file, i) => writeFile(file, originals[i])),
    ...inputFiles.map((file, i) => writeFile(file, batchB[i])),
  ]);

  // Writer A runs with tight descriptor availability and pauses just before its last write.
  const writerAScript = `
    import fs from 'node:fs/promises';
    import { join } from 'node:path';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';
    import { makeValidPng } from './tests/fixtures/media.ts';

    const [dir] = process.argv.slice(1);
    const count = 7;
    const outputs = Array.from({ length: count }, (_, i) => ({
      buffer: makeValidPng(300 + i),
      mimeType: 'image/png',
    }));
    const lastBuffer = outputs[count - 1].buffer;
    const sample = await fs.open(join(dir, 'take.png'));
    const proto = Object.getPrototypeOf(sample);
    await sample.close();
    const { write } = proto;
    proto.write = async function(data, ...args) {
      if (Buffer.isBuffer(data) && data.equals(lastBuffer)) {
        process.stdout.write('READY\\n');
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      return write.call(this, data, ...args);
    };
    try {
      await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, join(dir, 'take.png'));
      process.stdout.write('A_OK\\n');
    } catch (error) {
      process.stdout.write('A_ERR:' + (error?.code ?? 'UNKNOWN') + '\\n');
    }
  `;

  const writerA = spawn('sh', [
    '-c',
    'ulimit -n 64 && exec "$0" --experimental-strip-types --input-type=module -e "$1" "$2" "$3"',
    process.execPath,
    writerAScript,
    dir,
    targets[count - 1],
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const aExited = new Promise<void>(resolve => writerA.once('exit', () => resolve()));
  let aOut = '';
  writerA.stdout.on('data', chunk => { aOut += String(chunk); });
  t.after(() => { if (writerA.exitCode === null && writerA.signalCode === null) writerA.kill('SIGKILL'); });

  const writerBPromise = promisify(execFile)(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    competitor,
    targets[0],
    'image/png',
    ...inputFiles,
  ], { timeout: 30_000 });

  await Promise.all([aExited, writerBPromise]);
  const actual = await Promise.all(targets.map(file => readFile(file)));
  const batchA = Array.from({ length: count }, (_, i) => makeValidPng(300 + i));
  const matchesA = actual.every((bytes, i) => bytes.equals(batchA[i]));
  const matchesB = actual.every((bytes, i) => bytes.equals(batchB[i]));
  assert.ok(matchesA || matchesB, `expected intact batch A or B, got mixed outputs (writer A: ${aOut.trim()})`);
  assert.deepEqual((await readdir(dir)).sort(), targets.map(file => basename(file)).sort());
});

test('delayed save in one directory does not block an independent save', async t => {
  const dirA = await realpath(await mkdtemp(join(tmpdir(), 'media slow-a-')));
  const dirB = await realpath(await mkdtemp(join(tmpdir(), 'media fast-b-')));
  t.after(() => Promise.all([
    rm(dirA, { recursive: true, force: true }),
    rm(dirB, { recursive: true, force: true }),
  ]));
  const childScript = `
    import assert from 'node:assert/strict';
    import fs, { readFile } from 'node:fs/promises';
    import { mock } from 'node:test';
    import { join } from 'node:path';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';
    import { makeValidPng } from './tests/fixtures/media.ts';

    const [dirA, dirB] = process.argv.slice(1);
    const targetA = join(dirA, 'take.png');
    const targetB = join(dirB, 'take.png');
    const resultA = { modelId: 'local', providerId: 'local', outputs: [{ buffer: makeValidPng(1), mimeType: 'image/png' }] };
    const resultB = { modelId: 'local', providerId: 'local', outputs: [{ buffer: makeValidPng(2), mimeType: 'image/png' }] };

    const move = fs.rename;
    let releaseA;
    let delayed = false;
    const aStarted = new Promise(resolve => {
      mock.method(fs, 'rename', async (from, to) => {
        if (to === targetA) {
          delayed = true;
          resolve();
          await new Promise(done => { releaseA = done; });
        }
        return move(from, to);
      });
    });

    const saveA = saveLocalMedia(resultA, targetA);
    await aStarted;
    assert.equal(delayed, true);
    await saveLocalMedia(resultB, targetB);
    assert.deepEqual(await readFile(targetB), resultB.outputs[0].buffer);
    releaseA();
    await saveA;
    assert.deepEqual(await readFile(targetA), resultA.outputs[0].buffer);
  `;
  const run = promisify(execFile);
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dirA,
    dirB,
  ], { timeout: 10_000 });
});

test('capacity wait behind two stalled saves does not exhaust a third save destination timeout', async t => {
  const lockDir = await realpath(await mkdtemp(join(tmpdir(), 'media cap-wait-')));
  t.after(() => rm(lockDir, { recursive: true, force: true }));
  const release1 = Promise.withResolvers<void>();
  const release2 = Promise.withResolvers<void>();
  const held1 = Promise.withResolvers<void>();
  const held2 = Promise.withResolvers<void>();

  const p1 = withCrossProcessMediaLocks(['dir:cap-1'], performance.now() + 5000, async () => {
    held1.resolve();
    await release1.promise;
  }, { backend: 'sqlite', lockDir });
  const p2 = withCrossProcessMediaLocks(['dir:cap-2'], performance.now() + 5000, async () => {
    held2.resolve();
    await release2.promise;
  }, { backend: 'sqlite', lockDir });

  await Promise.all([held1.promise, held2.promise]);

  // Short destination timeout (50 ms) must survive waiting 150 ms for a local slot.
  let entered3 = false;
  const p3 = withCrossProcessMediaLocks(['dir:cap-3'], performance.now() + 50, async () => {
    entered3 = true;
  }, { backend: 'sqlite', lockDir });

  await delay(150);
  release1.resolve();
  release2.resolve();
  await Promise.all([p1, p2, p3]);
  assert.equal(entered3, true);
});

test('second-write failure under ulimit -n 64 with extra reserved descriptors restores both originals and retry succeeds', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media fd-rollback-pressure-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childScript = `
    import assert from 'node:assert/strict';
    import fs, { readdir, readFile, writeFile } from 'node:fs/promises';
    import { mock } from 'node:test';
    import { join } from 'node:path';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';
    import { makeValidPng } from './tests/fixtures/media.ts';

    const dir = process.argv[1];
    const first = join(dir, 'take.png');
    const second = join(dir, 'take-2.png');
    const original = makeValidPng(0);
    const updated = {
      modelId: 'local',
      providerId: 'local',
      outputs: [
        { buffer: makeValidPng(1), mimeType: 'image/png' },
        { buffer: makeValidPng(2), mimeType: 'image/png' },
      ],
    };
    await writeFile(first, original);
    await writeFile(second, original);

    const sample = await fs.open(first);
    const proto = Object.getPrototypeOf(sample);
    await sample.close();
    const { write } = proto;
    const reserved = [];
    let failedOnce = false;
    mock.method(proto, 'write', async function(data, ...args) {
      if (!failedOnce && Buffer.isBuffer(data) && data.equals(updated.outputs[1].buffer)) {
        failedOnce = true;
        // Consume every remaining descriptor before forcing the second write to fail.
        for (;;) {
          try {
            reserved.push(await fs.open(first, 'r'));
          } catch (error) {
            if (error?.code === 'EMFILE' || error?.code === 'ENFILE') break;
            throw error;
          }
        }
        throw Object.assign(new Error('write failed'), { code: 'EIO' });
      }
      return write.call(this, data, ...args);
    });

    let failure;
    try {
      await assert.rejects(
        saveLocalMedia(updated, first).catch(error => {
          failure = error;
          throw error;
        }),
        error => {
          assert.equal(error?.code, 'EIO');
          assert.doesNotMatch(error?.message ?? '', /rollback failed/i);
          return true;
        },
      );
    } finally {
      for (const handle of reserved.splice(0)) {
        await handle.close().catch(() => {});
      }
    }
    assert.equal(failedOnce, true);
    assert.deepEqual(await readFile(first), original);
    assert.deepEqual(await readFile(second), original);
    assert.deepEqual((await readdir(dir)).sort(), ['take-2.png', 'take.png']);

    assert.ok(failure?.retrySave);
    await failure.retrySave();
    assert.deepEqual(await readFile(first), updated.outputs[0].buffer);
    assert.deepEqual(await readFile(second), updated.outputs[1].buffer);
    assert.deepEqual((await readdir(dir)).sort(), ['take-2.png', 'take.png']);
  `;
  const run = promisify(execFile);
  await run('sh', [
    '-c',
    'ulimit -n 64 && exec "$0" --experimental-strip-types --input-type=module -e "$1" "$2"',
    process.execPath,
    childScript,
    dir,
  ], { timeout: 30_000 });
});

for (const mode of ['second-write-eio', 'second-open-emfile', 'second-partial-write-eio'] as const) {
  test(`rollback restores both existing files when descriptors run out (${mode}) and retry succeeds`, async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), `media emfile-${mode}-`)));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const childScript = `
      import assert from 'node:assert/strict';
      import fs, { readdir, readFile, writeFile } from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { mock } from 'node:test';
      import { join } from 'node:path';
      import { saveLocalMedia } from './server/providers/local-media-save.ts';
      import { makeValidPng } from './tests/fixtures/media.ts';

      const [dir, mode] = process.argv.slice(1);
      const first = join(dir, 'take.png');
      const second = join(dir, 'take-2.png');
      const original = makeValidPng(0);
      const updated = {
        modelId: 'local',
        providerId: 'local',
        outputs: [
          { buffer: makeValidPng(1), mimeType: 'image/png' },
          { buffer: makeValidPng(2), mimeType: 'image/png' },
        ],
      };
      await writeFile(first, original);
      await writeFile(second, original);

      const sample = await fs.open(first, 'r');
      const proto = Object.getPrototypeOf(sample);
      await sample.close();

      let openCount = 0;
      let maxOpenFds = Number.POSITIVE_INFINITY;
      let firstWritten = false;
      let failedOnce = false;

      const realOpen = fs.open;
      mock.method(fs, 'open', async function(target, flags, ...rest) {
        if (mode === 'second-open-emfile' && firstWritten && !failedOnce && target === second) {
          failedOnce = true;
          // Exhaust all remaining free descriptors right before opening the second destination.
          maxOpenFds = openCount;
        }
        if (openCount >= maxOpenFds) {
          throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
        }
        openCount += 1;
        try {
          const handle = await realOpen.call(this, target, flags, ...rest);
          const realClose = handle.close.bind(handle);
          let closed = false;
          handle.close = async () => {
            try {
              return await realClose();
            } finally {
              if (!closed) {
                closed = true;
                openCount -= 1;
              }
            }
          };
          return handle;
        } catch (error) {
          openCount -= 1;
          throw error;
        }
      });
      syncBuiltinESMExports();

      const { write } = proto;
      mock.method(proto, 'write', async function(data, offset, length, position) {
        if (Buffer.isBuffer(data) && data.equals(updated.outputs[0].buffer)) {
          const res = await write.call(this, data, offset, length, position);
          firstWritten = true;
          return res;
        }
        if (!failedOnce && Buffer.isBuffer(data) && data.equals(updated.outputs[1].buffer)) {
          if (mode === 'second-partial-write-eio' && offset === 0) {
            return write.call(this, data, 0, Math.max(1, data.length - 8), position);
          }
          if (mode === 'second-write-eio' || mode === 'second-partial-write-eio') {
            failedOnce = true;
            // Exhaust all remaining free descriptors while the second target handle is open.
            maxOpenFds = mode === 'second-partial-write-eio' ? 1 : openCount;
            throw Object.assign(new Error('write failed'), { code: 'EIO' });
          }
        }
        return write.call(this, data, offset, length, position);
      });

      const expectedCode = mode === 'second-open-emfile' ? 'EMFILE' : 'EIO';
      let failure;
      await assert.rejects(
        saveLocalMedia(updated, first).catch(error => {
          failure = error;
          throw error;
        }),
        error => {
          assert.equal(error?.code, expectedCode);
          assert.doesNotMatch(error?.message ?? '', /rollback failed/i);
          return true;
        },
      );
      assert.equal(failedOnce, true);

      // Capacity returns before reading back and retrying.
      maxOpenFds = Number.POSITIVE_INFINITY;
      assert.equal(openCount, 0);
      assert.deepEqual(await readFile(first), original);
      assert.deepEqual(await readFile(second), original);
      assert.deepEqual((await readdir(dir)).sort(), ['take-2.png', 'take.png']);

      assert.ok(failure?.retrySave);
      await failure.retrySave();
      assert.deepEqual(await readFile(first), updated.outputs[0].buffer);
      assert.deepEqual(await readFile(second), updated.outputs[1].buffer);
      assert.deepEqual((await readdir(dir)).sort(), ['take-2.png', 'take.png']);
    `;
    const run = promisify(execFile);
    await run(process.execPath, [
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      childScript,
      dir,
      mode,
    ], { timeout: 15_000 });
  });
}

test('single-descriptor rollback still preserves concurrent external edits and backups', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media emfile-edit-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childScript = `
    import assert from 'node:assert/strict';
    import fs, { readdir, readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { mock } from 'node:test';
    import { join } from 'node:path';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';
    import { makeValidPng } from './tests/fixtures/media.ts';

    const dir = process.argv[1];
    const first = join(dir, 'take.png');
    const second = join(dir, 'take-2.png');
    const original = makeValidPng(0);
    const userEdit = makeValidPng(99);
    const updated = {
      modelId: 'local',
      providerId: 'local',
      outputs: [
        { buffer: makeValidPng(1), mimeType: 'image/png' },
        { buffer: makeValidPng(2), mimeType: 'image/png' },
      ],
    };
    await writeFile(first, original);
    await writeFile(second, original);

    const sample = await fs.open(first, 'r');
    const proto = Object.getPrototypeOf(sample);
    await sample.close();

    let openCount = 0;
    let maxOpenFds = Number.POSITIVE_INFINITY;
    let firstWritten = false;
    let failedOnce = false;
    let firstReopenedForRollback = false;
    const realOpen = fs.open;
    mock.method(fs, 'open', async function(target, flags, ...rest) {
      if (firstWritten && !failedOnce && target === second) {
        failedOnce = true;
        // Simulate another editor modifying the first file before rollback runs under 1-FD pressure.
        await writeFile(first, userEdit);
        maxOpenFds = openCount;
      }
      if (openCount >= maxOpenFds) {
        throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
      }
      if (failedOnce && target === first) firstReopenedForRollback = true;
      openCount += 1;
      try {
        const handle = await realOpen.call(this, target, flags, ...rest);
        const realClose = handle.close.bind(handle);
        let closed = false;
        handle.close = async () => {
          try {
            return await realClose();
          } finally {
            if (!closed) {
              closed = true;
              openCount -= 1;
            }
          }
        };
        return handle;
      } catch (error) {
        openCount -= 1;
        throw error;
      }
    });
    syncBuiltinESMExports();

    const { write } = proto;
    mock.method(proto, 'write', async function(data, ...args) {
      const res = await write.call(this, data, ...args);
      if (Buffer.isBuffer(data) && data.equals(updated.outputs[0].buffer)) firstWritten = true;
      return res;
    });

    await assert.rejects(
      saveLocalMedia(updated, first),
      error => {
        assert.equal(error?.code, 'EMFILE');
        assert.match(error?.message ?? '', /rollback failed.*backups/i);
        return true;
      },
    );
    maxOpenFds = Number.POSITIVE_INFINITY;
    assert.equal(firstReopenedForRollback, true);
    assert.equal(openCount, 0);
    assert.deepEqual(await readFile(first), userEdit);
    assert.deepEqual(await readFile(second), original);
    const stage = (await readdir(dir)).find(name => name.startsWith('.opentv-media-'));
    assert.ok(stage);
    assert.deepEqual(await readFile(join(dir, stage, '0.old')), original);
  `;
  const run = promisify(execFile);
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], { timeout: 15_000 });
});

test('lock acquisition retries EMFILE only while another in-process batch holds cross-process locks', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media lock-emfile-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childScript = `
    import assert from 'node:assert/strict';
    import net from 'node:net';
    import { syncBuiltinESMExports } from 'node:module';
    import { mock } from 'node:test';
    import { setTimeout as delay } from 'node:timers/promises';
    import { withCrossProcessMediaLocks } from './server/providers/local-media-locks.ts';

    const realCreateServer = net.createServer;
    let activeServers = 0;
    let failWhenActive = 0;
    let emfileCount = 0;
    mock.method(net, 'createServer', function(...args) {
      const server = realCreateServer.apply(this, args);
      const realListen = server.listen.bind(server);
      const realClose = server.close.bind(server);
      let listening = false;
      server.listen = function(...listenArgs) {
        if (failWhenActive > 0 && activeServers >= failWhenActive) {
          emfileCount += 1;
          queueMicrotask(() => {
            server.emit('error', Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
          });
          return server;
        }
        const cb = typeof listenArgs.at(-1) === 'function' ? listenArgs.pop() : undefined;
        return realListen(...listenArgs, () => {
          listening = true;
          activeServers += 1;
          cb?.();
        });
      };
      server.close = function(cb) {
        return realClose(err => {
          if (listening) {
            listening = false;
            activeServers -= 1;
          }
          cb?.(err);
        });
      };
      return server;
    });
    syncBuiltinESMExports();

    // Limit to 3 IPC sockets: batch 1 takes 2 locks; batch 2 hits EMFILE on its 2nd lock,
    // releases its partial lock, waits for batch 1 to finish, and then succeeds.
    failWhenActive = 3;
    const held1 = Promise.withResolvers();
    const release1 = Promise.withResolvers();
    const p1 = withCrossProcessMediaLocks(['dir:em-1', 'inode:em-1'], performance.now() + 2000, async () => {
      held1.resolve();
      await release1.promise;
    }, { backend: 'ipc' });
    await held1.promise;

    let entered2 = false;
    const p2 = withCrossProcessMediaLocks(['dir:em-2', 'inode:em-2'], performance.now() + 2000, async () => {
      entered2 = true;
    }, { backend: 'ipc' });

    await delay(80);
    assert.ok(emfileCount >= 1);
    assert.equal(entered2, false);
    release1.resolve();
    await Promise.all([p1, p2]);
    assert.equal(entered2, true);
    assert.equal(activeServers, 0);

    // When no other in-process batch holds locks, EMFILE must fail fast instead of waiting for the deadline.
    failWhenActive = 1;
    const startedAt = performance.now();
    await assert.rejects(
      withCrossProcessMediaLocks(['dir:em-3', 'inode:em-3'], performance.now() + 5000, async () => {}, { backend: 'ipc' }),
      { code: 'EMFILE' },
    );
    assert.ok(performance.now() - startedAt < 1000);
    assert.equal(activeServers, 0);
  `;
  const run = promisify(execFile);
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
  ], { timeout: 15_000 });
});
