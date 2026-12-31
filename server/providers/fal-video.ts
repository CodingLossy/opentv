import timers from 'node:timers/promises';
import type { FalOrderState } from '../../shared/video-order-inputs.ts';
import type { ProviderConfig, VideoOrder } from '../../shared/types.ts';
import type { MediaAssetBuffer, VideoGenerationRequest } from './store.ts';
import { videoChannelHash } from './video-submission.ts';
import {
  DEFAULT_FAL_QUEUE_URL, cancelFalRequest, extractFalOutputs, readFalJson, requestSignal, submitFalMedia, type FalSubmission,
} from './fal.ts';
import { validateProviderMediaInput } from '../media/validate-media.ts';
import { knownFailure, VideoRecoveryAccessError } from './errors.ts';
import { sameOriginGet } from './same-origin-get.ts';

type Route = NonNullable<FalOrderState['route']>;
export interface FalUpdate {
  status: 'pending' | 'succeeded' | 'failed';
  taskId?: string;
  route?: Route;
  needsReview?: FalOrderState['needsReview'];
  expectedOutputCount?: number;
}
export interface FalSession {
  requireFal: boolean;
  reserve(providerId: string, modelId: string, accountHash: string): Promise<void>;
  checkDispatch(): Promise<void>;
  sent(): void;
  update(state: FalUpdate): Promise<void>;
}

export function falBase(raw?: string) {
  const url = URL.parse(raw?.trim() || DEFAULT_FAL_QUEUE_URL);
  if (!url || url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new VideoRecoveryAccessError(403);
  }
  return url.href.replace(/\/+$/, '');
}

const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,160}$/.test(value);

// The queue returns owner/app routes even when the model contains a subpath.
// Retain only the verified paths. Never take a credential destination from disk.
export function falRoute(base: string, model: string, id: string, status: URL, result: URL): Route | undefined {
  const root = new URL(base);
  if (!validId(id) || [status, result].some(url => url.origin !== root.origin ||
      url.username || url.password || url.search || url.hash)) return;
  const app = model.replace(/^fal:/, '').split('/').slice(0, 2);
  if (!app.every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')) return;
  const prefix = root.pathname.replace(/\/+$/, '');
  const standard = prefix + '/' + app.join('/') + '/requests/' + id;
  const direct = prefix + '/requests/' + id;
  const path = status.pathname.slice(0, -'/status'.length);
  if (status.pathname !== path + '/status' || (path !== standard && !(base !== DEFAULT_FAL_QUEUE_URL && path === direct)) ||
      (result.pathname !== path && !(base !== DEFAULT_FAL_QUEUE_URL && result.pathname === path + '/response'))) return;
  return { statusPath: status.pathname, resultPath: result.pathname };
}

async function downloadVideos(urls: string[], base: string, signal: AbortSignal, onFailure: (status: number) => void, request = fetch) {
  const { externalVideo, videoLimit } = await import('./upscale-media.ts');
  const { readBoundedResponse } = await import('../projects/prism-templates.ts');
  const outputs: MediaAssetBuffer[] = [];
  let remaining = videoLimit;
  for (const value of urls) {
    const url = URL.parse(value);
    if (!url || url.username || url.password || url.hash) throw new Error('Invalid Fal video URL.');
    let buffer: Buffer;
    if (url.origin === new URL(base).origin) {
      const res = await sameOriginGet(url, { signal: requestSignal(signal, 120_000) }, request);
      if (res.status !== 200) {
        onFailure(res.status);
        await res.body?.cancel();
        throw new Error('Fal video download failed (' + res.status + ').');
      }
      buffer = await readBoundedResponse(res, remaining);
    } else {
      buffer = await externalVideo(value, signal, onFailure, true);
    }
    remaining -= buffer.length;
    if (remaining < 0) throw new Error('Fal video outputs exceed the download limit.');
    await validateProviderMediaInput(buffer, 'video', { signal });
    const mimeType = buffer.toString('hex', 0, 4) === '1a45dfa3' ? 'video/webm' :
      buffer.toString('ascii', 8, 12) === 'qt  ' ? 'video/quicktime' : 'video/mp4';
    outputs.push({ buffer, mimeType });
  }
  return outputs;
}

type Lookup = {
  base: string;
  apiKey: string;
  id?: string;
  statusUrl: URL;
  resultUrl: URL;
  signal: AbortSignal;
  update: FalSession['update'];
} & ({ order: VideoOrder; submission?: never } | { order?: never; submission: FalSubmission });

async function lookupVideo(input: Lookup, request = fetch): Promise<MediaAssetBuffer[] | undefined> {
  const { base, apiKey, statusUrl, resultUrl, signal, update, order } = input;
  let id = input.id;
  let completed = order?.status === 'succeeded';
  const get = async (url: URL, phase: 'status' | 'result') => {
    const res = await sameOriginGet(url, { headers: { Authorization: 'Key ' + apiKey },
      signal: requestSignal(signal, 30_000) }, request);
    if (res.status === 200 || (phase === 'status' && res.status === 202)) return res;
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) throw new VideoRecoveryAccessError(res.status);
    if (res.status === 404 || res.status === 410 || (phase === 'result' && res.status === 204)) {
      signal.throwIfAborted();
      await update({ status: completed ? 'succeeded' : 'pending', needsReview: 'result_missing' });
      if (order) return;
      throw new Error('Check the original Fal task. The result is unavailable.');
    }
    if (!completed && !order && (res.status >= 500 || res.status === 429)) return;
    throw new Error('Fal task lookup failed (' + res.status + ').');
  };
  try {
    const deadline = Date.now() + 300_000;
    while (!completed) {
      signal.throwIfAborted();
      if (!order) {
        if (Date.now() >= deadline) throw new Error('fal video generation timed out');
        await timers.setTimeout(2500, undefined, { signal });
      }
      const response = await get(statusUrl, 'status');
      if (!response) {
        if (order) return;
        continue;
      }
      const state = await readFalJson<{ status?: string; request_id?: string; error?: unknown }>(response);
      if (id && state.request_id && state.request_id !== id) throw new VideoRecoveryAccessError(403);
      id ??= state.request_id || undefined;
      if (state.status === 'IN_QUEUE' || state.status === 'IN_PROGRESS') {
        if (order) {
          if (order.fal?.needsReview) await update({ status: 'pending' });
          return;
        }
        continue;
      }
      if (response.status === 202 || state.status !== 'COMPLETED') throw new Error('Unknown Fal task status.');
      completed = true;
      if (state.error) {
        await update({ status: 'failed' });
        if (order) return;
        throw knownFailure(new Error('Fal video generation failed.'), 'upstream_task_failed');
      }
      await update({ status: 'succeeded' });
    }
  } catch (error) {
    // Only the original live wait owns cancellation. A lookup must be read-only.
    if (input.submission && !completed) await cancelFalRequest(input.submission, statusUrl, apiKey, signal);
    throw error;
  }
  signal.throwIfAborted();
  // A new lookup must establish unavailability again. An access or transport
  // failure must not leave a previous missing-result hint authorizing a retry.
  if (order?.fal?.needsReview === 'result_missing') await update({ status: 'succeeded' });
  const response = await get(resultUrl, 'result');
  if (!response) return;
  const unavailable = async () => {
    signal.throwIfAborted();
    await update({ status: 'succeeded', needsReview: 'result_missing' });
    if (!order) throw new Error('Check the original Fal task. The result is unavailable.');
    return undefined;
  };
  // A failed body read is a transport error. Only inspect a fully received
  // response, and never offer replacement for an ambiguous access/error page.
  const body = (await response.text()).trim();
  let result: { request_id?: unknown; outputs?: unknown; error?: unknown };
  try {
    result = JSON.parse(body);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const expired = /^<(?:!doctype html|html)\b/i.test(body) &&
      /^(?:(?:result|video|file|link)\s+(?:has\s+)?)?expired[.!]?$/i.test(body.replace(/<[^>]*>/g, ' ').trim());
    if (!body || expired ||
        (/^\{\s*"(?:outputs|video|videos)"\s*:/.test(body) && !body.includes('"request_id"'))) return unavailable();
    throw new Error('Invalid Fal queue response.');
  }
  if (id && result?.request_id !== undefined && result.request_id !== id) throw new VideoRecoveryAccessError(403);
  if (!result?.error && Array.isArray(result?.outputs) && !result.outputs.length) return unavailable();
  const urls = extractFalOutputs(result, 'video', true);
  if (order?.fal?.expectedOutputCount && order.fal.expectedOutputCount !== urls.length) throw new Error('Fal output count changed.');
  if (!result.error && urls.length === 1 && /^\/(?![\\/])/.test(urls[0])) return unavailable();
  await update({ status: 'succeeded', expectedOutputCount: urls.length });
  let missing = false;
  try {
    return await downloadVideos(urls, base, signal, status => { missing = status === 404 || status === 410; }, request);
  } catch (error) {
    if (missing) {
      await update({ status: 'succeeded', needsReview: 'result_missing' });
      if (order) return;
    }
    throw error;
  }
}

export async function submitFalVideo(req: VideoGenerationRequest, provider: ProviderConfig, model: string,
  image: string | Buffer | undefined, session: FalSession) {
  const base = falBase(provider.baseUrl);
  const apiKey = provider.apiKey!;
  const parts = model.replace(/^fal:/, '').split('/');
  if (parts.some(part => !/^[\w.-]+$/.test(part) || part === '.' || part === '..')) {
    throw new Error('Invalid Fal endpoint.');
  }
  const channel = videoChannelHash(provider.id, 'fal-video', base, apiKey);
  const signal = req.signal ?? new AbortController().signal;
  const submitted = await submitFalMedia({
    apiKey, baseUrl: base, model, image, modality: 'video', prompt: req.prompt, extraParams: req.extraParams, signal,
  }, {
    async prepare() {
      await session.reserve(provider.id, model, channel);
      await req.beforeDispatch?.();
      await session.checkDispatch();
    },
    sent: () => session.sent(),
    rejected: req.onDispatchRejected,
  });
  const id = typeof submitted.request_id === 'string' ? submitted.request_id || undefined : undefined;
  const taskId = validId(id) ? id : undefined;
  if (!taskId && base === DEFAULT_FAL_QUEUE_URL) throw new Error('Fal submission unconfirmed. Check your provider history.');
  const statusUrl = typeof submitted.status_url === 'string' && URL.parse(submitted.status_url);
  const resultUrl = typeof submitted.response_url === 'string' && URL.parse(submitted.response_url);
  const route = taskId && statusUrl && resultUrl ? falRoute(base, model, taskId, statusUrl, resultUrl) : undefined;
  if (taskId) await session.update({ taskId, status: 'pending', route, needsReview: route ? undefined : 'route_invalid' });
  // A custom gateway's live URLs need not form a durable recovery receipt.
  // Never persist an unvalidated ID or the URLs, or guess them after a restart.
  if (!statusUrl || !resultUrl || [statusUrl, resultUrl].some(url => url.origin !== new URL(base).origin ||
      url.username || url.password) || (!route && base === DEFAULT_FAL_QUEUE_URL)) throw new VideoRecoveryAccessError(403);
  if (!taskId) await session.update({ status: 'pending', needsReview: 'route_invalid' });
  const outputs = await lookupVideo({ base, apiKey, id, statusUrl, resultUrl, signal, update: session.update, submission: submitted });
  if (!outputs) throw new Error('Fal video unavailable.');
  return { outputs, predictionId: taskId };
}

export async function recoverFalVideo(order: VideoOrder, provider: ProviderConfig | undefined,
  update: FalSession['update'], signal = new AbortController().signal) {
  const id = order.taskId;
  const route = order.fal?.route;
  const model = order.take.modelId;
  if (!provider?.enabled || provider.kind !== 'fal' || !provider.apiKey?.trim() || !model || !validId(id) ||
      order.compatible?.protocol !== 'fal-video' || provider.id !== order.compatible.providerId ||
      provider.id !== order.take.providerId || !route) throw new VideoRecoveryAccessError(403);
  const base = falBase(provider.baseUrl);
  if (videoChannelHash(provider.id, 'fal-video', base, provider.apiKey) !== order.accountHash) throw new VideoRecoveryAccessError(403);
  const origin = new URL(base).origin;
  const statusUrl = URL.parse(origin + route.statusPath);
  const resultUrl = URL.parse(origin + route.resultPath);
  const checked = statusUrl && resultUrl && falRoute(base, model, id, statusUrl, resultUrl);
  if (!checked || checked.statusPath !== route.statusPath || checked.resultPath !== route.resultPath) throw new VideoRecoveryAccessError(403);
  return lookupVideo({ base, apiKey: provider.apiKey, id, statusUrl, resultUrl, signal, update, order });
}
