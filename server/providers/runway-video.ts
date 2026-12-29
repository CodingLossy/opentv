import { knownFailure } from './errors.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { compatibleApiBase } from '../../shared/video-references.ts';
import { compatibleVideoProtocol, runwayFrameCapabilities } from '../../shared/compatible-provider.ts';
import { canonicalizeVideoMode } from '../../shared/model-capabilities.ts';
import type { ModelDescriptor } from '../../shared/types.ts';
import { resolveMediaBinaries, validateMp4Buffer } from '../media/ffmpeg.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { compatHeaders, compatibleFetch, readCompatibleImage } from './compatible.ts';
import type { VideoGenerationRequest } from './store.ts';
import { lookupVideoJob } from './video-lookup.ts';
import { acceptedVideo, isSubmissionRejected, submitVideoOnce, type VideoLookup, type VideoSubmissions } from './video-submission.ts';

type Options = VideoGenerationRequest & {
  model: string; providerId: string; descriptor: ModelDescriptor; baseUrl: string; apiKey: string;
};

async function frameUri(input: string | Buffer) {
  const image = await readCompatibleImage(input);
  if (typeof image === 'string') {
    const url = new URL(image);
    if (url.protocol !== 'https:' || url.username || url.password || image.length < 13 || image.length > 2048) {
      throw new Error('Invalid Runway frame URL.');
    }
    return image;
  }
  const { bytes, format } = image;
  if (!['png', 'jpeg', 'webp'].includes(format)) throw new Error('Use PNG, JPEG or WebP frames.');
  const prefix = `data:image/${format};base64,`;
  if (prefix.length + Math.ceil(bytes.length / 3) * 4 > 5 * 1024 * 1024) {
    throw new Error('Runway frame data URI exceeds 5 MiB.');
  }
  return prefix + bytes.toString('base64');
}

async function framePayload(opts: Options) {
  const { model, descriptor, image, lastImage, duration, prompt } = opts;
  if (compatibleVideoProtocol(opts.providerId, opts.baseUrl, model) !== 'runway-video' ||
      descriptor.id !== model || descriptor.providerId !== opts.providerId ||
      (descriptor.capabilities?.maxInputImages ?? 0) < 2) {
    throw new Error('Unsupported Runway frame model.');
  }
  if (!image || !lastImage || (opts.mode && canonicalizeVideoMode(opts.mode) !== 'first-last-frame') ||
      opts.referenceImages?.some(ref => ref !== image && ref !== lastImage) ||
      opts.video || opts.audio || opts.generateAudio || Object.values(opts.extraParams ?? {}).some(v => v !== undefined)) {
    throw new Error('Runway requires a first and last frame without other inputs.');
  }
  const aspect = opts.aspectRatio ?? '16:9';
  const caps = runwayFrameCapabilities();
  const resolution = opts.resolution?.toLowerCase() ?? caps.defaultResolution;
  if (!duration || !caps.durations.includes(duration) || !caps.aspectRatios.includes(aspect) ||
      !caps.resolutions.includes(resolution) || prompt.length > 1000) {
    throw new Error('Unsupported Runway duration, size or prompt length.');
  }
  const dimensions = resolution === '720p' ? [1280, 720] : [1920, 1080];
  const ratio = (aspect === '16:9' ? dimensions : dimensions.reverse()).join(':');
  return JSON.stringify({
    model, ratio, duration, audio: false, promptText: prompt.trim() || undefined,
    promptImage: [{ position: 'first', uri: await frameUri(image) }, { position: 'last', uri: await frameUri(lastImage) }],
  });
}

const version = { 'X-Runway-Version': '2024-11-06' };
const taskId = /^[a-zA-Z0-9_-]+$/;

async function task(response: Response, signal: AbortSignal, rejected?: () => void) {
  if (!response.ok) {
    if (isSubmissionRejected(response.status)) rejected?.();
    await response.body?.cancel();
    throw new Error(`Runway task failed (HTTP ${response.status}).`);
  }
  const job = await response.json().catch(error => {
    signal.throwIfAborted();
    if (error instanceof DOMException && error.name === 'TimeoutError') throw error;
    if (error instanceof TypeError && error.cause) throw error;
    throw new Error('Invalid Runway task response.');
  });
  if (typeof job?.id !== 'string' || !taskId.test(job.id)) throw new Error('Invalid Runway task ID.');
  return job as { id: string; status?: string; output?: unknown };
}

export async function generateRunwayVideo(opts: Options, tasks: VideoSubmissions) {
  const signal = AbortSignal.any([AbortSignal.timeout(90 * 60_000), ...(opts.signal ? [opts.signal] : [])]);
  signal.throwIfAborted();
  const body = await framePayload(opts);
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('Install FFmpeg before generating Runway videos.');
  // Equivalent spellings of the same origin must share the uncertain-submission guard.
  const base = new URL(compatibleApiBase(opts.baseUrl)).href.replace(/\/+$/, '');
  signal.throwIfAborted();
  await opts.beforeDispatch?.();
  signal.throwIfAborted();
  const id = await submitVideoOnce(tasks, { ...opts, baseUrl: base }, 'runway-video', body, async rejected => {
    const response = await compatibleFetch(base + '/image_to_video', {
      method: 'POST', headers: compatHeaders(opts.apiKey, { ...version, 'Content-Type': 'application/json' }),
      body, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    });
    return (await task(response, signal, rejected)).id;
  });
  return acceptedVideo(opts, tasks, 'runway-video', id, signal, context => lookupRunwayVideo(context, id, ffmpeg));
}

export async function lookupRunwayVideo(opts: VideoLookup, id: string, ffmpeg: string, reference = false) {
  if (!taskId.test(id)) throw new Error('Invalid Runway task ID.');
  const { signal } = opts;
  const statusUrl = new URL(compatibleApiBase(opts.baseUrl)).href.replace(/\/+$/, '') + '/tasks/' + id;
  for (;;) {
    const job = await lookupVideoJob(statusUrl, opts.apiKey, signal, 5000, 60_000,
      response => task(response, signal), opts.once, version);
    if (job.id !== id) throw new Error('Mismatched Runway task ID.');
    if (job.status === 'SUCCEEDED') {
      await opts.update('succeeded');
      const output = Array.isArray(job.output) ? job.output[0] : undefined;
      const url = typeof output === 'string' && URL.parse(output);
      if (reference) {
        const { publicMedia, referenceDownloadError } = await import('./reference-inputs.ts');
        if (!url) throw referenceDownloadError('UNSAFE_URL');
        const bytes = await publicMedia(url.href, 256 * 1024 * 1024, signal, true);
        try {
          await validateMp4Buffer(bytes, ffmpeg, signal, false, { selfContained: true });
        } catch {
          signal.throwIfAborted();
          throw referenceDownloadError();
        }
        return bytes;
      }
      if (!url || url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid Runway output URL.');
      const response = await compatibleFetch(url.href, {
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Runway download failed (HTTP ${response.status}).`);
      }
      const buffer = await readBoundedResponse(response, 256 * 1024 * 1024);
      await validateMp4Buffer(buffer, ffmpeg, signal);
      return buffer;
    }
    if (job.status === 'FAILED' || job.status === 'CANCELLED') {
      await opts.update('failed');
      if (opts.once) return;
      const error = knownFailure(new Error('Runway video generation failed or was cancelled.'), 'upstream_task_failed');
      opts.onTerminalError?.(error);
      throw error;
    }
    if (job.status !== 'PENDING' && job.status !== 'THROTTLED' && job.status !== 'RUNNING') {
      throw new Error('Unknown Runway task status.');
    }
    if (opts.once) return;
    await opts.onProgress?.(job.status);
    await delay(5000, undefined, { signal });
  }
}
