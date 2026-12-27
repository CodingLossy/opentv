import { inputImageCode, inputImageMessage } from '../../shared/content-policy.ts';
import type { CanvasDocument, CanvasNode, NodeStatus, ProjectMetadata, VideoOrder } from '../../shared/types.ts';
import type { ProjectAccess } from '../projects/source-access.ts';
import { CanvasRevisionConflictError, type ProjectStore } from '../projects/store.ts';
import { ExecutionRevision } from './execution-guard.ts';
import { videoOrderOwner } from '../../shared/video-order-inputs.ts';
import { recoveryWarning } from './failure-summary.ts';
import { settledIdleStatus } from './node-status.ts';
import { applyNodeOverrides } from '../../shared/node-validation.ts';
import { imageInputSnapshot } from '../../shared/rejected-image.ts';
import type { ProviderGatewayLike, RunNodeOptions } from './executor.ts';
import { bindExecutionProvider, requireUpscaleReview, validateBindings, type NodeModelValidationContext } from './execution-provider.ts';
import { capturePlannedInputs, matchesOrderImages } from './run-review.ts';

type WriteStatus = (projectId: string, canvasId: string, nodeId: string, status: NodeStatus,
  extra: (node: CanvasNode) => Partial<CanvasNode['data']>, expectedJobId: string | undefined | ((node: CanvasNode) => string), revision: ExecutionRevision) => Promise<CanvasDocument>;

export async function restoreOrderFailure(store: ProjectStore, original: ProjectMetadata, order: VideoOrder,
  message: string, revision: ExecutionRevision, write: WriteStatus, canAccessProject?: ProjectAccess,
  workflow?: { jobId?: string; continueAfterFailure: boolean }) {
  const { canvasId, nodeId, imageInputs } = order;
  const projectId = original.id;
  const status = order.status;
  const code = message === inputImageCode ? inputImageCode : undefined;
  const patch = (existing: CanvasNode): Partial<CanvasNode['data']> => ({
    batchWarning: recoveryWarning(order, original.videoOrders, !!code && !order.actualCostUsd, existing.data),
    ...(code && { errorCode: code, ...(imageInputs && { rejectedImage: imageInputs }) }),
    errorMessage: code ? inputImageMessage : message,
  });
  for (let attempt = 0; ; attempt++) {
    const project = await store.getProject(projectId);
    if (!project.canvases.some(c => c.id === canvasId)) return { status, code, detached: true, superseded: true };
    const current = project.videoOrders?.find(item => item.id === order.id);
    const superseded = !current || !!current.supersededBy;
    if (!superseded && !workflow?.continueAfterFailure && (!code || !imageInputs)) {
      const canvas = await write(projectId, canvasId, nodeId, 'error', patch, node => videoOrderOwner(order, node.data), revision);
      return { status, canvas, code };
    }
    const canvas = await store.getCanvas(projectId, canvasId);
    const node = canvas.nodes.find(n => n.id === nodeId);
    if (node?.type !== 'video' || node.data.lastJobId !== (workflow?.jobId ?? videoOrderOwner(order, node.data))) {
      return { status, canvas, code, detached: true, superseded };
    }
    const detached = superseded || (!!code && !!imageInputs &&
      !await matchesOrderImages(store, project, canvas, node, order, canAccessProject));
    // A matching rejection belongs to the current frame even if preflight saw a different one.
    if (!superseded && workflow?.continueAfterFailure && !(store.mediaBatches && order.actualCostUsd) && (detached || !code || !imageInputs)) {
      return { status, canvas, code, detached, superseded, retry: { project, canvas, node } };
    }
    if (detached && (!workflow?.jobId || node.data.status !== 'queued')) {
      return { status, canvas, code, detached: true, superseded };
    }
    try {
      const saved = await write(projectId, canvasId, nodeId, detached ? settledIdleStatus(node) : 'error',
        detached ? () => ({ errorMessage: undefined, videoOrderCheck: undefined }) : patch,
        node.data.lastJobId, revision.current === undefined ? new ExecutionRevision(canvas.revision) : revision);
      return { status, canvas: saved, code, detached, superseded };
    } catch (error) {
      // Recheck a concurrent canvas edit without polling the provider again.
      if (!(error instanceof CanvasRevisionConflictError) || revision.current !== undefined || attempt >= 15) throw error;
    }
  }
}

export async function refreshVideoRetry<T extends { combinedPrompt: string; context: NodeModelValidationContext }>(
  store: ProjectStore, providers: ProviderGatewayLike, options: RunNodeOptions,
  { project, canvas, node }: { project: ProjectMetadata; canvas: CanvasDocument; node: CanvasNode },
  order: VideoOrder, signal: AbortSignal, extraPrompt: string | undefined,
  prepare: (project: ProjectMetadata, canvas: CanvasDocument, node: CanvasNode) => Promise<T>,
) {
  signal.throwIfAborted();
  const requestedNode = applyNodeOverrides(node, options.overrides);
  const { node: effectiveNode, requiredProviderId } = bindExecutionProvider(requestedNode, options);
  requireUpscaleReview(effectiveNode, options);
  const inputs = await prepare(project, canvas, effectiveNode);
  const validationContext = inputs.context;
  if (requiredProviderId) validationContext.requireProvider = true;
  const bindings = await validateBindings(providers, [effectiveNode], signal, new Map([[node.id, validationContext]]), options.editSources);
  const editModel = bindings?.get(node.id);
  const reviewInputs = await capturePlannedInputs(store, project, canvas, effectiveNode, options.canAccessProject, options.lockPolicy, editModel);
  const imageInputs = imageInputSnapshot(canvas, effectiveNode, project.entities, reviewInputs.imageDigest);
  // A reimport can change the path without changing the rejected bytes.
  const rejectedImage = imageInputs?.digest && imageInputs.digest === order.imageInputs?.digest ? imageInputs : node.data.rejectedImage;
  const combinedPrompt = inputs.combinedPrompt + (extraPrompt ? '\n' + extraPrompt : '');
  return { project, canvas, requestedNode, effectiveNode, requiredProviderId, inputs, validationContext, editModel,
    combinedPrompt, reviewInputs, imageInputs, rejectedImage };
}
