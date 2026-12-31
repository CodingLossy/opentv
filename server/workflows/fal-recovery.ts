import { hash } from 'node:crypto';
import type { FalDelivery } from '../../shared/video-order-inputs.ts';
import type { CanvasDocument, CanvasNode, NodeStatus, NodeTake, ProjectMetadata, VideoOrder } from '../../shared/types.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { ProjectAccess } from '../projects/source-access.ts';
import type { GenerationGateway } from './execution-provider.ts';
import { validateMediaFile } from '../media/validate-media.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import { MediaNodeBusyError, VideoPendingError, VideoRecoveryAccessError } from '../providers/errors.ts';
import { ExecutionReceipt, type ExecutionRevision } from './execution-guard.ts';
import { captureRunInputs, executionEntries, fingerprint, takeFingerprints } from './run-review.ts';
import { upstreamTextParts } from '../../shared/canvas-inputs.ts';
import { getAllSelectedPresetIds } from '../../shared/node-presets.ts';
import { composePrompt } from './run-prompt.ts';
import { priorState } from '../remake/production-review.ts';
import { falRetryDigest, finishFalDelivery, selection, trustedProject, updateFalOrder, validateFalOrder } from './fal-orders.ts';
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

function retryKey(order: VideoOrder) {
  const key = order.fal?.retryDigest;
  if (typeof key !== 'string') return;
  if (/^v2:[a-f0-9]{64}$/.test(key)) return key;
  if (/^v3:[a-f0-9]{64}:[a-f0-9]{64}$/.test(key)) return 'v2:' + key.split(':')[1];
}

// Only the executor's downstream output update can survive an interrupted
// retry this way. Manual selection, edits and unclassified flags stay blocked.
function upstreamUpdate(node: CanvasNode, inputs: Inputs) {
  const { staleReason, staleSince } = node.data;
  return inputs.incoming.length > 0 && !!staleSince && Number.isFinite(Date.parse(staleSince)) &&
    /^\u4e0a\u6e38\u8282\u70b9\u300c.*\u300d\u5df2\u66f4\u65b0$/s.test(staleReason ?? '');
}

async function equivalent(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  node: CanvasNode, inputs: Inputs, order: VideoOrder) {
  const adaptation = project.adaptationMeta && project.tags?.includes('adaptation');
  if (order.fal?.retryDigest?.startsWith('v2:')) {
    return !adaptation && !canvas.consistencyLock?.locked && !getAllSelectedPresetIds(node.data.presets).length &&
      falRetryDigest(inputs) === order.fal.retryDigest;
  }
  if (!retryKey(order)) return false;
  const parts = upstreamTextParts(executionEntries(canvas, node), undefined, node.type, canvas);
  const base = await composePrompt(store, project, canvas, node, parts);
  const state = adaptation ? priorState(canvas, node.id) : undefined;
  return falRetryDigest(inputs, state ? base + '\n' + state.prompt : base) === order.fal?.retryDigest;
}

async function originalInputs(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  node: CanvasNode, order: VideoOrder, allowed?: ProjectAccess, recovery?: { retry?: FalRetry }) {
  if (order.supersededBy || !order.fal?.inputDigest) return false;
  try {
    const inputs = await captureRunInputs(store, project, canvas, node, allowed, undefined, undefined, true);
    const exact = fingerprint(inputs) === order.fal.inputDigest;
    if (!recovery) return !node.data.stale && exact;
    if (node.data.stale && !upstreamUpdate(node, inputs)) return false;
    if (!node.data.stale && exact) return true;
    if (inputs.incoming.length && retryKey(order)) {
      return await equivalent(store, project, canvas, node, inputs, order);
    }
    return !node.data.stale && !!recovery.retry?.matches(inputs, order);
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
    !!take.outputAssets?.every((ref, index) => data.outputAssets?.[index]?.id === ref.id);
}

function draft(node: CanvasNode) {
  const data = { ...node.data };
  for (const key of transientExecutionKeys) delete data[key];
  return JSON.stringify(data);
}

type Inputs = Awaited<ReturnType<typeof captureRunInputs>>;
export type FalRetry = Awaited<ReturnType<typeof completedFalShots>>;

// Keep candidates in the plan and reserved until dispatch. An earlier level
// can change the inputs in either direction, even after a successful preflight.
export async function completedFalShots(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  nodes: CanvasNode[], allowed?: ProjectAccess) {
  const candidates = new Map<string, VideoOrder>();
  const marked = new Map<string, CanvasNode['data']>();
  function matches(inputs: Inputs, order: VideoOrder) {
    const fal = order.fal;
    if (!fal?.inputDigest) throw new MediaNodeBusyError(undefined, true);
    if (fingerprint(inputs) === fal.inputDigest) return true;
    const key = retryKey(order);
    if (key) return falRetryDigest(inputs) === key;
    // Older orders only have the exact digest. Substitute launch-time take
    // locations, keeping dispatch-time wiring, text and consumed file hashes.
    const incoming = inputs.incoming.map(wire => {
      const [edge, , text, , prompt] = wire;
      if (!edge || typeof edge !== 'object' || !('source' in edge)) return wire;
      const source = canvas.nodes.find(n => n.id === edge.source);
      return source ? [edge, source.data.activeTakeIndex, text, source.data.outputAssets, prompt] : wire;
    });
    const snapshot = { ...inputs, incoming };
    if (fingerprint(snapshot) === fal.inputDigest) return true;
    // Previous recoveries may already have written either default to disk.
    const { durationSec, resolution } = inputs.inputs;
    const omitted = (fields: Partial<Inputs['inputs']>) =>
      fingerprint({ ...snapshot, inputs: { ...inputs.inputs, ...fields } }) === fal.inputDigest;
    if ((durationSec === 5 && omitted({ durationSec: undefined })) ||
      (resolution === '720p' && omitted({ resolution: undefined })) ||
      (durationSec === 5 && resolution === '720p' && omitted({ durationSec: undefined, resolution: undefined }))) return true;
    // A legacy mismatch cannot distinguish a cosmetic edit from a new request.
    throw new MediaNodeBusyError(undefined, true);
  }
  async function verify(node: CanvasNode, order: VideoOrder, inputs: Inputs, current: CanvasDocument, latest: ProjectMetadata) {
    if (order.fal?.delivery !== 'applied' || order.supersededBy || node.data.status !== 'completed' || order.jobId !== node.data.lastJobId) {
      throw new MediaNodeBusyError(undefined, true);
    }
    if (node.data.stale) {
      const mark = marked.get(node.id);
      if (mark && (mark.staleSince !== node.data.staleSince || mark.staleReason !== node.data.staleReason)) {
        throw new MediaNodeBusyError(undefined, true);
      }
      // Older in-flight retries still have their own mark. After reopening,
      // require independent evidence at both preflight and the locked write.
      if ((!mark || order.fal.retryDigest?.startsWith('v3:')) &&
          (!upstreamUpdate(node, inputs) || !await equivalent(store, latest, current, node, inputs, order))) {
        throw new MediaNodeBusyError(undefined, true);
      }
    }
    try {
      validateFalOrder(project, order);
      const take = originalTake(node, order);
      if (take?.inputFingerprint && selected(node, take) &&
          take.outputAssets?.every((ref, i) => ref.relativePath === node.data.outputAssets?.[i]?.relativePath) &&
          await checkFalOutputs(store, project.id, order, take) &&
          await ownsSlots(store, project, order, take)) return;
    } catch (error) {
      if (error instanceof MediaNodeBusyError || error instanceof NodeValidationError) throw new MediaNodeBusyError(error, true);
      throw error;
    }
    throw new MediaNodeBusyError(undefined, true);
  }
  for (const node of nodes) {
    if (node.type !== 'video') continue;
    const order = project.videoOrders?.findLast(o => o.canvasId === canvas.id && o.nodeId === node.id);
    if (order?.status !== 'saved' || !order.fal) continue;
    candidates.set(node.id, order);
    // Reject ambiguous paid results before queueing siblings or clearing errors.
    const inputs = await captureRunInputs(store, project, canvas, node, allowed, undefined, undefined, true);
    if (matches(inputs, order)) await verify(node, order, inputs, canvas, project);
  }
  return {
    matches,
    has: (id: string) => candidates.has(id),
    mark(updated: CanvasDocument, ids: string[]) {
      for (const id of ids) {
        if (!candidates.has(id) || canvas.nodes.find(n => n.id === id)?.data.stale) continue;
        const data = updated.nodes.find(n => n.id === id)?.data;
        if (data?.stale) marked.set(id, data);
      }
    },
    async reuse(latest: ProjectMetadata, id: string, inputs: Inputs | undefined, write: Write, revision: ExecutionRevision) {
      const order = candidates.get(id);
      if (!order) return;
      if (!inputs || latest.videoOrders?.findLast(o => o.canvasId === canvas.id && o.nodeId === id)?.id !== order.id) {
        throw new MediaNodeBusyError(undefined, true);
      }
      if (!matches(inputs, order)) return;
      const updated = await write(project.id, canvas.id, id, 'completed', async (node, current) => {
        const metadata = await store.getProject(project.id);
        const snapshot = await captureRunInputs(store, metadata, current, node, allowed, undefined, undefined, true);
        if (!matches(snapshot, order)) throw new MediaNodeBusyError(undefined, true);
        await verify(node, order, snapshot, current, metadata);
        return node.data.stale ? { stale: false, staleReason: undefined, staleSince: undefined } : null;
      }, undefined, revision);
      return { canvas: updated, node: updated.nodes.find(n => n.id === id)!, videoTask: { taskId: order.taskId, status: order.status } };
    },
  };
}

// Run inside mutateCanvas, after sibling writes. Compare the stored draft
// separately from request-only overrides, using the same snapshot for the wires.
export function prepareFalAttachment(store: ProjectStore, projectId: string, order: VideoOrder,
  original: CanvasNode, submitted: CanvasNode, take: NodeTake, complete: (node: CanvasNode) => Partial<CanvasNode['data']>,
  allowed?: ProjectAccess) {
  let delivery: 'history_only' | 'needs_review' | undefined;
  return {
    get delivery() { return delivery; },
    async patch(current: CanvasNode, canvas: CanvasDocument): Promise<Partial<CanvasNode['data']>> {
      if (current.type !== 'video' || current.data.lastJobId !== order.jobId || originalTake(current, order) ||
          (allowed && !allowed(projectId))) throw new MediaNodeBusyError();
      const unchanged = !current.data.stale && draft(current) === draft(original) &&
        selection(current) === order.fal?.selectionAtSubmit && await originalInputs(store, await store.getProject(projectId),
          canvas, { ...submitted, data: { ...submitted.data, stale: false } }, order, allowed);
      delivery = unchanged ? undefined : current.data.takeHistory?.length ? 'history_only' : 'needs_review';
      if (!delivery) return complete(current);
      if (delivery === 'needs_review') return { status: 'waiting', errorCode: current.data.errorCode, batchWarning: current.data.batchWarning };
      return { status: settledIdleStatus(current), ...restoredVideoPatch(current.data, { ...order, take },
        take.outputAssets, take.outputMetadataSource, { historyOnly: true }) };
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

type Write = (projectId: string, canvasId: string, id: string, status: NodeStatus,
  patch: (node: CanvasNode, canvas: CanvasDocument) => Promise<Partial<CanvasNode['data']> | null>,
  owner: undefined, revision: ExecutionRevision) => Promise<CanvasDocument>;

export async function restoreFalOrder(store: ProjectStore, gateway: GenerationGateway, project: ProjectMetadata,
  order: VideoOrder, revision: ExecutionRevision, write: Write, propagate: (canvas: CanvasDocument) => Promise<CanvasDocument>,
  allowed?: ProjectAccess, signal?: AbortSignal, lookup?: ExecutionReceipt, retry?: FalRetry): Promise<FalResult> {
  validateFalOrder(project, order);
  const { canvasId, nodeId } = order;
  const projectId = project.id;
  const review = (): FalResult => ({ status: order.status, delivery: 'needs_review', waitTimedOut: 'needs_reconciliation' });
  if (!await trustedProject(store, project, allowed)) return review();
  const receipt = new ExecutionReceipt(project.rootDir, canvasId, nodeId);
  if (order.status === 'failed') {
    await clearFailedVideoReceipt(project, order);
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
    // A sibling may have committed while the order and receipt were settling.
    if (!revision.current) canvas = await store.getCanvas(projectId, canvasId);
    if (outstanding) emitEvent({ type: 'canvas:updated', projectId, canvasId, payload: { canvas } });
    return { status: 'saved', delivery, canvas };
  };
  const node = canvas.nodes.find(n => n.type === 'video' && n.id === nodeId);
  if (!node) throw new MediaNodeBusyError();
  const existing = originalTake(node, order);
  const canApply = async (current: CanvasNode, latest: CanvasDocument) => {
    signal?.throwIfAborted();
    if (current.type !== 'video' || current.data.lastJobId !== node.data.lastJobId ||
        JSON.stringify(originalTake(current, order)) !== JSON.stringify(existing) ||
        (allowed && !allowed(projectId))) throw new MediaNodeBusyError();
    return current.data.lastJobId === order.jobId &&
      (existing ? selected(current, existing) : selection(current) === order.fal?.selectionAtSubmit) &&
      await originalInputs(store, await store.getProject(projectId), latest, current, order, allowed, { retry });
  };
  if (existing && (!existing.outputDigest || !order.fal?.expectedOutputCount ||
      (existing.outputAssets?.length ?? 0) > order.fal.expectedOutputCount ||
      !await ownsSlots(store, project, order, existing))) return review();
  if (existing && await checkFalOutputs(store, projectId, order, existing)) {
    let applied = false;
    canvas = await write(projectId, canvasId, nodeId, 'completed', async (current, latest) => {
      applied = await canApply(current, latest);
      return null;
    }, undefined, revision);
    return settle(applied ? 'applied' : 'history_only');
  }
  if (order.status === 'saved' || !order.taskId || !order.fal?.route || !gateway.recoverFalVideo) return review();
  const outputs = await gateway.recoverFalVideo(order, patch => updateFalOrder(store, projectId, order, patch), signal);
  if (!outputs) {
    if (order.fal.needsReview || order.status === 'succeeded') return review();
    return { status: order.status, ...(order.status === 'pending' && { delivery: 'pending' as const }) };
  }
  if (outputs.length !== order.fal.expectedOutputCount || !outputs.length) return review();
  signal?.throwIfAborted();
  // Avoid saving an unusable first take. The locked check below is authoritative.
  const snapshot = await store.getCanvas(projectId, canvasId);
  const target = snapshot.nodes.find(n => n.id === nodeId && n.type === 'video');
  if (!target || JSON.stringify(originalTake(target, order)) !== JSON.stringify(existing)) return review();
  if (!target.data.takeHistory?.length && !await canApply(target, snapshot)) return review();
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
  let historyOnly = false;
  canvas = await write(projectId, canvasId, nodeId, 'completed', async (current, latest) => {
    historyOnly = !await canApply(current, latest);
    const data = current.data;
    if (historyOnly && !data.takeHistory?.length) return null;
    const index = data.takeHistory?.findIndex(t => t.id === take.id) ?? -1;
    const repaired = index < 0 ? data : { ...data, takeHistory: data.takeHistory!.with(index, take) };
    // Fal records effective defaults on the take. Keep the submitted draft
    // (including omitted settings) just as a live attachment does.
    const patch = restoredVideoPatch(repaired, { ...order, take }, saved.outputAssets, saved.outputMetadataSource, { historyOnly });
    return { status: historyOnly ? data.status : 'completed', ...patch,
      durationSec: data.durationSec, resolution: data.resolution };
  }, undefined, revision);
  const delivered = deliveredVideoTake(canvas, order, !historyOnly);
  if (!delivered) return review();
  if (!await checkFalOutputs(store, projectId, order, delivered)) throw new MediaNodeBusyError();
  return settle(historyOnly ? 'history_only' : 'applied');
}
