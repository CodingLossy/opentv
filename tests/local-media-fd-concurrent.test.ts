import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { rawProcessEnv } from '../server/providers/store.ts';
import { FD_BUDGET_HELPERS } from './local-media-fd-fixture.ts';

const run = promisify(execFile);

test('saveLocalMedia revalidates chunks immediately before overwriting when ctime and mtime do not change', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media chunk-recheck-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import net from 'node:net';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { identifyLibrary, LibraryWriter } from './server/projects/library-lock.ts';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const root = process.argv[1];
    const libraryDir = join(root, 'projects');
    const locksDir = join(root, 'locks');
    const configPath = join(root, 'projects-location.json');
    await mkdir(libraryDir, { recursive: true });
    const identity = identifyLibrary(libraryDir);
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
      knownRoots: [],
    }));
    const location = {
      ok: true,
      dir: libraryDir,
      source: 'config',
      configPath,
      revision: 1,
      activeId: identity.id,
      volumeId: identity.volumeId,
      knownRoots: [],
      overriddenByEnv: false,
    };

    const first = join(libraryDir, 'frame.bin');
    const second = join(libraryDir, 'frame-2.bin');
    const original1 = Buffer.alloc(192 * 1024, 0x41);
    const original2 = Buffer.alloc(16, 0x42);
    const replacement1 = Buffer.alloc(192 * 1024, 0x51);
    const replacement2 = Buffer.alloc(16, 0x52);
    const editOffset = 64 * 1024 + 7;
    const editByte = 0xfe;
    await writeFile(first, original1);
    await writeFile(second, original2);
    const pinnedCtimeNs = (await fs.lstat(first, { bigint: true })).ctimeNs;
    const pinnedMtimeNs = (await fs.lstat(first, { bigint: true })).mtimeNs;

    // Simulate an already-dirty shared-mapping write that leaves ctimeNs and mtimeNs unchanged.
    const realLstat = fs.lstat;
    mock.method(fs, 'lstat', async (target, opts) => {
      const info = await realLstat(target, opts);
      if (target === first && opts?.bigint) {
        info.ctimeNs = pinnedCtimeNs;
        info.mtimeNs = pinnedMtimeNs;
      }
      return info;
    });

    let edited = false;
    ${FD_BUDGET_HELPERS}
    const fd = installFdBudget(5, configPath, {
      afterOpen(target, handle) {
        if (target === first) {
          const realStat = handle.stat.bind(handle);
          handle.stat = async (opts) => {
            const info = await realStat(opts);
            if (opts?.bigint) {
              info.ctimeNs = pinnedCtimeNs;
              info.mtimeNs = pinnedMtimeNs;
            }
            return info;
          };
        } else if (typeof target === 'string' && target.endsWith('0.old')) {
          const realRead = handle.read.bind(handle);
          handle.read = async (buffer, offset, length, position) => {
            if (!edited && position === 0 && length > 1) {
              edited = true;
              const rawFd = fsSync.openSync(first, 'r+');
              try {
                fsSync.writeSync(rawFd, Buffer.from([editByte]), 0, 1, editOffset);
              } finally {
                fsSync.closeSync(rawFd);
              }
            }
            return realRead(buffer, offset, length, position);
          };
        }
      },
    });

    const writer = new LibraryWriter(location, undefined, {
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    });
    await writer.run(async () => {
      fd.setTrack(true);
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: replacement1 },
              { mimeType: 'image/png', buffer: replacement2 },
            ],
          }, first),
          error => {
            assert.match(error?.cause?.message ?? error?.message ?? '', /edited during the save/i);
            assert.doesNotMatch(error?.message ?? '', /rollback failed/i);
            return true;
          },
        );
      } finally {
        fd.setTrack(false);
      }
    });
    assert.equal(edited, true);
    assert.equal(fd.openFds, 0);
    const expected1 = Buffer.from(original1);
    expected1[editOffset] = editByte;
    assert.deepEqual(await readFile(first), expected1);
    assert.deepEqual(await readFile(second), original2);
    assert.ok((await readdir(locksDir)).length > 0);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 15_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});

test('saveLocalMedia preserves already-dirty MAP_SHARED edits during reserve-reopen verification', {
  skip: process.platform !== 'linux',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media mmap-dirty-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import { spawn, spawnSync } from 'node:child_process';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import net from 'node:net';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { setTimeout as delay } from 'node:timers/promises';
    import { identifyLibrary, LibraryWriter } from './server/projects/library-lock.ts';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    if (spawnSync('python3', ['--version']).status !== 0) {
      process.exit(0);
    }

    const root = process.argv[1];
    const libraryDir = join(root, 'projects');
    const locksDir = join(root, 'locks');
    const configPath = join(root, 'projects-location.json');
    await mkdir(libraryDir, { recursive: true });
    const identity = identifyLibrary(libraryDir);
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
      knownRoots: [],
    }));
    const location = {
      ok: true,
      dir: libraryDir,
      source: 'config',
      configPath,
      revision: 1,
      activeId: identity.id,
      volumeId: identity.volumeId,
      knownRoots: [],
      overriddenByEnv: false,
    };

    const first = join(libraryDir, 'mapped.bin');
    const second = join(libraryDir, 'mapped-2.bin');
    const size = 256 * 1024;
    const editOffset = 64 * 1024 + 7;
    const original1 = Buffer.alloc(size, 0x41);
    const original2 = Buffer.alloc(16, 0x42);
    const replacement1 = Buffer.alloc(size, 0x51);
    const replacement2 = Buffer.alloc(16, 0x52);
    await writeFile(first, original1);
    await writeFile(second, original2);

    const py = spawn('python3', ['-u', '-c', [
      'import mmap, os, sys',
      'fd = os.open(sys.argv[1], os.O_RDWR)',
      'buf = mmap.mmap(fd, int(sys.argv[2]), mmap.MAP_SHARED)',
      'off = int(sys.argv[3])',
      'buf[off] = 0x7a',
      'print("ready", flush=True)',
      'sys.stdin.readline()',
      'buf[off] = 0xfe',
      'print("edited", flush=True)',
      'buf.close()',
      'os.close(fd)',
    ].join('; '), first, String(size), String(editOffset)], { stdio: ['pipe', 'pipe', 'inherit'] });

    const waitLine = (expected) => new Promise((resolve, reject) => {
      let text = '';
      const onData = (chunk) => {
        text += chunk.toString('utf8');
        if (text.includes(expected)) {
          py.stdout.off('data', onData);
          resolve();
        }
      };
      py.stdout.on('data', onData);
      py.once('exit', code => reject(new Error('python3 exited early: ' + code)));
    });

    try {
      await waitLine('ready');
      await delay(50);
      const beforeEdit = await fs.lstat(first, { bigint: true });

      let edited = false;
      ${FD_BUDGET_HELPERS}
      const fd = installFdBudget(5, configPath, {
        afterOpen(target, handle) {
          if (typeof target === 'string' && target.endsWith('0.old')) {
            const realRead = handle.read.bind(handle);
            handle.read = async (buffer, offset, length, position) => {
              if (!edited && position === 0 && length > 1) {
                edited = true;
                py.stdin.write('go\\n');
                await waitLine('edited');
              }
              return realRead(buffer, offset, length, position);
            };
          }
        },
      });

      const writer = new LibraryWriter(location, undefined, {
        OPENTV_TEST_MODE: '1',
        OPENTV_LIBRARY_LOCKS_DIR: locksDir,
      });
      await writer.run(async () => {
        fd.setTrack(true);
        try {
          await assert.rejects(
            saveLocalMedia({
              model: 'mock',
              outputs: [
                { mimeType: 'image/png', buffer: replacement1 },
                { mimeType: 'image/png', buffer: replacement2 },
              ],
            }, first),
            error => {
              assert.match(error?.cause?.message ?? error?.message ?? '', /edited during the save|destination changed/i);
              assert.doesNotMatch(error?.message ?? '', /rollback failed/i);
              return true;
            },
          );
        } finally {
          fd.setTrack(false);
        }
      });
      const afterEdit = await fs.lstat(first, { bigint: true });
      assert.equal(afterEdit.size, beforeEdit.size);
      assert.equal(edited, true);
      assert.equal(fd.openFds, 0);
      const expected1 = Buffer.from(original1);
      expected1[editOffset] = 0xfe;
      assert.deepEqual(await readFile(first), expected1);
      assert.deepEqual(await readFile(second), original2);
      assert.ok((await readdir(locksDir)).length > 0);
    } finally {
      py.kill();
    }
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 15_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});

test('saveLocalMedia detects an ordinary staging edit that preserves size and mtime via ctime', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media staging-ctime-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const root = process.argv[1];
    const first = join(root, 'frame.png');
    const second = join(root, 'frame-2.png');
    const fixedSec = 1_700_000_000;
    const original1 = Buffer.alloc(70 * 1024, 0x31);
    const original2 = Buffer.alloc(16, 0x32);
    const edited1 = Buffer.from(original1);
    edited1[7] ^= 0xff;
    await writeFile(first, original1);
    await writeFile(second, original2);
    await fs.utimes(first, fixedSec, fixedSec);
    await fs.utimes(second, fixedSec, fixedSec);

    let edited = false;
    const realCopyFile = fs.copyFile;
    const copyMock = mock.method(fs, 'copyFile', async (src, dest, mode) => {
      await realCopyFile(src, dest, mode);
      if (!edited && src === first) {
        edited = true;
        const before = fsSync.statSync(first);
        const fd = fsSync.openSync(first, 'r+');
        try {
          fsSync.writeSync(fd, Buffer.from([edited1[7]]), 0, 1, 7);
        } finally {
          fsSync.closeSync(fd);
        }
        fsSync.utimesSync(first, before.atimeMs / 1000, before.mtimeMs / 1000);
        const after = fsSync.statSync(first);
        assert.equal(after.size, before.size);
        assert.equal(after.mtimeMs, before.mtimeMs);
      }
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        saveLocalMedia({
          model: 'mock',
          outputs: [
            { mimeType: 'image/png', buffer: Buffer.from('next-1') },
            { mimeType: 'image/png', buffer: Buffer.from('next-2') },
          ],
        }, first),
        error => {
          assert.match(error?.cause?.message ?? error?.message ?? '', /destination changed/i);
          return true;
        },
      );
    } finally {
      copyMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(edited, true);
    assert.deepEqual(await readFile(first), edited1);
    assert.deepEqual(await readFile(second), original2);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], { timeout: 15_000 });
});

test('saveLocalMedia preserves concurrent appends across equal-length, shorter, and longer replacements under five descriptors', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media concurrent-append-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import net from 'node:net';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { identifyLibrary, LibraryWriter } from './server/projects/library-lock.ts';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const root = process.argv[1];
    const libraryDir = join(root, 'projects');
    const locksDir = join(root, 'locks');
    const configPath = join(root, 'projects-location.json');
    await mkdir(libraryDir, { recursive: true });
    const identity = identifyLibrary(libraryDir);
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
      knownRoots: [],
    }));
    const location = {
      ok: true,
      dir: libraryDir,
      source: 'config',
      configPath,
      revision: 1,
      activeId: identity.id,
      volumeId: identity.volumeId,
      knownRoots: [],
      overriddenByEnv: false,
    };

    const first = join(libraryDir, 'clip.bin');
    const second = join(libraryDir, 'clip-2.bin');
    const original1 = Buffer.alloc(192 * 1024, 0x41);
    const original2 = Buffer.alloc(16, 0x42);
    const appended = Buffer.from('APND');
    const cases = [
      { name: 'equal-mid', next: Buffer.alloc(192 * 1024, 0x51), triggerAfterFirstChunk: true, singleFdRollback: false },
      { name: 'shorter-mid', next: Buffer.alloc(128 * 1024, 0x52), triggerAfterFirstChunk: true, singleFdRollback: false },
      { name: 'shorter-pre-truncate', next: Buffer.alloc(128 * 1024, 0x53), triggerAfterFirstChunk: false, singleFdRollback: false },
      { name: 'longer-pre-tail', next: Buffer.alloc(256 * 1024, 0x54), triggerAfterFirstChunk: false, singleFdRollback: false },
      { name: 'shorter-1fd-rollback', next: Buffer.alloc(128 * 1024, 0x55), triggerAfterFirstChunk: true, singleFdRollback: true },
    ];

    let activeCase = null;
    let appendedOnce = false;
    let forceSingleFdOnce = false;
    ${FD_BUDGET_HELPERS}
    const fd = installFdBudget(5, configPath, {
      async beforeOpen(target, openFds, trackBudget) {
        if (trackBudget && activeCase?.singleFdRollback && forceSingleFdOnce && target === first && openFds === 3) {
          forceSingleFdOnce = false;
          throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
        }
      },
      afterOpen(target, handle) {
        if (target === first) {
          const realWrite = handle.write.bind(handle);
          handle.write = async (buffer, offset, length, position) => {
            const res = await realWrite(buffer, offset, length, position);
            if (activeCase && !appendedOnce && Buffer.isBuffer(buffer) && buffer.buffer === activeCase.next.buffer) {
              const endOffset = position + res.bytesWritten;
              const overlap = Math.min(activeCase.next.length, original1.length);
              const hit = activeCase.triggerAfterFirstChunk
                ? position === 0
                : endOffset === overlap;
              if (hit) {
                appendedOnce = true;
                fsSync.appendFileSync(first, appended);
                if (activeCase.singleFdRollback) forceSingleFdOnce = true;
              }
            }
            return res;
          };
        }
      },
    });

    const writer = new LibraryWriter(location, undefined, {
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    });

    for (const testCase of cases) {
      await writeFile(first, original1);
      await writeFile(second, original2);
      activeCase = testCase;
      appendedOnce = false;
      forceSingleFdOnce = false;
      await writer.run(async () => {
        fd.setTrack(true);
        try {
          await assert.rejects(
            saveLocalMedia({
              model: 'mock',
              outputs: [
                { mimeType: 'image/png', buffer: testCase.next },
                { mimeType: 'image/png', buffer: Buffer.alloc(16, 0x62) },
              ],
            }, first),
            error => {
              assert.match(error?.cause?.message ?? error?.message ?? '', /edited during the save/i, testCase.name);
              assert.doesNotMatch(error?.message ?? '', /rollback failed/i, testCase.name);
              return true;
            },
          );
        } finally {
          fd.setTrack(false);
        }
      });
      assert.equal(appendedOnce, true, testCase.name);
      assert.equal(fd.openFds, 0, testCase.name);
      assert.deepEqual(await readFile(first), Buffer.concat([original1, appended]), testCase.name);
      assert.deepEqual(await readFile(second), original2, testCase.name);
    }

    // Same-size edit in the discarded tail right before truncation must also survive.
    const tailEditOffset = 150 * 1024;
    const tailEdited = Buffer.from(original1);
    tailEdited[tailEditOffset] ^= 0xff;
    await writeFile(first, original1);
    await writeFile(second, original2);
    activeCase = null;
    let tailEditedOnce = false;
    const realOpen = fs.open;
    const openMock = mock.method(fs, 'open', async function(target, flags, ...rest) {
      const handle = await realOpen.call(this, target, flags, ...rest);
      if (target === first) {
        const realWrite = handle.write.bind(handle);
        handle.write = async (buffer, offset, length, position) => {
          const res = await realWrite(buffer, offset, length, position);
          if (!tailEditedOnce && position + res.bytesWritten === 128 * 1024) {
            tailEditedOnce = true;
            const rawFd = fsSync.openSync(first, 'r+');
            try {
              fsSync.writeSync(rawFd, Buffer.from([tailEdited[tailEditOffset]]), 0, 1, tailEditOffset);
            } finally {
              fsSync.closeSync(rawFd);
            }
          }
          return res;
        };
      }
      return handle;
    });
    syncBuiltinESMExports();
    try {
      await writer.run(async () => {
        fd.setTrack(true);
        try {
          await assert.rejects(
            saveLocalMedia({
              model: 'mock',
              outputs: [
                { mimeType: 'image/png', buffer: Buffer.alloc(128 * 1024, 0x56) },
                { mimeType: 'image/png', buffer: Buffer.alloc(16, 0x62) },
              ],
            }, first),
            error => {
              assert.match(error?.cause?.message ?? error?.message ?? '', /edited during the save/i);
              assert.doesNotMatch(error?.message ?? '', /rollback failed/i);
              return true;
            },
          );
        } finally {
          fd.setTrack(false);
        }
      });
    } finally {
      openMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(tailEditedOnce, true);
    assert.equal(fd.openFds, 0);
    assert.deepEqual(await readFile(first), tailEdited);
    assert.deepEqual(await readFile(second), original2);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 20_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});

test('saveLocalMedia preserves a 4-byte external truncate-and-rewrite during a 48 MiB chunked write', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media truncate-rewrite-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import net from 'node:net';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { identifyLibrary, LibraryWriter } from './server/projects/library-lock.ts';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const root = process.argv[1];
    const libraryDir = join(root, 'projects');
    const locksDir = join(root, 'locks');
    const configPath = join(root, 'projects-location.json');
    await mkdir(libraryDir, { recursive: true });
    const identity = identifyLibrary(libraryDir);
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
      knownRoots: [],
    }));
    const location = {
      ok: true,
      dir: libraryDir,
      source: 'config',
      configPath,
      revision: 1,
      activeId: identity.id,
      volumeId: identity.volumeId,
      knownRoots: [],
      overriddenByEnv: false,
    };

    const first = join(libraryDir, 'large.bin');
    const second = join(libraryDir, 'large-2.bin');
    const size = 48 * 1024 * 1024;
    const original1 = Buffer.alloc(size, 0x41);
    const original2 = Buffer.alloc(16, 0x42);
    const replacement1 = Buffer.alloc(size, 0x51);
    const replacement2 = Buffer.alloc(16, 0x52);
    const external = Buffer.from('WXYZ');
    const triggerOffset = 17 * 1024 * 1024;

    await writeFile(first, original1);
    await writeFile(second, original2);

    // Case 1: external truncate-and-rewrite hits between backup verification and
    // the positional write near 17 MiB; no sparse zero-filled gap may be written.
    let mode = 'pre-chunk-write';
    let replaced = false;
    let shortWriteDone = false;
    ${FD_BUDGET_HELPERS}
    const fd = installFdBudget(5, configPath, {
      afterOpen(target, handle) {
        if (target === first) {
          const realStat = handle.stat.bind(handle);
          const realWrite = handle.write.bind(handle);
          let sawTriggerChunk = false;
          handle.write = async (buffer, offset, length, position) => {
            if (mode === 'pre-chunk-write' && !replaced && position >= triggerOffset) {
              // Ensure the hook only fires if the code failed to stat before writing.
              assert.fail('positional write executed after external truncate-and-rewrite');
            }
            if (mode === 'short-write' && !shortWriteDone && position >= triggerOffset && length > 64 * 1024) {
              shortWriteDone = true;
              const partial = await realWrite(buffer, offset, 64 * 1024, position);
              fsSync.writeFileSync(first, external);
              replaced = true;
              return partial;
            }
            if (mode === 'pre-chunk-write' && !replaced && position + length >= triggerOffset) {
              sawTriggerChunk = true;
            }
            return realWrite(buffer, offset, length, position);
          };
          handle.stat = async (opts) => {
            if (mode === 'pre-chunk-write' && sawTriggerChunk && !replaced) {
              replaced = true;
              fsSync.writeFileSync(first, external);
            }
            return realStat(opts);
          };
        }
      },
    });

    const writer = new LibraryWriter(location, undefined, {
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    });

    await writer.run(async () => {
      fd.setTrack(true);
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: replacement1 },
              { mimeType: 'image/png', buffer: replacement2 },
            ],
          }, first),
          error => {
            assert.match(error?.cause?.cause?.message ?? error?.cause?.message ?? error?.message ?? '', /edited during the save/i);
            return true;
          },
        );
      } finally {
        fd.setTrack(false);
      }
    });
    assert.equal(replaced, true);
    assert.equal(fd.openFds, 0);
    assert.deepEqual(await readFile(first), external);
    assert.deepEqual(await readFile(second), original2);

    // Case 2: external truncate-and-rewrite hits between a short positional write
    // and its continuation inside writeBytes; no sparse gap may be created.
    await writeFile(first, original1);
    await writeFile(second, original2);
    mode = 'short-write';
    replaced = false;
    shortWriteDone = false;
    await writer.run(async () => {
      fd.setTrack(true);
      try {
        await assert.rejects(
          saveLocalMedia({
            model: 'mock',
            outputs: [
              { mimeType: 'image/png', buffer: replacement1 },
              { mimeType: 'image/png', buffer: replacement2 },
            ],
          }, first),
          error => {
            assert.match(error?.cause?.cause?.message ?? error?.cause?.message ?? error?.message ?? '', /edited during the save/i);
            return true;
          },
        );
      } finally {
        fd.setTrack(false);
      }
    });
    assert.equal(shortWriteDone, true);
    assert.equal(replaced, true);
    assert.equal(fd.openFds, 0);
    assert.deepEqual(await readFile(first), external);
    assert.deepEqual(await readFile(second), original2);
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 30_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});

test('saveLocalMedia preserves concurrent same-size edits to already-scanned chunks during the final tail scan', {
  skip: process.platform !== 'linux' && process.platform !== 'win32',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media tail-scan-edit-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import net from 'node:net';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { setTimeout as delay } from 'node:timers/promises';
    import { identifyLibrary, LibraryWriter } from './server/projects/library-lock.ts';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const root = process.argv[1];
    const libraryDir = join(root, 'projects');
    const locksDir = join(root, 'locks');
    const configPath = join(root, 'projects-location.json');
    await mkdir(libraryDir, { recursive: true });
    const identity = identifyLibrary(libraryDir);
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
      knownRoots: [],
    }));
    const location = {
      ok: true,
      dir: libraryDir,
      source: 'config',
      configPath,
      revision: 1,
      activeId: identity.id,
      volumeId: identity.volumeId,
      knownRoots: [],
      overriddenByEnv: false,
    };

    const first = join(libraryDir, 'shorter.bin');
    const second = join(libraryDir, 'shorter-2.bin');
    const len = 128 * 1024;
    const prevSize = 2 * 1024 * 1024 + 256 * 1024;
    const editOffset = len + 17;
    const original1 = Buffer.alloc(prevSize, 0x41);
    const original2 = Buffer.alloc(16, 0x42);
    const replacement1 = Buffer.alloc(len, 0x51);
    const replacement2 = Buffer.alloc(16, 0x52);

    const fixedSec = 1_700_000_000;
    const flipTailByte = async (preserveMtime) => {
      await delay(20);
      const before = preserveMtime ? fsSync.statSync(first) : undefined;
      const rawFd = fsSync.openSync(first, 'r+');
      try {
        fsSync.writeSync(rawFd, Buffer.from([original1[editOffset] ^ 0xff]), 0, 1, editOffset);
      } finally {
        fsSync.closeSync(rawFd);
      }
      if (before) {
        fsSync.utimesSync(first, fixedSec, fixedSec);
        const after = fsSync.statSync(first);
        assert.equal(after.size, before.size);
        assert.equal(after.mtimeMs, before.mtimeMs);
      }
    };

    let mode = 'none';
    let writesDone = false;
    let edited = false;
    let armedBeforeTruncate = false;
    const realLstat = fs.lstat;
    mock.method(fs, 'lstat', async (target, opts) => {
      if (mode === 'before-truncate' && armedBeforeTruncate && !edited && target === first) {
        armedBeforeTruncate = false;
        edited = true;
        await flipTailByte(false);
      }
      return realLstat(target, opts);
    });
    ${FD_BUDGET_HELPERS}
    const fd = installFdBudget(5, configPath, {
      afterOpen(target, handle) {
        if (target === first) {
          const realWrite = handle.write.bind(handle);
          handle.write = async (buffer, offset, length, position) => {
            const res = await realWrite(buffer, offset, length, position);
            if (position + res.bytesWritten === len && Buffer.isBuffer(buffer) && buffer.buffer === replacement1.buffer) {
              if (mode === 'during-scan-same-mtime') fsSync.utimesSync(first, fixedSec, fixedSec);
              writesDone = true;
            }
            return res;
          };
        } else if (typeof target === 'string' && target.endsWith('0.old')) {
          const realRead = handle.read.bind(handle);
          handle.read = async (buffer, offset, length, position) => {
            if (writesDone && !edited && (mode === 'during-scan' || mode === 'during-scan-same-mtime') && position >= len + 1024 * 1024) {
              edited = true;
              await flipTailByte(mode === 'during-scan-same-mtime');
            }
            const res = await realRead(buffer, offset, length, position);
            if (writesDone && !edited && mode === 'before-truncate' && position >= len + 2 * 1024 * 1024) {
              armedBeforeTruncate = true;
            }
            return res;
          };
        }
      },
    });

    const writer = new LibraryWriter(location, undefined, {
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    });

    // 1. Clean shorter save succeeds and truncates to len.
    await writeFile(first, original1);
    await writeFile(second, original2);
    mode = 'none';
    writesDone = false;
    edited = false;
    await writer.run(async () => {
      fd.setTrack(true);
      try {
        await saveLocalMedia({
          model: 'mock',
          outputs: [
            { mimeType: 'image/png', buffer: replacement1 },
            { mimeType: 'image/png', buffer: replacement2 },
          ],
        }, first);
      } finally {
        fd.setTrack(false);
      }
    });
    assert.equal(fd.openFds, 0);
    assert.deepEqual(await readFile(first), replacement1);
    assert.deepEqual(await readFile(second), replacement2);
    assert.deepEqual((await readdir(libraryDir)).filter(n => n.startsWith('.opentv-media-')), []);

    // 2-4. Same-size edits to already-scanned chunks (normal, mtime-preserved, and pre-truncate)
    // must abort before truncation, roll back [0, len), keep the tail edit, and clean backups.
    const expectedTailEdit = Buffer.from(original1);
    expectedTailEdit[editOffset] ^= 0xff;
    for (const [name, pattern] of [
      ['during-scan', /edited during the save/i],
      ['during-scan-same-mtime', /edited during the save/i],
      ['before-truncate', /destination changed/i],
    ]) {
      await writeFile(first, original1);
      await writeFile(second, original2);
      mode = name;
      writesDone = false;
      edited = false;
      armedBeforeTruncate = false;
      await writer.run(async () => {
        fd.setTrack(true);
        try {
          await assert.rejects(
            saveLocalMedia({
              model: 'mock',
              outputs: [
                { mimeType: 'image/png', buffer: replacement1 },
                { mimeType: 'image/png', buffer: replacement2 },
              ],
            }, first),
            error => {
              assert.match(error?.cause?.message ?? error?.message ?? '', pattern, name);
              assert.doesNotMatch(error?.message ?? '', /rollback failed/i, name);
              return true;
            },
          );
        } finally {
          fd.setTrack(false);
        }
      });
      assert.equal(writesDone, true, name);
      assert.equal(edited, true, name);
      assert.equal(fd.openFds, 0, name);
      assert.deepEqual(await readFile(first), expectedTailEdit, name);
      assert.deepEqual(await readFile(second), original2, name);
      assert.deepEqual((await readdir(libraryDir)).filter(n => n.startsWith('.opentv-media-')), [], name);
    }
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 20_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});

test('saveLocalMedia preserves already-dirty MAP_SHARED tail edits on disk-backed storage and tmpfs', {
  skip: process.platform !== 'linux',
}, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media mmap-tail-dirty-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolatedHome = join(dir, 'home');
  const locksDir = join(dir, 'locks');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  const childScript = `
    import assert from 'node:assert/strict';
    import { spawn, spawnSync } from 'node:child_process';
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import { access, constants, mkdir, mkdtemp, readdir, readFile, realpath, rm, statfs, writeFile } from 'node:fs/promises';
    import { homedir, tmpdir } from 'node:os';
    import { syncBuiltinESMExports } from 'node:module';
    import net from 'node:net';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { setTimeout as delay } from 'node:timers/promises';
    import { identifyLibrary, LibraryWriter } from './server/projects/library-lock.ts';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    if (spawnSync('python3', ['--version']).status !== 0) {
      process.exit(0);
    }

    const TMPFS_MAGIC = 0x01021994;
    const RAMFS_MAGIC = 0x858458f6;
    const size = 64 * 1024 * 1024;
    const len = 128 * 1024;
    const editOffset = len + 17;
    const minFree = 256 * 1024 * 1024;

    const findFsDir = async (candidates, wantTmpfs) => {
      for (const candidate of candidates) {
        try {
          await access(candidate, constants.W_OK | constants.X_OK);
          const info = await statfs(candidate);
          const isMem = info.type === TMPFS_MAGIC || info.type === RAMFS_MAGIC;
          if (wantTmpfs ? info.type === TMPFS_MAGIC : !isMem) {
            if (info.bavail * info.bsize >= minFree) {
              return await realpath(await mkdtemp(join(candidate, wantTmpfs ? 'opentv-mmap-tmpfs-' : 'opentv-mmap-disk-')));
            }
          }
        } catch {}
      }
      return null;
    };

    const baseRoot = process.argv[1];
    const locksDir = join(baseRoot, 'locks');
    const configPath = join(baseRoot, 'projects-location.json');
    const original1 = Buffer.alloc(size, 0x41);
    const original2 = Buffer.alloc(16, 0x42);
    const replacement1 = Buffer.alloc(len, 0x51);
    const replacement2 = Buffer.alloc(16, 0x52);

    const diskRoot = await findFsDir([tmpdir(), process.cwd(), homedir()], false);
    const tmpfsRoot = await findFsDir([tmpdir(), '/dev/shm'], true);
    assert.ok(diskRoot || tmpfsRoot, 'expected at least one writable disk-backed or tmpfs directory');

    ${FD_BUDGET_HELPERS}
    let mode = 'clean';
    let writesDone = false;
    let edited = false;
    let activeFirst = '';
    let triggerEdit = null;

    const fd = installFdBudget(5, configPath, {
      async beforeOpen(target) {
        if (mode === 'tmpfs' && !edited && target === activeFirst) {
          edited = true;
          await triggerEdit();
        }
      },
      afterOpen(target, handle) {
        if (target === activeFirst) {
          const realWrite = handle.write.bind(handle);
          handle.write = async (buffer, offset, length, position) => {
            const res = await realWrite(buffer, offset, length, position);
            if (position + res.bytesWritten === len && Buffer.isBuffer(buffer) && buffer.buffer === replacement1.buffer) {
              writesDone = true;
            }
            return res;
          };
        } else if (typeof target === 'string' && target.endsWith('0.old')) {
          const realRead = handle.read.bind(handle);
          handle.read = async (buffer, offset, length, position) => {
            if (mode === 'disk-edit' && writesDone && !edited && position >= len + 1024 * 1024) {
              edited = true;
              // Wait past coarse filesystem timestamp ticks on Linux < 6.13.
              await delay(20);
              await triggerEdit();
            }
            return realRead(buffer, offset, length, position);
          };
        }
      },
    });

    const makeWriter = async (libraryDir) => {
      await mkdir(libraryDir, { recursive: true });
      const identity = identifyLibrary(libraryDir);
      await writeFile(configPath, JSON.stringify({
        schemaVersion: 1,
        revision: 1,
        active: { path: libraryDir, id: identity.id, volumeId: identity.volumeId },
        knownRoots: [],
      }));
      return new LibraryWriter({
        ok: true,
        dir: libraryDir,
        source: 'config',
        configPath,
        revision: 1,
        activeId: identity.id,
        volumeId: identity.volumeId,
        knownRoots: [],
        overriddenByEnv: false,
      }, undefined, {
        OPENTV_TEST_MODE: '1',
        OPENTV_LIBRARY_LOCKS_DIR: locksDir,
      });
    };

    const runMappedEdit = async (libraryDir, caseMode, errPattern) => {
      const writer = await makeWriter(libraryDir);
      const first = join(libraryDir, caseMode + '.bin');
      const second = join(libraryDir, caseMode + '-2.bin');
      await writeFile(first, original1);
      await writeFile(second, original2);
      const py = spawn('python3', ['-u', '-c', [
        'import mmap, os, sys',
        'fd = os.open(sys.argv[1], os.O_RDWR)',
        'buf = mmap.mmap(fd, int(sys.argv[2]), mmap.MAP_SHARED)',
        'off = int(sys.argv[3])',
        'buf[off] = 0x7a',
        'print("ready", flush=True)',
        'sys.stdin.readline()',
        'buf[off] = 0xfe',
        'print("edited", flush=True)',
        'buf.close()',
        'os.close(fd)',
      ].join('; '), first, String(size), String(editOffset)], { stdio: ['pipe', 'pipe', 'inherit'] });
      const waitLine = (expected) => new Promise((resolve, reject) => {
        let text = '';
        const onData = (chunk) => {
          text += chunk.toString('utf8');
          if (text.includes(expected)) {
            py.stdout.off('data', onData);
            resolve();
          }
        };
        py.stdout.on('data', onData);
        py.once('exit', code => reject(new Error('python3 exited early: ' + code)));
      });
      try {
        await waitLine('ready');
        await delay(50);
        mode = caseMode;
        writesDone = false;
        edited = false;
        activeFirst = first;
        triggerEdit = async () => {
          py.stdin.write('go\\n');
          await waitLine('edited');
        };
        await writer.run(async () => {
          fd.setTrack(true);
          try {
            await assert.rejects(
              saveLocalMedia({
                model: 'mock',
                outputs: [
                  { mimeType: 'image/png', buffer: replacement1 },
                  { mimeType: 'image/png', buffer: replacement2 },
                ],
              }, first),
              error => {
                assert.match(error?.cause?.message ?? error?.message ?? '', errPattern, caseMode);
                assert.doesNotMatch(error?.message ?? '', /rollback failed/i, caseMode);
                return true;
              },
            );
          } finally {
            fd.setTrack(false);
          }
        });
        assert.equal(edited, true, caseMode);
        if (caseMode === 'disk-edit') assert.equal(writesDone, true, caseMode);
        assert.equal(fd.openFds, 0, caseMode);
        const expected1 = Buffer.from(original1);
        expected1[editOffset] = 0xfe;
        const actual1 = await readFile(first);
        assert.equal(actual1.length, size, caseMode);
        assert.equal(actual1[editOffset], 0xfe, caseMode);
        assert.ok(actual1.equals(expected1), caseMode + ' destination did not match original plus MAP_SHARED tail edit');
        assert.deepEqual(await readFile(second), original2, caseMode);
        assert.deepEqual((await readdir(libraryDir)).filter(n => n.startsWith('.opentv-media-')), [], caseMode);
      } finally {
        py.kill();
      }
    };

    try {
      if (diskRoot) {
        const diskLib = join(diskRoot, 'projects');
        const first = join(diskLib, 'clean.bin');
        const second = join(diskLib, 'clean-2.bin');
        const writer = await makeWriter(diskLib);
        await writeFile(first, original1);
        await writeFile(second, original2);
        mode = 'clean';
        writesDone = false;
        edited = false;
        activeFirst = first;
        triggerEdit = null;
        await writer.run(async () => {
          fd.setTrack(true);
          try {
            await saveLocalMedia({
              model: 'mock',
              outputs: [
                { mimeType: 'image/png', buffer: replacement1 },
                { mimeType: 'image/png', buffer: replacement2 },
              ],
            }, first);
          } finally {
            fd.setTrack(false);
          }
        });
        assert.equal(fd.openFds, 0);
        assert.ok((await readFile(first)).equals(replacement1));
        assert.deepEqual(await readFile(second), replacement2);
        assert.deepEqual((await readdir(diskLib)).filter(n => n.startsWith('.opentv-media-')), []);

        await runMappedEdit(diskLib, 'disk-edit', /edited during the save|destination changed/i);
      }
      if (tmpfsRoot) {
        await runMappedEdit(join(tmpfsRoot, 'projects'), 'tmpfs', /cannot safely shorten/i);
      }
      assert.ok((await readdir(locksDir)).length > 0);
    } finally {
      if (diskRoot) await rm(diskRoot, { recursive: true, force: true });
      if (tmpfsRoot) await rm(tmpfsRoot, { recursive: true, force: true });
    }
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], {
    timeout: 60_000,
    env: {
      ...rawProcessEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      OPENTV_TEST_MODE: '1',
      OPENTV_LIBRARY_LOCKS_DIR: locksDir,
    },
  });
  const homeEntries = await readdir(isolatedHome);
  if (homeEntries.length !== 0) {
    throw new Error(`Expected isolated home to stay empty, found: ${homeEntries.join(', ')}`);
  }
});

test('saveLocalMedia refuses shorter in-place saves on Linux tmpfs and ramfs without writing', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media statfs-guard-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childScript = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import { readdir, readFile, writeFile } from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { saveLocalMedia } from './server/providers/local-media-save.ts';

    const root = process.argv[1];
    const first = join(root, 'clip.bin');
    const second = join(root, 'clip-2.bin');
    const original1 = Buffer.alloc(192 * 1024, 0x41);
    const original2 = Buffer.alloc(16, 0x42);
    const shorter1 = Buffer.alloc(64 * 1024, 0x51);
    const replacement2 = Buffer.alloc(16, 0x52);
    const realPlatform = process.platform;
    let fakeType = 0x01021994;
    let statfsCalls = 0;

    const realOpen = fs.open;
    mock.method(fs, 'open', async function(target, flags, ...rest) {
      if (target === first && flags === 'r+') {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      }
      return realOpen.call(this, target, flags, ...rest);
    });
    mock.method(fs, 'statfs', async () => {
      statfsCalls += 1;
      return { type: fakeType, bsize: 4096, blocks: 1000, bfree: 1000, bavail: 1000, files: 0, ffree: 0 };
    });
    syncBuiltinESMExports();

    for (const [label, fsType, shouldReject] of [
      ['tmpfs', 0x01021994, true],
      ['ramfs', 0x858458f6, true],
      ['ext4', 0xef53, false],
    ]) {
      fakeType = fsType;
      statfsCalls = 0;
      await writeFile(first, original1);
      await writeFile(second, original2);
      try {
        const op = saveLocalMedia({
          model: 'mock',
          outputs: [
            { mimeType: 'image/png', buffer: shorter1 },
            { mimeType: 'image/png', buffer: replacement2 },
          ],
        }, first);
        if (shouldReject) {
          await assert.rejects(op, error => {
            assert.match(error?.cause?.message ?? error?.message ?? '', /cannot safely shorten/i, label);
            assert.doesNotMatch(error?.message ?? '', /rollback failed/i, label);
            return true;
          });
          assert.ok((await readFile(first)).equals(original1), label);
          assert.deepEqual(await readFile(second), original2, label);
        } else {
          await op;
          assert.ok((await readFile(first)).equals(shorter1), label);
          assert.deepEqual(await readFile(second), replacement2, label);
        }
        assert.equal(statfsCalls, 1, label);
        assert.deepEqual((await readdir(root)).filter(n => n.startsWith('.opentv-media-')), [], label);
      } finally {
        Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
      }
    }
  `;
  await run(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    childScript,
    dir,
  ], { timeout: 15_000 });
});
