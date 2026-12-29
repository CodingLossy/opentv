import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import type { TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { ProjectStore } from '../../server/projects/store.ts';
import { createWorkflowProviderAdapter } from '../../server/providers/store.ts';
import { WorkflowExecutor } from '../../server/workflows/executor.ts';
import { imageLedger, readImageBatches } from '../../server/workflows/image-batches.ts';
import { VALID_MP4_BUFFER } from './media.ts';
import { setup } from './media-retry.ts';

type Kind = 'image' | 'video';

export async function replacement(t: TestContext, kind: Kind, slot: number, complete: boolean) {
  // The mock gateway settles on the first poll.
  const delay = timers.setTimeout;
  const mock = t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: object) =>
    delay(ms === 2500 ? 0 : ms, value, options));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const f = await setup(t, kind, 4);
  const { args, state, store, project } = f;
  const [id, canvasId, nodeId] = args;
  const root = path.dirname(project.rootDir);
  const selection = async () => (await store.getCanvas(id, canvasId)).nodes[0].data;
  state.onImageSubmitted = () => { state.imagePollUnauthorized = state.imageTasks === slot; };
  state.onVideoAccepted = () => { if (f.keys().length === slot) state.pollFailure = { status: 401, body: {} }; };
  assert.ok(!(await f.submit()).ok);
  assert.equal(f.keys().length, slot);
  f.clear();
  state.imagePollUnauthorized = false;
  state.pollFailure = state.onVideoAccepted = undefined;
  const disk = new ProjectStore(root, {}, {});
  const providers = createWorkflowProviderAdapter(f.studio.providers);
  let orderId = '';
  let takeId: string;
  if (kind === 'image') {
    const item = readImageBatches(imageLedger(project.rootDir, canvasId, nodeId))[0].items[slot - 1];
    assert.equal(item.status, 'submitted');
    assert.ok(item.taskId);
    takeId = 'take-' + item.key;
    if (!complete) f.fault(slot + 1);
    const legacy = new WorkflowExecutor(disk, providers).runNode(...args);
    if (complete) await legacy;
    else await assert.rejects(legacy);
    f.clear();
  } else {
    const order = (await store.getProject(id)).videoOrders!.at(-1)!;
    assert.ok(order.taskId);
    orderId = order.id;
    takeId = order.take.id;
    // Generate replacement takes separately so the legacy provider cannot settle the pending video.
    const original = (await store.getCanvas(id, canvasId)).nodes[0];
    await store.addNode(id, canvasId, { ...original, id: 'replacement', data: {
      ...original.data, status: 'idle', outputAssets: undefined, takeHistory: undefined, activeTakeIndex: undefined,
    } });
    let sent = 0;
    const legacy = new WorkflowExecutor(disk, { ...providers, async generateVideo(input) {
      await input.beforeDispatch?.();
      if (++sent === 2 && !complete) throw new Error('interrupted');
      return { model: 'mock', outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }] };
    } }).runNode(id, canvasId, 'replacement');
    if (complete) await legacy;
    else await assert.rejects(legacy, /interrupted/);
    const newer = (await store.getCanvas(id, canvasId)).nodes.find(n => n.id === 'replacement')!.data;
    const history = [...(original.data.takeHistory ?? []), ...newer.takeHistory!];
    await store.updateCanvas(id, canvasId, { nodes: [{ ...original, data: {
      ...newer, takeHistory: history, activeTakeIndex: history.length - 1,
    } }] });
  }
  await store.updateProject(id, { tags: ['adaptation'] });
  const before = await selection();
  assert.equal(before.status, complete ? 'completed' : 'error');
  assert.equal(before.outputAssets?.length, complete ? 4 : 1);
  return { ...f, before, root, takeId, orderId, selection };
}
