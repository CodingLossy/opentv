import type { Context, Hono } from 'hono';
import type { ProviderService } from '../providers/store.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { MediaChoice } from '../../shared/media-retry.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';

export function registerMediaRetry(api: Hono, store: ProjectStore, providers: ProviderService,
  canReadProject: (c: Context, id: string) => boolean) {
  api.get('/projects/:id/canvases/:cid/nodes/:nid/media-retry', async c => {
    const { mediaRetry, mediaOwner } = await import('./media-batches.ts');
    const { id, cid, nid } = c.req.param();
    const result = await mediaRetry(store, id, cid, nid,
      async () => mediaOwner(await providers.getOpenDesignScopeOptions()), source => canReadProject(c, source));
    return c.json({ retry: result?.view ?? null }, 200, { 'Cache-Control': 'no-store' });
  });
}

export function registerFalRelease(api: Hono, store: ProjectStore, canReadProject: (c: Context, id: string) => boolean) {
  api.get('/projects/:id/video-orders/:orderId/replacement', async c => {
    const { id, orderId } = c.req.param();
    const { revision, version } = c.req.query();
    const { falReplacementEligible } = await import('./fal-orders.ts');
    const eligible = !!revision && !!version && await falReplacementEligible(
      store, id, orderId, revision, Number(version), project => canReadProject(c, project));
    return c.json({ eligible }, 200, { 'Cache-Control': 'no-store' });
  });
  api.post('/projects/:id/video-orders/:orderId/release', async c => {
    const body = await c.req.json<Record<string, unknown>>();
    const { confirmationVersion, expectedRevision } = body ?? {};
    if (typeof confirmationVersion !== 'number' || !Number.isSafeInteger(confirmationVersion) || typeof expectedRevision !== 'string' || !expectedRevision) {
      return c.json({ error: 'Refresh the original video order.' }, 400);
    }
    const { releaseFalOrder } = await import('./fal-orders.ts');
    await releaseFalOrder(store, c.req.param('id'), c.req.param('orderId'), confirmationVersion, expectedRevision,
      id => canReadProject(c, id));
    return c.json({ released: true });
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
  const { idempotencyKey: _ignoredKey, locale, expectedRevision, expectedVideoSpecs, confirmation, confirmedVideoOrderId, confirmedVideoOrderVersion, mediaChoice, ...overrides } = rawBody;
  if (confirmedVideoOrderVersion !== undefined && (typeof confirmedVideoOrderVersion !== 'number' ||
      !Number.isSafeInteger(confirmedVideoOrderVersion) || typeof confirmedVideoOrderId !== 'string' ||
      !confirmedVideoOrderId || typeof expectedRevision !== 'string' || !expectedRevision ||
      idempotencyKey || mediaChoice || Object.keys(overrides).length)) {
    throw new NodeValidationError('Refresh the original Fal order.');
  }
  const mediaRun = c.req.path.endsWith('/run-media');
  if (mediaRun !== (mediaChoice !== undefined) || mediaRun && (!enabled || !mediaChoice || confirmedVideoOrderId || idempotencyKey)) {
    throw new NodeValidationError('Refresh the media order.');
  }
  return { idempotencyKey, locale, expectedRevision, expectedVideoSpecs, confirmation, confirmedVideoOrderId, confirmedVideoOrderVersion,
    mediaChoice: mediaChoice as MediaChoice | undefined, overrides };
}
