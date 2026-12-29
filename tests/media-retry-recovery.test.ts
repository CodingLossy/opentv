import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { eventBus } from '../server/events.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { imageLedger, readImageBatches } from '../server/workflows/image-batches.ts';
import { setup } from './fixtures/media-retry.ts';

for (const count of [1, 4]) {
  test('cancelling recovery during asset save leaves ' + count + ' newer images complete for immediate adaptation', async t => {
    const f = await setup(t, 'image', count);
    const { args, state, project, store } = f;
    state.onImageSubmitted = () => { state.imagePollUnauthorized = state.imageTasks === count; };
    assert.ok(!(await f.submit()).ok);
    state.imagePollUnauthorized = false;
    f.clear();
    const [batch] = readImageBatches(imageLedger(project.rootDir, args[1], args[2]));
    const legacy = new ProjectStore(path.dirname(project.rootDir), {}, {});
    await new WorkflowExecutor(legacy, createWorkflowProviderAdapter(f.studio.providers)).runNode(...args);
    await store.updateProject(args[0], { tags: ['adaptation'] });
    const keys = f.keys();
    const before = (await store.getCanvas(args[0], args[1])).nodes[0].data;
    assert.equal(before.status, 'completed');
    assert.equal(before.outputAssets?.length, count);
    const controller = new AbortController();
    t.after(eventBus.subscribe(event => {
      if (event.projectId === project.id && event.type === 'assets:updated') controller.abort();
    }));
    const executor = f.reopen();
    await assert.rejects(executor.runNode(...args, { signal: controller.signal, mediaChoice: await f.choose('recover') }));
    assert.ok(controller.signal.aborted);
    // No intervening canvas read: adaptation must see the correct status on its first pass.
    await executor.runWorkflow(args[0], args[1], { all: true });
    assert.deepEqual(f.keys(), keys);
    const data = (await store.getCanvas(args[0], args[1])).nodes[0].data;
    assert.equal(data.status, 'completed');
    assert.deepEqual(data.outputAssets, before.outputAssets);
    assert.equal(data.activeTakeIndex, before.activeTakeIndex);
    assert.equal(data.takeHistory?.at(-1)?.id, 'take-' + batch.items[count - 1].key);
  });
}

for (const slot of [1, 2]) {
  test('Jobs shows recovered video ' + (slot + 1) + ' on an empty canvas without offering an obsolete fill', async t => {
    const f = await setup(t, 'video', 4);
    const { args, state, store } = f;
    const before = await store.getCanvas(args[0], args[1]);
    state.onVideoAccepted = () => { if (f.keys().length === slot + 1) state.pollFailure = { status: 401, body: {} }; };
    assert.ok(!(await f.submit()).ok);
    state.pollFailure = state.onVideoAccepted = undefined;
    const keys = f.keys();
    const order = (await store.getProject(args[0])).videoOrders!.at(-1)!;
    assert.equal(order.batch?.index, slot);
    assert.ok(order.taskId);
    const choice = await f.choose('recover');
    await store.updateCanvas(args[0], args[1], { nodes: before.nodes, edges: before.edges });
    const result = await f.app.request('/api/projects/' + args[0] + '/video-orders/' + order.id + '/recover', { method: 'POST' });
    assert.equal(result.status, 200, await result.text());
    const data = (await store.getCanvas(args[0], args[1])).nodes[0].data;
    assert.equal(data.status, 'completed');
    assert.equal(data.outputAssets?.length, 1);
    assert.equal(data.takeHistory![data.activeTakeIndex!].id, order.take.id);
    assert.deepEqual(data.takeHistory![data.activeTakeIndex!].outputAssets, data.outputAssets);
    assert.equal((await f.view())?.state, 'check');
    assert.equal((await f.submit(choice)).status, 409);
    assert.equal((await f.submit(await f.choose('fill'))).status, 409);
    assert.deepEqual(f.keys(), keys);
  });
}
