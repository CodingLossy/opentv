import { ExecutionReceipt } from './execution-guard.ts';
import type { ProjectMetadata, VideoOrder } from '../../shared/types.ts';

export async function clearFailedVideoReceipt(project: ProjectMetadata, order: VideoOrder) {
  const jobId = order.jobId ?? order.id;
  const receipt = new ExecutionReceipt(project.rootDir, order.canvasId, order.nodeId);
  if (order.batch) return finishInterruptedBatch(project, receipt, order.canvasId, order.nodeId, jobId);
  if (project.videoOrders?.some(other => (other.jobId ?? other.id) === jobId && other.status !== 'failed')) return;
  await receipt.clearIfPending(jobId);
}

// Only an earlier item may link the replacement job to the original guarded request.
export async function finishRecoveredBatch(project: ProjectMetadata, receipt: ExecutionReceipt, order: VideoOrder) {
  const pending = await receipt.pendingJob();
  if (!pending) return;
  const jobId = order.jobId ?? order.id;
  const { canvasId, nodeId } = order;
  if (pending !== jobId && !project.videoOrders?.some(o => o.canvasId === canvasId && o.nodeId === nodeId &&
      (o.jobId ?? o.id) === pending && o.supersededBy === jobId)) return;
  await finishInterruptedBatch(project, receipt, canvasId, nodeId, pending);
}

// A crash between takes leaves no outstanding order to drive recovery.
// Under the video lock, close only this node's fully settled batch. A saved
// take consumes the original operation key even when later takes failed.
export async function finishInterruptedBatch(project: ProjectMetadata, receipt: ExecutionReceipt, canvasId: string, nodeId: string, jobId?: string) {
  const pending = jobId ?? await receipt.pendingJob();
  if (!pending) return;
  const orders = project.videoOrders?.filter(o => o.canvasId === canvasId && o.nodeId === nodeId && (o.jobId ?? o.id) === pending);
  if (!orders?.length || !orders.every(o => o.supersededBy ||
    ((o.batch || o.fal) && (o.status === 'saved' || o.status === 'failed')))) return;
  const consumed = orders.find(o => o.supersededBy || o.status === 'saved');
  await receipt.finishRecovered(pending, consumed?.completionDigest);
}
