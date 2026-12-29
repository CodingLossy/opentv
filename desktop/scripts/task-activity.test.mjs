import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventBus } from '../../server/events.ts';
import { ProjectStore } from '../../server/projects/store.ts';
import { WorkflowExecutor } from '../../server/workflows/executor.ts';
import { HttpJobs } from '../../server/workflows/http-jobs.ts';
import * as startup from '../../server/desktop-startup.ts';

test('sidecar activity strips job content, filters children and ignores unknown progress', () => {
  const job = { id: 'one', status: 'running', progress: 20, message: 'private', kind: 'export' };
  const activity = payload => startup.desktopActivity({ type: 'job:progress', payload });
  assert.deepEqual(activity({ job }), { type: 'opentv:activity', id: 'one', status: 'running', progress: 20 });
  assert.equal(activity({ job: { ...job, workflowJobId: 'workflow' } }), undefined);
  assert.equal(activity({}), undefined);
});

test('attachment preparation and context compaction do not announce a finished user task', () => {
  for (const kind of ['asset-upload', 'asset-copy', 'agent-compact']) {
    for (const status of ['running', 'completed', 'error']) {
      const job = { id: 'part', kind, status, progress: 100 };
      assert.equal(startup.desktopActivity({ type: 'job:progress', payload: { job } }), undefined);
    }
  }
});

async function fixture(t, show, locale = 'en-US', realTime = false, getWindow) {
  if (!realTime) t.mock.timers.enable({ apis: ['setTimeout'] });
  const { watchTasks } = await import('../src/taskActivity.ts');
  const child = new EventEmitter();
  const actions = [];
  const win = {
    isFocused: () => false, isDestroyed: () => false,
    setProgressBar: value => actions.push(value),
  };
  const notice = class extends EventEmitter {
    static isSupported() { return true; }
    constructor({ body }) { super(); this.body = body; }
    show() { if (show) return show(this); actions.push(this.body); this.emit('click'); }
  };
  const power = {
    start: mode => { actions.push(mode); return 0; },
    stop: id => actions.push('stop-' + id),
  };
  const send = (id, status, progress = 0) => child.emit('message', { type: 'opentv:activity', id, status, progress });
  const refresh = watchTasks(child, power, notice, getWindow ?? (() => win), () => actions.push('focus'), () => locale);
  return { actions, win, child, send, refresh };
}

test('parallel jobs share one blocker, report progress, notify in background and ignore duplicates', async t => {
  const { actions, send } = await fixture(t);
  send('one', 'running', 20);
  send('two', 'running', 40);
  send('one', 'completed');
  send('one', 'completed');
  send('two', 'cancelled');
  assert.deepEqual(actions, ['prevent-app-suspension', 0.2, 0.3, 0.4, 'Task completed', 'focus', 'stop-0', -1]);
});

test('foreground, waiting, expired and disconnected tasks release without stale notifications', async t => {
  const { actions, child, send, win } = await fixture(t);
  win.isFocused = () => true;
  send('one', 'running');
  send('one', 'completed');
  send('two', 'running');
  send('two', 'waiting');
  send('three', 'running');
  t.mock.timers.tick(2 * 60 * 60 * 1000);
  assert.equal(actions.at(-1), -1);
  send('four', 'running');
  child.emit('disconnect');
  send('four', 'completed');
  assert.deepEqual(actions, Array(4).fill(['prevent-app-suspension', 2, 'stop-0', -1]).flat());
});

test('completion after window destruction releases the blocker without notifying or querying focus', async t => {
  const { actions, send, win } = await fixture(t);
  send('one', 'running');
  win.isDestroyed = () => true;
  win.isFocused = () => { throw new Error('Object has been destroyed'); };
  send('one', 'completed');
  assert.deepEqual(actions, ['prevent-app-suspension', 2, 'stop-0']);
});

test('a closed window does not receive an error notice', async t => {
  const { actions, send } = await fixture(t, undefined, 'en-US', false, () => null);
  send('one', 'running');
  send('one', 'error');
  assert.deepEqual(actions, ['prevent-app-suspension', 'stop-0']);
});

test('notifications release native listeners after a missing close or synchronous failure', async t => {
  const notices = [];
  const { send } = await fixture(t, notice => {
    notices.push(notice);
    if (notices.length === 2) throw new Error('notifications disabled');
  });
  for (const id of ['missing', 'failed']) {
    send(id, 'running');
    send(id, 'completed');
  }
  assert.equal(notices[1].listenerCount('click'), 0);
  assert.equal(notices[0].listenerCount('click'), 1);
  t.mock.timers.tick(5 * 60 * 1000);
  assert.equal(notices[0].listenerCount('click'), 0);
});

test('a replacement window receives retained progress without starting another blocker', async t => {
  const { actions, win, send, refresh, child } = await fixture(t);
  win.isDestroyed = () => true;
  send('one', 'running', 70);
  win.isDestroyed = () => false;
  refresh();
  child.emit('disconnect');
  refresh();
  assert.deepEqual(actions, ['prevent-app-suspension', 0.7, 'stop-0', -1]);
});

test('reopening after a windowless task finishes resets the Dock', async t => {
  const { actions, win, send, refresh } = await fixture(t);
  send('one', 'running', 70);
  win.isDestroyed = () => true;
  send('one', 'cancelled');
  win.isDestroyed = () => false;
  refresh();
  assert.deepEqual(actions, ['prevent-app-suspension', 0.7, 'stop-0', -1]);
});

for (const [name, good, bad, expected, stopOnError = false, cancel = 0] of [
  ['partial', 1, 2, 'Workflow partially failed (2 nodes failed)'],
  ['early stop', 1, 2, 'Workflow partially failed (1 node failed)', true],
  ['success', 2, 0, 'Task completed'],
  ['failure', 0, 2, 'Task failed'],
  ['child cancellation', 0, 0, undefined, false, 2],
]) {
  test('background workflow notification preserves ' + name + ' across HTTP completion', { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'workflow notices '));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const executor = new WorkflowExecutor(store, {
      async generateImage({ prompt, model }) {
        if (prompt.startsWith('bad')) throw new Error('private provider detail');
        return { model, outputs: [{ buffer: Buffer.from('image'), mimeType: 'image/png' }] };
      },
    });
    const jobs = new HttpJobs(executor);
    t.after(() => jobs.close());
    const image = id => ({
      id, type: 'image', position: { x: 0, y: 0 },
      data: { nodeType: 'image', status: 'idle', label: id, prompt: id, model: 'test-image', mode: 'text-to-image' },
    });
    const { project, canvas } = await store.createProject({
      name: 'workflow', initialNodes: [
        ...Array.from({ length: good }, (_, i) => image('good' + i)),
        ...Array.from({ length: bad }, (_, i) => image('bad' + i)),
        ...Array.from({ length: cancel }, (_, i) => image('cancel' + i)),
        ...(bad ? [image('skipped')] : []),
      ],
      initialEdges: bad ? [{ id: 'edge', source: 'bad0', target: 'skipped' }] : [],
    });
    const bodies = [];
    const { child } = await fixture(t, notice => { bodies.push(notice.body); notice.emit('close'); }, 'en-US', true);
    const previous = eventBus.onJobProgress;
    t.after(() => { eventBus.onJobProgress = previous; child.emit('disconnect'); });
    const finished = Promise.withResolvers();
    const publicOutcomes = [];
    t.after(eventBus.subscribe((event, outcome) => {
      if (event.type === 'job:progress' && event.payload?.job?.kind === 'workflow' && event.payload.job.finishedAt) {
        publicOutcomes.push([outcome, event.payload.job.failedNodes, event.payload.job.succeededNodes]);
      }
    }));
    let cancelled = 0;
    eventBus.onJobProgress = (event, outcome) => {
      const job = event.payload.job;
      if (cancel && job.workflowJobId && job.status === 'queued') {
        queueMicrotask(() => { if (executor.cancelJob(job.id)) cancelled++; });
      }
      const activity = startup.desktopActivity(event, outcome);
      if (!activity) return;
      child.emit('message', activity);
      if (event.payload.job.finishedAt) finished.resolve(activity);
    };
    const queued = await jobs.run({ req: { query: () => undefined }, json: body => body },
      { kind: 'workflow', projectId: project.id, canvasId: canvas.id },
      ({ jobId, signal }) => executor.runWorkflow(project.id, canvas.id, { jobId, signal, all: true, stopOnError, concurrency: 1 }));
    const terminal = await finished.promise;
    // Queued child cancellation restores node status asynchronously. Drain those
    // writes before removing the temporary canvas directory.
    if (cancel) await executor.drainCanvasWrites();
    const job = executor.getJob(queued.jobId);
    if (stopOnError) {
      assert.equal(job.status, 'error');
    } else {
      assert.equal(job.status, 'completed', 'partial results must remain readable through polling');
      const result = jobs.result(job, '/api');
      assert.equal(result.canvas.nodes.filter(node => node.data.status === 'completed').length, good);
      if (bad) assert.equal(result.canvas.nodes.find(node => node.id === 'skipped').data.status, 'error');
    }
    assert.equal(cancelled, cancel);
    assert.deepEqual(bodies, cancel ? [] : [expected]);
    assert.deepEqual(publicOutcomes, [[undefined, undefined, undefined]]);
    assert.deepEqual(terminal, {
      type: 'opentv:activity', id: queued.jobId, status: cancel ? 'cancelled' : bad ? 'error' : 'completed', progress: job.progress,
      ...(good && bad ? { failedNodes: stopOnError ? 1 : bad } : {}),
    });
  });
}

test('cancelled and waiting workflows do not notify about earlier node failures', async t => {
  const { child, send, actions } = await fixture(t);
  for (const status of ['cancelled', 'waiting']) {
    send('one', 'running');
    const job = { id: 'one', kind: 'workflow', status, progress: 50 };
    const event = startup.desktopActivity({ type: 'job:progress', payload: { job } }, { failedNodes: 2, succeededNodes: 1, cancelledNodes: 0 });
    child.emit('message', event);
  }
  assert.deepEqual(actions, Array(2).fill(['prevent-app-suspension', 2, 'stop-0', -1]).flat());
});

test('localized partial failures show the exact count and stay silent in the foreground', async t => {
  for (const [locale, expected] of [
    ['en-US', 'Workflow partially failed (1 node failed)'],
    ['zh-CN', '工作流部分失败（1 个节点失败）'],
    ['ja-JP', 'ワークフローの一部が失敗しました（失敗したノード数 1）'],
    ['ko-KR', '워크플로 일부 실패 (노드 1개 실패)'],
  ]) {
    const bodies = [];
    const { child, win, send } = await fixture(t, notice => { bodies.push(notice.body); notice.emit('close'); }, locale, true);
    for (const focused of [false, true]) {
      win.isFocused = () => focused;
      send('one', 'running');
      child.emit('message', { type: 'opentv:activity', id: 'one', status: 'error', progress: 100, failedNodes: 1 });
    }
    child.emit('disconnect');
    assert.deepEqual(bodies, [expected]);
  }
});
