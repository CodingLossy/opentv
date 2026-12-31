import { constants, type BigIntStats, type Stats } from 'node:fs';
import { access, chmod, readlink, statfs, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rm, rmdir, stat as statDirectory, unlink, writeFile } from '../projects/project-files.ts';
import { assertActiveLibrary } from '../projects/library-scope.ts';
import { renameWithRetry } from '../rename-with-retry.ts';
import { extractCrossProcessLockKeys, MEDIA_LOCK_TIMEOUT_MS, withCrossProcessMediaLocks, withMediaRollbackPriority } from './local-media-locks.ts';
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

type FileStats = Stats | BigIntStats;
type Dest = { savedPath: string; buffer: Buffer; target: string };
type Undo = () => Promise<void>;
type OpenFn = (f: string, flags: string) => Promise<FileHandle>;
type ChkLib = () => Promise<boolean> | void;
type WithBak = (fn: (bak: FileHandle, reopened: boolean) => Promise<void>) => Promise<void>;
type OnFd = (s: FileStats, fn: (fd: FileHandle) => Promise<void>) => Promise<void>;
type ReadFn = (s: number, e: number, visit: (b: Buffer, p: number) => Promise<void>) => Promise<void>;

const EDITED = 'The file was edited during the save.';
const ROLLBACK_CHANGED = 'The file changed during rollback.';
const BACKUP_SIZE = 'The file backup changed size.';
const DEST_CHANGED = 'The file destination changed during the save.';
const DEST_MOVED = 'The file destination changed.';
const STAT_KEYS = ['dev', 'ino', 'uid', 'gid', 'mode', 'size'] as const;
const C0 = 64 * 1024;
const C1 = 1024 * 1024;
const writes = new Map<string, Promise<void>>();

const eCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code;
const isFdErr = (e: unknown) => eCode(e) === 'EMFILE' || eCode(e) === 'ENFILE';
const errWith = (msg: string, code: string) => Object.assign(new Error(msg), { code });
const statOf = (fd: FileHandle, big: boolean): Promise<FileStats> => big ? fd.stat({ bigint: true }) : fd.stat();
const isNs = (s: FileStats): s is BigIntStats => 'ctimeNs' in s && s.ctimeNs !== undefined && s.mtimeNs !== undefined;
const rmQuiet = (p: string, w: string) => unlink(p).catch(e => { if (eCode(e) !== 'ENOENT') console.warn(w); });
const closeQuiet = (fd: FileHandle, w: string) => fd.close().catch(() => { console.warn(w); });
const closeResQuiet = (fn: () => Promise<void>) => fn().catch(() => { console.warn('Could not close the temporary media reserve descriptor.'); });

async function existing(file: string): Promise<FileStats | undefined> {
  return lstat(file, { bigint: true }).catch(e => { if (e.code !== 'ENOENT') throw e; return undefined; });
}

function sameStat(a: FileStats | undefined, b: FileStats | undefined, ct = true): boolean {
  if (!a || !b) return a === b;
  for (const k of STAT_KEYS) if (BigInt(a[k]) !== BigInt(b[k])) return false;
  if (isNs(a) && isNs(b)) return a.mtimeNs === b.mtimeNs && (!ct || a.ctimeNs === b.ctimeNs);
  return Number(a.mtimeMs) === Number(b.mtimeMs) && (!ct || Number(a.ctimeMs) === Number(b.ctimeMs));
}

// A different writer may have replaced the target while we staged the batch.
function guards(file: string, exp?: FileStats, ct = true) {
  return { assertLocked: assertActiveLibrary, beforeRename: async () => {
    if (!sameStat(await existing(file), exp, ct)) throw new Error(DEST_CHANGED);
  } };
}

function keyOf(p: string, s: FileStats, k: string, fk: string) {
  return s.dev || s.ino ? `${k}:${s.dev}:${s.ino}` : `${fk}:${p}`;
}

function filename(file: string) {
  const name = path.basename(file);
  if (!name || name === '.' || name === '..' || file.endsWith('/') || file.endsWith(path.sep)) {
    throw errWith('Expected a filename.', 'EINVAL');
  }
  return name;
}

async function resolveTarget(savedPath: string, keys?: Set<string>) {
  // Let the filesystem traverse links before '..'. Normalizing first can select
  // an entirely different directory or silently drop a trailing separator.
  const links = new Set<string>();
  let cur = savedPath;
  for (;;) {
    const dir = await realpath(path.dirname(cur));
    const file = path.join(dir, filename(cur));
    const st = await existing(file);
    if (!st?.isSymbolicLink()) {
      if (keys) {
        // Bind mounts can give one directory several distinct real paths.
        keys.add(dir).add(keyOf(dir, await statDirectory(dir), 'dir', 'dir-path'));
        // Mounting a file directly also aliases it, even with a single link.
        if (st?.isFile()) keys.add(keyOf(file, st, 'inode', 'file-path'));
      }
      return file;
    }
    if (links.has(file) || links.size >= 40) throw errWith('Too many symbolic links in the destination.', 'ELOOP');
    links.add(file);
    // The link may be prepared before its target file exists.
    const lk = await readlink(file);
    cur = path.isAbsolute(lk) ? lk : dir + path.sep + lk;
  }
}

async function ckSz(fd: FileHandle, big: boolean, exp: number, msg = EDITED) {
  if (Number((await statOf(fd, big)).size) !== exp) throw new Error(msg);
}

async function wrBytes(fd: FileHandle, d: Buffer, pos: number, prog?: (n: number) => void, pre?: (o: number) => Promise<void>) {
  for (let o = 0; o < d.length;) {
    if (o > 0 && pre) await pre(o);
    const { bytesWritten: n } = await fd.write(d, o, d.length - o, pos + o);
    if (!n) throw new Error('The file write made no progress.');
    o += n;
    prog?.(o);
  }
}

async function ckBytes(fd: FileHandle, d: Buffer, pos = 0) {
  const c = Buffer.allocUnsafe(Math.min(d.length, C0));
  for (let o = 0; o < d.length;) {
    const { bytesRead: n } = await fd.read(c, 0, Math.min(c.length, d.length - o), pos + o);
    if (!n || !c.subarray(0, n).equals(d.subarray(o, o + n))) throw new Error(EDITED);
    o += n;
  }
}

// A backup can exceed the whole-file read limit. Reuse one buffer and keep
// offsets relative to the original file, including after short reads.
async function rdBak(src: FileHandle, st: number, en: number, visit: (b: Buffer, p: number) => Promise<void>) {
  if (st >= en) return;
  const c = Buffer.allocUnsafe(Math.min(en - st, C1));
  for (let p = st; p < en;) {
    const { bytesRead: n } = await src.read(c, 0, Math.min(c.length, en - p), p);
    if (!n) throw new Error('The file backup ended early.');
    await visit(c.subarray(0, n), p);
    p += n;
  }
}

async function eqSlice(fd: FileHandle, src: FileHandle, st: number, en: number, db: Buffer, bb: Buffer) {
  for (let p = st; p < en;) {
    const bn = (await src.read(bb, 0, Math.min(db.length, en - p), p)).bytesRead;
    if (!bn) throw new Error('The file backup ended early.');
    const dn = (await fd.read(db, 0, bn, p)).bytesRead;
    if (!dn || !db.subarray(0, dn).equals(bb.subarray(0, dn))) return false;
    p += dn;
  }
  return true;
}

async function openRetry(t: string, flags: string) {
  for (let i = 0; ; i++) {
    try { return await open(t, flags); } catch (e) { if (!isFdErr(e) || i >= 20) throw e; await delay(15); }
  }
}

async function rdSlice(bak: string, sz: number, st: number, en: number) {
  const src = await openRetry(bak, 'r');
  try {
    await ckSz(src, false, sz, BACKUP_SIZE);
    const b = Buffer.allocUnsafe(en - st);
    for (let o = 0; o < b.length;) {
      const { bytesRead: n } = await src.read(b, o, b.length - o, st + o);
      if (!n) throw new Error('The file backup ended early.');
      o += n;
    }
    return b;
  } finally {
    await src.close();
  }
}

// Keep the original inode and ACL. A delayed write error can first surface
// on close, so both publication and rollback must await it before succeeding.
async function withExisting(t: string, exp: FileStats, fn: (fd: FileHandle, bak?: FileHandle) => Promise<void>, ot: OpenFn = open, chkLib: ChkLib = assertActiveLibrary, sp?: string, wBak?: WithBak) {
  const big = 'ctimeNs' in exp && exp.ctimeNs !== undefined;
  const fd = await ot(t, 'r+');
  const vDst = async () => {
    if (!sameStat(await statOf(fd, big), exp) || (sp && await resolveTarget(sp) !== t)) throw new Error(DEST_MOVED);
    await guards(t, exp).beforeRename();
  };
  try {
    await vDst();
    const ok = chkLib();
    if (ok && await ok) {
      await vDst();
      if (wBak) await wBak(async (b, reopened) => { if (reopened) await vDst(); await fn(fd, b); });
      else await fn(fd);
      return;
    }
    await fn(fd);
  } finally {
    await fd.close();
  }
}

async function runRb(f: Dest, ps: number, big: boolean, w: number, tr: boolean, exp: FileStats, sz: number, mis: boolean, app: boolean, rd: ReadFn, onFd: OnFd) {
  const buf = f.buffer;
  const restore = mis ? w : (tr ? ps : Math.min(ps, w));
  const doTr = !mis && !app && (tr || w > ps);
  const g = (s: FileStats) => guards(f.target, s).beforeRename();
  await onFd(exp, fd => ckBytes(fd, buf.subarray(0, w)));
  if (!tr && !mis) await rd(w, ps, (b, p) => onFd(exp, fd => ckBytes(fd, b, p)));
  let cur = exp;
  await rd(0, restore, (b, p) => onFd(cur, async fd => {
    const en = Math.min(p + b.length, w);
    if (p < en) await ckBytes(fd, buf.subarray(p, en), p);
    await g(cur);
    assertActiveLibrary();
    await wrBytes(fd, b, p, undefined, o => ckSz(fd, big, Math.max(sz, p + o), ROLLBACK_CHANGED));
    cur = await statOf(fd, big);
    if (Number(cur.size) !== Math.max(sz, p + b.length)) throw new Error(ROLLBACK_CHANGED);
  }));
  let done = cur;
  await onFd(cur, async fd => {
    if (ps < w) await ckBytes(fd, buf.subarray(ps, w), ps);
    await g(cur);
    assertActiveLibrary();
    if (doTr) await fd.truncate(ps);
    done = await statOf(fd, big);
    if (Number(done.size) !== (app ? sz : ps)) throw new Error('The restored file changed size.');
    await g(done);
  });
  await rd(0, mis ? w : ps, (b, p) => onFd(done, async fd => { await ckBytes(fd, b, p); await g(done); }));
}

async function rb1fd(f: Dest, ps: number, big: boolean, bak: string, w: number, tr: boolean, exp: FileStats, sz: number, mis: boolean, app: boolean) {
  const c = await openRetry(bak, 'r');
  try { await ckSz(c, false, ps, BACKUP_SIZE); } finally { await c.close(); }
  await runRb(f, ps, big, w, tr, exp, sz, mis, app, async (st, en, visit) => {
    for (let p = st; p < en; p += C1) await visit(await rdSlice(bak, ps, p, Math.min(p + C1, en)), p);
  }, (s, fn) => withExisting(f.target, s, fn, openRetry));
}

async function updateExisting(f: Dest, prev: FileStats, bakP: string, undo: Undo[], chkLib: ChkLib = assertActiveLibrary, wBak?: WithBak) {
  const buf = f.buffer;
  const len = buf.length;
  const ps = Number(prev.size);
  const big = 'ctimeNs' in prev && prev.ctimeNs !== undefined;
  let w = 0, tr = false, mis = false;
  let aft: FileStats | undefined;
  undo.push(async () => {
    if (!w && !tr) return;
    if (!aft) throw new Error('Cannot verify the partially written file.');
    const es = tr ? w : Math.max(ps, w);
    const as = Number(aft.size);
    const app = !tr && w <= ps && as > ps;
    if (!app && as !== es) throw new Error(EDITED);
    const sz = app ? as : es;
    const exp = aft;
    let src: FileHandle | undefined;
    let ent = false;
    try {
      src = await openRetry(bakP, 'r');
      await ckSz(src, false, ps, BACKUP_SIZE);
      const b = src;
      await withExisting(f.target, exp, async fd => {
        ent = true;
        await runRb(f, ps, big, w, tr, exp, sz, mis, app, (s, e, v) => rdBak(b, s, e, v), (_s, fn) => fn(fd));
      });
    } catch (e) {
      if (!ent && (isFdErr(e) || eCode(e) === 'library_stale')) {
        if (src) { const cl = src; src = undefined; await closeQuiet(cl, 'Could not close the media backup descriptor before single-descriptor rollback.'); }
        if (!isFdErr(e)) assertActiveLibrary();
        await rb1fd(f, ps, big, bakP, w, tr, exp, sz, mis, app);
        return;
      }
      throw e;
    } finally {
      if (src) await src.close();
    }
  });
  await withExisting(f.target, prev, async (fd, bak) => {
    try {
      let db: Buffer | undefined, bb: Buffer | undefined;
      const wc = (d: Buffer, p: number, exp: (o: number) => number, prog: (n: number) => void) => wrBytes(fd, d, p, prog, o => ckSz(fd, big, exp(o)));
      if (len < ps && process.platform === 'linux') {
        // tmpfs/ramfs fsync is a no-op, so dirty MAP_SHARED edits stay invisible to stat.
        const { type } = await statfs(f.target);
        if (type === 0x01021994 || type === 0x858458f6) throw new Error('Cannot safely shorten a file on this filesystem without risking loss of concurrent edits.');
      }
      if (bak) {
        await ckSz(bak, true, ps, BACKUP_SIZE);
        const cap = Math.min(Math.max(ps, len, 1), C1);
        db = Buffer.allocUnsafe(cap);
        bb = Buffer.allocUnsafe(cap);
        if ((await bak.read(bb, 0, 1, ps)).bytesRead) throw new Error(BACKUP_SIZE);
        await ckSz(fd, big, ps);
        const ov = Math.min(len, ps);
        if (len < ps && !await eqSlice(fd, bak, len, ps, db, bb)) throw new Error(EDITED);
        // Chunk 0 stays 64 KiB for tight reopen detection; later chunks use 1 MiB.
        for (let p = 0; p < ov;) {
          const e = Math.min(p + (p === 0 ? C0 : C1), ov);
          if (!await eqSlice(fd, bak, p, e, db, bb)) { if (p > 0) mis = true; throw new Error(EDITED); }
          await ckSz(fd, big, ps);
          await wc(buf.subarray(p, e), p, () => ps, n => { w = p + n; });
          p = e;
        }
        if (len > ps) {
          await ckSz(fd, big, ps);
          await wc(buf.subarray(ps), ps, o => ps + o, n => { w = ps + n; });
        }
      } else {
        await wc(buf, 0, o => Math.max(ps, o), n => { w = n; });
      }
      if (len < ps) {
        const fail = (m = EDITED) => { if (w > 0) mis = true; throw new Error(m); };
        // Flush dirty pages so subsequent MAP_SHARED tail writes fault and update timestamps.
        if (bak && db && bb) await fd.sync();
        const tail = await statOf(fd, big);
        if (Number(tail.size) !== Math.max(ps, w)) fail();
        if (bak && db && bb && (!await eqSlice(fd, bak, len, ps, db, bb) || !sameStat(await statOf(fd, big), tail))) fail();
        if (!sameStat(await existing(f.target), tail)) fail(DEST_CHANGED);
        await fd.truncate(len);
        tr = true;
      } else {
        await ckSz(fd, big, len);
      }
    } finally {
      aft = await statOf(fd, big);
    }
    await guards(f.target, aft).beforeRename();
  }, open, chkLib, f.savedPath, wBak);
}

function undoNewFile(f: Dest, nx: string, st: FileStats) {
  // rename(next, target) updates ctime on NTFS (and POSIX allows it), so skip
  // ctime against pre-rename metadata; verifySource rechecks all bytes.
  const ck = guards(f.target, st, false);
  return renameWithRetry(f.target, nx, {
    ...ck,
    // Recheck the bytes on every retry. An editor can preserve size and mtime.
    async verifySource() {
      await ck.beforeRename();
      const fd = await openRetry(f.target, 'r');
      try { await ckBytes(fd, f.buffer); } finally { await fd.close(); }
    },
  });
}

async function publish(outs: Dest[], resv: ReadonlySet<string>) {
  const stgs = new Map<string, string>();
  const sf: string[] = [];
  const ids = new Set<string>();
  const files = [];
  let fb: string | undefined;
  let res: FileHandle | undefined;
  let resP: string | undefined;
  let keep = false;
  const cRes = async () => {
    const h = res, p = resP;
    res = resP = undefined;
    try { if (h) await h.close(); } finally { if (p) await rmQuiet(p, 'Could not remove the temporary media reserve file.'); }
  };
  try {
    for (const [i, o] of outs.entries()) {
      const t = o.target, dir = path.dirname(t), prev = await existing(t);
      let stg = stgs.get(dir);
      if (!stg) {
        try {
          stg = await mkdtemp(path.join(dir, '.opentv-media-'));
          stgs.set(dir, stg);
        } catch (e) {
          // A collaborator may write an existing file but not add siblings.
          // Only backups may cross volumes. New files still need a local rename.
          if (!prev?.isFile() || !['EACCES', 'EPERM'].includes(eCode(e) ?? '')) throw e;
          stg = stgs.get('') ?? await mkdtemp(path.join(tmpdir(), '.opentv-media-'));
          stgs.set('', stg);
        }
      }
      if (prev) {
        if (!prev.isFile()) throw errWith('Expected a file destination.', prev.isDirectory() ? 'EISDIR' : 'EINVAL');
        const id = keyOf(t, prev, 'inode', 'file-path');
        if (!resv.has(id)) throw new Error(DEST_CHANGED);
        if (ids.has(id)) throw new Error('Multiple outputs resolve to the same file.');
        ids.add(id);
        await access(t, constants.R_OK | constants.W_OK);
        const bak = path.join(stg, i + '.old');
        await copyFile(t, bak, constants.COPYFILE_FICLONE);
        sf.push(bak);
        fb ??= bak;
        // The copy belongs to the writer, who may only have group access to the source.
        if (process.platform !== 'win32') { assertActiveLibrary(); await chmod(bak, 0o600); }
        await access(bak, constants.R_OK);
        files.push({ ...o, previous: prev, backup: bak });
      } else {
        const nx = path.join(stg, String(i));
        await writeFile(nx, o.buffer, { flag: 'wx' });
        sf.push(nx);
        files.push({ ...o, previous: prev, next: nx, staged: await lstat(nx, { bigint: true }) });
      }
    }
    const aRes = async () => {
      if (res) return;
      if (fb) res = await open(fb, 'r');
      else if (files.length > 1) {
        const d = stgs.values().next().value;
        if (d) { resP = path.join(d, '.reserve'); res = await open(resP, 'wx'); }
      }
    };
    const dRes = () => closeResQuiet(cRes);
    const cLib: ChkLib = () => {
      try { assertActiveLibrary(); } catch (e) {
        // Under tight FDs, holding the reserve can starve projects-location.json reads.
        if (!res || eCode(e) !== 'library_stale') throw e;
        return (async () => { await dRes(); assertActiveLibrary(); await aRes(); return true; })();
      }
    };
    // Hold one descriptor before mutating any destination so rollback still has
    // a guaranteed descriptor slot if the process hits EMFILE mid-batch.
    await aRes();
    const undo: Undo[] = [];
    try {
      for (const f of files) {
        const ck = guards(f.target, f.previous);
        const bRen = async () => {
          if (await resolveTarget(f.savedPath) !== f.target) throw new Error(DEST_MOVED);
          await ck.beforeRename();
        };
        if (f.previous) {
          await bRen();
          const wBak: WithBak = async v => {
            if (f.backup === fb && res) { await v(res, false); return; }
            const had = Boolean(res);
            if (had) await dRes();
            const s = await open(f.backup, 'r');
            try { await v(s, had); } finally { await s.close(); }
            if (had) await aRes();
          };
          await updateExisting(f, f.previous, f.backup, undo, cLib, wBak);
        } else {
          await renameWithRetry(f.next, f.target, { ...ck, assertLocked: cLib, beforeRename: bRen });
          undo.push(() => undoNewFile(f, f.next, f.staged));
        }
      }
    } catch (e) {
      await withMediaRollbackPriority(async () => {
        await dRes();
        for (const r of undo.reverse()) {
          // Never delete the remaining originals when a restore itself fails.
          try { await r(); } catch { keep = true; }
        }
      });
      if (keep) throw new RollbackError('Media rollback failed. The destination may be incomplete. Check .opentv-media- folders in the output or system temporary directory for backups.', { cause: e });
      throw e;
    }
  } finally {
    await closeResQuiet(cRes);
    if (!keep) {
      for (const p of sf) await rmQuiet(p, 'Could not remove a temporary media save file.');
      for (const d of stgs.values()) {
        await rmdir(d).catch(async e => {
          if (eCode(e) !== 'ENOENT') await rm(d, { recursive: true, force: true }).catch(() => { console.warn('Could not remove the temporary media save directory.'); });
        });
      }
    }
  }
}

export async function saveLocalMedia(result: MediaGenerationResult, target?: string, cleanup?: () => Promise<void>) {
  if (!target || !result.outputs.length) return result;
  // The movie may stand for a failed picture. The numbered files would then shift over saved ones.
  if (result.leftOutMovie) throw errWith('Local generation completed without usable output', 'LOCAL_OUTPUT_INVALID');
  const ext = path.extname(target);
  const stem = ext ? target.slice(0, -ext.length) : target;
  const outs = result.outputs.map((o, i) => ({ ...o, savedPath: i === 0 ? target : `${stem}-${i + 1}${ext}` }));
  async function write() {
    filename(outs[0].savedPath);
    await mkdir(path.dirname(outs[0].savedPath), { recursive: true });
    const resolve = async () => {
      const keys = new Set<string>();
      const dst = await Promise.all(outs.map(async ({ buffer, savedPath }) =>
        ({ buffer, savedPath, target: await resolveTarget(savedPath, keys) })));
      if (new Set(dst.map(f => f.target)).size !== dst.length) throw new Error('Multiple outputs resolve to the same file.');
      return { keys, dst };
    };
    const init = await resolve();
    const dl = performance.now() + MEDIA_LOCK_TIMEOUT_MS;
    let nk = init.keys;
    for (let n = 1; ; n++) {
      const keys = nk;
      // Join every queue together. Never wait for a new key while holding
      // the old set: another batch may already be waiting for us.
      const prev = Array.from(keys, k => writes.get(k));
      const gate = Promise.withResolvers<void>();
      for (const k of keys) writes.set(k, gate.promise);
      try {
        await Promise.all(prev);
        const ok = await withCrossProcessMediaLocks(extractCrossProcessLockKeys(keys), dl, async () => {
          const ref = await resolve();
          if (init.dst.some((f, i) => f.target !== ref.dst[i].target)) throw new Error(DEST_CHANGED);
          nk = ref.keys;
          if (keys.size === nk.size && [...keys].every(k => nk.has(k))) { await publish(init.dst, keys); return true; }
          return false;
        });
        if (ok) break;
        if (n >= 8) throw errWith('Media destinations kept changing.', 'EAGAIN');
      } finally {
        gate.resolve();
        for (const k of keys) if (writes.get(k) === gate.promise) writes.delete(k);
      }
    }
    await cleanup?.();
    return { ...result, outputs: outs };
  }
  let pending: Promise<MediaGenerationResult> | undefined;
  const save: Save = () => pending ??= write().catch(e => { pending = undefined; throw new LocalMediaSaveError(e, save); });
  return save();
}
