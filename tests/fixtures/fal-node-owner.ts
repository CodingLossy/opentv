import assert from 'node:assert/strict';
import { join } from 'node:path';
import { ProjectStore } from '../../server/projects/store.ts';
import { ProviderService, createWorkflowProviderAdapter } from '../../server/providers/store.ts';
import { WorkflowExecutor } from '../../server/workflows/executor.ts';
import { base, model } from './fal-queue.ts';

const [root, projectId, canvasId, nodeId, batches, phase] = process.argv.slice(2);
const store = new ProjectStore(join(root, 'projects'), {}, { OPENTV_MEDIA_BATCHES: batches });
const service = new ProviderService(join(root, 'fixture.json'));
const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
let posts = 0;

// Exit inside the real executor without running its cleanup handlers. The
// parent competes for the node while the original process is still alive.
process.once('disconnect', () => process.exit(42));
async function hold() {
  const { promise } = Promise.withResolvers<never>();
  process.send!({ phase, posts });
  return promise;
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  assert.equal(url.origin, base);
  if (url.pathname === '/v1/models') {
    return Response.json({ models: [{ endpoint_id: model.slice(4), category: 'text-to-video' }] });
  }
  assert.equal(url.pathname, '/' + model.slice(4));
  assert.equal(init?.method, 'POST');
  assert.equal(++posts, 1);
  const order = (await store.getProject(projectId)).videoOrders!.at(-1)!;
  assert.equal(order.taskId, '');
  assert.equal(order.fal?.needsReview, 'submit_unknown');
  if (phase === 'before-id') return hold();
  const route = base + '/studio/clip/requests/child-1';
  return Response.json({ request_id: 'child-1', status_url: route + '/status', response_url: route });
};

const save = store.addProjectCost.bind(store);
store.addProjectCost = async (...args) => {
  const project = await save(...args);
  const order = args[2];
  if (phase === 'after-id' && order?.taskId === 'child-1' && order.status === 'pending') return hold();
  return project;
};

await executor.runNode(projectId, canvasId, nodeId, {
  guarded: true, externalMcp: true, idempotencyKey: 'child-order',
});
throw new Error('Expected an interrupted Fal submission');
