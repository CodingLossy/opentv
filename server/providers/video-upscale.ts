import { knownFailure } from './errors.ts';
import { lookupVideoJob } from './video-lookup.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { videoUpscaleBase, videoUpscaleProtocol, videoUpscaleSpec, type VideoChannelReceipt } from '../../shared/video-upscale.ts';
import type { ModelDescriptor, ProviderConfig } from '../../shared/types.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { compatibleFetch, compatHeaders } from './compatible.ts';
import { externalVideo, inspectVideo, reviewVideoUpscale, videoLimit } from './upscale-media.ts';
import type { VideoGenerationRequest } from './store.ts';
import { acceptedVideo, isSubmissionRejected, submitVideoOnce, type VideoLookup, type VideoSubmissions } from './video-submission.ts';

const version = { 'X-Runway-Version': '2024-11-06' };
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(id);
type Source = NonNullable<VideoChannelReceipt['source']>;
type Spec = { resolution?: string; outscale?: number };
type Job = { id: string; status?: string; output?: unknown; polling_url?: unknown; unsigned_urls?: unknown };
type Options = VideoGenerationRequest & { providerId: string; model: string; descriptor: ModelDescriptor;
  baseUrl: string; apiKey: string; channel?: ProviderConfig };

async function request(url: string, opts: VideoLookup | Options, signal: AbortSignal, submission?: { body: string; rejected: () => void }) {
  const runway = videoUpscaleProtocol(opts.model) === 'runway-video-upscale';
  const body = submission?.body;
  const headers = compatHeaders(opts.apiKey, { ...(runway && version), ...(body && { 'Content-Type': 'application/json' }) });
  let refusal: number | undefined;
  try {
    const response = await compatibleFetch(url, { method: body ? 'POST' : 'GET', headers, body, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(body ? 60_000 : 120_000)]) });
    if (!response.ok || (body && !runway && response.status !== 202)) {
      if (submission && isSubmissionRejected(response.status)) {
        refusal = response.status;
        submission.rejected();
      }
      await response.body?.cancel();
      throw new Error();
    }
    return await readBoundedResponse(response, body ? 1024 * 1024 : videoLimit);
  } catch {
    if (refusal) throw Object.assign(new Error(`Video submission rejected (HTTP ${refusal}).`), { status: refusal });
    signal.throwIfAborted();
    throw new Error(body ? 'Video submission outcome unknown. Check the channel before trying again.'
      : 'Cannot retrieve this video task. Check the channel and try the lookup again.');
  }
}

function readJob(bytes: Buffer): Job {
  try {
    const job = JSON.parse(bytes.toString());
    if (validId(job?.id)) return job;
  } catch {
    throw new Error('Invalid video task response.');
  }
  throw new Error('Invalid video task ID.');
}

export function matchesUpscaleOutput(source: Source, output: Source, spec: Spec) {
  const short = Math.min(output.width, output.height);
  const long = Math.max(output.width, output.height);
  const near = (actual: number, expected: number) => Math.abs(actual - expected) <= Math.max(8, expected * 0.03);
  // K presets may use the long edge or a conventional short-edge video tier.
  const target = spec.resolution?.toLowerCase();
  const shape = spec.outscale
    ? near(output.width, source.width * spec.outscale) && near(output.height, source.height * spec.outscale)
    : near(output.height, output.width * source.height / source.width) && (
      (target === '720p' && near(short, 720)) ||
      (target === '1k' && (near(long, 1024) || near(short, 1024) || near(short, 1080))) ||
      (target === '2k' && (near(long, 2048) || near(short, 1440) || near(short, 2048))) ||
      (target === '4k' && (near(long, 4096) || near(short, 2160))));
  const frame = 1 / Math.min(source.fps ?? 24, output.fps ?? 24);
  return shape && Math.abs(output.durationSec - source.durationSec) <= Math.min(0.9, Math.max(0.5, 3 * frame));
}

export async function lookupUpscale(opts: VideoLookup, id: string, spec: Spec, source?: Source) {
  const protocol = videoUpscaleProtocol(opts.model);
  const base = protocol && videoUpscaleBase(opts.baseUrl, protocol);
  if (!base || !validId(id) || !source || !videoUpscaleSpec({ model: opts.model, resolution: spec.resolution, outscale: spec.outscale })) throw new Error('Invalid video upscale receipt.');
  const runway = protocol === 'runway-video-upscale';
  const url = base + (runway ? '/tasks/' : '/videos/') + id;
  const { signal } = opts;
  for (;;) {
    const interval = runway ? 5000 : 10_000;
    if (!opts.once) await delay(interval, undefined, { signal });
    const job = await lookupVideoJob(url, opts.apiKey, signal, interval, 60_000, async response => {
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Video status unavailable (HTTP ${response.status}).`);
      }
      return readJob(await readBoundedResponse(response, 1024 * 1024));
    }, opts.once, runway ? version : undefined);
    if (job.id !== id || (!runway && job.polling_url !== undefined && job.polling_url !== url)) throw new Error('Mismatched video task.');
    const status = job.status ?? '';
    if (status === (runway ? 'SUCCEEDED' : 'completed')) {
      await opts.update('succeeded');
      const content = url + '/content';
      if (!runway && job.unsigned_urls !== undefined && (!Array.isArray(job.unsigned_urls) ||
          job.unsigned_urls.length !== 1 || ![content, content + '?index=0'].includes(job.unsigned_urls[0]))) {
        throw new Error('Unexpected video content URL.');
      }
      const result = runway ? await externalVideo(Array.isArray(job.output) && job.output[0], signal)
        : await request(content, opts, signal);
      if (!matchesUpscaleOutput(source, await inspectVideo(result, signal), spec)) {
        await opts.update('succeeded', undefined, true);
      }
      return result;
    }
    if ((runway ? ['FAILED', 'CANCELLED'] : ['failed', 'cancelled', 'expired']).includes(status)) {
      await opts.update('failed');
      if (opts.once) return;
      const error = knownFailure(new Error('Video upscale failed, expired or was cancelled.'), 'upstream_task_failed');
      opts.onTerminalError?.(error);
      throw error;
    }
    if (!(runway ? ['PENDING', 'THROTTLED', 'RUNNING'] : ['pending', 'in_progress']).includes(status)) {
      throw new Error('Unknown video upscale status.');
    }
    if (opts.once) return;
    await opts.onProgress?.(status);
  }
}

export async function upscaleVideo(opts: Options, tasks: VideoSubmissions) {
  const signal = AbortSignal.any([AbortSignal.timeout(90 * 60_000), ...(opts.signal ? [opts.signal] : [])]);
  signal.throwIfAborted();
  if (!opts.videoReview || opts.image || opts.lastImage || opts.referenceImages?.length || opts.audio ||
      opts.channel?.baseUrl !== opts.baseUrl || opts.channel.apiKey !== opts.apiKey) {
    throw new NodeValidationError('Review one video and its destination before upscaling.');
  }
  const { review, base, protocol, bytes, uri } = await reviewVideoUpscale(opts.channel, opts.descriptor, opts, opts.video, signal);
  if (review.binding !== opts.videoReview.binding) throw new NodeValidationError('Video or channel changed. Review it again.');
  const source = await inspectVideo(bytes ?? await externalVideo(uri, signal), signal);
  const runway = protocol === 'runway-video-upscale';
  if (runway && source.durationSec > 30) throw new NodeValidationError('Runway accepts up to 30 seconds of video.');
  const body = JSON.stringify(runway ? { model: opts.model, videoUri: uri, resolution: opts.resolution!.toLowerCase() }
    : { model: opts.model, input_references: [{ type: 'video_url', video_url: { url: uri } }], upscale_factor: opts.outscale });
  let wrongRegion = false;
  const id = await submitVideoOnce(tasks, { ...opts, signal, baseUrl: new URL(opts.baseUrl).href }, protocol, body, async rejected => {
    try {
      signal.throwIfAborted();
      await opts.beforeDispatch?.(undefined, { durationSec: source.durationSec, resolution: opts.resolution });
      signal.throwIfAborted();
    } catch (error) {
      rejected();
      throw error;
    }
    const job = readJob(await request(base + (runway ? '/video_upscale' : '/videos'), opts, signal, { body, rejected }));
    wrongRegion = !runway && job.polling_url !== base + '/videos/' + job.id;
    return job.id;
  });
  return acceptedVideo({ ...opts, onReceipt: async event => opts.onReceipt?.({
    ...event, compatible: { ...event.compatible, providerId: opts.providerId, protocol, source },
  }) }, tasks, protocol, id, signal, async context => {
    if (wrongRegion) throw new Error('Check the configured video region. The accepted task has been saved.');
    return lookupUpscale(context, id, opts, source);
  });
}
