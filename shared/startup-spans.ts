// Local desktop logs only. Both processes measure against their own monotonic
// clock. startedAtMs is wall time so intervals can be aligned across processes.
export const sidecarStages = [
  'modules', 'environment', 'create', 'listen', 'runtime_state', 'ready', 'compile_cache',
  'policy', 'integrations', 'maintenance', 'document', 'html_read', 'preferences',
  'asset', 'file_check', 'file_stat', 'health', 'loop_lag', 'startup_failed', 'proxy_wait',
] as const;
type Stage = typeof sidecarStages[number] | 'main_setup' | 'electron_ready' | 'sidecar_spawn' |
  'sidecar_ready' | 'window_created' | 'window_revealed' | 'navigation' | 'first_frame' | 'frame_unavailable';
export type StartupSpan = { stage: Stage; startedAtMs: number; durationMs: number };

export function startupSpans(write: (span: StartupSpan) => void, now = () => performance.now()) {
  const origin = Date.now() - now();
  const deadline = now() + 90_000;
  let last = now();
  let stopped = false;
  function record(stage: Stage, start = 0, end = now()) {
    if (!stopped && start < deadline) {
      write({ stage, startedAtMs: Math.round(origin + start), durationMs: Math.max(0, Math.round(end - start)) });
    }
  }
  function begin(stage: Stage) {
    const start = now();
    return () => record(stage, start);
  }
  // The normal 30 s stability sample can outlive the whole smoke run. Measure
  // timer lateness separately, without forwarding it to stability reporting.
  const timer = setInterval(() => {
    const end = now();
    if (end - last >= 500) record('loop_lag', last + 200, end);
    last = end;
    if (end >= deadline) stop();
  }, 200);
  timer.unref?.();
  function stop() {
    clearInterval(timer);
    stopped = true;
  }
  return { record, begin, stop };
}
