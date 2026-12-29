import { knownFailure } from './errors.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { compatibleApiBase, referenceBase, type ReferenceProtocol } from '../../shared/video-references.ts';
import type { ModelDescriptor } from '../../shared/types.ts';
import { canonicalizeVideoMode } from '../../shared/model-capabilities.ts';
import { validateMp4Buffer } from '../media/ffmpeg.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { compatibleFetch, compatHeaders } from './compatible.ts';
import { checkReferenceReview, prepareReferences, referenceBinaries } from './reference-inputs.ts';
import { lookupRunwayVideo } from './runway-video.ts';
import { lookupVideoJob } from './video-lookup.ts';
import { acceptedVideo, isSubmissionRejected, submitVideoOnce, type VideoLookup, type VideoSubmissions } from './video-submission.ts';
import type { VideoGenerationRequest } from './store.ts';

const ratios: Record<string, string[]> = {
  '480p': ['864:496', '496:864', '640:640', '752:560', '560:752', '992:432'],
  '720p': ['1280:720', '720:1280', '960:960', '1112:834', '834:1112', '1470:630'],
  '1080p': ['1920:1080', '1080:1920', '1440:1440', '1664:1248', '1248:1664', '2206:946'],
};
type Options = VideoGenerationRequest & {
  baseUrl: string; apiKey: string; model: string; descriptor: ModelDescriptor; providerId: string;
};
const taskId = /^[A-Za-z0-9_-]{1,256}$/;

async function jobResponse(response: Response, signal: AbortSignal, rejected?: () => void) {
  if (!response.ok) {
    if (isSubmissionRejected(response.status)) rejected?.();
    await response.body?.cancel();
    throw new Error('Reference video request failed (HTTP ' + response.status + ').');
  }
  try {
    const job = JSON.parse((await readBoundedResponse(response, 1024 * 1024)).toString());
    if (typeof job?.id !== 'string' || !taskId.test(job.id)) throw new Error();
    return job as { id: string; status?: string; polling_url?: string };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError')) throw error;
    throw new Error('Invalid reference video response.');
  }
}

export async function generateReferenceVideo(opts: Options, protocol: ReferenceProtocol, tasks: VideoSubmissions) {
  const signal = AbortSignal.any([AbortSignal.timeout(90 * 60_000), ...(opts.signal ? [opts.signal] : [])]);
  signal.throwIfAborted();
  const { descriptor, model, baseUrl, apiKey, providerId, references, referenceImages = [] } = opts;
  const { aspectRatio = '16:9', duration = 5, prompt } = opts;
  const resolution = opts.resolution?.toLowerCase() ?? '720p';
  const base = referenceBase(baseUrl, protocol);
  const runway = protocol === 'runway-reference';
  const ratio = ratios[resolution]?.[['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].indexOf(aspectRatio)];
  if (!references || !base || !ratio || descriptor.id !== model || descriptor.compatible?.protocol !== protocol ||
      !descriptor.capabilities?.durations?.includes(duration) || !prompt.trim() || prompt.length > 10000 ||
      canonicalizeVideoMode(opts.mode) !== 'reference-to-video' || opts.image || opts.lastImage || opts.video || opts.audio ||
      Object.values(opts.extraParams ?? {}).some(v => v !== undefined)) throw new Error('Unsupported reference video settings.');
  checkReferenceReview(descriptor, { id: providerId, name: '', kind: 'openai-compatible', enabled: true, baseUrl, apiKey },
    referenceImages.length, references, opts.referenceReview);
  const ffmpeg = await referenceBinaries();
  const media = await prepareReferences(referenceImages, references, signal);
  const ofType = (kind: string) => media.some(ref => ref.type === kind) ? media.filter(ref => ref.type === kind) : undefined;
  const body = JSON.stringify(runway ? {
    model, duration, ratio, audio: false, promptText: prompt,
    references: ofType('image')?.map(({ uri }) => ({ uri })),
    referenceVideos: ofType('video'), referenceAudio: ofType('audio'),
  } : {
    model, duration, resolution, aspect_ratio: aspectRatio, prompt, task: 'generate', generate_audio: false,
    input_references: media.map(({ type, uri }) => ({ type: type + '_url', [type + '_url']: { url: uri } })),
  });
  const url = base + (runway ? '/text_to_video' : '/videos');
  let wrongRegion = false;
  const order = { ...opts, baseUrl: new URL(compatibleApiBase(baseUrl)).href, signal };
  const id = await submitVideoOnce(tasks, order, protocol, body, async rejected => {
    try {
      signal.throwIfAborted();
      await opts.beforeDispatch?.();
      signal.throwIfAborted();
    } catch (error) {
      rejected();
      throw error;
    }
    const response = await compatibleFetch(url, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
      headers: compatHeaders(apiKey, { 'Content-Type': 'application/json', ...(runway && { 'X-Runway-Version': '2024-11-06' }) }),
    });
    const job = await jobResponse(response, signal, rejected);
    wrongRegion = !runway && job.polling_url !== undefined && job.polling_url !== url + '/' + job.id;
    return job.id;
  });
  return acceptedVideo(order, tasks, protocol, id, signal, async context => {
    if (wrongRegion) throw new Error('Check the configured video region before recovering this task.');
    return lookupReferenceVideo(context, protocol, id, ffmpeg);
  });
}

export async function lookupReferenceVideo(opts: VideoLookup, protocol: ReferenceProtocol, id: string, ffmpeg: string) {
  const base = referenceBase(opts.baseUrl, protocol);
  if (!base || !taskId.test(id)) throw new Error('Invalid reference video task.');
  const { signal, apiKey } = opts;
  if (protocol === 'runway-reference') {
    if (!opts.once) await delay(5000, undefined, { signal });
    return lookupRunwayVideo({ ...opts, baseUrl: base }, id, ffmpeg, true);
  }
  const url = base + '/videos/' + id;
  for (;;) {
    if (!opts.once) await delay(10_000, undefined, { signal });
    const job = await lookupVideoJob(url, apiKey, signal, 10_000, 60_000, res => jobResponse(res, signal), opts.once);
    if (job.id !== id || (job.polling_url !== undefined && job.polling_url !== url)) throw new Error('Mismatched video task.');
    if (job.status === 'completed') break;
    if (['failed', 'cancelled', 'expired'].includes(job.status ?? '')) {
      await opts.update('failed');
      if (opts.once) return;
      const error = knownFailure(new Error('Reference video generation failed, expired or was cancelled.'), 'upstream_task_failed');
      opts.onTerminalError?.(error);
      throw error;
    }
    if (job.status !== 'pending' && job.status !== 'in_progress') throw new Error('Unknown reference video status.');
    if (opts.once) return;
    await opts.onProgress?.(job.status);
  }
  await opts.update('succeeded');
  const result = await compatibleFetch(url + '/content', {
    redirect: 'error', headers: compatHeaders(apiKey), signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
  });
  if (!result.ok) {
    await result.body?.cancel();
    throw new Error('Reference video download failed.');
  }
  const bytes = await readBoundedResponse(result, 256 * 1024 * 1024);
  await validateMp4Buffer(bytes, ffmpeg, signal, false, { selfContained: true });
  return bytes;
}
