import { knownFailure } from './errors.ts';
import { lookupVideoJob } from './video-lookup.ts';
import { acceptedVideo, type VideoLookup, isSubmissionRejected, submitVideoOnce, type VideoSubmissions } from './video-submission.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { agnesVideoFeatures, agnesVideoResolutions } from '../../shared/compatible-provider.ts';
import { canonicalizeVideoMode } from '../../shared/model-capabilities.ts';
import { resolveMediaBinaries, validateMp4Buffer } from '../media/ffmpeg.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { compatHeaders, compatibleFetch } from './compatible.ts';
import type { VideoGenerationRequest } from './store.ts';

type Options = VideoGenerationRequest & { baseUrl: string; apiKey: string; model: string };
type Job = { video_id?: string; status?: string; progress?: number; url?: string };

function videoPayload(opts: Options) {
  const caps = agnesVideoFeatures(opts.baseUrl, opts.model)?.capabilities;
  if (!caps) throw new Error('Unsupported Agnes video endpoint or model.');
  if (!opts.prompt.trim() || (opts.mode && canonicalizeVideoMode(opts.mode) !== 'text-to-video') ||
      opts.image || opts.lastImage || opts.referenceImages?.length || opts.audio || opts.video || opts.generateAudio) {
    throw new Error('Agnes requires a text-to-video prompt without media inputs or audio controls.');
  }
  const seconds = opts.duration ?? caps.defaultDuration;
  const size = (opts.resolution ?? caps.resolutions[0]).toUpperCase();
  const ratio = !opts.aspectRatio || opts.aspectRatio === 'auto' ? '16:9' : opts.aspectRatio;
  const resolutions = agnesVideoResolutions(opts.model, ratio);
  if (!caps.durations.includes(seconds) || !resolutions.some(r => r.toUpperCase() === size) ||
      !caps.aspectRatios.includes(ratio)) {
    throw new Error('Unsupported Agnes video duration, resolution or aspect ratio.');
  }
  const seed = opts.extraParams?.seed;
  if ((seed !== undefined && !Number.isSafeInteger(seed)) ||
      Object.entries(opts.extraParams ?? {}).some(([key, value]) => key !== 'seed' && value !== undefined)) {
    throw new Error('Agnes video only accepts an integer seed as an extra parameter.');
  }
  return { model: opts.model, prompt: opts.prompt, mode: 'text', seconds: String(seconds), size, aspect_ratio: ratio, seed };
}

async function readJob(response: Response, signal: AbortSignal): Promise<Job> {
  let job: Job;
  try {
    job = await response.json();
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TypeError && error.cause) throw error;
    throw new Error('Invalid Agnes video response.');
  }
  if (!job || typeof job !== 'object') throw new Error('Invalid Agnes video response.');
  return job;
}

export async function lookupAgnesVideo(opts: VideoLookup, id: string, ffmpeg: string) {
  const { signal } = opts;
  const url = new URL('/agnesapi', opts.baseUrl);
  url.searchParams.set('video_id', id);
  url.searchParams.set('model_name', opts.model);
  const preview = opts.model === 'agnes-video-3.0-preview';
  const interval = preview ? 10_000 : 2_000;
  let output: string | undefined;
  for (;;) {
    const job = await lookupVideoJob(url.href, opts.apiKey, signal, interval, 180_000, async response => {
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Agnes video lookup failed (HTTP ${response.status}).`);
      }
      return readJob(response, signal);
    }, opts.once);
    if (job.video_id !== undefined && job.video_id !== id) throw new Error('Mismatched Agnes video ID.');
    if (job.status === 'completed') {
      output = job.url;
      break;
    }
    if (['failed', 'cancelled', 'canceled', 'expired'].includes(job.status ?? '')) {
      await opts.update('failed');
      if (opts.once) return;
      const error = knownFailure(new Error('Agnes video generation failed.'), 'upstream_task_failed');
      opts.onTerminalError?.(error);
      throw error;
    }
    if (opts.once) return;
    if (job.status !== 'queued' && job.status !== 'in_progress' && !(preview && job.status === 'pending')) {
      throw new Error('Unknown Agnes video status.');
    }
    await opts.onProgress?.(job.status);
    if (typeof job.progress === 'number' && Number.isFinite(job.progress)) {
      opts.onProgressUpdate?.(Math.max(0, Math.min(99, job.progress)));
    }
    await delay(interval, undefined, { signal });
  }
  await opts.update('succeeded');
  const media = URL.parse(output ?? '');
  if (!media || media.protocol !== 'https:' || media.username || media.password) throw new Error('Invalid Agnes video URL.');
  // Keep the API key off the signed download URL.
  const response = await compatibleFetch(media.href, {
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Agnes video download failed (HTTP ${response.status}).`);
  }
  const buffer = await readBoundedResponse(response, 256 * 1024 * 1024);
  await validateMp4Buffer(buffer, ffmpeg, signal);
  return buffer;
}

export async function generateAgnesVideo(opts: Options, accepted: VideoSubmissions) {
  const payload = videoPayload(opts);
  const signal = AbortSignal.any([AbortSignal.timeout(60 * 60_000), ...(opts.signal ? [opts.signal] : [])]);
  signal.throwIfAborted();
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('Install FFmpeg before generating Agnes videos.');
  const submit = async (rejected: () => void) => {
    const submitSignal = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    const response = await compatibleFetch(new URL('/v1/videos', opts.baseUrl).href, {
      method: 'POST', redirect: 'error', headers: compatHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload), signal: submitSignal,
    });
    if (!response.ok) {
      if (isSubmissionRejected(response.status)) rejected();
      await response.body?.cancel();
      throw new Error(`Agnes video submission failed (HTTP ${response.status}).`);
    }
    const id = (await readJob(response, submitSignal)).video_id;
    if (typeof id !== 'string' || !id.trim()) throw new Error('Agnes did not return a video_id.');
    return id;
  };
  signal.throwIfAborted();
  await opts.beforeDispatch?.();
  signal.throwIfAborted();
  const id = await submitVideoOnce(accepted, opts, 'agnes-video', JSON.stringify(payload), submit);
  return acceptedVideo(opts, accepted, 'agnes-video', id, signal, context => lookupAgnesVideo(context, id, ffmpeg));
}
