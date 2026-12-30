import { hash } from 'node:crypto';
import type { FalDelivery } from '../../shared/video-order-inputs.ts';
import type { CanvasDocument, CanvasNode, NodeStatus, NodeTake, ProjectMetadata, VideoOrder } from '../../shared/types.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { ProjectAccess } from '../projects/source-access.ts';
import type { GenerationGateway } from './execution-provider.ts';
import { validateMediaFile } from '../media/validate-media.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import { MediaNodeBusyError, VideoPendingError, VideoRecoveryAccessError } from '../providers/errors.ts';
import { ExecutionReceipt, ExecutionRevision } from './execution-guard.ts';
import { captureRunInputs, fingerprint, takeFingerprints } from './run-review.ts';
import { finishFalDelivery, selection, trustedProject, updateFalOrder, validateFalOrder } from './fal-orders.ts';
import { deliveredVideoTake, restoredVideoPatch, saveVideoOutputs } from './video-output.ts';
import { settledIdleStatus, transientExecutionKeys } from './node-status.ts';
import { clearFailedVideoReceipt } from './receipt-protection.ts';
import { emitEvent } from '../events.ts';

export type FalResult = {
  status: VideoOrder['status'];
  delivery?: FalDelivery;
  canvas?: CanvasDocument;
  waitTimedOut?: VideoOrder['waitTimedOut'];
};

async function checkFalOutputs(store: ProjectStore, projectId: string, order: VideoOrder, take?: NodeTake) {
  const refs = take?.outputAssets;
  if (!take || !refs?.length || refs.length !== order.fal?.expectedOutputCount) return false;
  if (refs.length > 8 || new Set(refs.map(a => a.relativePath)).size !== refs.length ||
      new Set(refs.map(a => a.id)).size !== refs.length) throw new MediaNodeBusyError();
  for (const ref of refs) {
    if (ref.kind !== 'video' || (ref.sourceProjectId && ref.sourceProjectId !== projectId)) throw new VideoRecoveryAccessError(403);
    const file = await store.resolveAssetAbsolutePath(projectId, ref.relativePath);
    if (!(await validateMediaFile(file, 'video')).ok) return false;
  }
  const hashes = await takeFingerprints(store, projectId, order.fal.inputDigest, refs, undefined);
  if (!take.outputDigest || hashes.outputDigest !== take.outputDigest ||
      (take.inputFingerprint && hashes.inputFingerprint !== take.inputFingerprint)) throw new MediaNodeBusyError();
  return true;
}

async function originalInputs(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  node: CanvasNode, order: VideoOrder, allowed?: ProjectAccess) {
  if (order.supersededBy || node.data.stale || !order.fal?.inputDigest) return false;
  try {
    const inputs = await captureRunInputs(store, project, canvas, node, allowed);
    return fingerprint(inputs) === order.fal.inputDigest;
  } catch {
    // fail-open: inaccessible or changed inputs prohibit applying a result, but history is still useful.
    return false;
  }
}

function originalTake(node: CanvasNode, order: VideoOrder) {
  const history = node.data.takeHistory?.filter(t => t.id === order.take.id) ?? [];
  const take = history[0];
  if (history.length > 1 || (take && (take.modelId !== order.take.modelId || take.providerId !== order.take.providerId))) {
    throw new MediaNodeBusyError();
  }
  return take;
}

async function ownsSlots(store: ProjectStore, project: ProjectMetadata, order: VideoOrder, take: NodeTake) {
  const assets = await store.readAssetIndex(project.rootDir);
  return take.outputAssets?.every(ref => {
    const item = assets[ref.relativePath];
    return ref.kind === 'video' && item?.kind === 'video' && item.id === ref.id &&
      item.source === 'generated' && item.canvasId === order.canvasId && item.nodeId === order.nodeId &&
      item.projectId === project.id && (!ref.sourceProjectId || ref.sourceProjectId === project.id);
  });
}

function selected(node: CanvasNode, take: NodeTake) {
  const data = node.data;
  return data.takeHistory?.at(data.activeTakeIndex ?? -1)?.id === take.id &&
    data.outputAssets?.length === take.outputAssets?.length &&
    take.outputAssets?.every((ref, index) => data.outputAssets?.[index]?.id === ref.id);
}

function draft(node: CanvasNode) {
  const data = { ...node.data };
  for (const key of transientExecutionKeys) delete data[key];
  return JSON.stringify(data);
}

// A user may have edited or switched takes during the first queue wait as well.
// Compare the stored draft separately from request-only overrides.
export async function prepareFalAttachment(store: ProjectStore, projectId: string, order: VideoOrder,
  original: CanvasNode, submitted: CanvasNode, take: NodeTake, revision: ExecutionRevision, allowed?: ProjectAccess) {
  const project = await store.getProject(projectId);
  const canvas = await store.getCanvas(projectId, order.canvasId);
  const current = canvas.nodes.find(n => n.id === order.nodeId && n.type === 'video');
  if (!current || current.data.lastJobId !== order.jobId || originalTake(current, order)) throw new MediaNodeBusyError();
  const commit = revision.current ? revision : new ExecutionRevision(canvas.revision);
  const unchanged = !current.data.stale && draft(current) === draft(original) &&
    await originalInputs(store, project, canvas, { ...submitted, data: { ...submitted.data, stale: false } }, order, allowed);
  if (unchanged) return { commit };
  const history = !!current.data.takeHistory?.length;
  return {
    commit, status: history ? settledIdleStatus(current) : 'waiting' as const,
    delivery: history ? 'history_only' as const : 'needs_review' as const,
    patch(node: CanvasNode) {
      if (draft(current) !== draft(node)) throw new MediaNodeBusyError();
      return history ? restoredVideoPatch(node.data, { ...order, take }, take.outputAssets,
        take.outputMetadataSource, { historyOnly: true }) : { errorCode: node.data.errorCode, batchWarning: node.data.batchWarning };
    },
  };
}

// Only an applied take can follow the executor's normal success path.
export async function verifyFalAttachment(store: ProjectStore, projectId: string, canvas: CanvasDocument,
  order: VideoOrder, delivery: 'history_only' | 'needs_review' | undefined, finishReceipt: () => Promise<void>) {
  if (delivery === 'needs_review') {
    throw new VideoPendingError(order.taskId, 'needs_reconciliation', { orderId: order.id, nodeId: order.nodeId });
  }
  const saved = deliveredVideoTake(canvas, order, true);
  if (!await checkFalOutputs(store, projectId, order, saved)) throw new MediaNodeBusyError();
  if (delivery === 'history_only') {
    await finishFalDelivery(store, projectId, order, delivery);
    await finishReceipt();
    throw new NodeValidationError('Recovered into history only. Select a take before continuing.');
  }
}

type Write = (projectId: string, canvasId: string, id: string, status: NodeStatus | ((n: CanvasNode) => NodeStatus),
  patch: (node: CanvasNode) => Partial<CanvasNode['data']>, owner: undefined, revision: ExecutionRevision) => Promise<CanvasDocument>;

export async function restoreFalOrder(store: ProjectStore, gateway: GenerationGateway, project: ProjectMetadata,
  order: VideoOrder, revision: ExecutionRevision, write: Write, propagate: (canvas: CanvasDocument) => Promise<CanvasDocument>,
  allowed?: ProjectAccess, signal?: AbortSignal, lookup?: ExecutionReceipt): Promise<FalResult> {
  validateFalOrder(project, order);
  const { canvasId, nodeId } = order;
  const projectId = project.id;
  const review = (): FalResult => ({ status: order.status, delivery: 'needs_review', waitTimedOut: 'needs_reconciliation' });
  if (!await trustedProject(store, project, allowed)) return review();
  const receipt = new ExecutionReceipt(project.rootDir, canvasId, nodeId);
  if (order.status === 'failed') {
    if (order.taskId) await clearFailedVideoReceipt(project, order);
    return { status: 'failed' };
  }

  // Pin a different caller's key before any lookup, including history-only delivery
  // or a timeout followed by another process finishing the original order.
  if (lookup?.completionDigest && lookup.completionDigest !== order.completionDigest) {
    await lookup.bindLookup(order.id);
  }
  let canvas = await store.getCanvas(projectId, canvasId);
  // The take may have reached disk before downstream invalidation. Both local
  // and downloaded results must finish that step before settling the order.
  const settle = async (delivery: 'applied' | 'history_only'): Promise<FalResult> => {
    const outstanding = order.status !== 'saved';
    if (outstanding) {
      if (delivery === 'applied') canvas = await propagate(canvas);
      await finishFalDelivery(store, projectId, order, delivery);
    }
    await receipt.finishRecovered(order.jobId ?? order.id, order.completionDigest);
    if (outstanding) emitEvent({ type: 'canvas:updated', projectId, canvasId, payload: { canvas } });
    return { status: 'saved', delivery, canvas };
  };
  const find = () => {
    const node = canvas.nodes.find(n => n.type === 'video' && n.id === nodeId);
    if (!node) throw new MediaNodeBusyError();
    return node;
  };
  let node = find();
  const existing = originalTake(node, order);
  if (existing && (!existing.outputDigest || !order.fal?.expectedOutputCount ||
      (existing.outputAssets?.length ?? 0) > order.fal.expectedOutputCount ||
      !await ownsSlots(store, project, order, existing))) return review();
  if (existing && await checkFalOutputs(store, projectId, order, existing)) {
    const delivery = selected(node, existing) && await originalInputs(store, project, canvas, node, order, allowed)
      ? 'applied' : 'history_only';
    if ((await store.getCanvas(projectId, canvasId)).revision !== canvas.revision) throw new MediaNodeBusyError();
    return settle(delivery);
  }
  if (order.status === 'saved' || !order.taskId || !order.fal?.route || !gateway.recoverFalVideo) return review();
  const outputs = await gateway.recoverFalVideo(order, patch => updateFalOrder(store, projectId, order, patch), signal);
  if (!outputs) {
    if (order.fal.needsReview || order.status === 'succeeded') return review();
    return { status: order.status, ...(order.status === 'pending' && { delivery: 'pending' as const }) };
  }
  if (outputs.length !== order.fal.expectedOutputCount || !outputs.length) return review();
  signal?.throwIfAborted();
  canvas = await store.getCanvas(projectId, canvasId);
  node = find();
  if (JSON.stringify(originalTake(node, order)) !== JSON.stringify(existing)) return review();
  const snapshot = JSON.stringify(node.data);
  let historyOnly = !await originalInputs(store, await store.getProject(projectId), canvas, node, order, allowed) ||
    (existing ? !selected(node, existing) : selection(node) !== order.fal.selectionAtSubmit);
  if (historyOnly && !node.data.takeHistory?.length) return review();
  if (existing) {
    const digest = hash('sha256', JSON.stringify(outputs.map(out => ['video', hash('sha256', out.buffer)])));
    if (digest !== existing.outputDigest) return review();
    for (const [index, ref] of (existing.outputAssets ?? []).entries()) {
      if (ref.sourceProjectId && ref.sourceProjectId !== projectId) return review();
      const file = await store.resolveAssetAbsolutePath(projectId, ref.relativePath);
      if (!(await validateMediaFile(file, 'video')).ok) continue;
      const slot = await takeFingerprints(store, projectId, undefined, [ref], allowed);
      if (slot.outputDigest !== hash('sha256', JSON.stringify([['video', hash('sha256', outputs[index].buffer)]]))) return review();
    }
  }
  const saved = await saveVideoOutputs(store, projectId, canvasId, nodeId, order.take, outputs);
  const hashes = await takeFingerprints(store, projectId, order.fal.inputDigest, saved.outputAssets, allowed);
  const take = { ...order.take, ...saved, ...hashes };
  if (!historyOnly) historyOnly = !await originalInputs(store, await store.getProject(projectId), canvas, node, order, allowed);
  if (historyOnly && !node.data.takeHistory?.length) return review();
  // Launch-only UI revisions still need a compare-and-swap on this exact canvas at attachment.
  const commit = revision.current ? revision : new ExecutionRevision(canvas.revision);
  signal?.throwIfAborted();
  canvas = await write(projectId, canvasId, nodeId, historyOnly ? n => n.data.status : 'completed', current => {
    if (JSON.stringify(current.data) !== snapshot || (allowed && !allowed(projectId))) throw new MediaNodeBusyError();
    const data = current.data;
    const index = data.takeHistory?.findIndex(t => t.id === take.id) ?? -1;
    const repaired = index < 0 ? data : { ...data, takeHistory: data.takeHistory!.with(index, take) };
    return restoredVideoPatch(repaired, { ...order, take }, saved.outputAssets, saved.outputMetadataSource, { historyOnly });
  }, undefined, commit);
  const delivered = deliveredVideoTake(canvas, order, true);
  if (!await checkFalOutputs(store, projectId, order, delivered)) throw new MediaNodeBusyError();
  return settle(historyOnly ? 'history_only' : 'applied');
}
