import { errorLimit } from './sentry-limit.ts';
import { BRAND } from '../../shared/brand.ts';
import { createHash, randomUUID } from 'node:crypto';
import { release as kernelRelease } from 'node:os';
import path from 'node:path';
import type { gpuContext } from './gpu-snapshot.ts';
import type { Fault } from '../../shared/desktop-fault.ts';
import { persist, readRecord, sessionHealth } from './sentry-session.ts';

export function endpoints(dsn: string) {
  try {
    const url = new URL(dsn);
    if (url.protocol !== 'https:' || !/^[a-zA-Z0-9_-]+$/.test(url.username) ||
        url.password || url.search || url.hash || !/\/\d+$/.test(url.pathname)) return;
    const base = url.origin + url.pathname.replace(/\/(\d+)$/, '/api/$1');
    return { envelope: base + '/envelope/', key: url.username, minidump: base + '/minidump/?sentry_key=' + url.username };
  } catch { return; }
}

export type Role = 'main' | 'sidecar' | 'renderer' | 'gpu' | 'child';
export type Pending = { at: number; id: string; type: 'session' | 'event'; payload: object; tried?: boolean };

const desktopTags = { product_domain: 'opentv', app: 'desktop' };

function omitEvent(reason: string, locations?: number) {
  return reason === 'event_loop_stall' || (reason === 'window_error' && !locations);
}

type EventPayload = {
  level?: string;
  tags?: object;
  exception?: { values?: { value: string; stacktrace?: { frames?: unknown[] } }[] };
};

const exception = (item: Pending) => (item.payload as EventPayload)?.exception?.values?.[0];

function restore(item: Pending) {
  // The queue pairs sessions by ID, so a damaged record without one cannot stay in it.
  if (item.type === 'session') return typeof (item.payload as { sid?: unknown } | null | undefined)?.sid === 'string';
  const payload = item.payload as EventPayload;
  const error = exception(item);
  if (!error || omitEvent(error.value, error.stacktrace?.frames?.length)) return false;
  payload.tags = { ...payload.tags, ...desktopTags };
  return true;
}

function osContext() {
  const name = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
  const version = 'getSystemVersion' in process && typeof process.getSystemVersion === 'function'
    ? process.getSystemVersion() : kernelRelease();
  // Custom kernel suffixes can contain host or user names.
  return { name, version: /^\d+(?:\.\d+){0,3}/.exec(version)?.[0] };
}

// OpenMotion-style envelope transport. Queue *before* fetch so fatal events
// survive immediate process termination. Never enqueue raw exception text.
export function createReporter(options: {
  dsn: string; version: string; channel: string; dir: string; ids: Record<string, string>;
  gpu?: () => ReturnType<typeof gpuContext>;
  allowed: () => boolean; hasDump: (since: number) => boolean; ready?: Promise<void>;
  transport: (url: string, init: RequestInit) => Promise<Response>;
}) {
  const { channel, ids } = options;
  const release = BRAND.internal.sentryReleasePrefix + '@' + options.version;
  const target = endpoints(options.dsn);
  const key = createHash('sha256').update(options.dsn).digest('hex').slice(0, 16);
  const dir = path.join(options.dir, channel);
  const file = path.join(dir, 'outbox.json');
  const enabled = () => Boolean(target && options.allowed());
  const budgetFile = path.join(dir, 'attempts.json');
  const limit = errorLimit(dir, release);
  const breadcrumbs: object[] = [];
  let queue: Pending[] = [];
  let active = false;
  let sending: Promise<void> | undefined;
  let controller = new AbortController();
  const save = () => persist(file, queue.length ? { key, queue } : null);

  const isError = (item: Pending) => (item.payload as EventPayload)?.level === 'error';
  const isBoundary = (item: Pending) => isError(item) && exception(item)?.value === 'route_boundary';
  let state = { retryErrorsAt: 0 };
  async function deliver() {
    if (!target) return;
    if (options.ready) await options.ready;
    // A missing transport chunk leaves the durable outbox for the next launch.
    const sender = await import('./sentry-transport.ts').catch(() => undefined);
    await sender?.drain({
      queue, state, budgetFile, readRecord, persist, limit, target, transport: options.transport,
      signal: controller.signal, isError, isBoundary, enabled, save,
    });
  }

  function retry() {
    if (queue.length) sending ??= deliver().finally(() => { sending = undefined; });
  }

  // Keep the outbox at 20 items. A deduplicated fatal may be the only sample all day.
  function evict() {
    const sid = (item: Pending) => item.type === 'session' ? (item.payload as { sid?: string }).sid : undefined;
    const error = queue.find(entry => isError(entry) && !isBoundary(entry)) ?? queue.find(isError);
    // A start without its end, or the reverse, skews release health. Drop the oldest matched pair together.
    const paired = error ? undefined : queue.map(sid).find((id, at, ids) => id && ids.indexOf(id, at + 1) > 0);
    const victims = paired ? queue.filter(entry => sid(entry) === paired)
      : [error ?? queue.find(entry => entry.type === 'session') ?? queue[0]];
    for (const victim of victims) queue.splice(queue.indexOf(victim), 1);
  }

  function send(type: Pending['type'], payload: object, id = randomUUID().replaceAll('-', '')) {
    if (!enabled()) return;
    const previous = queue.slice();
    queue.push({ at: Date.now(), id, type, payload });
    if (queue.length > 20) evict();
    if (!save() && type === 'event') {
      queue.splice(0, queue.length, ...previous);
      return false;
    }
    retry();
    return true;
  }

  const session = sessionHealth(dir, release, channel, payload => send('session', payload));
  function sync() {
    if (!enabled()) {
      controller.abort();
      active = false;
      queue = [];
      breadcrumbs.length = 0;
      state = { retryErrorsAt: 0 };
      persist(budgetFile, null);
      session.forget();
      limit.forget();
      save();
    } else if (!active) {
      active = true;
      controller = new AbortController();
      const saved = readRecord(file);
      if (saved?.key === key && Array.isArray(saved.queue)) {
        queue = saved.queue.slice(-20).filter((item: Pending) =>
          item && ['event', 'session'].includes(item.type) && item.at <= Date.now() && Date.now() - item.at < 7 * 86400000 && restore(item));
      }
      session.start(options.hasDump);
    }
  }

  return {
    sync,
    end() { if (enabled()) session.end(); else sync(); },
    flush: () => sending,
    capture(role: Role, reason: string, fault: Fault, incidentId: string, fatal: boolean, localOnly = false) {
      sync();
      if (!active) return;
      session.error(fatal);
      if ((!fatal && localOnly) || omitEvent(reason, fault.locations.length)) return;
      const admission = limit.admit(role, reason, fault, fatal);
      if (!admission) return fatal ? retry() : undefined;
      const { skipped, rollback } = admission;
      const event_id = randomUUID().replaceAll('-', '');
      const frames = fault.locations.map(({ file, line, column }) => ({
        filename: 'app:///' + file, abs_path: 'app:///' + file, lineno: line, colno: column, in_app: true,
      })).reverse();
      const images = [...new Set(fault.locations.map(loc => loc.file))].map(file => ({
        type: 'sourcemap', code_file: 'app:///' + file, debug_id: ids[file],
      }));
      const timestamp = Date.now() / 1000;
      const queued = send('event', {
        extra: skipped ? { suppressed_since_last_event: skipped } : undefined,
        event_id, timestamp, release, environment: channel, platform: 'javascript', level: fatal ? 'fatal' : 'error',
        fingerprint: !fatal && reason === 'unresponsive' ? [role, reason] : undefined,
        tags: { ...desktopTags, process_role: role, incident_id: incidentId, release_channel: channel,
          host_platform: process.platform, host_arch: process.arch, shell_version: options.version },
        contexts: {
          runtime: { name: 'Electron', version: process.versions.electron },
          os: osContext(), gpu: options.gpu?.(),
        },
        exception: { values: [{ type: fault.name, value: reason, stacktrace: { frames } }] },
        debug_meta: { images }, breadcrumbs: breadcrumbs.slice(),
      }, event_id);
      if (!queued) return rollback();
      breadcrumbs.push({ timestamp, category: role, message: reason });
      if (breadcrumbs.length > 50) breadcrumbs.shift();
    },
  };
}
