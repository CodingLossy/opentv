import { isDeepStrictEqual } from 'node:util';
import type { ProjectMetadata, VideoOrder } from '../../shared/types.ts';
import { outstandingVideoOrder } from '../../shared/video-order-inputs.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';

export function orderChanged(): never {
  throw new NodeValidationError('The video order changed. Refresh the project and check the original task.');
}

// Called only under ProjectStore's project.json lock. Use a compare-and-swap
// for the original order and the new reservation in the same atomic write.
export function reserveFalOrder(project: ProjectMetadata, draft: VideoOrder, confirmed?: VideoOrder, version?: number) {
  const orders = project.videoOrders ??= [];
  const previous = outstandingVideoOrder(project, draft.canvasId, draft.nodeId);
  if (orders.some(o => o.id === draft.id) || previous?.id !== confirmed?.id || draft.taskId ||
      draft.status !== 'pending' || draft.fal?.projectId !== project.id || draft.fal.replaces !== confirmed?.id ||
      draft.compatible?.protocol !== 'fal-video' || draft.fal.confirmationVersion !== 0) orderChanged();
  if (previous?.fal) {
    if (!confirmed?.fal) orderChanged();
    supersedeFal(previous, draft.id, version);
  } else if (previous) {
    // Other providers have no Fal version. Compare the entire confirmed record under the lock.
    if (version !== undefined || previous.compatible?.protocol === 'fal-video' ||
        previous.status !== 'pending' || !isDeepStrictEqual(previous, confirmed)) orderChanged();
    previous.supersededBy = draft.id;
  }
  orders.push(draft);
}

export function supersedeFal(order: VideoOrder, successor: string, version?: number) {
  if (order.compatible?.protocol !== 'fal-video' || !order.fal || order.fal.version !== 1 ||
      !Number.isSafeInteger(version) || version !== order.fal.confirmationVersion || order.supersededBy ||
      !['pending', 'succeeded'].includes(order.status)) orderChanged();
  order.fal.confirmationVersion++;
  order.supersededBy = successor;
}

// Only before transport was invoked. Never restore a consumed confirmation.
export function rollbackFalOrder(project: ProjectMetadata, draft: VideoOrder) {
  const orders = project.videoOrders ?? [];
  const current = outstandingVideoOrder(project, draft.canvasId, draft.nodeId);
  if (!current?.fal || current.id !== draft.id || current.taskId || current.status !== 'pending' ||
      current.accountHash !== draft.accountHash || current.fal.confirmationVersion !== 0) orderChanged();
  if (current.fal.replaces) {
    const previous = orders.find(o => o.id === current.fal!.replaces);
    if (!previous || previous.supersededBy !== current.id ||
        previous.canvasId !== current.canvasId || previous.nodeId !== current.nodeId) orderChanged();
    delete previous.supersededBy;
  }
  orders.splice(orders.indexOf(current), 1);
}

export function settleFalOrder(project: ProjectMetadata, next: VideoOrder) {
  const orders = project.videoOrders ?? [];
  const index = orders.findIndex(o => o.id === next.id);
  const prior = orders[index];
  const state = next.fal;
  if (!prior?.fal || !state || state.version !== 1 || prior.fal.version !== 1 ||
      state.projectId !== project.id || prior.fal.projectId !== project.id ||
      prior.compatible?.protocol !== 'fal-video' || next.compatible?.protocol !== 'fal-video' ||
      prior.compatible.providerId !== next.compatible.providerId || prior.take.modelId !== next.take.modelId ||
      prior.accountHash !== next.accountHash || prior.canvasId !== next.canvasId || prior.nodeId !== next.nodeId ||
      prior.take.id !== next.take.id || prior.jobId !== next.jobId || prior.supersededBy !== next.supersededBy ||
      prior.fal.confirmationVersion !== state.confirmationVersion || (prior.taskId && prior.taskId !== next.taskId) ||
      orders.some(o => o !== prior && next.taskId && o.accountHash === next.accountHash && o.taskId === next.taskId)) orderChanged();
  if (prior.status === 'saved' || prior.status === 'failed' ||
      (prior.status === 'succeeded' && !['succeeded', 'saved'].includes(next.status))) return;
  // A live-only custom receipt may settle locally without a durable queue ID.
  // Unknown submissions (no validated live URLs) still cannot become terminal.
  const liveOnly = !prior.taskId && !next.taskId && !prior.fal.route && !state.route &&
    (prior.fal.needsReview === 'route_invalid' || prior.status === 'succeeded');
  if ((!next.taskId && next.status !== 'pending' && !liveOnly) ||
      (next.status === 'saved' && (prior.status !== 'succeeded' || !state.delivery)) ||
      (prior.fal.expectedOutputCount && prior.fal.expectedOutputCount !== state.expectedOutputCount)) orderChanged();
  orders[index] = { ...next, fal: { ...state, confirmationVersion: state.confirmationVersion + 1 } };
  // Fal does not supply a settled charge. No debit on either submission or recovery.
  return 0;
}
