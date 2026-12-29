import type { CanvasNode, CanvasNodeData, NodeStatus, WorkflowJob } from '../../shared/types.ts';

export const transientExecutionKeys = new Set([
  'status', 'lastJobId', 'videoOrderCheck', 'lastDurationMs', 'errorMessage', 'errorCode', 'rejectedImage', 'batchWarning',
  'stale', 'staleReason', 'staleSince',
]);

function sameMediaSelection(previous: CanvasNodeData, incoming: CanvasNodeData) {
  const selected = previous.takeHistory?.at(previous.activeTakeIndex ?? -1);
  const outputs = previous.outputAssets ?? [];
  return selected && previous.lastJobId === incoming.lastJobId &&
    selected.id === incoming.takeHistory?.at(incoming.activeTakeIndex ?? -1)?.id &&
    outputs.length === (incoming.outputAssets?.length ?? 0) &&
    outputs.every((asset, index) => asset.id === incoming.outputAssets?.[index]?.id);
}

export function retainOrderState(incoming: CanvasNode, previous: CanvasNodeData, mediaBatches: boolean) {
  const { batchWarning, videoOrderCheck, status, errorMessage, errorCode } = previous;
  const { data } = incoming;
  // A lookup in an older renderer can write running, error or completed for the same selection.
  if (mediaBatches && (incoming.type === 'image' || incoming.type === 'video') &&
      (status === 'completed' || status === 'error') && sameMediaSelection(previous, data)) {
    const history = previous.takeHistory;
    const sent = data.takeHistory;
    // Undoing a concurrent edit can predate a delivery appended behind the selection.
    const truncated = history && sent && history.length > sent.length &&
      sent.every((take, index) => take.id === history[index].id);
    return { ...incoming, data: { ...data, status, errorMessage, errorCode, batchWarning, videoOrderCheck,
      ...(truncated && { takeHistory: history, activeTakeIndex: previous.activeTakeIndex }) } };
  }
  if (data.batchWarning === batchWarning && data.videoOrderCheck === videoOrderCheck) return incoming;
  return { ...incoming, data: { ...data, batchWarning, videoOrderCheck } };
}

export function classifyNodeStatusPatch(extra: Partial<CanvasNodeData>) {
  for (const key of Object.keys(extra)) {
    if (key !== 'adaptFrameReview' && !transientExecutionKeys.has(key)) return 'node_output';
  }
  return 'transient';
}

function hasNodeOutput(node: CanvasNode): boolean {
  return Boolean(
    (node.data.outputAssets && node.data.outputAssets.length > 0) ||
      (typeof node.data.outputText === 'string' && node.data.outputText.length > 0),
  );
}

export function settledIdleStatus(node: CanvasNode): NodeStatus {
  return hasNodeOutput(node) ? 'completed' : 'idle';
}

export function staleErrorUpdates(nodes: CanvasNode[], planned: (id: string) => boolean) {
  const updates = new Map<string, { status: (node: CanvasNode) => NodeStatus; extra: Partial<CanvasNodeData> }>();
  for (const { id, data } of nodes) {
    if (!planned(id) || !(data.status === 'error' || data.errorMessage || data.errorCode)) continue;
    updates.set(id, {
      status: node => node.data.status === 'error' ? settledIdleStatus(node) : node.data.status,
      extra: { errorMessage: undefined },
    });
  }
  return updates;
}

export function finishUnstartedJob(existingJob: WorkflowJob, frameError: string | undefined, cancelledMessage: string): WorkflowJob {
  return {
    ...existingJob,
    status: frameError ? 'error' : 'cancelled',
    progress: 100,
    queueAhead: undefined,
    queueReason: undefined,
    videoDispatch: undefined,
    error: frameError,
    message: frameError ?? cancelledMessage,
    finishedAt: new Date().toISOString(),
  };
}
