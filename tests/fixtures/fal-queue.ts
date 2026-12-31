import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { ProjectStore } from '../../server/projects/store.ts';
import { ProviderService, createWorkflowProviderAdapter } from '../../server/providers/store.ts';
import { WorkflowExecutor } from '../../server/workflows/executor.ts';
import { ExecutionReceipt } from '../../server/workflows/execution-guard.ts';
import { VALID_MP4_BUFFER } from './media.ts';

const endpoint = 'studio/clip/text-to-video';
export const model = 'fal:' + endpoint;
export const base = 'https://queue.example.invalid';
export const provider = { id: 'fal', kind: 'fal', enabled: true, apiKey: 'fixture-key', baseUrl: base } as const;

// Mock the transport only. Assert durable state from disk at every network boundary.
export async function falQueue(t: TestContext, batches = false) {
  const root = await mkdtemp(join(tmpdir(), 'fal-queue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const delay = timers.setTimeout;
  t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: object) =>
    delay(ms === 2500 ? 0 : ms, value, options));
  const config = join(root, 'fixture.json');
  const env = { OPENTV_MEDIA_BATCHES: batches ? '1' : '0' };
  const projects = join(root, 'projects');
  const disk = () => new ProjectStore(projects, {}, env);
  const store = disk();
  const service = new ProviderService(config);
  const executors: WorkflowExecutor[] = [];
  const open = (repo = disk(), providers = new ProviderService(config)) => {
    const executor = new WorkflowExecutor(repo, createWorkflowProviderAdapter(providers));
    executors.push(executor);
    return executor;
  };
  t.after(() => { for (const executor of executors) executor.close(); });
  const queue = {
    models: [{ endpoint_id: endpoint, category: 'text-to-video' }],
    bodies: [] as Array<Record<string, unknown>>,
    posts: 0, polls: 0, results: 0, downloads: [] as string[], outputs: 1,
    retrievals: [] as Array<{ url: string; auth: string | null; redirect?: RequestRedirect }>,
    redirect: undefined as ((url: URL) => Response | undefined) | undefined, signedRoute: false,
    loseResponse: false, invalidRoute: false, pollFailure: false,
    receiptId: undefined as string | null | undefined, replyId: undefined as string | undefined,
    state: 'COMPLETED', statusCode: 200, resultCode: 200, downloadCode: 200, failure: undefined as string | undefined,
    cancels: [] as Array<{ url: string; authenticated: boolean; redirect?: RequestRedirect; aborted?: boolean }>,
    cancelCode: 202, cancelUrl: undefined as string | undefined,
    onPoll: undefined as ((signal: AbortSignal) => void) | undefined,
    accepted: undefined as (() => void) | undefined,
    beforeResult: undefined as (() => Promise<void>) | undefined,
  };
  const { project, canvas } = await store.createProject({ name: 'Offline Fal queue' });
  const ids = [project.id, canvas.id] as const;
  const { node } = await store.addNode(...ids, { type: 'video', data: {
    providerId: provider.id, model, mode: 'text-to-video', prompt: 'private fixture prompt',
  } });
  const args = [...ids, node.id] as const;
  const read = () => store.getProject(project.id);
  const order = async () => (await read()).videoOrders!.at(-1)!;
  const current = () => store.getCanvas(...ids);
  const selection = async () => (await current()).nodes.find(n => n.id === node.id)!.data;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit = {}) => {
    // The cancel path deliberately catches transport errors. Record every attempt before validating it in the test.
    if (init.method === 'PUT') {
      queue.cancels.push({ url, authenticated: new Headers(init.headers).get('Authorization') === 'Key ' + provider.apiKey,
        redirect: init.redirect, aborted: init.signal?.aborted });
      return new Response(null, { status: queue.cancelCode });
    }
    const parsedUrl = new URL(url);
    const { pathname, origin } = parsedUrl;
    assert.equal(origin, base, 'no request outside the mock');
    if (pathname === '/v1/models') return Response.json({ models: queue.models });
    const authorization = new Headers(init.headers).get('Authorization');
    if (init.method === 'POST') assert.equal(init.redirect, 'error');
    else {
      assert.equal(init.redirect, 'manual');
      queue.retrievals.push({ url, auth: authorization, redirect: init.redirect });
      const redirect = queue.redirect?.(parsedUrl);
      if (redirect) {
        return redirect;
      }
    }
    if (pathname.startsWith('/output/')) {
      assert.equal(authorization, null);
      const id = pathname.slice('/output/'.length, pathname.lastIndexOf('-'));
      const source = queue.receiptId === undefined ? (await read()).videoOrders?.find(o => o.taskId === id) : await order();
      assert.equal(source?.fal?.expectedOutputCount, queue.outputs);
      queue.downloads.push(pathname);
      return new Response(VALID_MP4_BUFFER, { status: queue.downloadCode });
    }
    assert.equal(authorization, 'Key ' + provider.apiKey);
    if (init.method === 'POST') {
      const post = ++queue.posts;
      assert.ok(queue.models.some(m => m.category.endsWith('-to-video') && pathname === '/' + m.endpoint_id));
      queue.bodies.push(JSON.parse(String(init.body)));
      const pending = (await read()).videoOrders!.findLast(o => !o.taskId && o.status === 'pending')!;
      assert.equal(pending.status, 'pending');
      assert.equal(pending.taskId, '');
      assert.equal(pending.waitTimedOut, 'needs_reconciliation');
      assert.equal(pending.fal?.needsReview, 'submit_unknown');
      const request_id = queue.receiptId === null ? undefined : queue.receiptId ?? 'req-' + post;
      const route = base + '/studio/clip/requests/' + (request_id ?? 'req-' + post);
      queue.accepted?.();
      if (queue.loseResponse) throw new Error('lost response after acceptance');
      const signed = queue.signedRoute ? '?signature=queue-secret' : '';
      return Response.json({ request_id, status_url: route + '/status' + signed, cancel_url: queue.cancelUrl ?? route + '/cancel?token=live-only',
        response_url: queue.invalidRoute ? 'https://other.invalid/' + request_id : route + signed });
    }
    assert.equal(init.method ?? 'GET', 'GET');
    const taskId = pathname.split('/')[4];
    const persisted = queue.receiptId === undefined ? (await read()).videoOrders?.find(o => o.taskId === taskId) : await order();
    assert.ok(persisted);
    if (queue.receiptId === undefined && !queue.signedRoute) assert.ok(persisted.fal?.route, 'task ID and paths were saved before lookup');
    else {
      assert.equal(persisted.taskId, queue.receiptId === undefined ? taskId : '');
      assert.equal(persisted.fal?.route, undefined);
      assert.equal(persisted.fal?.needsReview, 'route_invalid');
    }
    if (pathname.endsWith('/status')) {
      queue.polls++;
      if (queue.pollFailure) throw new Error('poll interrupted');
      assert.ok(init.signal);
      queue.onPoll?.(init.signal);
      return Response.json({ request_id: queue.replyId ?? (queue.receiptId === null ? undefined : taskId), status: queue.state, error: queue.failure }, { status: queue.statusCode });
    }
    assert.equal(pathname, '/studio/clip/requests/' + taskId);
    assert.equal(persisted.status, 'succeeded');
    queue.results++;
    await queue.beforeResult?.();
    const outputs = Array.from({ length: queue.outputs }, (_, i) => ({
      url: base + '/output/' + taskId + '-' + i + '.mp4?signature=mock-' + queue.results,
    }));
    return Response.json({ outputs }, { status: queue.resultCode });
  });
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider(provider);
  const executor = open(store, service);
  const confirm = async () => {
    const active = await order();
    return { confirmedVideoOrderId: active.id, confirmedVideoOrderVersion: active.fal!.confirmationVersion,
      expectedRevision: (await current()).revision };
  };
  return { root, args, ids, disk, store, service, queue, executor, open, node, project, read, order, current, selection, confirm,
    receipt: (key?: string) => new ExecutionReceipt(project.rootDir, canvas.id, node.id, key),
    metadata: () => readFile(join(project.rootDir, 'project.json'), 'utf8'),
    recover: async () => open().recoverVideoOrder(project.id, (await order()).id),
  };
}
