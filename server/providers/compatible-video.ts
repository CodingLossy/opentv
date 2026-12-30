import { runwayProviderId, runwayUrl } from '../../shared/runway.ts';
import { compatibleApiBase, referenceProtocol } from '../../shared/video-references.ts';
import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validateProviderMediaInput } from '../media/validate-media.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { lookupVideoJob } from './video-lookup.ts';
import { acceptedVideo, forgetFailedVideo, videoChannelHash, type VideoLookup, isSubmissionRejected, submitVideoOnce, videoForm, type VideoSubmissions } from './video-submission.ts';
import { compatibleVideoProtocol, compatibleVideoResolution, unsupportedRunwayRatio } from '../../shared/compatible-provider.ts';
import type { VideoOrderUpdate } from './media-recovery.ts';
import type { ModelDescriptor, VideoOrder, ProviderConfig } from '../../shared/types.ts';
import { isCompatibleVideoEdit, NodeValidationError, normalizeVideoMode, validationMessage } from '../../shared/node-validation.ts';
import { canonicalizeVideoMode } from '../../shared/model-capabilities.ts';
import { resolveMediaBinaries, validateMp4Buffer, validateMp4File } from '../media/ffmpeg.ts';
import { compatibleErrorDetail, compatibleFetch, compatHeaders, generateArkVideo, lookupArkVideo, readCompatibleImage } from './compatible.ts';
import { knownFailure, MissingProviderCredentialsError, VideoRecoveryAccessError } from './errors.ts';
import { readErrorBody } from './error-body.ts';
import type { VideoGenerationRequest } from './video-request.ts';

type Options = VideoGenerationRequest & { channel?: ProviderConfig; baseUrl: string; model: string; apiKey?: string; descriptor?: ModelDescriptor };
type Job = { id?: string; status?: string; progress?: number; error?: unknown };

function videoSize(ratio = '16:9', resolution = '720p') {
  const side = /^(480|720|1080|1440|2160)p$/i.exec(resolution)?.[1];
  const dimensions = /^(\d{1,2}):(\d{1,2})$/.exec(ratio === 'auto' ? '16:9' : ratio);
  if (!side || !dimensions || !Number(dimensions[1]) || !Number(dimensions[2])) {
    throw new Error('Unsupported compatible video size.');
  }
  const w = Number(dimensions[1]), h = Number(dimensions[2]);
  const scale = Number(side) / Math.min(w, h);
  return Math.round(w * scale / 2) * 2 + 'x' + Math.round(h * scale / 2) * 2;
}

function requestMode(opts: VideoGenerationRequest) {
  return opts.mode ? canonicalizeVideoMode(opts.mode)
    : opts.image ? 'image-to-video' : opts.referenceImages?.length ? 'reference-to-video' : 'text-to-video';
}

// Both workflow preflight and submission validate the resolved model against the
// saved mode. Only direct styles belong to the edit route, even when the merged
// workflow references include locked characters.
export function compatibleEditRequest(model: ModelDescriptor, opts: VideoGenerationRequest) {
  const edit = 'video-to-video';
  const raw = opts.nodeMode ?? opts.mode;
  const inferred = !raw?.trim() && isCompatibleVideoEdit({}, model, Boolean(opts.video));
  const mode = !opts.mode?.trim() && inferred ? edit : requestMode(opts);
  const saved = inferred ? edit : canonicalizeVideoMode(raw);
  if (!opts.videoEditInputs && mode !== edit && saved !== edit) {
    if ((!raw?.trim() && opts.video && model.compatible?.protocol === 'openai-videos') ||
        (model.supportedModes?.includes(edit) && (opts.video || !mode || !model.supportedModes.includes(mode)))) {
      throw new NodeValidationError('Conflicting video edit mode.');
    }
    return;
  }
  if (mode !== edit || (raw?.trim() && saved !== edit) || normalizeVideoMode(edit, model.id) !== edit) {
    throw new NodeValidationError('Conflicting video edit mode.');
  }
  if (!isCompatibleVideoEdit({ mode: raw }, model, Boolean(opts.video))) {
    throw new NodeValidationError('Compatible video model does not support video-to-video.');
  }
  const inputs = opts.videoEditInputs;
  if (!opts.video || (inputs && inputs.videos !== 1) || inputs?.audio || opts.audio || opts.image || opts.lastImage) {
    throw new NodeValidationError('Video editing requires one source video without an audio track input.');
  }
  const styles = inputs?.styles ?? opts.referenceImages ?? [];
  if (inputs?.missingStyle || (styles.length && (!model.compatible?.declared?.supportsVideoEditImages ||
      !model.supportsReferenceImages || styles.length > (model.capabilities?.maxInputImages ?? 0)))) {
    throw new NodeValidationError('Compatible video model does not support these style images.', 'video_ref_unsupported');
  }
  checkVideoParameters(opts, NodeValidationError);
  return { ...opts, mode: edit, video: opts.video, referenceImages: styles, duration: undefined,
    resolution: undefined, useModelResolution: false, generateAudio: undefined };
}

function checkVideoParameters(opts: VideoGenerationRequest, ValidationError: new (message: string) => Error = Error) {
  if (Object.values(opts.extraParams ?? {}).some(value => value !== undefined)) {
    throw new ValidationError('Compatible video does not support extra parameters such as seed or negative prompt.');
  }
}

const maxSourceBytes = 256 * 1024 * 1024;

function checkSourceHeader(bytes: Buffer, size: number) {
  if (size > maxSourceBytes || bytes.toString('latin1', 4, 8) !== 'ftyp' ||
      !/^(iso.|mp4.|avc1|M4V |dash)$/.test(bytes.toString('latin1', 8, 12))) {
    throw new NodeValidationError('Select a source MP4 up to 256 MiB.');
  }
}

async function sourceVideo(input: string | Buffer, ffmpeg: string, signal: AbortSignal, sources?: Map<string, Blob>) {
  if (typeof input !== 'string') {
    checkSourceHeader(input, input.length);
    await validateMp4Buffer(input, ffmpeg, signal, true, { selfContained: true });
    return input;
  }
  if (/^(?:https?:|data:)/i.test(input.trim())) throw new NodeValidationError('Video editing requires a local MP4.');
  const file = resolve(input);
  const info = await stat(file).catch(() => { throw new NodeValidationError('Cannot read source video.'); });
  if (!info.isFile() || info.size > maxSourceBytes) throw new NodeValidationError('Select a source MP4 up to 256 MiB.');
  // A file-backed Blob checks for changes on each read, including during multipart upload.
  const checked = sources?.get(file);
  let blob: Blob;
  let header: Buffer;
  try {
    blob = checked ?? await openAsBlob(file, { type: 'video/mp4' });
    header = Buffer.from(await blob.slice(0, 12).arrayBuffer());
  } catch {
    throw new NodeValidationError('Cannot read source video.');
  }
  checkSourceHeader(header, blob.size);
  if (!checked) {
    await validateMp4File(file, ffmpeg, signal, true, { selfContained: true });
    sources?.set(file, blob);
  }
  return blob;
}

const frameInputError = 'Check video inputs. Supply one first frame or a separate set of reference images.';

// The workflow includes the direct first frame in the merged reference list.
function hasExtraFrame({ image, referenceImages }: Pick<VideoGenerationRequest, 'image' | 'referenceImages'>) {
  return referenceImages?.some(ref => ref !== image);
}

function videoInputs(opts: Options) {
  const refs = opts.referenceImages ?? [];
  const mode = requestMode(opts);
  if (mode === 'video-to-video' && opts.video) {
    return { video: opts.video, field: 'reference_images', images: refs };
  }
  if (opts.lastImage || opts.audio || opts.video) {
    throw new Error('Compatible text-to-video and image inputs cannot include end frames, video or audio inputs.');
  }
  const model = opts.descriptor;
  if (!mode || (model && !model.supportedModes?.includes(mode))) {
    throw new Error(`Compatible video model does not support ${mode}.`);
  }
  if (mode === 'text-to-video' && !opts.image && !refs.length) return;
  if (!model) throw new Error('Missing compatible video model.');
  if (mode === 'image-to-video' && opts.image && !hasExtraFrame(opts)) {
    return { field: 'input_reference', images: [opts.image] };
  }
  if (mode === 'reference-to-video' && !opts.image && refs.length) {
    const max = model.capabilities?.maxInputImages ?? 1;
    if (refs.length > max) throw new Error(`Compatible video accepts at most ${max} reference images.`);
    return { field: 'reference_images', images: refs };
  }
  throw new Error(frameInputError);
}

// Header-only preflight and multipart construction enforce the same image contract.
async function videoImages(images: (string | Buffer)[], signal: AbortSignal, edit: boolean,
  form?: ReturnType<typeof videoForm>, field = 'reference_images') {
  const InputError = edit ? NodeValidationError : Error;
  let total = 0;
  for (const [index, input] of images.entries()) {
    signal.throwIfAborted();
    if (!form && typeof input === 'string' && input.startsWith('__planned_image__:')) continue;
    const source = await readCompatibleImage(input, !form, edit);
    if (typeof source === 'string') {
      const url = new URL(source);
      if (url.protocol !== 'https:' || url.username || url.password) throw new InputError('Use an HTTPS image URL without credentials.');
      form?.append(field, source);
      continue;
    }
    const { bytes, format, size } = source;
    if (!['jpeg', 'png', 'webp'].includes(format)) throw new InputError('Use JPEG, PNG or WebP video inputs.');
    total += size;
    if (total > 64 * 1024 * 1024) throw new InputError('Compatible video inputs exceed 64 MiB.');
    if (edit && form) await validateProviderMediaInput(input, 'image', { signal });
    form?.append(field, bytes, `input-${index + 1}.${format}`, `image/${format}`);
  }
}

export async function validateCompatibleEdit(edit: NonNullable<ReturnType<typeof compatibleEditRequest>>,
  signal = new AbortController().signal) {
  signal.throwIfAborted();
  await videoImages(edit.referenceImages, signal, true);
  const { ffmpeg } = await resolveMediaBinaries();
  signal.throwIfAborted();
  if (!ffmpeg) throw new NodeValidationError('Install FFmpeg before generating compatible videos.');
  if (typeof edit.video === 'string' && edit.video.startsWith('__planned_video__:')) return;
  await sourceVideo(edit.video, ffmpeg, signal, edit.videoEditInputs?.sources);
}

async function videoPayload(opts: Options, ffmpeg: string, signal: AbortSignal) {
  const inputs = videoInputs(opts);
  if (!inputs?.video) checkVideoParameters(opts);
  if (!opts.prompt.trim() || (!inputs?.video && opts.duration !== undefined && (!Number.isInteger(opts.duration) || opts.duration <= 0))) {
    throw new Error('Compatible video requires a prompt and a positive whole number of seconds.');
  }
  // Edits inherit the clip's timing and dimensions. Creation-only controls do not belong on this route.
  const fields = inputs?.video ? { model: opts.model, prompt: opts.prompt } : {
    model: opts.model, prompt: opts.prompt,
    seconds: opts.duration === undefined ? undefined : String(opts.duration),
    size: videoSize(opts.aspectRatio, opts.resolution),
    generate_audio: opts.descriptor?.compatible?.audioControl === 'toggle' ? opts.generateAudio : undefined,
  };
  if (!inputs) {
    const body = JSON.stringify(fields);
    return { body, identity: body };
  }
  const form = videoForm();
  for (const [name, value] of Object.entries(fields)) if (value !== undefined) form.append(name, String(value));
  if (inputs.video) {
    const source = await sourceVideo(inputs.video, ffmpeg, signal, opts.videoEditInputs?.sources);
    if (Buffer.isBuffer(source)) form.append('video', source, 'source.mp4', 'video/mp4');
    else {
      try {
        await form.appendFile('video', source, 'source.mp4', signal);
      } catch {
        signal.throwIfAborted();
        throw new NodeValidationError('Cannot read source video.');
      }
    }
  }
  await videoImages(inputs.images, signal, !!inputs.video, form, inputs.field);
  return form.payload();
}

const terminalStatuses = new Set(['failed', 'cancelled', 'canceled', 'expired']);

function terminalFailure(job: Job, opts: Pick<Options, 'apiKey' | 'onTerminalError'>, accepted = true): never {
  const error = knownFailure(new Error(`Compatible video failed. ${compatibleErrorDetail(job, opts.apiKey)}`),
    accepted ? 'upstream_task_failed' : 'upstream_rejected');
  opts.onTerminalError?.(error);
  throw error;
}

async function readJob(response: Response, opts: Pick<Options, 'signal' | 'apiKey'>, rejected?: () => Promise<void>): Promise<Job> {
  if (!response.ok) {
    const detail = compatibleErrorDetail(await readErrorBody(response), opts.apiKey);
    if (isSubmissionRejected(response.status)) await rejected?.();
    throw new Error(`Compatible video failed (HTTP ${response.status}) ${detail}`);
  }
  const job = await response.json().catch(error => {
    opts.signal?.throwIfAborted();
    if (error instanceof TypeError && error.cause) throw error;
    throw new Error('Invalid compatible video response.');
  }) as Job;
  if (!job || typeof job !== 'object') throw new Error('Invalid compatible video response.');
  return job;
}

async function download(url: string, apiKey: string | undefined, signal: AbortSignal) {
  // Fetch strips Authorization on cross-origin redirects to signed media URLs.
  const response = await compatibleFetch(url, {
    headers: compatHeaders(apiKey), signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Compatible video download failed (HTTP ${response.status}).`);
  }
  return readBoundedResponse(response, 256 * 1024 * 1024);
}

export function assertCompatibleFrameMode(model: ModelDescriptor,
  inputs: Pick<VideoGenerationRequest, 'mode' | 'frameIssue' | 'aspectRatio' | 'image' | 'referenceImages'>) {
  const { mode, frameIssue: issue, aspectRatio } = inputs;
  if (model.compatible?.protocol === 'openai-videos' && mode === 'image-to-video' && inputs.image && hasExtraFrame(inputs)) {
    throw new NodeValidationError(frameInputError, 'video_frame_reference_conflict');
  }
  if (model.compatible?.protocol === 'sync-lipsync' && canonicalizeVideoMode(mode) !== 'lipsync') {
    throw new NodeValidationError(validationMessage('video_lipsync_model_conflict', 'en-US'), 'video_lipsync_model_conflict');
  }
  if (canonicalizeVideoMode(mode) === 'upscale' && !model.supportedModes?.includes('upscale')) {
    throw new NodeValidationError(validationMessage('video_upscale_unsupported', 'en-US'), 'video_upscale_unsupported');
  }
  if (canonicalizeVideoMode(mode) !== 'first-last-frame') {
    if (model.compatible?.protocol !== 'runway-video') return;
    throw new NodeValidationError(validationMessage('video_flf_mode_required', 'en-US'), 'video_flf_mode_required');
  }
  if (!model.supportsFirstLastFrame || !model.supportedModes?.includes('first-last-frame')) {
    throw new Error('Compatible video model does not support first-last-frame.');
  }
  if (unsupportedRunwayRatio(model, aspectRatio)) throw new NodeValidationError('Unsupported Runway aspect ratio. Choose 16:9 or 9:16.');
  if (model.compatible?.protocol === 'runway-video' && issue) {
    throw new NodeValidationError(validationMessage(issue, 'en-US'), issue);
  }
}

export async function generateCompatibleVideo(opts: Options & { providerId: string; descriptor: ModelDescriptor }, tasks: VideoSubmissions) {
  const protocol = compatibleVideoProtocol(opts.providerId, opts.baseUrl, opts.model, opts.descriptor.compatible?.declared?.protocol);
  const model = opts.descriptor;
  if (!opts.apiKey?.trim()) throw new MissingProviderCredentialsError('Compatible video API key is missing.');
  if (model.available === false || model.modality !== 'video' || protocol === 'unsupported' || model.compatible?.protocol !== protocol) {
    throw new Error('Unsupported compatible video protocol or model.');
  }
  const edit = compatibleEditRequest(model, opts);
  if (edit) {
    await opts.onQueueState?.({ status: 'running', reason: 'direct' });
    return submitOpenAIVideo({ ...opts, ...edit, model: opts.model }, tasks);
  }
  if (opts.generateAudio !== undefined && typeof opts.generateAudio !== 'boolean') {
    throw new Error('Video generateAudio must be a boolean.');
  }
  await opts.onQueueState?.({ status: 'running', reason: 'direct' });
  if (protocol === 'runway-video-upscale' || protocol === 'openrouter-video-upscale') {
    return (await import('./video-upscale.ts')).upscaleVideo({ ...opts, apiKey: opts.apiKey }, tasks);
  }
  if (opts.videoReview || opts.mode === 'upscale') throw new NodeValidationError(validationMessage('video_upscale_unsupported', 'en-US'), 'video_upscale_unsupported');
  if (protocol === 'sync-lipsync') {
    const { generateSyncVideo } = await import('./lipsync.ts');
    return generateSyncVideo({ ...opts, apiKey: opts.apiKey }, tasks);
  }
  const caps = model.capabilities;
  const resolution = opts.useModelResolution ? compatibleVideoResolution(model) ?? opts.resolution : opts.resolution;
  const duration = protocol === 'runway-video' && (opts.useModelDuration || opts.duration === undefined)
    ? caps?.defaultDuration : opts.duration;
  // Record the selected specification at the same boundary as the actual POST.
  const request = {
    ...opts, duration, resolution, apiKey: opts.apiKey,
    // Older canvases can retain the audio toggle after switching to a silent model.
    generateAudio: model.supportsAudioOutput ? opts.generateAudio : undefined,
    beforeDispatch: async () => opts.beforeDispatch?.(undefined, { durationSec: duration, resolution }),
  };
  if (referenceProtocol(protocol)) {
    const { generateReferenceVideo } = await import('./reference-video.ts');
    return generateReferenceVideo(request, protocol, tasks);
  }
  if (opts.referenceReview || opts.references && (opts.references.links.length || opts.references.videos.length || opts.references.audio.length)) {
    throw new Error('Unsupported reference video protocol.');
  }
  if (protocol === 'ark-video') {
    const mode = opts.mode ? canonicalizeVideoMode(opts.mode) : opts.lastImage ? 'first-last-frame' :
      opts.image ? 'image-to-video' : opts.referenceImages?.length ? 'reference-to-video' : 'text-to-video';
    if (!mode || !model.supportedModes?.includes(mode) ||
        (mode === 'reference-to-video' && (opts.referenceImages?.length ?? 0) > (caps?.maxInputImages ?? Infinity))) {
      throw new Error('Ark model does not support these video inputs.');
    }
    return generateArkVideo(request, tasks);
  }
  if (protocol === 'runway-video') {
    assertCompatibleFrameMode(model, { ...opts, mode: opts.mode ?? 'first-last-frame' });
    const { generateRunwayVideo } = await import('./runway-video.ts');
    return generateRunwayVideo(request, tasks);
  }
  if (protocol === 'agnes-video') {
    const { generateAgnesVideo } = await import('./agnes-video.ts');
    return generateAgnesVideo(request, tasks);
  }
  return submitOpenAIVideo(request, tasks);
}

export async function generateOpenAIVideo(opts: Options, tasks: VideoSubmissions = new Map()) {
  const edit = opts.descriptor && compatibleEditRequest(opts.descriptor, opts);
  if (!edit && canonicalizeVideoMode(opts.mode) === 'video-to-video') throw new Error('Missing compatible video model.');
  return submitOpenAIVideo(edit ? { ...opts, ...edit, model: opts.model } : opts, tasks);
}

async function submitOpenAIVideo(opts: Options, tasks: VideoSubmissions) {
  const timeout = AbortSignal.timeout(90 * 60_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('Install FFmpeg before generating compatible videos.');
  const { body, identity } = await videoPayload(opts, ffmpeg, signal);
  const url = compatibleApiBase(opts.baseUrl).trim().replace(/\/+$/, '') + '/videos';
  const headers = compatHeaders(opts.apiKey, typeof body === 'string' ? { 'Content-Type': 'application/json' } : {});
  const replacement = opts.editReplacement;
  const channel = replacement && videoChannelHash(opts.providerId ?? '', 'openai-videos', opts.baseUrl, opts.apiKey);
  const attempt = channel && replacement?.attempts?.[channel];
  // Keep submitVideoOnce keyed by the original confirmation, independent of draft edits.
  if (opts.idempotencyKey) {
    const key = attempt ? opts.idempotencyKey + ':' + attempt : opts.idempotencyKey;
    headers['Idempotency-Key'] = createHash('sha256').update(key).digest('hex');
  }
  signal.throwIfAborted();
  await opts.beforeDispatch?.();
  signal.throwIfAborted();
  let job: Job | undefined;
  const edit = canonicalizeVideoMode(opts.mode) === 'video-to-video';
  const id = await submitVideoOnce(tasks, opts, 'openai-videos', identity, async rejected => {
    const submitSignal = AbortSignal.any([signal, AbortSignal.timeout(edit ? 300_000 : 60_000)]);
    job = await readJob(await compatibleFetch(edit ? url + '/edits' : url, {
      method: 'POST', headers, body, redirect: 'error', signal: submitSignal,
    }), { ...opts, signal: submitSignal }, async () => {
      rejected();
      if (channel) await replacement?.rejected(channel);
    });
    const id = job.id;
    if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..') {
      if (job.error || terminalStatuses.has(job.status ?? '')) terminalFailure(job, opts, false);
      throw new Error('Missing or invalid video job ID.');
    }
    return id;
  });
  return acceptedVideo(opts, tasks, 'openai-videos', id, signal, context => lookupOpenAIVideo(context, id, ffmpeg, edit, job));
}

async function lookupOpenAIVideo(opts: VideoLookup, id: string, ffmpeg: string, edit: boolean, job?: Job) {
  const { signal } = opts;
  const url = compatibleApiBase(opts.baseUrl).trim().replace(/\/+$/, '') + '/videos';
  const statusUrl = url + '/' + encodeURIComponent(id);
  for (;;) {
    if (job) {
      if (job.id !== undefined && job.id !== id) throw new Error('Mismatched compatible video job ID.');
      if (terminalStatuses.has(job.status ?? '')) {
        await opts.update('failed');
        if (opts.once) return;
        terminalFailure(job, opts);
      }
      if (job.error) throw knownFailure(new Error(`Compatible video failed. ${compatibleErrorDetail(job, opts.apiKey)}`), 'upstream_task_failed');
      if (job.status === 'completed') break;
      if (opts.once) return;
      if (job.status !== 'queued' && job.status !== 'in_progress') throw new Error('Unknown compatible video job status.');
      await opts.onProgress?.(job.status);
      if (typeof job.progress === 'number' && Number.isFinite(job.progress)) {
        opts.onProgressUpdate?.(Math.max(0, Math.min(99, job.progress)));
      }
      await delay(3000, undefined, { signal });
    }
    job = await lookupVideoJob(statusUrl, opts.apiKey, signal, 3000, 60_000, response => readJob(response, opts), opts.once);
  }
  await opts.update('succeeded');
  const buffer = await download(statusUrl + '/content', opts.apiKey, signal);
  await validateMp4Buffer(buffer, ffmpeg, signal, false, { selfContained: edit });
  return buffer;
}

// A recovery is a single status check, never catalog resolution or a new submission.
// Signed URLs expire, so Agnes, Ark and Runway fetch a fresh URL even for settled tasks.
export async function recoverCompatibleVideo(
  order: VideoOrder, provider: ProviderConfig | undefined, tasks: VideoSubmissions, update: VideoOrderUpdate, signal?: AbortSignal,
) {
  const { compatible, taskId, take } = order;
  const model = take.modelId;
  const direct = provider?.kind === 'runway' && provider.id === runwayProviderId && provider.baseUrl === runwayUrl &&
    compatible?.protocol === 'runway-video-upscale';
  if (!compatible || compatible.protocol === 'fal-video' || !provider?.enabled || provider.id !== compatible.providerId || (!direct && provider.kind !== 'openai-compatible') || !provider.baseUrl || !provider.apiKey?.trim() ||
      !model || provider.id !== take.providerId || compatibleVideoProtocol(provider.id, provider.baseUrl, model,
        referenceProtocol(compatible.protocol)
          ? provider.customModels?.find(m => m.id === model && m.compatible?.source === 'manual')?.compatible?.declared?.protocol
          : compatible.protocol === 'imagineart-video' ? undefined : compatible.protocol) !== compatible.protocol ||
      videoChannelHash(provider.id, compatible.protocol, provider.baseUrl, provider.apiKey) !== order.accountHash ||
      typeof taskId !== 'string' || !taskId.trim() || taskId === '.' || taskId === '..') {
    throw new VideoRecoveryAccessError(403);
  }
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('Install FFmpeg before generating compatible videos.');
  signal?.throwIfAborted();
  const opts: VideoLookup = {
    baseUrl: provider.baseUrl, apiKey: provider.apiKey, model, signal: signal ?? new AbortController().signal,
    once: true,
    update: async (status, cost, upscaleNeedsReview, failureMessage) => {
      if (status === 'failed') forgetFailedVideo(tasks, order.accountHash, taskId);
      if (upscaleNeedsReview) await update(status, undefined, true);
      else if (order.status !== status) await update(status, cost, undefined, failureMessage);
    },
  };
  if (compatible.protocol === 'openrouter-video-upscale' || compatible.protocol === 'runway-video-upscale') {
    return (await import('./video-upscale.ts')).lookupUpscale(opts, taskId, take, compatible.source);
  }
  if (compatible.protocol === 'sync-lipsync') {
    const { lookupSyncVideo } = await import('./lipsync.ts');
    return lookupSyncVideo(opts, taskId, ffmpeg, take.durationSec);
  }
  if (referenceProtocol(compatible.protocol)) {
    const { lookupReferenceVideo } = await import('./reference-video.ts');
    return lookupReferenceVideo(opts, compatible.protocol, taskId, ffmpeg);
  }
  if (compatible.protocol === 'ark-video') return lookupArkVideo(opts, taskId, ffmpeg);
  if (compatible.protocol === 'runway-video') {
    const { lookupRunwayVideo } = await import('./runway-video.ts');
    return lookupRunwayVideo(opts, taskId, ffmpeg);
  }
  if (compatible.protocol === 'agnes-video') {
    const { lookupAgnesVideo } = await import('./agnes-video.ts');
    return lookupAgnesVideo(opts, taskId, ffmpeg);
  }
  return lookupOpenAIVideo(opts, taskId, ffmpeg, take.mode === 'video-to-video', order.status === 'succeeded' ? { status: 'completed' } : undefined);
}
