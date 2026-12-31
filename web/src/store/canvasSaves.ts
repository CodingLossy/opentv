import { getHost, nativeCanvasFlush } from '../host.ts';

declare const __OPENTV_MOUNTED__: boolean;
const mounted = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;

type Save = {
  write: () => Promise<unknown>;
  retireDraft?: (departing?: boolean) => unknown;
  finished?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
  failures: number;
  recovery?: 'ready' | 'deferred';
};

const backoff = [1000, 2000, 4000];

export function createCanvasSaves() {
  const pending = new Map<string, Save>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());

  function schedule(key: string, save: Save, delay: number) {
    clearTimeout(save.timer);
    save.timer = setTimeout(() => void flush(key), delay);
  }

  async function drain(key: string, save: Save) {
    // Each closure captures one immutable document. Only its own acknowledgement
    // can clear it. A newer edit supersedes even a failed write.
    while (true) {
      const write = save.write;
      try {
        await write();
      } catch {
        if (write !== save.write) continue;
        save.inFlight = undefined;
        const delay = backoff[save.failures++];
        if (delay !== undefined) schedule(key, save, delay);
        notify();
        return;
      }
      if (write !== save.write) continue;
      save.finished?.();
      if (!mounted) save.retireDraft?.();
      pending.delete(key);
      notify();
      return;
    }
  }

  function flush(key: string, { resetFailures = false } = {}) {
    const save = pending.get(key);
    if (!save) return;
    // An explicit save reusing the queued write gets the same backoff as enqueue.
    if (resetFailures) save.failures = 0;
    clearTimeout(save.timer);
    if (!save.inFlight) {
      save.inFlight = drain(key, save);
      notify();
    }
    return save.inFlight;
  }

  function enqueue(key: string, write: Save['write'], retireDraft?: Save['retireDraft'], finished?: () => void) {
    const save = pending.get(key) ?? { write, failures: 0 };
    save.write = write;
    if (!mounted) save.recovery = 'ready';
    if (!mounted && retireDraft) save.retireDraft = retireDraft;
    save.finished = finished;
    save.failures = 0;
    pending.set(key, save);
    if (!save.inFlight) schedule(key, save, 250);
    notify();
  }

  async function resume(key: string, save: Save) {
    // Recovery can precede the final PUT's failure. Recheck the same edit
    // after it settles, including any leave decision made in the meantime.
    if (save.inFlight) await save.inFlight;
    if (pending.get(key) !== save || save.recovery !== 'deferred' || save.failures <= backoff.length) return;
    for (const snapshot of decisions.values()) if (snapshot.get(key) === save.write) return;
    save.recovery = undefined;
    await flush(key);
  }

  async function resumeAfterRecovery() {
    if (mounted) return; // Only the standalone renderer receives sidecar events.
    const retries = [];
    for (const [key, save] of pending) {
      if (save.recovery !== 'ready') continue;
      const finalAttempt = save.inFlight && save.failures === backoff.length;
      if (!finalAttempt && save.failures <= backoff.length) continue;
      save.recovery = 'deferred';
      retries.push(resume(key, save));
    }
    await Promise.all(retries);
  }

  async function flushAll() {
    // Include edits made on other canvases while awaiting a slow request.
    do {
      await Promise.all(Array.from(pending.keys(), key => flush(key)));
    } while ([...pending.values()].some(save => save.inFlight || !save.failures));
    return pending.size === 0;
  }

  // Native and in-app prompts can overlap. Only release the writes held by
  // the decision that settled, even if the other prompt never signals back.
  const decisions = new Map<symbol, Map<string, Save['write']>>();
  const nativeLeave = Symbol();
  function snapshot() {
    return new Map(Array.from(pending, ([key, save]) => [key, save.write] as const));
  }

  function release(decision: symbol) {
    if (!decisions.delete(decision)) return;
    for (const [key, save] of pending) {
      if (save.recovery === 'deferred') void resume(key, save);
    }
  }

  async function canLeave(
    confirmDiscard: () => boolean | Promise<boolean | (() => boolean | Promise<boolean>)>,
    onDiscard?: (keys: string[]) => void,
  ) {
    if (await flushAll()) return true;
    const requested = snapshot();
    const decision = Symbol();
    if (!mounted) decisions.set(decision, requested);
    try {
      // A retry or another edit may race either the lazy import or the decision.
      function changed() {
        for (const [key, save] of pending) if (save.inFlight || requested.get(key) !== save.write) return true;
        return false;
      }
      const confirm = await confirmDiscard();
      if (typeof confirm === 'function') {
        if (changed()) return false;
        if (!pending.size) return true;
        if (!await confirm()) return false;
      } else if (!confirm) return false;
      if (changed()) return false;
      const discarded = Array.from(pending.keys());
      for (const save of pending.values()) {
        clearTimeout(save.timer);
        save.finished?.();
        if (!mounted) save.retireDraft?.();
      }
      pending.clear();
      onDiscard?.(discarded);
      notify();
      return true;
    } finally {
      if (!mounted) release(decision);
    }
  }

  async function flushForNativeLeave(prompt = true) {
    if (mounted || !prompt) return flushAll();
    // Keep the initial snapshot for a native timeout, then include edits
    // drained during a slow flush before showing the discard dialog.
    const initial = snapshot();
    decisions.set(nativeLeave, initial);
    const saved = await flushAll();
    if (decisions.get(nativeLeave) === initial) {
      if (saved) decisions.delete(nativeLeave);
      else decisions.set(nativeLeave, snapshot());
    }
    return saved;
  }

  function cancelNativeLeave() {
    if (!mounted) release(nativeLeave);
  }

  async function nativePageHide() {
    if (mounted) return;
    const removals: unknown[] = [];
    for (const [key, save] of pending) {
      if (decisions.get(nativeLeave)?.get(key) !== save.write) continue;
      save.recovery = undefined;
      removals.push(save.retireDraft?.(true));
    }
    decisions.delete(nativeLeave);
    return !(await Promise.all(removals)).includes(false);
  }

  function beforeUnload(event: BeforeUnloadEvent) {
    if (!pending.size) return;
    // Browsers cannot await a PUT in beforeunload. Protect unacknowledged
    // edits with the native prompt while starting any debounced writes.
    // Electron already flushed before its native dialog. A second PUT here
    // could save the very version the user just elected to discard.
    if (mounted || !getHost().available(nativeCanvasFlush)) void flushAll();
    event.preventDefault();
    event.returnValue = true;
  }

  return {
    enqueue, flush, flushAll, resumeAfterRecovery, canLeave, beforeUnload, flushForNativeLeave, cancelNativeLeave, nativePageHide,
    async dispose() {
      // The shell awaits unmount. Drain the final edits before disconnecting
      // the transport, and never let a retry reach a later mount.
      if (await flushAll()) return;
      for (const save of pending.values()) clearTimeout(save.timer);
      throw new Error('Failed to save canvas changes before unmount');
    },
    hasUnsavedChanges: (key?: string) => key === undefined ? pending.size > 0 : pending.has(key),
    statusFor(key: string) {
      const save = pending.get(key);
      if (!save) return 'synced';
      return save.failures && !save.inFlight ? 'error' : 'syncing';
    },
    status: () => {
      for (const save of pending.values()) if (save.failures) return 'error';
      return pending.size ? 'syncing' : 'synced';
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } as const;
}

// Shared with embedded hosts. Subscribe and re-read hasUnsavedChanges on change.
export const canvasSaves = createCanvasSaves();
export const { hasUnsavedChanges, subscribe: subscribeCanvasSaves, flushAll: flushCanvasSaves } = canvasSaves;
