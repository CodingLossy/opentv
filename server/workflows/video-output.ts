import videoErrorCopy from '../../shared/video-error-copy.json' with { type: 'json' };
import { inputImageCode } from '../../shared/content-policy.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import { expiredVideoSubmission } from '../../shared/video-order-inputs.ts';
import { MediaNodeBusyError, VideoPendingError } from '../providers/errors.ts';
import type { ProviderGatewayLike } from './executor.ts';
import type { AssetRef, CanvasDocument, CanvasNode, CanvasNodeData, NodeTake, VideoOrder, WorkflowJob } from '../../shared/types.ts';
import { emitEvent } from '../events.ts';
import { ffmpegMedia } from '../media/ffmpeg.ts';
import { toAssetRef } from '../projects/asset-paths.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { GeneratedMediaOutput } from './execution-provider.ts';
import { ExecutionReceipt } from './execution-guard.ts';
import { clearFailedVideoReceipt, finishRecoveredBatch } from './receipt-protection.ts';

export function extFromMime(mimeType: string | undefined, fallbackExt: string): string {
  if (!mimeType) return fallbackExt;
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return '.png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('mp4')) return '.mp4';
  if (lower.includes('webm')) return '.webm';
  if (lower.includes('quicktime')) return '.mov';
  if (lower.includes('mpeg') || lower.includes('mp3')) return '.mp3';
  if (lower.includes('wav')) return '.wav';
  if (lower.includes('ogg')) return '.ogg';
  return fallbackExt;
}

export async function saveVideoOutputs(
  store: ProjectStore, projectId: string, canvasId: string, nodeId: string,
  take: Pick<NodeTake, 'modelId' | 'prompt' | 'durationSec'>, outputs: GeneratedMediaOutput[],
) {
  const savedRefs: AssetRef[] = [];
  let measured = false;
  for (let i = 0; i < outputs.length; i++) {
    const out = outputs[i];
    const ext = extFromMime(out.mimeType, '.mp4');
    const saved = await store.saveAssetBuffer(projectId, {
      buffer: out.buffer,
      filename: out.filename || `${nodeId}-${i + 1}${ext}`,
      kind: 'video',
      category: 'video',
      role: 'clip',
      mimeType: out.mimeType,
      canvasId,
      nodeId,
      model: take.modelId,
      prompt: take.prompt,
      source: 'generated',
      durationSec: take.durationSec,
    });
    let emittedAsset = saved;
    try {
      const abs = await store.resolveAssetAbsolutePath(
        projectId,
        saved.relativePath,
      );
      const probe = await ffmpegMedia.probeMedia(abs);
      const enriched = await store.registerExistingAsset(
        projectId,
        saved.relativePath,
        {
          ...saved,
          durationSec: probe.hasVideo && probe.durationSec > 0 ? probe.durationSec : take.durationSec,
          width: probe.width || undefined,
          height: probe.height || undefined,
        },
      );
      if (i === 0) measured = probe.hasVideo && probe.durationSec > 0;
      emittedAsset = enriched;
      savedRefs.push(toAssetRef(enriched));
    } catch {
      savedRefs.push(toAssetRef(saved));
    }
    emitEvent({
      type: 'assets:updated',
      projectId,
      canvasId,
      payload: { asset: emittedAsset },
    });
  }
  return { outputAssets: savedRefs, outputMetadataSource: measured ? 'file' as const : undefined };
}

export function restoredVideoPatch(data: CanvasNodeData, order: VideoOrder,
  outputAssets: NodeTake['outputAssets'], outputMetadataSource: NodeTake['outputMetadataSource'],
  { prior, historyOnly }: { prior?: AssetRef[]; historyOnly: boolean }): Partial<CanvasNodeData> {
  const history = data.takeHistory ?? [];
  const index = history.findIndex(take => take.id === order.take.id);
  const existing = history[index];
  outputAssets = existing?.outputAssets ?? outputAssets;
  if (prior && outputAssets?.length === 1) outputAssets = [...prior, ...outputAssets];
  const takeHistory = index < 0 ? [...history, { ...order.take, outputMetadataSource, outputAssets }]
    : outputAssets === existing.outputAssets ? history : history.with(index, { ...existing, outputAssets });
  if (historyOnly) return {
    takeHistory, errorCode: data.errorCode, batchWarning: data.batchWarning,
    // Older canvases implicitly select the last take before the append.
    ...(index < 0 && history.length > 0 && data.activeTakeIndex === undefined && { activeTakeIndex: history.length - 1 }),
  };
  const { durationSec, resolution } = order.take;
  return {
    ...(!order.compatible?.protocol.endsWith('-upscale') && durationSec !== undefined ? { durationSec } : {}),
    ...(resolution !== undefined ? { resolution } : {}),
    outputAssets,
    takeHistory, activeTakeIndex: index < 0 ? history.length : index, lastCostUsd: order.take.costUsd,
    videoOrderCheck: undefined, errorMessage: undefined, stale: false, staleReason: undefined, staleSince: undefined,
  };
}

// An ownership change can make setNodeStatus skip its write without throwing.
export function deliveredVideoTake(canvas: CanvasDocument, order: VideoOrder, requireOutput = true) {
  const take = canvas.nodes.find(n => n.id === order.nodeId)?.data.takeHistory?.find(t => t.id === order.take.id);
  if (requireOutput && !take?.outputAssets?.length) throw new MediaNodeBusyError();
  return take;
}

export async function recordVideoOrder(store: ProjectStore, projectId: string, order: VideoOrder, recoveryReceipt?: ExecutionReceipt) {
  const save = () => store.addProjectCost(projectId, order.take.costUsd ?? 0, order);
  const project = await save().catch(error => {
    if (!order.batch || !order.taskId || order.status !== 'pending' ||
        !['EBUSY', 'ELOCKED', 'EIO', 'EMFILE', 'EPERM'].includes(error?.code)) throw error;
    return save();
  });
  if (order.fal) {
    const persisted = project.videoOrders?.find(item => item.id === order.id);
    if (!persisted?.fal || persisted.status !== order.status) throw new MediaNodeBusyError();
    order.fal = persisted.fal;
  }
  if (order.batch && (order.supersededBy || (order.batch.replaces && order.taskId) || (recoveryReceipt && order.status === 'saved'))) {
    const receipt = recoveryReceipt ?? new ExecutionReceipt(project.rootDir, order.canvasId, order.nodeId);
    await finishRecoveredBatch(project, receipt, order);
  }
  if (order.status === 'failed' && (order.taskId || order.fal)) {
    await clearFailedVideoReceipt(project, order);
  }
  emitEvent({ type: 'project:updated', projectId, payload: { project } });
}

// An attached take and a newly downloaded take share the same delivery path.
// Only a manual single-node run may replay a submission without a task ID.
export async function loadVideoResult(store: ProjectStore, projectId: string, order: VideoOrder,
  recover: NonNullable<ProviderGatewayLike['recoverVideo']>, task: WorkflowJob['videoTask'], manual: boolean, signal?: AbortSignal, locale?: string,
): Promise<{ attached?: NodeTake; buffer?: Buffer; failureMessage?: string }> {
  const { canvasId, nodeId } = order;
  if (order.batch && !order.taskId) {
    if (task?.taskId && task.workspaceId === order.workspaceId) {
      order.taskId = task.taskId;
      delete order.batch.requestBody;
      await recordVideoOrder(store, projectId, order);
    } else if (store.mediaBatches && expiredVideoSubmission(order)) {
      throw new VideoPendingError('', 'needs_reconciliation', { orderId: order.id, nodeId });
    } else if (!manual || !store.mediaBatches) throw new NodeValidationError('Check the original video submission before retrying.');
  }
  if (order.batch && (order.status === 'succeeded' || order.status === 'saved')) {
    const canvas = await store.getCanvas(projectId, canvasId);
    const attached = canvas.nodes.find(n => n.id === nodeId)?.data.takeHistory?.find(t => t.id === order.take.id);
    if (attached?.outputAssets?.length) return { attached };
    if (order.status === 'saved') throw new NodeValidationError('Check the saved video in project assets.');
  }
  let failureMessage: string | undefined;
  const buffer = await recover(order, async (status, cost, upscaleNeedsReview, message) => {
    if (upscaleNeedsReview) order.take.upscaleNeedsReview = true;
    failureMessage = message;
    if (message === inputImageCode) order.waitTimedOut = undefined;
    order.status = status;
    order.actualCostUsd = cost;
    order.take.costUsd = cost ?? order.take.costUsd;
    await recordVideoOrder(store, projectId, order);
    if (status === 'failed' && order.batch && !order.taskId) {
      await clearFailedVideoReceipt(await store.getProject(projectId), order);
      failureMessage = videoErrorCopy.videoSubmissionRefused[(await store.creationNames(locale)).locale];
    }
  }, signal);
  return { buffer, failureMessage };
}

export function intermediateTake(existing: CanvasNode, take: NodeTake, total: number) {
  const history = existing.data.takeHistory ?? [];
  return { takeHistory: [...history, take], activeTakeIndex: history.length, outputAssets: take.outputAssets, lastCostUsd: total };
}
