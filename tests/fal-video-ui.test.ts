import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { canvasFixture, loadUi } from './helpers/agent-context-fixture.ts';

test('Fal UI sends confirmation version zero only for an explicit replacement or unlink', async t => {
  const { api, vite } = await loadUi(t);
  const { falOrders } = await vite.ssrLoadModule('/src/api/fal-orders.ts');
  const requests: unknown[] = [];
  const job = { id: 'job-new', projectId: 'p', canvasId: 'a', nodeId: 'shot' };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if ((init.method ?? 'GET') === 'GET') {
      if (url.includes('/replacement?')) {
        assert.equal(init.cache, 'no-store');
        requests.push([url, 'lookup']);
        return Response.json({ eligible: true });
      }
      assert.equal(url, '/api/jobs/job-new?projectId=p');
      requests.push([url, 'poll']);
      return Response.json({ job: { ...job, status: 'completed', progress: 100 }, result: { canvas: { id: 'a' } } });
    }
    assert.equal(init.method, 'POST');
    requests.push([url, JSON.parse(String(init.body))]);
    if (url.endsWith('/run')) return Response.json({ jobId: job.id, job: { ...job, status: 'running', progress: 0 } });
    if (url.endsWith('/release')) return Response.json({ released: true });
    assert.ok(url.endsWith('/recover'));
    return Response.json({ status: 'saved', delivery: 'history_only' });
  });
  const result = await api.runNode('p', 'a', 'shot', undefined, 'r1', 'local', undefined, undefined, 'job-old', 'en-US', undefined, 0);
  assert.equal(result.canvas?.id, 'a');
  assert.equal((await falOrders.falReplacement('p', 'job-old', 0, 'r1')).eligible, true);
  assert.equal((await falOrders.releaseFalOrder('p', 'job-old', 0, 'r1')).released, true);
  assert.equal((await api.recoverVideoOrder('p', 'job-old')).delivery, 'history_only');
  assert.deepEqual(requests, [
    ['/api/projects/p/canvases/a/nodes/shot/run', {
      expectedRevision: 'r1', confirmedVideoOrderId: 'job-old', confirmedVideoOrderVersion: 0, locale: 'en-US',
    }],
    ['/api/jobs/job-new?projectId=p', 'poll'],
    ['/api/projects/p/video-orders/job-old/replacement?version=0&revision=r1', 'lookup'],
    ['/api/projects/p/video-orders/job-old/release', { confirmationVersion: 0, expectedRevision: 'r1' }],
    ['/api/projects/p/video-orders/job-old/recover', {}],
  ]);
});

test('Fal replacement is hidden until an unchanged live order has an affirmative hint', async t => {
  const { vite } = await loadUi(t);
  const { useFalReplacement } = await vite.ssrLoadModule('/src/components/canvas/nodes/useFalReplacement.ts');
  const order = { id: 'old', taskId: 'task', fal: { confirmationVersion: 0 }, compatible: { providerId: 'fal' } };
  const node = { providerId: 'fal', status: 'waiting' };
  const show = (changes = {}, overrides = {}) => {
    function Probe() {
      return useFalReplacement({ ...order, ...changes }, { ...node, ...overrides },
        [{ id: 'fal', kind: 'fal' }], canvasFixture()) ? 'replace' : 'lookup';
    }
    return renderToStaticMarkup(React.createElement(Probe));
  };
  assert.equal(show(), 'lookup');
  assert.equal(show({ taskId: '' }), 'replace');
  assert.equal(show({ fal: { confirmationVersion: 1, needsReview: 'result_missing' } }), 'replace');
  assert.equal(show({}, { stale: true }), 'replace');
  assert.equal(show({ taskId: '' }, { batchCount: 2 }), 'lookup');
  assert.equal(show({ taskId: '' }, { providerId: 'ark' }), 'lookup');
});

test('Studio does not treat a history-only response or an unconfirmed task as current output', async t => {
  const { store, api, vite } = await loadUi(t);
  const { falOrders } = await vite.ssrLoadModule('/src/api/fal-orders.ts');
  const canvas = { ...canvasFixture(), nodes: [
    { id: 'shot', type: 'video', position: { x: 0, y: 0 }, data: { prompt: 'Draft', status: 'error' } },
  ] };
  const order = { id: 'job-old', canvasId: 'a', nodeId: 'shot', status: 'succeeded', taskId: 'q1',
    compatible: { protocol: 'fal-video', providerId: 'fal' }, fal: { version: 1, confirmationVersion: 2 } };
  const feedback: string[] = [];
  const calls: string[] = [];
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas },
    projects: [{ id: 'p', videoOrders: [order] }], locale: 'en-US',
    refreshProjects: async () => {}, refreshProjectAssets: async () => {},
    pushToast: (message: string) => { feedback.push(message); },
  });
  api.runNode = async () => { calls.push('generate'); return {}; };
  api.recoverVideoOrder = async () => {
    calls.push('check');
    return { status: 'saved', delivery: 'history_only' };
  };
  falOrders.releaseFalOrder = async (...args: unknown[]) => { calls.push(args.join(',')); return { released: true }; };
  const { runNode, releaseFalOrder } = store.getState();
  await runNode('shot');
  assert.match(feedback.at(-1)!, /history/i);
  order.taskId = '';
  order.status = 'pending';
  api.recoverVideoOrder = async () => {
    calls.push('check');
    return { status: 'pending', delivery: 'needs_review' };
  };
  await runNode('shot');
  assert.match(feedback.at(-1)!, /unconfirmed/i);
  store.setState({ requestConfirmation: async () => false });
  await releaseFalOrder(order.id, 2);
  store.setState({ requestConfirmation: async () => true });
  await releaseFalOrder(order.id, 1);
  await releaseFalOrder(order.id, 2);
  assert.deepEqual(calls, ['check', 'check', 'p,job-old,2,r0']);
});
