import copy from '../../shared/local-image-errors.json' with { type: 'json' };
import { currentGeneration } from '../generation-tracking.ts';
import { localFailure, localResponseError } from './local-diagnostics.ts';
import type { LocalVideoEngine } from './local-video.ts';

type Source = keyof typeof copy;

export class LocalImageError extends Error {
  readonly status?: number;
  readonly code: `local_image_${Source}`;

  constructor(source: Source, status?: number) {
    super(copy[source]['en-US']);
    this.status = status;
    this.name = 'LocalImageError';
    this.code = `local_image_${source}`;
    localFailure(this, source, status);
  }
}

export function unavailableLocalImage(providerId = 'local-minimax-h3'): never {
  currentGeneration()?.resolved('local/minimax-h3-image', providerId, 'local-video');
  throw new LocalImageError('engine_not_ready');
}

export async function localImageFetch(url: string, init: RequestInit, request: typeof fetch = fetch) {
  init.signal?.throwIfAborted();
  let response: Response;
  try {
    response = await request(url, init);
  } catch (error) {
    init.signal?.throwIfAborted();
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error;
    throw new LocalImageError('connection_failed');
  }
  if (response.ok || init.method !== 'POST') return response;
  const status = response.status;
  await response.body?.cancel();
  if (status === 503) throw new LocalImageError('engine_not_ready', status);
  if (status === 0) throw new LocalImageError('connection_failed');
  if (status === 404 || status === 405) throw new LocalImageError('endpoint_unsupported', status);
  if (status === 400 || status === 422) throw new LocalImageError('invalid_request', status);
  throw localResponseError(status, `Local image request failed (HTTP ${status})`);
}

async function probeMetadata(response: Response) {
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  try {
    return await response.json() as Record<string, unknown> | null;
  } catch (error) {
    if (error instanceof SyntaxError) return;
    if (error instanceof TypeError) throw new LocalImageError('connection_failed');
    throw error;
  }
}

export async function checkLocalImageEndpoint(
  engine: LocalVideoEngine, baseUrl: string, headers: Record<string, string>, edit: boolean, signal?: AbortSignal,
  customGraph = false,
) {
  if (engine === 'h3c' || engine === 'h3-ncnn') throw new LocalImageError('endpoint_unsupported');
  const comfy = engine === 'comfyui' || engine === 'freevideo';
  const root = baseUrl.replace(/\/v1$/i, '');
  const v1 = root + '/v1';
  const endpoint = engine === 'tela' && edit ? 'edits' : 'generations';
  const url = comfy ? baseUrl + '/object_info/MiniMaxH3ImageGenerate' : v1 + '/images/' + endpoint;
  const timeout = AbortSignal.timeout(5_000);
  const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const probe = async (target: string, method: 'GET' | 'OPTIONS') => {
    const response = await localImageFetch(target, { method, headers, signal: probeSignal, redirect: 'error' });
    if (response.status === 503 || response.status === 0) {
      await response.body?.cancel();
      throw response.status ? new LocalImageError('engine_not_ready', 503) : new LocalImageError('connection_failed');
    }
    return response;
  };
  const readiness = await probeMetadata(await probe(comfy ? baseUrl + '/system_stats' : root + '/health', 'GET'));
  if (readiness?.ready === false || ['loading', 'starting', 'not_ready'].includes(String(readiness?.status))) {
    throw new LocalImageError('engine_not_ready');
  }
  // A custom API graph can run on stock ComfyUI without the MiniMax node.
  if (comfy && customGraph) return;
  const response = await probe(url, comfy ? 'GET' : 'OPTIONS');
  // Older servers may omit discovery or reject OPTIONS even when POST works.
  if (comfy) {
    const info = await probeMetadata(response);
    if (info && typeof info === 'object' && !Array.isArray(info) && !info.error && !info.MiniMaxH3ImageGenerate) {
      throw new LocalImageError('endpoint_unsupported');
    }
  } else {
    await response.body?.cancel();
    const allow = response.headers.get('Allow');
    if (allow && !allow.split(',').some(method => method.trim().toUpperCase() === 'POST')) {
      throw new LocalImageError('endpoint_unsupported', response.ok ? undefined : response.status);
    }
  }
}
