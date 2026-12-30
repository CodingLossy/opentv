import { knownFailure } from './errors.ts';
import { hash } from 'node:crypto';
import timers from 'node:timers/promises';
import { markRemoteSubmission, UserJobCancellation } from '../job-cancellation.ts';
import type { ModelDescriptor, ModelModality } from '../../shared/types.ts';
import { toAtlasMediaInput } from './atlascloud.ts';

export const DEFAULT_FAL_QUEUE_URL = 'https://queue.fal.run';
export const DEFAULT_FAL_CATALOG_URL = 'https://api.fal.ai';

const CATALOG_TTL_MS = 15 * 60_000;
let cachedFalModels: { key: string; fetchedAt: number; models: ModelDescriptor[] } | null = null;

function falHeaders(apiKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Key ${apiKey}`,
    'User-Agent': 'OpenTV/1.0',
    ...extra,
  };
}

function classifyFalCategory(category: string, id: string): ModelModality | null {
  const text = `${category} ${id}`.toLowerCase().replace(/_/g, '-');
  if (/to-text|transcri|speech-recognition|embedding|segmentation/.test(text)) return null;
  if (/text-to-speech|text-to-audio|text-to-music|sound-effect|sfx|kokoro|elevenlabs/.test(text)) return 'audio';
  if (/text-to-video|image-to-video|reference-to-video|video/.test(text)) return 'video';
  if (/text-to-image|image-to-image|flux|kontext/.test(text)) return 'image';
  return null;
}

export function falCatalogUrl(baseUrl?: string): string {
  const base = baseUrl?.trim().replace(/\/+$/, '');
  if (!base || base === DEFAULT_FAL_QUEUE_URL || base === 'https://rest.alpha.fal.ai') {
    return `${DEFAULT_FAL_CATALOG_URL}/v1/models`;
  }
  return `${base.replace(/\/v1$/, '')}/v1/models`;
}

export async function listFalModels(options: {
  apiKey?: string;
  baseUrl?: string;
  forceRefresh?: boolean;
  preview?: boolean;
  signal?: AbortSignal;
  onCatalogError?: (error: unknown) => void;
} = {}): Promise<ModelDescriptor[]> {
  const catalogUrl = falCatalogUrl(options.baseUrl);
  const key = hash('sha256', JSON.stringify([catalogUrl, options.apiKey]));
  const cached = !options.preview && !options.forceRefresh && cachedFalModels?.key === key ? cachedFalModels : null;
  if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) return cached.models;

  const models: ModelDescriptor[] = [];
  let cursor = '';
  try {
    for (let page = 0; page < 2; page++) {
      const params = new URLSearchParams({ limit: '100', status: 'active' });
      if (cursor) params.set('cursor', cursor);
      const res = await fetch(`${catalogUrl}?${params}`, {
        headers: {
          'User-Agent': 'OpenTV/1.0',
          Accept: 'application/json',
          ...(options.apiKey ? { Authorization: `Key ${options.apiKey}` } : {}),
        },
        signal: options.signal ?? AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        if (options.preview) throw new Error(`Catalog HTTP ${res.status}`);
        return [];
      }
      const body = (await res.json()) as { models?: any[]; next_cursor?: string };
      if (options.preview && !Array.isArray(body?.models)) throw new Error('Invalid model catalog.');
      const rows = Array.isArray(body?.models) ? body.models : [];
      for (const row of rows) {
        const id = typeof row?.endpoint_id === 'string' ? row.endpoint_id : typeof row?.id === 'string' ? row.id : '';
        if (!id) continue;
        const meta = row?.metadata ?? row;
        const catStr = [meta?.category, ...(Array.isArray(row?.categories) ? row.categories : []), ...(Array.isArray(row?.tags) ? row.tags : [])]
          .filter(Boolean)
          .join(' ');
        const modality = classifyFalCategory(catStr, id);
        if (!modality) continue;
        const label = String(meta?.display_name ?? row?.displayName ?? row?.name ?? id);
        models.push({
          id: `fal:${id}`,
          name: label,
          displayName: label,
          providerId: 'fal',
          providerKind: 'fal',
          modality,
          categories: [String(meta?.category || modality).toUpperCase()],
          description: typeof meta?.description === 'string' ? meta.description.slice(0, 300) : undefined,
          costTier: 'standard',
          priceLabel: 'Fal BYOK',
        });
      }
      if (!body.next_cursor) break;
      cursor = String(body.next_cursor);
    }
    if (!options.preview) cachedFalModels = { key, fetchedAt: Date.now(), models };
    return models;
  } catch (error) {
    options.onCatalogError?.(error);
    return cached?.models ?? [];
  }
}

export function extractFalOutputs(result: any, modality: ModelModality, strict = false): string[] {
  const raw =
    result?.outputs ??
    (modality === 'image'
      ? result?.images ?? result?.image
      : modality === 'video'
        ? result?.video ?? result?.videos
        : result?.audio ?? result?.audio_file ?? result?.audios);
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  if (strict && (!list.length || list.length > 8 || list.some(item =>
    typeof item !== 'string' && typeof item?.url !== 'string'))) throw new Error('Invalid Fal video outputs.');
  return list
    .flatMap((item) =>
      typeof item === 'string'
        ? [item]
        : item && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string'
          ? [(item as { url: string }).url]
          : [],
    )
    .slice(0, 8);
}

export function requestSignal(parent: AbortSignal | undefined, ms: number) {
  const timeout = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

export interface FalSubmission {
  request_id?: string;
  status_url?: string;
  response_url?: string;
  cancel_url?: string;
}

export async function cancelFalRequest(task: FalSubmission, status: URL, apiKey: string, signal?: AbortSignal) {
  if (!(signal?.reason instanceof UserJobCancellation)) return;
  if (typeof task.cancel_url !== 'string' || typeof task.request_id !== 'string' || !task.request_id) return;
  const url = URL.parse(task.cancel_url);
  if (!url || url.origin !== status.origin || url.username || url.password) return;
  if (!/^[\w-]+$/.test(task.request_id) || !status.pathname.endsWith(`/requests/${task.request_id}/status`) ||
      url.pathname !== status.pathname.replace(/\/status$/, '/cancel')) return;

  try {
    // A 202 only requests cancellation. Even a completed task can race the PUT.
    // Keep the local stop independent of the provider's response.
    const response = await fetch(url.href, {
      method: 'PUT', headers: falHeaders(apiKey), redirect: 'error', signal: AbortSignal.timeout(2_000),
    });
    await response.body?.cancel();
  } catch {
    // fail-open: cleanup must never replace the original cancellation.
  }
}

interface FalMediaOptions {
  apiKey: string;
  model: string;
  modality: Exclude<ModelModality, 'text'>;
  prompt: string;
  image?: string | Buffer;
  extraParams?: Record<string, unknown>;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function readFalJson<T>(response: Response): Promise<T> {
  try {
    return await response.json() as T;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error('Invalid Fal queue response.');
  }
}

export async function submitFalMedia(opts: FalMediaOptions, dispatch?: {
  prepare(): Promise<void>;
  sent(): void;
  rejected?: () => void;
}): Promise<FalSubmission> {
  const queueBase = (opts.baseUrl || DEFAULT_FAL_QUEUE_URL).replace(/\/$/, '');
  const modelId = opts.model.startsWith('fal:') ? opts.model.slice(4) : opts.model;
  const headers = falHeaders(opts.apiKey, { 'Content-Type': 'application/json' });

  const isElevenLabsSfx = /(?:^|\/)elevenlabs\/sound-effects(?:\/|$)/i.test(modelId);
  const isKokoro = /(?:^|\/)kokoro(?:[-_./]|$)/i.test(modelId);
  const useTextField = opts.modality === 'audio' && (isElevenLabsSfx || (modelId.includes('tts') && !isKokoro));

  const payload: Record<string, unknown> = {
    ...(opts.extraParams ?? {}),
    [useTextField ? 'text' : 'prompt']: opts.prompt,
  };
  if (opts.image) {
    payload.image_url = await toAtlasMediaInput(opts.image);
  }

  const body = JSON.stringify(payload);
  opts.signal?.throwIfAborted();
  if (dispatch) {
    try {
      await dispatch.prepare();
      opts.signal?.throwIfAborted();
    } catch (error) {
      dispatch.rejected?.();
      throw error;
    }
    // Keep the durable order and the cancellation warning on the same side of the POST boundary.
    dispatch.sent();
  }
  markRemoteSubmission(opts.signal);
  const submitRes = await fetch(`${queueBase}/${modelId}`, {
    method: 'POST',
    headers,
    body,
    ...(dispatch && { redirect: 'error' as const }),
    signal: requestSignal(opts.signal, 90_000),
  });
  if (!submitRes.ok) {
    if (dispatch) {
      await submitRes.body?.cancel();
      throw new Error(`Fal submission unconfirmed (HTTP ${submitRes.status}).`);
    }
    const errText = await submitRes.text().catch(() => '');
    throw new Error(`fal submit HTTP ${submitRes.status}: ${errText.slice(0, 300)}`);
  }
  return readFalJson<FalSubmission>(submitRes);
}

export async function generateFalMedia(opts: FalMediaOptions): Promise<{ urls: string[]; requestId: string }> {
  const queueBase = (opts.baseUrl || DEFAULT_FAL_QUEUE_URL).replace(/\/$/, '');
  const submitted = await submitFalMedia(opts);
  if (!submitted.status_url || !submitted.response_url) {
    throw new Error('fal did not return queue status/response URLs');
  }
  const statusUrl = new URL(submitted.status_url);
  const responseUrl = new URL(submitted.response_url);
  const expectedOrigin = new URL(queueBase).origin;
  if (statusUrl.origin !== expectedOrigin || responseUrl.origin !== expectedOrigin) {
    throw new Error('fal returned untrusted queue URL');
  }

  const get = (url: URL) => fetch(url.href, {
    headers: falHeaders(opts.apiKey),
    signal: requestSignal(opts.signal, 30_000),
  });
  const deadline = Date.now() + (opts.timeoutMs ?? (opts.modality === 'video' ? 300_000 : 180_000));
  let generationError: unknown;
  try {
    for (;;) {
      opts.signal?.throwIfAborted();
      if (Date.now() >= deadline) throw new Error(`fal ${opts.modality} generation timed out`);
      await timers.setTimeout(2_500, undefined, { signal: opts.signal });
      const statusRes = await get(statusUrl);
      if (!statusRes.ok) {
        if (statusRes.status >= 500 || statusRes.status === 429) continue;
        throw new Error(`fal status poll HTTP ${statusRes.status}`);
      }
      const statusJson = (await statusRes.json()) as { status?: string; error?: unknown };
      if (statusJson.status === 'COMPLETED') {
        generationError = statusJson.error;
        break;
      }
      if (!['IN_QUEUE', 'IN_PROGRESS'].includes(String(statusJson.status))) {
        throw new Error(`fal returned unexpected status: ${statusJson.status}`);
      }
    }
  } catch (error) {
    await cancelFalRequest(submitted, statusUrl, opts.apiKey, opts.signal);
    throw error;
  }

  if (generationError) {
    throw knownFailure(new Error(`fal generation failed: ${JSON.stringify(generationError)}`), 'upstream_task_failed');
  }
  // Once completion is known, stopping the download cannot cancel generation.
  opts.signal?.throwIfAborted();
  const res = await get(responseUrl);
  if (!res.ok) throw new Error(`fal result fetch HTTP ${res.status}`);
  const resultJson = await res.json();
  const urls = extractFalOutputs(resultJson, opts.modality);
  if (!urls.length) throw new Error('fal completed without media output');
  return { urls, requestId: submitted.request_id || 'fal' };
}
