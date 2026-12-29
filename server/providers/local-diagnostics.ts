import { knownFailure } from './errors.ts';
import type { LocalVideoEngine } from './local-video.ts';

type LocalFailure = 'engine_not_ready' | 'endpoint_unsupported' | 'invalid_request' | 'connection_failed'
  | 'weights' | 'executable' | 'input' | 'output' | 'backend_route' | 'backend_response' | 'unsupported';
const inputCodes = new Set(['media_input_missing', 'media_input_empty', 'media_input_corrupt', 'media_input_cross_project',
  'video_ref_missing_image', 'video_ref_single_image', 'video_ref_slot_limit', 'video_ref_unfilled_slots', 'video_i2v_missing_first_frame']);
const engines = new Set<LocalVideoEngine>(['h3c', 'h3-ncnn', 'comfyui', 'freevideo', 'sglang', 'tela']);

// Keep HTTP error mapping independent of the lazy video preflight module.
export abstract class LocalVideoRequestError extends Error {
  abstract readonly code: string;
}

// Keep transport errors intact. Only the operation that failed can identify its resource.
type Missing = 'node' | 'model' | 'endpoint';
const failures = new WeakMap<Error, { source: LocalFailure; status?: number; missing?: Missing }>();

export function localFailure<T extends Error>(error: T, source: LocalFailure, status?: number, missing?: Missing): T {
  failures.set(error, { source, status, missing });
  return error;
}

export function localResponseError(status: number, message: string, source?: 'input' | 'output') {
  // local_failure_source describes local HTTP failures. They are not an upstream rejection.
  return localFailure(knownFailure(new Error(message), 'other'), source ?? (status === 404 || status === 405 ? 'backend_route' : 'backend_response'), status);
}

export function localFileFailure(source: 'input' | 'output') {
  return (error: unknown): never => {
    if (error instanceof Error) localFailure(error, source);
    throw error;
  };
}

export function localDiagnostics(engine: LocalVideoEngine | undefined, error: unknown, failed: boolean) {
  const detail = error instanceof Error ? failures.get(error) : undefined;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const inputError = error instanceof Error && error.name === 'NodeValidationError' && typeof code === 'string' && inputCodes.has(code);
  const source = code === 'LOCAL_OUTPUT_INVALID' ? 'output' : inputError ? 'input' : 'unknown';
  return {
    ...(engine && engines.has(engine) ? { local_engine: engine } : {}),
    ...(failed ? { local_failure_source: detail?.source ?? source } : {}),
    ...(failed && detail?.missing ? { local_missing_resource: detail.missing } : {}),
    ...(failed && detail?.status ? { http_status: detail.status } : {}),
  };
}
