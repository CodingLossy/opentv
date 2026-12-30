import type { CanvasDocument, CanvasNode, ProjectMetadata } from '../../shared/types.ts';
import type { ProjectStore } from '../projects/store.ts';
import { checkImageOwner, type ImageReservations } from './image-batches.ts';
import { requireClearMedia } from './media-retry.ts';
import type { WorkflowReservations } from './video-reservation.ts';

// One lazy entry for media execution and recovery. Each ledger owns its storage and replay rules.
export {
  ImageBatch, ImageReservations, accountImage, checkImageOwner, imageLedger, imageState, implicitAccount,
  reserveImage, settleImageReceipt,
} from './image-batches.ts';
export * from './fal-orders.ts';
export * from './fal-recovery.ts';
export * from './video-batch.ts';
export * from './video-output.ts';
export * from './video-reservation.ts';
export * from './media-retry.ts';

export function checkWorkflow(project: ProjectMetadata, canvas: CanvasDocument, ids: Set<string>) {
  for (const node of canvas.nodes) if (ids.has(node.id)) requireClearMedia(project, canvas.id, node);
}

// Recheck under both reservations before queued job IDs or stale error cleanup can hide the original result.
export async function reserveWorkflow(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  nodes: CanvasNode[], videos: WorkflowReservations, images?: ImageReservations) {
  if (nodes.some(n => n.type === 'video')) {
    await store.claimVideoNodes(project.id, current => videos.claim(current, canvas.id, nodes, project));
  }
  images?.claim(project.rootDir, canvas, nodes);
  const latest = await store.getCanvas(project.id, canvas.id);
  videos.check(latest);
  const current = await store.getProject(project.id);
  for (const node of nodes) {
    if (images?.has(node.id)) checkImageOwner(node, latest);
    requireClearMedia(current, latest.id, node);
  }
  return latest;
}
