import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { assertActiveLibrary } from '../projects/library-scope.ts';

export const MEDIA_LOCK_TIMEOUT_MS = 15_000;
const POLL_MS = 25;
const MAX_SLOTS = 16;
const RWX = constants.R_OK | constants.W_OK | constants.X_OK;
const REL_WARN = 'Could not release a local media save lock.';

// Capture host platform once so tests that mock process.platform (e.g. win32
// on POSIX) still use the real host OS's kernel lock primitive.
const HP = process.platform;
const HS = path.sep;
const IS_WIN = HP === 'win32' && HS === '\\';

type Release = () => Promise<void>;
export type CrossProcessLockOptions = { backend?: 'ipc' | 'sqlite'; lockDir?: string };

let sqlMod: Promise<typeof import('node:sqlite')> | undefined;
let active = 0;
let rollbacks = 0;
let heldLocks = 0;
const batchQ: Array<() => void> = [];
const relQ: Array<() => void> = [];

const eCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? '';
const isFdErr = (e: unknown) => eCode(e) === 'EMFILE' || eCode(e) === 'ENFILE';
const errWith = (msg: string, code: string) => Object.assign(new Error(msg), { code });
const canEnter = () => active < 2 && rollbacks === 0;
const busyErr = () => errWith('Another process is currently saving to this destination.', 'EBUSY');
const hashKey = (k: string) => createHash('sha256').update(k).digest('hex').slice(0, 40);
const wakeBatch = () => { while (canEnter() && batchQ.length) { active += 1; batchQ.shift()!(); } };
const wakeRel = () => { for (const w of relQ.splice(0)) w(); };

async function waitRel(dl: number) {
  const rem = dl - performance.now();
  if (!heldLocks || rem <= 0) return;
  await new Promise<void>(r => {
    const w = () => { clearTimeout(t); r(); };
    const t = setTimeout(() => { const i = relQ.indexOf(w); if (i !== -1) relQ.splice(i, 1); r(); }, rem);
    t.unref?.();
    relQ.push(w);
  });
}

// Pause admitting new in-process lock batches while an active batch is rolling back
// so queued saves do not take descriptors released for rollback.
export async function withMediaRollbackPriority<T>(work: () => Promise<T>): Promise<T> {
  rollbacks += 1;
  try { return await work(); } finally { rollbacks -= 1; wakeBatch(); }
}

async function withSlot<T>(dl: number, fn: (edl: number) => Promise<T>): Promise<T> {
  const t0 = performance.now();
  if (canEnter()) active += 1;
  else await new Promise<void>(r => { batchQ.push(r); });
  try { return await fn(dl + (performance.now() - t0)); } finally { active -= 1; wakeBatch(); }
}

function ipcAddr(k: string) {
  const h = hashKey(k);
  if (HP === 'linux' && HS === '/') return `\0opentv-media-v2-${h}`;
  if (IS_WIN) return `\\\\.\\pipe\\opentv-media-v2-${h}`;
}

async function acqIpc(addr: string, dl: number): Promise<Release | undefined> {
  for (;;) {
    assertActiveLibrary();
    const srv = createServer(s => s.destroy());
    try {
      await new Promise<void>((res, rej) => {
        srv.once('error', rej);
        const ok = () => { srv.off('error', rej); res(); };
        if (IS_WIN) srv.listen({ path: addr, exclusive: true }, ok);
        else srv.listen(addr, ok);
      });
      return () => new Promise<void>(r => { srv.close(e => { if (e) console.warn(REL_WARN); r(); }); });
    } catch (e) {
      srv.close(() => {});
      const c = eCode(e);
      if (c === 'EADDRINUSE') { if (performance.now() >= dl) throw busyErr(); await delay(POLL_MS); continue; }
      if (['EACCES', 'EPERM', 'EAFNOSUPPORT', 'ENOSYS', 'EINVAL'].includes(c)) return undefined;
      throw e;
    }
  }
}

async function ensureDir(base: string, pfx: string) {
  const uid = process.getuid?.();
  for (let i = 0; i < MAX_SLOTS; i++) {
    const dir = path.join(base, i ? `${pfx}-${i}` : pfx);
    try { await mkdir(dir, { mode: 0o700 }); } catch (e) { if (eCode(e) !== 'EEXIST') return undefined; }
    try {
      const s = await lstat(dir);
      if (!s.isDirectory() || (uid !== undefined && s.uid !== uid)) continue;
      if (HP !== 'win32' && (s.mode & 0o077)) await chmod(dir, 0o700);
      await access(dir, RWX);
      return dir;
    } catch { continue; }
  }
}

// Prefer the system-wide /tmp on POSIX so writers with different TMPDIR settings
// contend on the exact same OS-locked SQLite files when IPC locks are unavailable.
async function lockDirOf(override?: string) {
  if (override) { const d = await realpath(override); await access(d, RWX); return d; }
  const uid = process.getuid?.();
  const pfx = uid !== undefined ? `.opentv-media-locks-${uid}` : '.opentv-media-locks';
  for (const c of HP !== 'win32' ? ['/tmp', tmpdir()] : [tmpdir()]) {
    try {
      const base = await realpath(c);
      await access(base, RWX);
      const d = await ensureDir(base, pfx);
      if (d) return d;
    } catch (e) {
      if (!['ENOENT', 'EACCES', 'EPERM', 'EROFS'].includes(eCode(e))) throw e;
    }
  }
  throw errWith('Could not prepare a directory for local media save locks.', 'EACCES');
}

async function lockFileOf(dir: string, h: string) {
  for (let i = 0; i < MAX_SLOTS; i++) {
    const f = path.join(dir, i ? `${h}-${i}.lock` : `${h}.lock`);
    try { const s = await lstat(f); if (s.isFile() && s.nlink === 1) return f; } catch (e) {
      if (eCode(e) === 'ENOENT') return f;
      throw e;
    }
  }
  throw errWith('Could not allocate a local media save lock file.', 'EEXIST');
}

function isSqlBusy(e: unknown) {
  const c = (e as { errcode?: unknown })?.errcode;
  return typeof c === 'number' && ((c & 0xff) === 5 || (c & 0xff) === 6);
}

// SQLite BEGIN EXCLUSIVE acquires an OS-level lock that the kernel reclaims
// immediately if the writer crashes or is killed. Never unlink these files.
async function acqSql(k: string, dir: string, dl: number): Promise<Release> {
  const { DatabaseSync: Db } = await (sqlMod ??= import('node:sqlite'));
  const file = await lockFileOf(dir, hashKey(k));
  for (;;) {
    assertActiveLibrary();
    let db: DatabaseSync | undefined;
    try {
      db = new Db(file);
      db.exec('PRAGMA journal_mode = OFF');
      db.exec('BEGIN EXCLUSIVE');
      const held = db;
      return async () => { try { held.close(); } catch { console.warn(REL_WARN); } };
    } catch (e) {
      // fail-open: close cleanup after failed lock acquisition must not mask the acquisition error.
      try { db?.close(); } catch {}
      if (isSqlBusy(e)) { if (performance.now() >= dl) throw busyErr(); await delay(POLL_MS); continue; }
      throw e;
    }
  }
}

export function extractCrossProcessLockKeys(keys: ReadonlySet<string>): string[] {
  return [...keys].filter(k => /^(dir|dir-path|inode|file-path):/.test(k)).sort();
}

// Acquire kernel-reclaimed cross-process locks in strict sorted order so
// overlapping saves across processes and distinct TMPDIRs serialize without
// deadlocks and recover immediately after an abrupt process crash.
export async function withCrossProcessMediaLocks<T>(
  keys: readonly string[],
  deadline: number,
  work: () => Promise<T>,
  options?: CrossProcessLockOptions,
): Promise<T> {
  const sorted = [...new Set(keys)].sort();
  if (!sorted.length) return work();
  return withSlot(deadline, async edl => {
    const held: Release[] = [];
    let sqlDir: string | undefined;
    const useIpc = options?.backend !== 'sqlite';
    const useSql = options?.backend !== 'ipc';
    const relAll = async () => {
      if (!held.length) return;
      try {
        for (const r of held.splice(0).reverse()) {
          try { await r(); } finally { heldLocks -= 1; }
        }
      } finally {
        wakeRel();
      }
    };
    try {
      for (;;) {
        assertActiveLibrary();
        try {
          for (const k of sorted) {
            let r: Release | undefined;
            if (useIpc) { const a = ipcAddr(k); if (a) r = await acqIpc(a, edl); }
            if (!r && useSql) { sqlDir ??= await lockDirOf(options?.lockDir); r = await acqSql(k, sqlDir, edl); }
            if (!r) throw errWith('No cross-process media lock backend is available.', 'ENOSYS');
            held.push(r);
            heldLocks += 1;
          }
          break;
        } catch (e) {
          const others = heldLocks > held.length;
          await relAll();
          if (!isFdErr(e) || (!others && !heldLocks) || performance.now() >= edl) throw e;
          if (heldLocks > 0) await waitRel(edl);
        }
      }
      return await work();
    } finally {
      await relAll();
    }
  });
}
