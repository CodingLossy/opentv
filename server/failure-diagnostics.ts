import { knownFailureReason, ModelUnavailableError, MissingProviderCredentialsError, VideoPendingError } from './providers/errors.ts';
import type { GenerationFinished, WorkflowRunFinished } from './tracking-inputs.ts';

const nodeTypes = new Set(['text', 'script', 'director', 'image', 'video', 'audio', 'editor', 'stage3d']);
const workflowStages = new Set(['preflight', 'prepare', 'queue', 'submit', 'generate', 'save']);

function failureReason(error: unknown) {
  const known = error instanceof Error ? knownFailureReason(error) : undefined;
  if (known) return known;
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'SCULTA_INPUT': return 'missing_input';
    case 'SCULTA_UNAVAILABLE': return 'engine_unavailable';
    case 'SCULTA_UNSUPPORTED': return 'unsupported';
    case 'SCULTA_PROCESS': case 'process': return 'process';
    case 'LOCAL_OUTPUT_INVALID': return 'invalid_output';
    case 'ENOSPC': case 'EDQUOT': return 'disk_full';
    case 'EPERM': case 'EACCES': case 'EROFS': return 'permission';
    case 'ENOENT': return 'missing_file';
    case 'local_video_engine_not_ready': case 'local_image_engine_not_ready': return 'engine_not_ready';
    case 'local_video_endpoint_unsupported': case 'local_image_endpoint_unsupported': return 'endpoint_unsupported';
    case 'local_video_invalid_request': case 'local_image_invalid_request': return 'invalid_request';
    case 'local_video_connection_failed': case 'local_image_connection_failed': return 'connection_failed';
    case 'comfy_execution_failed': return 'process';
    default: return error instanceof Error ? uncodedReason(error) : 'other';
  }
}

function uncodedReason(error: Error) {
  if (error instanceof ModelUnavailableError || error.name === 'NoAccountModelError') return 'model_unavailable';
  if (error instanceof MissingProviderCredentialsError) return 'provider_unavailable';
  if (error instanceof VideoPendingError || error.name === 'VideoSubmissionUnknownError') return 'order_unconfirmed';
  if (['TypeError', 'ReferenceError', 'RangeError'].includes(error.name)) {
    // fetch reports a dropped connection as a TypeError and keeps the socket error in cause.
    if (!error.cause) return 'internal_error';
    const code = (error.cause as { code?: unknown }).code;
    return typeof code === 'string' && /^(?:UND_ERR_|E(?!RR_)[A-Z_]+$)/.test(code) ? 'connection_failed' : 'other';
  }
  // Provider details follow the first colon or brace. Read only our own wording before them.
  const summary = error.message.split(/[:{]/, 1)[0];
  if (/\bsubmission (?:outcome|result is) unknown\b|^Submission unconfirmed\b|\bsubmission state is still pending\b/.test(summary)) return 'order_unconfirmed';
  const http = /\bHTTP (\d{3})\b|\((\d{3})\)/.exec(summary);
  // Only OpenDesignMediaError has a phase. Its billing and rate limit messages omit the status.
  const status = 'phase' in error && 'status' in error ? Number(error.status) : Number(http?.[1] ?? http?.[2] ?? 200);
  if (status >= 400) return status < 500 ? 'upstream_rejected' : 'other';
  if (/\bdid not return\b|\breturned (?:no|neither)\b|\bwithout (?:\S+ ){0,3}(?:outputs?|assets)\b/i.test(summary)) return 'invalid_output';
  if (/\bexited with code\b|^Failed to (?:launch|spawn)\b/.test(summary)) return 'process';
  return 'other';
}

// The stack starts with the message, which can quote user content. Read only the frames after it,
// and only from our own files. A constructor frame hides the code that raised the error.
const ownFile = /[\\/](?:server|shared|mcp|cli|chunks)[\\/](?:[\w.-]+[\\/]){0,4}([\w.-]{1,80}\.(?:ts|mjs):\d{1,8}:\d{1,8})\)?$/;

export function failureSite({ outcome, error }: { outcome: string; error?: unknown }): { failure_site?: string } {
  if (outcome !== 'failure' || !(error instanceof Error)) return {};
  let frames: string[];
  try {
    // The message may have changed since the stack was built. Then its end is unknown, so report nothing.
    const { message, stack } = error;
    const header = /^[\w$.]{1,80}(?: \[\w{1,80}\])?/.exec(stack ?? '')?.[0];
    const start = header + (message && ': ' + message);
    if (!header || !stack?.startsWith(start) || !/^\r?\n/.test(stack.slice(start.length))) return {};
    frames = stack.slice(start.length).split(/\r?\n/).slice(1);
  } catch {
    // fail-open: an unreadable stack must not replace the original error or lose the event.
    return {};
  }
  for (const frame of frames) {
    if (/^\s+at new |[\\/]node_modules[\\/]/.test(frame)) continue;
    const file = ownFile.exec(frame)?.[1];
    const name = /^\s+at (?:async )?([\w$.<>]{1,80}) .*\(/.exec(frame)?.[1];
    if (file) return { failure_site: name ? name + '@' + file : file };
  }
  return {};
}

const taskCodes = new Set([
  'insufficient_balance', 'insufficient_credits', 'tier_limit_exceeded', 'plan_required', 'forbidden', 'not_entitled',
  'unauthorized', 'auth_expired', 'invalid_token', 'token_expired', 'rate_limited', 'rate_limit_exceeded',
  'too_many_requests', 'video_concurrency_limit_exceeded', 'request_state_unknown',
  'content_policy_violation', 'input_image_rejected', 'inputimagesensitivecontentdetected',
  'provider_error', 'provider_task_failed', 'upstream_error', 'upstream_request_failed', 'upstream_unavailable',
  'upstream_capacity_unavailable', 'upstream_response_invalid', 'server_busy', 'internal_error', 'service_unavailable',
  'timeout', 'upstream_timeout', 'upstream_queue_timeout', 'expired', 'task_expired',
  'upstream_rate_limited', 'provider_concurrency_exceeded',
  'invalid_request', 'invalid_request_error', 'invalid_model', 'model_not_found', 'asset_not_found',
]);

export function platformTaskCode(value: unknown) {
  const code = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return taskCodes.has(code) ? code : 'other';
}

export function generationDiagnostics(input: GenerationFinished) {
  const requested = input.requestedCount ?? 1;
  const succeeded = input.succeededCount ?? (input.outcome === 'success' ? requested : 0);
  const counts = {
    requested_count: requested,
    succeeded_count: succeeded,
    failed_count: requested - succeeded,
    ...(input.nodeDigest && /^[a-f0-9]{64}$/.test(input.nodeDigest) ? { node_id: input.nodeDigest } : {}),
  };
  if (input.nodeType === 'stage3d') return { ...counts, ...scultaFailure(input) };
  const { videoFrames, failureStage, upstreamErrorCode } = input;
  const failure = input.outcome === 'failure';
  return {
    ...counts,
    ...(input.nodeType === 'video' && videoFrames && typeof videoFrames.first === 'boolean' && typeof videoFrames.last === 'boolean'
      ? { has_first_frame: videoFrames.first, has_last_frame: videoFrames.last } : {}),
    ...(failure && failureStage && (workflowStages.has(failureStage) || ['read', 'upload', 'quote', 'poll', 'download'].includes(failureStage))
      ? { failure_stage: failureStage } : {}),
    ...(failure ? { failure_reason: failureReason(input.error) } : {}),
    ...(failure && failureStage === 'poll' && upstreamErrorCode !== undefined
      ? { upstream_error_code: platformTaskCode(upstreamErrorCode) } : {}),
  };
}

function scultaFailure(input: GenerationFinished) {
  const stage = input.scultaStage;
  if (input.outcome !== 'failure' || input.nodeType !== 'stage3d' || input.modelProvider !== 'sculta' ||
    !(stage === 'build' || stage === 'render' || stage === 'save')) return {};
  return { failure_stage: stage, failure_reason: failureReason(input.error) };
}

export function workflowFailure(input: WorkflowRunFinished) {
  if (input.outcome !== 'failure') return {};
  const { failureStage, failedNodeType, failedGenerationId } = input;
  return {
    failure_stage: failureStage && workflowStages.has(failureStage) ? failureStage : 'workflow',
    failure_reason: failureReason(input.error),
    ...(failedGenerationId && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(failedGenerationId)
      ? { failed_generation_id: failedGenerationId } : {}),
    ...(failedNodeType && nodeTypes.has(failedNodeType) ? { failed_node_type: failedNodeType } : {}),
  };
}
