import { constants, type Stats } from 'node:fs';
import { access, chmod, readlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rm, stat as statDirectory, writeFile } from '../projects/project-files.ts';
import { assertActiveLibrary } from '../projects/library-scope.ts';
import { renameWithRetry } from '../rename-with-retry.ts';
import { extractCrossProcessLockKeys, MEDIA_LOCK_TIMEOUT_MS, withCrossProcessMediaLocks } from './local-media-locks.ts';
import type { MediaGenerationResult } from './store.ts';

type Save = () => Promise<MediaGenerationResult>;
class RollbackError extends Error {}

// The caller holding the error can retry the same save. Do not put media or
// the cleanup callback on a serializable error or keep a global cache of outputs.
export class LocalMediaSaveError extends Error {
  readonly code?: string;
  readonly #save: Save;

  constructor(cause: unknown, save: Save) {
    super(cause instanceof RollbackError ? cause.message :
      'Could not save local media. Check the destination and retry saving.', { cause });
    this.code = ((cause instanceof RollbackError ? cause.cause : cause) as NodeJS.ErrnoException)?.code;
    this.#save = save;
  }

  retrySave() { return this.#save(); }
}

const writes = new Map<string, Promise<void>>();
async function existing(file: string) {
  return lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

// A different writer may have replaced the target while we staged the batch.
function guards(file: string, expected?: Stats) {
  return { assertLocked: assertActiveLibrary, beforeRename: async () => {
    const current = await existing(file);
    if (current?.dev !== expected?.dev || current?.ino !== expected?.ino ||
        current?.uid !== expected?.uid || current?.gid !== expected?.gid || current?.mode !== expected?.mode ||
        current?.size !== expected?.size || current?.mtimeMs !== expected?.mtimeMs) {
      throw new Error('The file destination changed during the save.');
    }
  } };
}

type Destination = { savedPath: string; buffer: Buffer; target: string };

function filename(file: string) {
  const name = path.basename(file);
  if (!name || name === '.' || name === '..' || file.endsWith('/') || file.endsWith(path.sep)) {
    throw Object.assign(new Error('Expected a filename.'), { code: 'EINVAL' });
  }
  return name;
}

function dirKey(dir: string, info: Stats) {
  return info.dev || info.ino ? `dir:${info.dev}:${info.ino}` : `dir-path:${dir}`;
}

function inodeKey(target: string, file: Stats) {
  return file.dev || file.ino ? `inode:${file.dev}:${file.ino}` : `file-path:${target}`;
}

async function resolveTarget(savedPath: string, keys?: Set<string>) {
  // Let the filesystem traverse links before '..'. Normalizing first can select
  // an entirely different directory or silently drop a trailing separator.
  const links = new Set<string>();
  let current = savedPath;
  for (;;) {
    const dir = await realpath(path.dirname(current));
    const file = path.join(dir, filename(current));
    const stat = await existing(file);
    if (!stat?.isSymbolicLink()) {
      if (keys) {
        // Bind mounts can give one directory several distinct real paths.
        const directory = await statDirectory(dir);
        keys.add(dir);
        keys.add(dirKey(dir, directory));
        // Mounting a file directly also aliases it, even with a single link.
        if (stat?.isFile()) keys.add(inodeKey(file, stat));
      }
      return file;
    }
    if (links.has(file) || links.size >= 40) {
      throw Object.assign(new Error('Too many symbolic links in the destination.'), { code: 'ELOOP' });
    }
    links.add(file);
    // The link may be prepared before its target file exists.
    const link = await readlink(file);
    current = path.isAbsolute(link) ? link : dir + path.sep + link;
  }
}

type Undo = () => Promise<void>;

async function writeBytes(handle: FileHandle, data: Buffer, position: number, progress?: (written: number) => void) {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset, position + offset);
    if (!bytesWritten) throw new Error('The file write made no progress.');
    offset += bytesWritten;
    progress?.(offset);
  }
}

async function checkBytes(handle: FileHandle, data: Buffer, position = 0) {
  const chunk = Buffer.allocUnsafe(Math.min(data.length, 64 * 1024));
  for (let offset = 0; offset < data.length;) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, data.length - offset), position + offset);
    if (!bytesRead || !chunk.subarray(0, bytesRead).equals(data.subarray(offset, offset + bytesRead))) {
      throw new Error('The file was edited during the save.');
    }
    offset += bytesRead;
  }
}

// A backup can exceed the whole-file read limit. Reuse one buffer and keep
// offsets relative to the original file, including after short reads.
async function readBackup(source: FileHandle, start: number, end: number, visit: (bytes: Buffer, position: number) => Promise<void>) {
  if (start >= end) return;
  const chunk = Buffer.allocUnsafe(Math.min(end - start, 1024 * 1024));
  for (let position = start; position < end;) {
    const { bytesRead } = await source.read(chunk, 0, Math.min(chunk.length, end - position), position);
    if (!bytesRead) throw new Error('The file backup ended early.');
    await visit(chunk.subarray(0, bytesRead), position);
    position += bytesRead;
  }
}

// Keep the original inode and ACL. A delayed write error can first surface
// on close, so both publication and rollback must await it before succeeding.
async function withExisting(target: string, expected: Stats, write: (handle: FileHandle) => Promise<void>) {
  const handle = await open(target, 'r+');
  try {
    const opened = await handle.stat();
    if (opened.dev !== expected.dev || opened.ino !== expected.ino) throw new Error('The file destination changed.');
    await guards(target, expected).beforeRename();
    assertActiveLibrary();
    await write(handle);
  } finally {
    await handle.close();
  }
}

async function updateExisting(file: Destination, previous: Stats, backup: string, undo: Undo[]) {
  let written = 0;
  let truncated = false;
  let after: Stats | undefined;
  undo.push(async () => {
    if (!written && file.buffer.length) return;
    if (!after) throw new Error('Cannot verify the partially written file.');
    // The post-write stat can already include another writer's append.
    const size = truncated ? written : Math.max(previous.size, written);
    if (after.size !== size) throw new Error('The file was edited during the save.');
    const expected = after;
    const source = await open(backup, 'r');
    try {
      if ((await source.stat()).size !== previous.size) throw new Error('The file backup changed size.');
      await withExisting(file.target, expected, async handle => {
        await checkBytes(handle, file.buffer.subarray(0, written));
        if (!truncated) {
          await readBackup(source, written, previous.size, (bytes, position) => checkBytes(handle, bytes, position));
        }
        // Before truncation, the verified tail is already in place.
        const restore = truncated ? previous.size : Math.min(previous.size, written);
        let current = expected;
        await readBackup(source, 0, restore, async (bytes, position) => {
          // A slow backup read gives other writers time to edit the next range,
          // even without changing size or mtime. Only overwrite our own bytes.
          const end = Math.min(position + bytes.length, written);
          if (position < end) await checkBytes(handle, file.buffer.subarray(position, end), position);
          await guards(file.target, current).beforeRename();
          assertActiveLibrary();
          await writeBytes(handle, bytes, position);
          current = await handle.stat();
          if (current.size !== Math.max(size, position + bytes.length)) throw new Error('The file changed during rollback.');
        });
        if (previous.size < written) {
          await checkBytes(handle, file.buffer.subarray(previous.size, written), previous.size);
        }
        await guards(file.target, current).beforeRename();
        assertActiveLibrary();
        await handle.truncate(previous.size);
        // An earlier chunk may have changed while a later one was being restored.
        // Keep the backup unless the complete destination still matches it.
        const restored = await handle.stat();
        if (restored.size !== previous.size) throw new Error('The restored file changed size.');
        await readBackup(source, 0, previous.size, (bytes, position) => checkBytes(handle, bytes, position));
        await guards(file.target, restored).beforeRename();
      });
    } finally {
      await source.close();
    }
  });
  await withExisting(file.target, previous, async handle => {
    try {
      await writeBytes(handle, file.buffer, 0, count => { written = count; });
      // Leave the old tail in place until every new byte has been written.
      await handle.truncate(file.buffer.length);
      truncated = true;
    } finally {
      after = await handle.stat();
    }
    await guards(file.target, after).beforeRename();
  });
}

function undoNewFile(file: Destination, next: string, staged: Stats) {
  const check = guards(file.target, staged);
  return renameWithRetry(file.target, next, {
    ...check,
    // Recheck the bytes on every retry. An editor can preserve size and mtime.
    async verifySource() {
      await check.beforeRename();
      const handle = await open(file.target, 'r');
      try {
        await checkBytes(handle, file.buffer);
      } finally {
        await handle.close();
      }
    },
  });
}

async function publish(outputs: Destination[], reserved: ReadonlySet<string>) {
  const stages = new Map<string, string>();
  const identities = new Set<string>();
  const files = [];
  let keepBackups = false;
  try {
    for (const [i, output] of outputs.entries()) {
      const { target } = output;
      const dir = path.dirname(target);
      const previous = await existing(target);
      let stage = stages.get(dir);
      if (!stage) {
        try {
          stage = await mkdtemp(path.join(dir, '.opentv-media-'));
          stages.set(dir, stage);
        } catch (error) {
          // A collaborator may write an existing file but not add siblings.
          // Only backups may cross volumes. New files still need a local rename.
          if (!previous?.isFile() || !['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          stage = stages.get('') ?? await mkdtemp(path.join(tmpdir(), '.opentv-media-'));
          stages.set('', stage);
        }
      }
      if (previous) {
        if (!previous.isFile()) {
          throw Object.assign(new Error('Expected a file destination.'), { code: previous.isDirectory() ? 'EISDIR' : 'EINVAL' });
        }
        const identity = inodeKey(target, previous);
        if (!reserved.has(identity)) throw new Error('The file destination changed during the save.');
        if (identities.has(identity)) throw new Error('Multiple outputs resolve to the same file.');
        identities.add(identity);
        await access(target, constants.R_OK | constants.W_OK);
        const backup = path.join(stage, i + '.old');
        await copyFile(target, backup, constants.COPYFILE_FICLONE);
        // The copy belongs to the writer, who may only have group access to the source.
        if (process.platform !== 'win32') {
          assertActiveLibrary();
          await chmod(backup, 0o600);
        }
        await access(backup, constants.R_OK);
        files.push({ ...output, previous, backup });
      } else {
        const next = path.join(stage, String(i));
        await writeFile(next, output.buffer, { flag: 'wx' });
        files.push({ ...output, previous, next, staged: await lstat(next) });
      }
    }

    const undo: Undo[] = [];
    try {
      for (const file of files) {
        const check = guards(file.target, file.previous);
        const beforeRename = async () => {
          if (await resolveTarget(file.savedPath) !== file.target) throw new Error('The file destination changed.');
          await check.beforeRename();
        };
        if (file.previous) {
          await beforeRename();
          await updateExisting(file, file.previous, file.backup, undo);
        } else {
          await renameWithRetry(file.next, file.target, { ...check, beforeRename });
          undo.push(() => undoNewFile(file, file.next, file.staged));
        }
      }
    } catch (error) {
      for (const restore of undo.reverse()) {
        try {
          await restore();
        } catch {
          // Never delete the remaining originals when a restore itself fails.
          keepBackups = true;
        }
      }
      if (keepBackups) throw new RollbackError('Media rollback failed. The destination may be incomplete. Check .opentv-media- folders in the output or system temporary directory for backups.', { cause: error });
      throw error;
    }
  } finally {
    if (!keepBackups) {
      for (const stage of stages.values()) {
        await rm(stage, { recursive: true, force: true }).catch(() => {
          console.warn('Could not remove the temporary media save directory.');
        });
      }
    }
  }
}

export async function saveLocalMedia(result: MediaGenerationResult, target?: string, cleanup?: () => Promise<void>) {
  if (!target || !result.outputs.length) return result;
  if (result.leftOutMovie) {
    // The movie may stand for a failed picture. The numbered files would then shift over saved ones.
    throw Object.assign(new Error('Local generation completed without usable output'), { code: 'LOCAL_OUTPUT_INVALID' });
  }
  const ext = path.extname(target);
  const stem = ext ? target.slice(0, -ext.length) : target;
  const outputs = result.outputs.map((output, i) => ({
    ...output, savedPath: i === 0 ? target : `${stem}-${i + 1}${ext}`,
  }));
  async function write() {
    const first = outputs[0].savedPath;
    filename(first);
    await mkdir(path.dirname(first), { recursive: true });
    async function resolveBatch() {
      const keys = new Set<string>();
      const destinations = await Promise.all(outputs.map(async ({ buffer, savedPath }) =>
        ({ buffer, savedPath, target: await resolveTarget(savedPath, keys) })));
      if (new Set(destinations.map(file => file.target)).size !== destinations.length) {
        throw new Error('Multiple outputs resolve to the same file.');
      }
      return { keys, destinations };
    }

    const initial = await resolveBatch();
    const deadline = performance.now() + MEDIA_LOCK_TIMEOUT_MS;
    let nextKeys = initial.keys;
    for (let attempt = 1; ; attempt++) {
      const keys = nextKeys;
      // Join every queue together. Never wait for a new key while holding
      // the old set: another batch may already be waiting for us.
      const previous = Array.from(keys, key => writes.get(key));
      const gate = Promise.withResolvers<void>();
      for (const key of keys) writes.set(key, gate.promise);
      try {
        await Promise.all(previous);
        const published = await withCrossProcessMediaLocks(extractCrossProcessLockKeys(keys), deadline, async () => {
          const refreshed = await resolveBatch();
          if (initial.destinations.some((file, i) => file.target !== refreshed.destinations[i].target)) {
            throw new Error('The file destination changed during the save.');
          }
          nextKeys = refreshed.keys;
          if (keys.size === nextKeys.size && [...keys].every(key => nextKeys.has(key))) {
            await publish(initial.destinations, keys);
            return true;
          }
          return false;
        });
        if (published) break;
        if (attempt >= 8) throw Object.assign(new Error('Media destinations kept changing.'), { code: 'EAGAIN' });
      } finally {
        gate.resolve();
        for (const key of keys) if (writes.get(key) === gate.promise) writes.delete(key);
      }
    }
    await cleanup?.();
    return { ...result, outputs };
  }

  let pending: Promise<MediaGenerationResult> | undefined;
  const save: Save = () => pending ??= write().catch(error => {
    pending = undefined;
    throw new LocalMediaSaveError(error, save);
  });
  return save();
}
