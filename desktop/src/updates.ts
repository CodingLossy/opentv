import type { UpdateStatus } from '../../shared/update-status.ts';
import type { MacLocation } from './macInstall.ts';
import type { Logger } from 'electron-updater';
import type { UpdateChannel } from './updatePolicy.ts';

import { updateErrorCategory, type Updater, type QuitGuard, type InstallPreparation } from './shutdown.ts';
export { createShutdown, failure, updateErrorCategory, type Updater, type QuitGuard, type InstallPreparation } from './shutdown.ts';
import type { RuntimeConfig } from '../../shared/runtime-config.ts';
import { requiresUpdate } from './updateFeed.ts';
import type { UpdateEvent, UpdateTrigger } from './updateTracking.ts';
import { notificationErrorCategory } from './notificationErrors.ts';

export { notificationErrorCategory };

type Report = (event: UpdateEvent) => void;

export type Reminder = { minimum: string; offer?: 'download' | 'manual' | 'restart' };
type Policy = Pick<RuntimeConfig, 'minAppVersion' | 'recommendedMinVersion' | 'killSwitches'>;

export type UpdateNotice = 'move' | 'development' | 'unsupported' | 'current' | 'failed' | 'download' | 'open' | 'deferFailed';

export interface UpdateOptions {
  initialize?: () => Promise<void> | undefined;
  logger?: Logger;
  notify: (notice: UpdateNotice) => Promise<void>;
  packaged: boolean;
  channel?: UpdateChannel;
  currentVersion?: string;
  invalidated?: () => void;
  // The staged version or the minimum-version requirement changed.
  changed?: () => void;
  required?: (version: string, ready: boolean, url: string, options?: { move?: boolean; reminder?: Reminder }) => Promise<'retry' | 'wait' | 'quit' | 'restart' | 'later' | undefined>;
  userData: string;
  report?: Report;
  promptRelease: (version: string, shown: () => void) => Promise<'open' | 'skip' | 'later' | undefined>;
  openExternal: (url: string) => Promise<void>;
  nativeMacUpdater: NodeJS.EventEmitter & { checkForUpdates?: () => void };
  showReady: (version: string, restart: () => void, shown: () => void, failed: (error?: unknown) => void) => void | Promise<void>;
  confirmRestart: (version: string, shown: () => void) => Promise<boolean | 'skip' | undefined>;
  restartAndInstall: (updater: Updater, version: string) => Promise<void>;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  env?: NodeJS.ProcessEnv;
  status?: (state: UpdateStatus) => void;
  macLocation?: () => Promise<MacLocation>;
  random?: () => number;
  signed?: () => Promise<boolean>;
  load?: () => Promise<Updater>;
}

// Register the timers synchronously, but keep download and install code out
// of the startup graph. A manual click can join even the first module load.
export function createDesktopUpdates(options: UpdateOptions, loadEngine = () => import('./updateEngine.ts')) {
  const { packaged, channel, random = Math.random, status, notify } = options;
  const enabled = packaged && channel !== 'none';
  let engine: ReturnType<typeof import('./updateEngine.ts').createUpdateEngine> | undefined;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let transferRetry: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let cleaning: Promise<void> | undefined;
  let manual = false;
  let stopped = false;
  let started = false;
  let policyCheck = false;
  let minimum: string | undefined;
  let recommended: string | undefined;
  let background = true;

  function resumePolicyCheck() {
    if (!started || !policyCheck || stopped || pending || engine?.closing) return;
    policyCheck = false;
    if (minimum || recommended) void check('scheduled');
  }

  function applyRuntimeConfig(config: Policy) {
    if (!enabled) return;
    const needed = (value?: string) => value && requiresUpdate(options.currentVersion ?? '', value, value) ? value : undefined;
    const next = needed(config.minAppVersion);
    const suggestion = needed(config.recommendedMinVersion);
    if (started && ((next && next !== minimum) || (suggestion && suggestion !== recommended))) policyCheck = true;
    minimum = next;
    recommended = suggestion;
    background = config.killSwitches?.autoUpdateDownload !== false;
    if (!background) clearTimeout(transferRetry);
    engine?.applyPolicy(minimum, background);
    if (!minimum && !engine?.mandatory) clearTimeout(retry);
    resumePolicyCheck();
  }

  async function run(source: UpdateTrigger, retrying: boolean) {
    if (!enabled) return 'development' as const;
    const [module] = await Promise.all([engine ? undefined : loadEngine(), options.initialize?.()]);
    if (stopped) return;
    if (module) {
      engine = module.createUpdateEngine(options, () => manual, (delay, trigger) => {
        retry = setTimeout(() => { void check(trigger); }, delay);
        retry.unref();
      }, () => { policyCheck = false; });
      engine.applyPolicy(minimum, background);
    }
    return engine!.run(source, retrying);
  }

  function canCleanCache() {
    return !(pending || cleaning || stopped || engine?.cacheBusy);
  }

  // Acquire after the native confirmation. A check requested while files
  // are being revalidated or removed must still run once cleanup finishes.
  function reserveCache() {
    if (!canCleanCache()) throw new Error('Update busy');
    const lock = Promise.withResolvers<void>();
    cleaning = lock.promise;
    return () => {
      cleaning = undefined;
      lock.resolve();
    };
  }

  function check(source: UpdateTrigger, retrying = false): Promise<void> {
    if (retrying && (!started || !background || stopped || engine?.closing)) return Promise.resolve();
    // A click can join a background check, including its download and prompt.
    clearTimeout(startup);
    clearTimeout(transferRetry);
    if (source === 'manual') manual = true;
    if (cleaning) return cleaning.then(() => check(source, retrying));
    if (pending) return pending;
    clearTimeout(retry);
    status?.(null);
    pending = run(source, retrying)
      .then(async result => {
        // One metadata-only check can invalidate an older download. The
        // second check runs without a staged package and can fetch the new one.
        if (result === 'refresh') result = await run(manual ? 'manual' : source, retrying && !manual);
        if (result === 'transient') {
          // Start a fresh check so a withdrawn payload can never be retried.
          if (!retrying && !manual && started && background && !stopped && !engine?.closing) {
            transferRetry = setTimeout(() => { void check('scheduled', true); }, 30_000);
            transferRetry.unref();
          }
          return 'download' as const;
        }
        return result === 'refresh' ? 'failed' as const : result;
      })
      .catch(error => {
        options.logger?.error('update_check_failed');
        status?.({ failure: updateErrorCategory(error) });
        return 'failed' as const;
      })
      .then(notice => {
        if (notice === 'move' && source === 'startup') return notify(notice);
        if (manual && notice) return notify(notice);
      })
      .finally(() => {
        pending = undefined;
        manual = false;
        resumePolicyCheck();
      });
    return pending;
  }

  function start(monitor: Pick<typeof import('electron').powerMonitor, 'on' | 'removeListener'>) {
    if (!enabled) return () => {};
    started = true;
    startup = setTimeout(() => { void check('startup').catch(() => {}); }, 12_000);
    const recheck = () => { void check('scheduled').catch(() => {}); };
    const schedule = (): ReturnType<typeof setTimeout> => setTimeout(() => {
      interval = schedule();
      recheck();
    }, (240 + (random() - 0.5) * 30) * 60_000);
    let interval = schedule();
    let wake: ReturnType<typeof setTimeout> | undefined;
    const resume = () => {
      clearTimeout(wake);
      wake = setTimeout(recheck, 30_000);
    };
    monitor.on('resume', resume);
    return () => {
      clearTimeout(startup);
      started = false;
      clearTimeout(transferRetry);
      clearTimeout(interval);
      clearTimeout(retry);
      clearTimeout(wake);
      monitor.removeListener('resume', resume);
    };
  }

  return {
    check, start, canCleanCache, reserveCache, applyRuntimeConfig,
    defer(version: string) {
      const notice = engine?.defer(version, 'banner');
      if (notice) return notify(notice);
    },
    get deferred() { return engine?.deferred ?? false; },
    get minimum() { return minimum; },
    prepareInstall(mode: 'quit' | 'restart' = 'restart', beforeNative?: QuitGuard): Promise<InstallPreparation> {
      if (engine) return engine.prepareInstall(mode, beforeNative).finally(resumePolicyCheck);
      if (mode === 'quit') stopped = true;
      return Promise.resolve({ status: 'withdrawn' });
    },
    prepareRelaunch() {
      stopped = true;
      engine?.prepareRelaunch();
    },
    get installMessages() { return engine?.installMessages; },
    get mandatory() { return engine?.mandatory ?? false; },
    get manual() { return manual; },
    get staged() { return engine?.staged; },
  };
}
