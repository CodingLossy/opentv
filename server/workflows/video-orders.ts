import { visibleVideoOrder } from '../projects/video-order.ts';
import { randomUUID } from 'node:crypto';
import { isVideoEditOrder, outstandingVideoOrder, videoOrderInputKey, videoOrderInputsChanged } from '../../shared/video-order-inputs.ts';
import type { CanvasDocument, CanvasNode, ProjectMetadata, VideoOrder } from '../../shared/types.ts';

export { isVideoEditOrder, outstandingVideoOrder, videoOrderInputKey, videoOrderInputsChanged };

// Only the final take can stand for a completed job. Intermediate takes stay
// in history, but never short-circuit the next full run.
export function deliveryOrder(project: ProjectMetadata, canvasId: string, nodeId: string, batches: boolean) {
  const open = outstandingVideoOrder(project, canvasId, nodeId);
  if (open || !batches) return open;
  const last = project.videoOrders?.findLast(o => o.canvasId === canvasId && o.nodeId === nodeId);
  return last?.status === 'saved' && last.batch?.awaitingDelivery && !last.supersededBy ? last : undefined;
}

// Workflow runs cannot confirm a replacement edit. Recover it before validating the new draft.
export function restoreOnlyVideoOrder(project: ProjectMetadata, canvas: CanvasDocument, node: CanvasNode, batches = false) {
  const order = node.type === 'video' ? deliveryOrder(project, canvas.id, node.id, batches) : undefined;
  return order && (order.fal || (batches && order.batch) || isVideoEditOrder(order) || !videoOrderInputsChanged(order, project, canvas, node)) ? order : undefined;
}

// Keep the existing manual recovery requirement for settled guarded downloads.
// A timeout can also be settled if a previous status check failed to download.
export function recoveringJobId(order?: VideoOrder) {
  return order && (order.batch || order.compatible || order.status === 'pending' || order.waitTimedOut) ? order.jobId ?? order.id : undefined;
}

// Persist the next gateway attempt only after a definite refusal, scoped to the rejecting channel.
export function editReplacement(order: VideoOrder | undefined, save: (order: VideoOrder) => Promise<void>, rotateSync = false) {
  if (!order || !isVideoEditOrder(order)) return;
  return {
    rotateSync, attempts: order.replacementAttempts,
    rejected: (channel: string) => save({ ...order, replacementAttempts: { ...order.replacementAttempts, [channel]: randomUUID() } }),
  };
}

export function videoConfirmation(latest: ProjectMetadata, canvas: CanvasDocument, requestedNode: CanvasNode,
  order: VideoOrder | undefined, supersede: boolean, batches: boolean, guarded: boolean,
  confirmation: string | undefined) {
  const nodeId = requestedNode.id;
  const last = supersede && batches ? order : latest.videoOrders?.findLast(o =>
    o.canvasId === canvas.id && o.nodeId === nodeId && (!batches || visibleVideoOrder(o)));
  if (confirmation && (confirmation !== last?.id || last.supersededBy ||
    (isVideoEditOrder(last) && !last.waitTimedOut && !supersede))) {
    return 'changed';
  }
  // A failed original order is final, so changed settings need no reorder confirmation.
  const failedBefore = !guarded && last?.status === 'failed' && videoOrderInputsChanged(last, latest, canvas, requestedNode);
  if (last?.waitTimedOut && !last.supersededBy && !failedBefore && (guarded || confirmation !== last.id)) {
    return last;
  }
}
