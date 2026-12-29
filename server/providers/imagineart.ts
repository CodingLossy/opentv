import { knownFailure } from './errors.ts';
import { imagineArtBaseUrl } from './imagineart-config.ts';
import { hash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sanitizeProviderErrorMessage } from '../../shared/provider-errors.ts';
import type { ModelDescriptor, ModelModality } from '../../shared/types.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { compatibleFetch } from './compatible.ts';
import { readErrorBody } from './error-body.ts';
import type { VideoReceipt } from './media-recovery.ts';
import { acceptedVideo, isSubmissionRejected, submitVideoOnce, type VideoLookup, type VideoSubmissions } from './video-submission.ts';

export type ImagineArtFetcher = (url: string, init: RequestInit) => Promise<Response>;

export { DEFAULT_IMAGINEART_BASE_URL, imagineArtBaseUrl } from './imagineart-config.ts';

interface ImagineArtInputSpec {
  name: string;
  kind?: string;
  required?: boolean;
  values?: string[] | null;
}
interface ImagineArtModelRow { id?: string; type?: string; inputs?: ImagineArtInputSpec[] }

const CATALOG_TTL_MS = 15 * 60_000;
// Catalog + input schemas cached per connection, so a preview or a second
// instance cannot overwrite another connection's schemas. The API rejects
// unknown input fields with 400, so generation filters to these.
let cachedCatalog: {
  key: string;
  fetchedAt: number;
  models: ModelDescriptor[];
  specs: Map<string, ImagineArtInputSpec[]>;
} | null = null;
const SPECS_CACHE_LIMIT = 8;
const specsByConnection = new Map<string, { fetchedAt: number; specs: Map<string, ImagineArtInputSpec[]> }>();

function freshSpecs(key: string) {
  const entry = specsByConnection.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.fetchedAt >= CATALOG_TTL_MS) {
    specsByConnection.delete(key);
    return undefined;
  }
  return entry;
}

function rememberSpecs(key: string, specs: Map<string, ImagineArtInputSpec[]>, fetchedAt: number) {
  for (const [other, entry] of specsByConnection) {
    if (Date.now() - entry.fetchedAt >= CATALOG_TTL_MS) specsByConnection.delete(other);
  }
  specsByConnection.delete(key);
  specsByConnection.set(key, { fetchedAt, specs });
  while (specsByConnection.size > SPECS_CACHE_LIMIT) {
    const oldest = specsByConnection.keys().next().value;
    if (oldest === undefined) break;
    specsByConnection.delete(oldest);
  }
}

function headers(apiKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, 'User-Agent': 'OpenTV/1.0', ...extra };
}

function connectionKey(baseUrl: string | undefined, apiKey: string | undefined): string {
  return hash('sha256', JSON.stringify([imagineArtBaseUrl(baseUrl), apiKey]));
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

const MAX_API_BYTES = 1024 * 1024;

function cleanError(raw: unknown, apiKey?: string): string {
  const text = typeof raw === 'string' ? raw
    : raw instanceof Error ? raw.message
    : JSON.stringify(raw ?? '');
  return sanitizeProviderErrorMessage(text, apiKey).slice(0, 300);
}

async function errorDetail(res: Response, apiKey: string): Promise<string> {
  const body = await readErrorBody(res) as { message?: unknown; error?: unknown } | undefined;
  const nested = body?.error && typeof body.error === 'object'
    ? (body.error as { message?: unknown }).message : body?.error;
  return cleanError(body?.message ?? nested ?? '', apiKey);
}

async function readJson(res: Response, apiKey?: string): Promise<any> {
  const text = (await readBoundedResponse(res, MAX_API_BYTES)).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`ImagineArt returned a non-JSON response (${res.status}): ${cleanError(text, apiKey)}`);
  }
}

export async function listImagineArtModels(options: {
  apiKey?: string;
  baseUrl?: string;
  forceRefresh?: boolean;
  preview?: boolean;
  signal?: AbortSignal;
  fetcher?: ImagineArtFetcher;
  onCatalogError?: (error: unknown) => void;
} = {}): Promise<ModelDescriptor[]> {
  if (!options.apiKey) return [];
  const fetcher = options.fetcher ?? compatibleFetch;
  const key = connectionKey(options.baseUrl, options.apiKey);
  const cached = !options.preview && !options.forceRefresh && cachedCatalog?.key === key ? cachedCatalog : null;
  if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) {
    // A schema entry evicted by the size cap is restored from the catalog.
    if (!freshSpecs(key)) rememberSpecs(key, cached.specs, cached.fetchedAt);
    return cached.models;
  }

  const models: ModelDescriptor[] = [];
  const specs = new Map<string, ImagineArtInputSpec[]>();
  try {
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const url = `${imagineArtBaseUrl(options.baseUrl)}/models?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await fetcher(url, {
        headers: headers(options.apiKey, { Accept: 'application/json' }),
        redirect: 'manual',
        signal: requestSignal(options.signal, 12_000),
      });
      if (!res.ok) {
        const detail = await errorDetail(res, options.apiKey);
        throw new Error(`ImagineArt catalog HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
      }
      const json = (await readJson(res, options.apiKey)) as { data?: ImagineArtModelRow[]; pagination?: { has_more?: boolean; next_cursor?: string | null } };
      if (!Array.isArray(json?.data)) throw new Error('ImagineArt catalog returned an invalid model list.');
      for (const row of json.data) {
        if (!row?.id || (row.type !== 'image' && row.type !== 'video')) continue;
        // Record every listed model, even with no inputs, so "loaded with
        // no inputs" stays distinct from "catalog not loaded".
        specs.set(row.id, Array.isArray(row.inputs) ? row.inputs : []);
        models.push({
          id: `imagineart:${row.id}`,
          name: row.id,
          displayName: row.id,
          providerId: 'imagineart',
          providerKind: 'imagineart',
          modality: row.type,
          categories: [row.type.toUpperCase()],
          costTier: 'standard',
          priceLabel: 'ImagineArt BYOK',
        });
      }
      cursor = json?.pagination?.has_more ? json.pagination.next_cursor ?? null : null;
      if (!cursor) break;
    }
  } catch (error) {
    // A failure on a later page must not look like a complete catalog.
    options.onCatalogError?.(error);
    return cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS ? cached.models : [];
  }
  // Previewing a draft connection must not write schemas other calls trust.
  if (!options.preview) {
    const fetchedAt = Date.now();
    rememberSpecs(key, specs, fetchedAt);
    cachedCatalog = { key, fetchedAt, models, specs };
  }
  return models;
}

function httpsOutput(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const url = URL.parse(value.trim());
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
}

function extractOutputs(data: any, modality: ModelModality): string[] {
  const raw = modality === 'image' ? data?.images : data?.videos;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list
    .flatMap((item) => {
      const url = httpsOutput(typeof item === 'string' ? item
        : item && typeof item === 'object' ? (item as { url?: unknown }).url : undefined);
      return url ? [url] : [];
    })
    .slice(0, 8);
}

const TERMINAL_FAILURES = ['failed', 'cancelled', 'canceled', 'error', 'expired'];
const MEDIA_FIELDS = [
  'image_url', 'image_urls', 'reference_image_urls', 'end_image_url',
  'last_image_url', 'audio_url', 'reference_audio_urls', 'video_url',
  'reference_video_urls',
];

function requireHttpsUrl(value: unknown, field: string): string {
  if (typeof value === 'string' && /^https:\/\//i.test(value.trim())) return value.trim();
  throw new Error(
    `ImagineArt ${field} needs a public https:// URL. Local files and data: URIs are not supported by its API.`,
  );
}

export interface ImagineArtMediaOptions {
  apiKey: string;
  model: string;
  modality: 'image' | 'video';
  prompt: string;
  image?: string | Buffer;
  images?: Array<string | Buffer>;
  lastImage?: string | Buffer;
  audio?: string | Buffer;
  video?: string | Buffer;
  aspectRatio?: string;
  resolution?: string;
  duration?: number;
  generateAudio?: boolean;
  extraParams?: Record<string, unknown>;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  pollMs?: number;
  fetcher?: ImagineArtFetcher;
  providerId?: string;
  idempotencyKey?: string;
  beforeDispatch?: () => Promise<void>;
  onDispatchRejected?: () => void;
  onTerminalError?: (error: unknown) => void;
  onProgress?: (status: string) => void | Promise<void>;
  onReceipt?: (receipt: VideoReceipt) => Promise<void>;
}

function unsupportedMedia(modelId: string, field: string): Error {
  return new Error(
    `ImagineArt model "${modelId}" does not accept ${field}. Remove that input or choose a model that supports it; nothing was submitted.`,
  );
}

// Builds the exact generation input without submitting anything, so callers
// can validate reference media and required inputs before dispatch hooks or
// paid upstream nodes run. Supplied media is forwarded in full or rejected;
// it is never filtered away silently.
export async function prepareImagineArtInput(
  opts: ImagineArtMediaOptions,
): Promise<Record<string, unknown>> {
  const modelId = opts.model.startsWith('imagineart:') ? opts.model.slice('imagineart:'.length) : opts.model;
  const candidate: Record<string, unknown> = { ...opts.extraParams, prompt: opts.prompt };
  if (opts.aspectRatio !== undefined) candidate.aspect_ratio = opts.aspectRatio;
  if (opts.resolution !== undefined) candidate.resolution = opts.resolution;
  if (opts.duration !== undefined) candidate.duration = opts.duration;
  if (opts.generateAudio !== undefined) candidate.generate_audio = opts.generateAudio;
  // Reference media must never be dropped silently: the API only accepts
  // public URLs, so local paths, Buffers and data: URIs fail up front
  // instead of quietly generating (and billing) a text-only result.
  const firstImage = opts.image === undefined ? undefined : requireHttpsUrl(opts.image, 'image_url');
  const referenceImages = (opts.images ?? []).map((value) => requireHttpsUrl(value, 'image_urls'));
  const lastImage = opts.lastImage === undefined ? undefined : requireHttpsUrl(opts.lastImage, 'end_image_url');
  const audio = opts.audio === undefined ? undefined : requireHttpsUrl(opts.audio, 'audio_url');
  const video = opts.video === undefined ? undefined : requireHttpsUrl(opts.video, 'video_url');
  for (const field of ['image_url', 'end_image_url', 'last_image_url', 'audio_url', 'video_url']) {
    if (candidate[field] !== undefined) candidate[field] = requireHttpsUrl(candidate[field], field);
  }
  for (const field of ['image_urls', 'reference_image_urls', 'reference_audio_urls', 'reference_video_urls']) {
    if (candidate[field] !== undefined) {
      if (!Array.isArray(candidate[field])) throw unsupportedMedia(modelId, field);
      candidate[field] = (candidate[field] as unknown[]).map((value) => requireHttpsUrl(value, field));
    }
  }

  // Fail closed: without a loaded catalog schema the input has not really
  // been checked, so nothing may reach dispatch or submission.
  const key = connectionKey(opts.baseUrl, opts.apiKey);
  let entry = freshSpecs(key);
  if (!entry) {
    let catalogError: unknown;
    await listImagineArtModels({
      apiKey: opts.apiKey, baseUrl: opts.baseUrl, signal: opts.signal, fetcher: opts.fetcher,
      onCatalogError: (error) => { catalogError = error; },
    });
    entry = freshSpecs(key);
    if (!entry) {
      const detail = catalogError !== undefined ? ` (${cleanError(catalogError, opts.apiKey)})` : '';
      throw new Error(
        `ImagineArt catalog could not be loaded, so model "${modelId}" inputs were not checked; nothing was submitted.${detail}`,
      );
    }
  }
  const specs = entry.specs.get(modelId);
  if (!specs) {
    throw new Error(`ImagineArt model "${modelId}" is not in the loaded catalog; nothing was submitted.`);
  }

  const allowed = new Map(specs.map((spec) => [spec.name, spec]));
  const extraMedia = MEDIA_FIELDS.filter((field) => candidate[field] !== undefined);
  for (const field of extraMedia) {
    if (!allowed.has(field)) throw unsupportedMedia(modelId, field);
  }
  const input: Record<string, unknown> = {};
  for (const field of extraMedia) input[field] = candidate[field];

  const imageListField = ['image_urls', 'reference_image_urls'].find((field) => allowed.has(field));
  // Every supplied image counts once: duplicates are removed first, and a
  // distinct extraParams.image_url is never overwritten by a reference.
  const primaryImage = firstImage ?? (input.image_url as string | undefined);
  const extraReferences = [...new Set([
    ...(firstImage && input.image_url && input.image_url !== firstImage ? [input.image_url as string] : []),
    ...referenceImages,
    ...((input.image_urls as string[] | undefined) ?? []),
    ...((input.reference_image_urls as string[] | undefined) ?? []),
  ])].filter((url) => url !== primaryImage);
  if (primaryImage || extraReferences.length) {
    if (imageListField) {
      const merged = primaryImage && !allowed.has('image_url')
        ? [primaryImage, ...extraReferences]
        : extraReferences;
      if (merged.length) input[imageListField] = merged;
      else delete input[imageListField];
      if (imageListField !== 'image_urls') delete input.image_urls;
      if (imageListField !== 'reference_image_urls') delete input.reference_image_urls;
      if (primaryImage && allowed.has('image_url')) input.image_url = primaryImage;
      else delete input.image_url;
    } else if (allowed.has('image_url')) {
      const single = [...new Set([primaryImage, ...extraReferences].filter(Boolean) as string[])];
      if (single.length > 1) throw unsupportedMedia(modelId, `${single.length} reference images`);
      if (single.length) input.image_url = single[0];
    } else {
      throw unsupportedMedia(modelId, 'reference images');
    }
  }
  if (lastImage) {
    const field = ['end_image_url', 'last_image_url'].find((name) => allowed.has(name));
    if (!field) throw unsupportedMedia(modelId, 'a last frame');
    if (input[field] && input[field] !== lastImage) throw unsupportedMedia(modelId, 'two different last frames');
    input[field] = lastImage;
  }
  if (audio) {
    if (allowed.has('audio_url')) {
      if (input.audio_url && input.audio_url !== audio) throw unsupportedMedia(modelId, 'two different audio inputs');
      input.audio_url = audio;
    } else if (allowed.has('reference_audio_urls')) {
      input.reference_audio_urls = [...new Set([audio, ...((input.reference_audio_urls as string[] | undefined) ?? [])])];
    } else throw unsupportedMedia(modelId, 'audio input');
  }
  if (video) {
    if (allowed.has('video_url')) {
      if (input.video_url && input.video_url !== video) throw unsupportedMedia(modelId, 'two different video inputs');
      input.video_url = video;
    } else if (allowed.has('reference_video_urls')) {
      input.reference_video_urls = [...new Set([video, ...((input.reference_video_urls as string[] | undefined) ?? [])])];
    } else throw unsupportedMedia(modelId, 'video input');
  }

  for (const [key, value] of Object.entries(candidate)) {
    if (MEDIA_FIELDS.includes(key)) continue;
    const spec = allowed.get(key);
    if (!spec || value === undefined) continue;
    if (spec.values?.length) {
      // Canvas values differ in case/type from the catalog enum
      // ("720p" vs "720P", duration 5 vs "5"); send the catalog's form.
      const match = spec.values.find((v) => String(v).toLowerCase() === String(value).toLowerCase());
      if (match === undefined) continue;
      input[key] = match;
    } else if (spec.kind === 'int' && typeof value !== 'number') {
      const num = Number(value);
      if (Number.isFinite(num)) input[key] = num;
    } else {
      input[key] = value;
    }
  }
  const missing = specs.filter((spec) => spec.required &&
    (input[spec.name] === undefined || input[spec.name] === '' ||
      (Array.isArray(input[spec.name]) && !(input[spec.name] as unknown[]).length)));
  if (missing.length) {
    throw new Error(`ImagineArt model "${modelId}" requires input(s): ${missing.map((spec) => spec.name).join(', ')}`);
  }
  return input;
}

function retryNote(modality: 'image' | 'video'): string {
  // Video orders are saved and recoverable; image tasks live only in memory
  // under a per-run key, so a canvas retry or restart bills a new image.
  return modality === 'video'
    ? 'Retrying this node checks the same generation; it does not submit a new one.'
    : 'The original image may already have been charged. Retrying submits and bills a new image, so check your ImagineArt account first.';
}

function unknownSubmission(opts: ImagineArtMediaOptions, detail?: string): Error {
  return new Error(
    `ImagineArt submission result is unknown${detail ? `: ${detail}` : ''}. ` +
    'It was not resubmitted. Check ImagineArt before starting a new order.',
  );
}

// One paid POST, classified the way the other video providers classify it:
// a definite 4xx (isSubmissionRejected) releases the dispatch receipt, while
// 408/409/5xx, a dropped connection or a success without an ID may already
// have created (and billed) a job, so the caller must not submit again.
async function submitImagineArt(
  opts: ImagineArtMediaOptions,
  modelId: string,
  input: Record<string, unknown>,
  rejected: () => void,
): Promise<string> {
  const fetcher = opts.fetcher ?? compatibleFetch;
  let res: Response;
  try {
    res = await fetcher(`${imagineArtBaseUrl(opts.baseUrl)}/${opts.modality}/generate`, {
      method: 'POST',
      headers: headers(opts.apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model: modelId, input }),
      redirect: 'error',
      signal: requestSignal(opts.signal, 90_000),
    });
  } catch (error) {
    throw unknownSubmission(opts, cleanError(error, opts.apiKey));
  }
  if (!res.ok) {
    const detail = await errorDetail(res, opts.apiKey);
    const message = `ImagineArt submit error (${res.status})${detail ? `: ${detail}` : ''}`;
    if (isSubmissionRejected(res.status)) {
      rejected();
      throw new Error(message);
    }
    throw unknownSubmission(opts, message);
  }
  let json: any;
  try {
    json = await readJson(res, opts.apiKey);
  } catch (error) {
    throw unknownSubmission(opts, cleanError(error, opts.apiKey));
  }
  const data = json?.data ?? json;
  const taskId = typeof data?.id === 'string' || typeof data?.id === 'number' ? String(data.id) : '';
  if (!taskId || taskId === '.' || taskId === '..') {
    throw unknownSubmission(opts, 'the success response carried no generation id');
  }
  return taskId;
}

type ImagineArtPollOptions = Pick<ImagineArtMediaOptions,
  'apiKey' | 'baseUrl' | 'modality' | 'timeoutMs' | 'signal' | 'pollMs' | 'fetcher' | 'onTerminalError' | 'onProgress'>;

// Polls an already-accepted generation. This never submits: a timeout, a
// cancellation, a polling error or a failed download leaves the task ID with
// the caller (submission guard or accepted-video receipt), and retrying
// checks this same job again instead of billing a new one.
async function pollImagineArt(
  opts: ImagineArtPollOptions,
  taskId: string,
  update?: VideoLookup['update'],
  once = false,
  onTerminal?: () => void,
): Promise<string[] | undefined> {
  const fetcher = opts.fetcher ?? compatibleFetch;
  const deadline = Date.now() + (opts.timeoutMs ?? 600_000);
  for (;;) {
    opts.signal?.throwIfAborted();
    if (!once && Date.now() >= deadline) {
      throw new Error(
        `ImagineArt ${opts.modality} generation ${taskId} timed out waiting for completion. ` +
        retryNote(opts.modality),
      );
    }
    let res: Response;
    try {
      res = await fetcher(
        `${imagineArtBaseUrl(opts.baseUrl)}/generations/${encodeURIComponent(taskId)}/status`,
        {
          headers: headers(opts.apiKey),
          redirect: 'manual',
          signal: requestSignal(opts.signal, 30_000),
        },
      );
    } catch (error) {
      opts.signal?.throwIfAborted();
      if (once) throw new Error(`ImagineArt poll failed for generation ${taskId}: ${cleanError(error, opts.apiKey)}`);
      await delay(opts.pollMs ?? (opts.modality === 'video' ? 5_000 : 3_000), undefined, { signal: opts.signal });
      continue;
    }
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      if (once) throw new Error(`ImagineArt poll HTTP ${res.status} for generation ${taskId}.`);
      await delay(opts.pollMs ?? (opts.modality === 'video' ? 5_000 : 3_000), undefined, { signal: opts.signal });
      continue;
    }
    if (!res.ok) {
      const detail = await errorDetail(res, opts.apiKey);
      throw new Error(
        `ImagineArt poll HTTP ${res.status} for generation ${taskId}${detail ? `: ${detail}` : ''}. ` +
        retryNote(opts.modality),
      );
    }
    let json: any;
    try {
      json = await readJson(res, opts.apiKey);
    } catch (error) {
      throw new Error(
        `${cleanError(error, opts.apiKey)} (generation ${taskId}). ` +
        retryNote(opts.modality),
      );
    }
    const data = json?.data ?? json;
    if (data?.id !== undefined && String(data.id) !== taskId) {
      throw new Error(`ImagineArt poll returned a different generation id than ${taskId}.`);
    }
    const status = String(data?.status ?? '').toLowerCase();
    if (status === 'completed') {
      const urls = extractOutputs(data, opts.modality);
      if (!urls.length) {
        throw new Error(
          `ImagineArt generation ${taskId} completed without a usable https output URL. ` +
          retryNote(opts.modality),
        );
      }
      await update?.('succeeded');
      return urls;
    }
    if (TERMINAL_FAILURES.includes(status)) {
      await update?.('failed');
      onTerminal?.();
      if (once) return undefined;
      const detail = cleanError(data?.message ?? data?.error?.message ?? data?.error ?? '', opts.apiKey);
      const error = knownFailure(new Error(`ImagineArt generation ${status}${detail ? `: ${detail}` : ''}`), 'upstream_task_failed');
      opts.onTerminalError?.(error);
      throw error;
    }
    if (once) return undefined;
    await opts.onProgress?.(status || 'pending');
    await delay(opts.pollMs ?? (opts.modality === 'video' ? 5_000 : 3_000), undefined, { signal: opts.signal });
  }
}

// Downloads one output through the shared network path: desktop proxy
// settings apply, only https URLs are accepted, redirects are refused and
// the response size is bounded.
export async function downloadImagineArtOutput(
  url: string,
  opts: { apiKey?: string; modality: 'image' | 'video'; signal?: AbortSignal; fetcher?: ImagineArtFetcher },
): Promise<{ buffer: Buffer; mimeType: string; sourceUrl: string }> {
  const parsed = URL.parse(url);
  if (parsed?.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('ImagineArt returned a non-https output URL, so it was not downloaded.');
  }
  const fetcher = opts.fetcher ?? compatibleFetch;
  let res: Response;
  try {
    res = await fetcher(parsed.href, {
      redirect: 'error',
      signal: requestSignal(opts.signal, 120_000),
    });
  } catch (error) {
    if (opts.signal?.aborted) throw error;
    throw new Error(`ImagineArt output download failed: ${cleanError(error, opts.apiKey)}`);
  }
  if (!res.ok) {
    const detail = await errorDetail(res, opts.apiKey ?? '');
    throw new Error(`ImagineArt output download failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`);
  }
  const buffer = await readBoundedResponse(res, opts.modality === 'video' ? 256 * 1024 * 1024 : 64 * 1024 * 1024)
    .catch((error) => { throw new Error(`ImagineArt output download failed: ${cleanError(error, opts.apiKey)}`); });
  if (!buffer.length) throw new Error('ImagineArt output download was empty.');
  const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    || (opts.modality === 'video' ? 'video/mp4' : 'image/png');
  return { buffer, mimeType, sourceUrl: parsed.href };
}

// Recovery is a single status check on an already-ordered video, never a
// new submission. Signed output URLs expire, so a settled task is looked
// up again for a fresh URL.
export async function lookupImagineArtVideo(
  opts: VideoLookup & { apiKey: string; fetcher?: ImagineArtFetcher },
  taskId: string,
): Promise<Buffer | undefined> {
  const urls = await pollImagineArt(
    { apiKey: opts.apiKey, baseUrl: opts.baseUrl, modality: 'video', signal: opts.signal, fetcher: opts.fetcher },
    taskId,
    opts.update,
    true,
  );
  if (!urls?.length) return undefined;
  const downloaded = await downloadImagineArtOutput(urls[0], {
    apiKey: opts.apiKey, modality: 'video', signal: opts.signal, fetcher: opts.fetcher,
  });
  return downloaded.buffer;
}

// Images have no accepted-order receipt, so the same protection lives here:
// an idempotency key that already produced a task ID polls that task again
// after a timeout, cancellation, polling error or failed download, and an
// uncertain submission is never repeated. A definite rejection or a
// terminal failure releases the key so the node can run again.
// Mark the node dispatched only at the last moment before the paid POST,
// the way reference-video.ts does: a cancel before or inside beforeDispatch
// releases the dispatch instead of blocking later protected runs.
async function dispatchImagineArt(opts: ImagineArtMediaOptions, rejected: () => void): Promise<void> {
  try {
    opts.signal?.throwIfAborted();
    await opts.beforeDispatch?.();
    opts.signal?.throwIfAborted();
  } catch (error) {
    rejected();
    throw error;
  }
}

type ImagineArtSubmission = {
  fingerprint: string;
  taskId?: string;
  promise?: Promise<string>;
  rejected?: boolean;
};
const imagineArtSubmissions = new Map<string, ImagineArtSubmission>();
const MAX_IMAGINEART_SUBMISSIONS = 10_000;

async function submitImagineArtOnce(
  opts: ImagineArtMediaOptions,
  modelId: string,
  input: Record<string, unknown>,
  payload: string,
): Promise<{ taskId: string; forget: () => void }> {
  if (!opts.idempotencyKey) {
    await dispatchImagineArt(opts, () => opts.onDispatchRejected?.());
    const taskId = await submitImagineArt(opts, modelId, input, () => opts.onDispatchRejected?.());
    return { taskId, forget: () => {} };
  }
  const key = hash('sha256', JSON.stringify([
    opts.providerId, imagineArtBaseUrl(opts.baseUrl), opts.apiKey, opts.idempotencyKey,
  ]));
  const fingerprint = `${opts.modality}:${hash('sha256', payload)}`;
  const forget = () => {
    if (imagineArtSubmissions.get(key)?.fingerprint === fingerprint) imagineArtSubmissions.delete(key);
  };
  const previous = imagineArtSubmissions.get(key);
  if (previous) {
    if (previous.fingerprint !== fingerprint) {
      throw new Error('ImagineArt idempotency key already used for a different request.');
    }
    if (previous.taskId) return { taskId: previous.taskId, forget };
    if (!previous.promise) {
      throw new Error('ImagineArt submission outcome unknown. Check the provider before starting a new order.');
    }
    try {
      const taskId = await previous.promise;
      return { taskId, forget };
    } catch (error) {
      if (previous.rejected) opts.onDispatchRejected?.();
      throw error;
    }
  }
  if (imagineArtSubmissions.size >= MAX_IMAGINEART_SUBMISSIONS) {
    opts.onDispatchRejected?.();
    throw new Error('ImagineArt submission history is full. Check outstanding orders before restarting the server.');
  }
  const entry: ImagineArtSubmission = { fingerprint };
  imagineArtSubmissions.set(key, entry);
  const release = () => {
    entry.rejected = true;
    imagineArtSubmissions.delete(key);
    opts.onDispatchRejected?.();
  };
  entry.promise = (async () => {
    await dispatchImagineArt(opts, release);
    return submitImagineArt(opts, modelId, input, release);
  })();
  try {
    entry.taskId = await entry.promise;
    return { taskId: entry.taskId, forget };
  } catch (error) {
    delete entry.promise;
    throw error;
  }
}

export async function generateImagineArtMedia(
  opts: ImagineArtMediaOptions,
  tasks?: VideoSubmissions,
): Promise<{
  urls: string[];
  predictionId: string;
  outputs?: Array<{ buffer: Buffer; mimeType: string; sourceUrl?: string }>;
}> {
  const modelId = opts.model.startsWith('imagineart:') ? opts.model.slice('imagineart:'.length) : opts.model;
  let input: Record<string, unknown>;
  try {
    input = await prepareImagineArtInput(opts);
    opts.signal?.throwIfAborted();
  } catch (error) {
    // Nothing was submitted and dispatch was never marked; release it so a
    // cancel during preparation cannot block later protected runs.
    opts.onDispatchRejected?.();
    throw error;
  }
  const payload = JSON.stringify({ model: modelId, input });

  if (opts.modality === 'video' && tasks) {
    // The existing video path: submitVideoOnce retains uncertain and
    // accepted submissions under the idempotency key, and acceptedVideo
    // persists the receipt before polling, so a retry or a recovery checks
    // the ordered video instead of submitting (and billing) another one.
    const baseUrl = imagineArtBaseUrl(opts.baseUrl);
    const taskId = await submitVideoOnce(
      tasks,
      {
        baseUrl,
        providerId: opts.providerId,
        apiKey: opts.apiKey,
        idempotencyKey: opts.idempotencyKey,
        signal: opts.signal,
        onDispatchRejected: opts.onDispatchRejected,
      },
      'imagineart-video',
      payload,
      async (rejected) => {
        await dispatchImagineArt(opts, rejected);
        return submitImagineArt(opts, modelId, input, rejected);
      },
    );
    const signal = opts.signal ?? new AbortController().signal;
    const result = await acceptedVideo(
      {
        prompt: opts.prompt,
        providerId: opts.providerId,
        baseUrl,
        apiKey: opts.apiKey,
        model: opts.model,
        onReceipt: opts.onReceipt,
        onDispatchRejected: opts.onDispatchRejected,
        onTerminalError: opts.onTerminalError,
        onProgress: opts.onProgress,
      },
      tasks,
      'imagineart-video',
      taskId,
      signal,
      async (context) => {
        const urls = await pollImagineArt({ ...opts, signal: context.signal }, taskId, context.update);
        if (!urls?.length) return undefined;
        const downloaded = await downloadImagineArtOutput(urls[0], {
          apiKey: opts.apiKey, modality: 'video', signal: context.signal, fetcher: opts.fetcher,
        });
        return downloaded.buffer;
      },
    );
    return { urls: [], predictionId: result.predictionId, outputs: result.outputs };
  }

  const { taskId, forget } = await submitImagineArtOnce(opts, modelId, input, payload);
  const urls = await pollImagineArt(opts, taskId, undefined, false, forget);
  if (!urls?.length) throw new Error(`ImagineArt generation ${taskId} completed without media output`);
  return { urls, predictionId: taskId };
}
