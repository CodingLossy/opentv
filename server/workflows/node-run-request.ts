import type { Context, Hono } from 'hono';
import { createWorkflowProviderAdapter, type ProviderService } from '../providers/store.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { MediaChoice } from '../../shared/media-retry.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';

export function registerMediaRetry(api: Hono, store: ProjectStore, providers: ProviderService,
  canReadProject: (c: Context, id: string) => boolean) {
  api.get('/projects/:id/canvases/:cid/nodes/:nid/media-retry', async c => {
    const { mediaRetry, mediaOwner } = await import('./media-batches.ts');
    const { id, cid, nid } = c.req.param();
    const result = await mediaRetry(store, id, cid, nid,
      async () => mediaOwner(await providers.getOpenDesignScopeOptions()), source => canReadProject(c, source), false, createWorkflowProviderAdapter(providers));
    return c.json({ retry: result?.view ?? null }, 200, { 'Cache-Control': 'no-store' });
  });
}

export async function nodeRunRequest(c: Context, enabled: boolean) {
  const rawBody = (await c.req.json().catch(error => {
    if (enabled && c.req.header('content-type')?.includes('application/json')) throw new NodeValidationError('Invalid run request.');
    if (error instanceof SyntaxError) return {};
    throw error;
  })) as Record<string, unknown>;
  const bodyIdempotencyKey =
    typeof rawBody.idempotencyKey === 'string' ? rawBody.idempotencyKey.trim() : undefined;
  const headerIdempotencyKey = c.req.header('idempotency-key')?.trim() || undefined;
  const idempotencyKey = headerIdempotencyKey || bodyIdempotencyKey || undefined;
  const { idempotencyKey: _ignoredKey, locale, expectedRevision, expectedVideoSpecs, confirmation, confirmedVideoOrderId, mediaChoice, ...overrides } = rawBody;
  const mediaRun = c.req.path.endsWith('/run-media');
  if (mediaRun !== (mediaChoice !== undefined) || mediaRun && (!enabled || !mediaChoice || confirmedVideoOrderId || idempotencyKey)) {
    throw new NodeValidationError('Refresh the media order.');
  }
  return { idempotencyKey, locale, expectedRevision, expectedVideoSpecs, confirmation, confirmedVideoOrderId,
    mediaChoice: mediaChoice as MediaChoice | undefined, overrides };
}
