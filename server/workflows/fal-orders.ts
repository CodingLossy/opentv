import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { CanvasDocument, CanvasNode, NodeTake, ProjectMetadata, VideoOrder } from '../../shared/types.ts';
import { outstandingVideoOrder } from '../../shared/video-order-inputs.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { ProjectAccess } from '../projects/source-access.ts';
import { orderChanged, reserveFalOrder, rollbackFalOrder, supersedeFal } from '../projects/fal-order.ts';
import { MediaNodeBusyError, VideoRecoveryAccessError } from '../providers/errors.ts';
import type { FalSession, FalUpdate } from '../providers/fal-video.ts';
import type { GenerationGateway } from './execution-provider.ts';
import { captureRunInputs, fingerprint } from './run-review.ts';
import { ExecutionReceipt, type ExecutionOptions } from './execution-guard.ts';
import { digest } from './media-guard.ts';
import { reserveMediaNode, WorkflowReservations } from './video-reservation.ts';
import { recordVideoOrder } from './video-output.ts';

// Custom Fal channels may have a different ID. A saved or unlinked task can
// still be checked from Jobs and needs to serialize with a new run.
export async function falTarget(gateway: GenerationGateway, project: ProjectMetadata, canvasId: string, node: CanvasNode,
  providers?: string[]) {
  if (node.type !== 'video') return;
  const { model, providerId } = node.data;
  const dispatch = providerId === 'fal' || model?.trim().startsWith('fal:') ||
    (providerId && (providers ?? await gateway.falProviderIds?.())?.includes(providerId));
  const prior = project.videoOrders?.some(o => o.fal && o.canvasId === canvasId && o.nodeId === node.id);
  if (dispatch || prior) return { dispatch: !!dispatch };
}

// No image reservations or batch checks when media batches are disabled.
export async function reserveFalWorkflow(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  nodes: CanvasNode[], reservations: WorkflowReservations, gateway: GenerationGateway, options: ExecutionOptions) {
  const providers = await gateway.falProviderIds?.() ?? [];
  const targets: CanvasNode[] = [];
  for (const node of nodes) {
    if (node.type !== 'video') continue;
    const providerId = options.requiredProviderIds?.video ?? options.requiredProviderId ?? node.data.providerId;
    const bound = { ...node, data: { ...node.data, providerId } };
    if (await falTarget(gateway, project, canvas.id, bound, providers)) targets.push(node);
  }
  if (targets.length) await store.claimVideoNodes(project.id, current => reservations.claim(current, canvas.id, targets, project));
  const latest = await store.getCanvas(project.id, canvas.id);
  reservations.check(latest);
  return latest;
}

export function selection(node: CanvasNode) {
  const { activeTakeIndex, takeHistory, outputAssets } = node.data;
  return digest(JSON.stringify([takeHistory?.at(activeTakeIndex ?? -1)?.id, outputAssets?.map(a => a.id)]));
}

export async function trustedProject(store: ProjectStore, project: ProjectMetadata, allowed?: ProjectAccess) {
  if (allowed && !allowed(project.id)) throw new VideoRecoveryAccessError(403);
  if (project.linkedExternal || store.hosted) return false;
  const root = await realpath(store.projectsRoot);
  return await realpath(project.rootDir) === path.join(root, project.id);
}

export function validateFalOrder(project: ProjectMetadata, order: VideoOrder) {
  if (order.compatible?.protocol !== 'fal-video' || !order.fal || order.fal.version !== 1 ||
      order.fal.projectId !== project.id || order.batch || order.take.providerId !== order.compatible.providerId ||
      order.take.id !== 'take-' + order.id || order.jobId !== order.id ||
      !Number.isSafeInteger(order.fal.confirmationVersion) || order.fal.confirmationVersion < 0) orderChanged();
}

// The project write can survive a crash that loses the separate receipt file.
export function checkFalReplay(project: ProjectMetadata, canvasId: string, nodeId: string, key?: string) {
  if (!key) return;
  const prior = project.videoOrders?.find(o => o.fal && o.canvasId === canvasId && o.nodeId === nodeId &&
    o.completionDigest === key && (o.supersededBy || o.status === 'saved'));
  if (prior) throw new Error('Fal operation already completed or replaced. Check the original order.');
}

export function checkFalConfirmation(order: VideoOrder, id?: string, version?: number, revision?: string,
  current?: string, manual = false) {
  if (!manual || !order.fal || !id || order.id !== id || order.supersededBy ||
      !revision || current !== revision || !Number.isSafeInteger(version) ||
      version !== order.fal.confirmationVersion) orderChanged();
}

function canReplaceFal(order: VideoOrder, node: CanvasNode, inputDigest?: string) {
  if (!order.fal || !inputDigest || (node.data.batchCount ?? 1) !== 1 ||
      (node.data.providerId && node.data.providerId !== order.compatible?.providerId)) return false;
  return !order.taskId || !!order.fal.needsReview || !!node.data.stale ||
    inputDigest !== order.fal.inputDigest || selection(node) !== order.fal.selectionAtSubmit;
}

export function checkFalReplacement(order: VideoOrder, node: CanvasNode, inputDigest?: string) {
  if (!canReplaceFal(order, node, inputDigest)) throw new MediaNodeBusyError(undefined, true);
}

// Return only a hint for the displayed revision. Dispatch rechecks under the node lock.
export async function falReplacementEligible(store: ProjectStore, projectId: string, orderId: string,
  revision: string, version: number, allowed: ProjectAccess) {
  if (!allowed(projectId)) throw new VideoRecoveryAccessError(403);
  const project = await store.getProject(projectId);
  const order = project.videoOrders?.find(o => o.id === orderId);
  if (!order?.fal || project.id !== projectId || order.fal.confirmationVersion !== version ||
      outstandingVideoOrder(project, order.canvasId, order.nodeId)?.id !== order.id) return false;
  validateFalOrder(project, order);
  const canvas = await store.getCanvas(projectId, order.canvasId);
  const node = canvas.nodes.find(n => n.id === order.nodeId && n.type === 'video');
  if (!node || !revision || canvas.revision !== revision) return false;
  const inputs = await captureRunInputs(store, project, canvas, node, allowed, undefined, undefined, true);
  return canReplaceFal(order, node, fingerprint(inputs));
}

export async function updateFalOrder(store: ProjectStore, projectId: string, order: VideoOrder, patch: FalUpdate) {
  if (!order.fal) orderChanged();
  const { taskId = order.taskId, status, route = order.fal.route, expectedOutputCount = order.fal.expectedOutputCount } = patch;
  const needsReview = patch.needsReview ?? (!route && (taskId || order.fal.needsReview === 'route_invalid') ? 'route_invalid' : undefined);
  const next: VideoOrder = {
    ...order, taskId, status, waitTimedOut: !taskId && status !== 'failed' ? 'needs_reconciliation' : undefined,
    fal: { ...order.fal, route, expectedOutputCount, needsReview },
  };
  await recordVideoOrder(store, projectId, next);
  Object.assign(order, next);
}

export async function finishFalDelivery(store: ProjectStore, projectId: string, order: VideoOrder,
  delivery: 'applied' | 'history_only') {
  if (!order.fal || !order.fal.expectedOutputCount) orderChanged();
  const next: VideoOrder = { ...order, status: 'saved', waitTimedOut: undefined,
    fal: { ...order.fal, delivery, needsReview: undefined } };
  await recordVideoOrder(store, projectId, next);
  Object.assign(order, next);
}

// Only for recovery. The exact digest still governs live attachment,
// replacement and receipts. A regenerated input gets a new take index and file
// name even when its text and the ordered bytes consumed by Fal are identical.
export function falRetryDigest(snapshot: Awaited<ReturnType<typeof captureRunInputs>>, prompt?: string) {
  const { label: _label, durationSec = 5, resolution = '720p', ...draft } = snapshot.inputs;
  const incoming = snapshot.incoming.map(([edge, , text, assets, prompt]) =>
    [edge, text, Array.isArray(assets) ? JSON.stringify(assets.map(ref => [ref.kind, ref.role])) : assets, prompt]);
  // Sort records only. Wire, instruction and consumed file order are significant.
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, canonical(record[key])]));
  };
  const normalized = { ...snapshot, inputs: { ...draft, durationSec, resolution }, incoming };
  const key = fingerprint(canonical(normalized) as typeof snapshot);
  // Preset IDs alone cannot identify mutable material snippets. Keep the
  // composed prompt private, separately verifiable from the dispatch inputs.
  return prompt === undefined ? 'v2:' + key : 'v3:' + key + ':' + digest(key + prompt);
}

export function falSession(options: {
  store: ProjectStore; project: ProjectMetadata; canvasId: string; node: CanvasNode; jobId: string;
  makeTake: (model: string) => NodeTake; inputs?: Awaited<ReturnType<typeof captureRunInputs>>; receipt: ExecutionReceipt;
  previous?: VideoOrder; version?: number; held: boolean; guarded: boolean; allowed?: ProjectAccess;
  onOrder: (order?: VideoOrder) => void; onClaim: () => void; onSent?: () => void;
}) {
  const { store, project, canvasId, node, jobId, previous, receipt } = options;
  const inputDigest = options.inputs && fingerprint(options.inputs);
  let order: VideoOrder | undefined;
  let sent = false;
  let confirmedRevision: string | undefined;
  const session: FalSession = {
    requireFal: !!previous?.fal || options.guarded,
    async reserve(providerId, modelId, accountHash) {
      if (!options.held || order) throw new MediaNodeBusyError();
      const pending = await receipt.pendingJob();
      if (pending && pending !== (previous?.jobId ?? previous?.id)) orderChanged();
      if (previous) {
        if (!inputDigest || (previous.fal && previous.compatible?.providerId !== providerId)) orderChanged();
        const canvas = await store.getCanvas(project.id, canvasId);
        const current = canvas.nodes.find(n => n.id === node.id);
        confirmedRevision = canvas.revision;
        if (!confirmedRevision || !current || selection(current) !== selection(node) ||
            fingerprint(await captureRunInputs(store, await store.getProject(project.id), canvas, current, options.allowed)) !== inputDigest) orderChanged();
      }
      const take = options.makeTake(modelId);
      const draft: VideoOrder = {
        id: jobId, jobId, nodeId: node.id, canvasId, accountHash, taskId: '', status: 'pending',
        waitTimedOut: 'needs_reconciliation', compatible: { protocol: 'fal-video', providerId },
        completionDigest: options.guarded ? receipt.completionDigest : undefined,
        take: { ...take, providerId, prompt: '' },
        fal: { version: 1, projectId: project.id, confirmationVersion: 0, submittedAt: Date.now(),
          replaces: previous?.id, inputDigest, retryDigest: options.inputs && falRetryDigest(options.inputs, take.prompt),
          selectionAtSubmit: selection(node), needsReview: 'submit_unknown' },
      };
      await store.changeVideoOrders(project.id, latest => reserveFalOrder(latest, draft, previous, options.version));
      order = draft;
      options.onOrder(order);
      if (previous) {
        await receipt.finishRecovered(previous.jobId ?? previous.id, previous.completionDigest);
        if (await receipt.pendingJob()) orderChanged();
      }
      if (options.guarded) {
        await receipt.claim(jobId);
        options.onClaim();
      }
    },
    async checkDispatch() {
      // The canvas may have changed while reserving the replacement or sealing the old receipt.
      if (previous && (await store.getCanvas(project.id, canvasId)).revision !== confirmedRevision) orderChanged();
      if (options.allowed && !options.allowed(project.id)) throw new VideoRecoveryAccessError(403);
    },
    sent() {
      options.onSent?.();
      sent = true;
    },
    async update(patch) {
      if (!order) orderChanged();
      await updateFalOrder(store, project.id, order, patch);
      options.onOrder(order);
    },
  };
  return {
    session,
    async rollback() {
      const draft = order;
      if (!draft || sent) return;
      // A crash between the two files must leave a visible reservation, never
      // a blocking execution receipt with no order the user can reconcile.
      if (options.guarded) await receipt.clearIfPending(jobId);
      await store.changeVideoOrders(project.id, latest => rollbackFalOrder(latest, draft));
      options.onOrder(undefined);
      return true;
    },
  };
}

// Release the default binding only. A superseded task can still be retrieved into history.
export async function releaseFalOrder(store: ProjectStore, projectId: string, orderId: string,
  version: number, revision: string, allowed: ProjectAccess) {
  if (!allowed(projectId)) throw new VideoRecoveryAccessError(403);
  const project = await store.getProject(projectId);
  const order = project.videoOrders?.find(o => o.id === orderId);
  if (!order || project.id !== projectId) orderChanged();
  validateFalOrder(project, order);
  const { canvasId, nodeId } = order;
  let release: (() => void) | undefined;
  try {
    await store.claimVideoNodes(projectId, current => { release = reserveMediaNode(current.rootDir, canvasId, nodeId); });
    await store.changeVideoOrders(projectId, async current => {
      const active = outstandingVideoOrder(current, canvasId, nodeId);
      if (!active || active.id !== orderId || !allowed(projectId)) orderChanged();
      validateFalOrder(current, active);
      const canvas = await store.getCanvas(projectId, canvasId);
      checkFalConfirmation(active, orderId, version, revision, canvas.revision, true);
      supersedeFal(active, 'released-' + active.id, version);
    });
    await new ExecutionReceipt(project.rootDir, canvasId, nodeId).finishRecovered(orderId, order.completionDigest);
  } finally {
    release?.();
  }
}
