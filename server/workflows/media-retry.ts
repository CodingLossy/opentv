import { getOpenDesignBearer, videoAccountHash, type GetAccountStatusOptions } from '../providers/opendesign.ts';
import { digest } from './media-guard.ts';
import { MediaNodeBusyError } from '../providers/errors.ts';
import { applyNodeOverrides, NodeValidationError } from '../../shared/node-validation.ts';
import type { MediaChoice, MediaRetry } from '../../shared/media-retry.ts';
import type { RunChoice } from '../../shared/run-review.ts';
import type { AssetRef, CanvasDocument, CanvasNode, ProjectMetadata, VideoOrder } from '../../shared/types.ts';
import { VIDEO_REPLAY_WINDOW_MS } from '../../shared/video-order-inputs.ts';
import type { ProjectAccess } from '../projects/source-access.ts';
import type { ProjectStore } from '../projects/store.ts';
import { chargedImage, imageLedger, reconcile, unresolved } from './image-batches.ts';
import { retryLockPolicy } from './consistency.ts';
import type { ProviderGatewayLike } from './executor.ts';
import { capturePlannedInputs, fingerprint } from './run-review.ts';
import { deliveryOrder } from './video-orders.ts';

export async function mediaOwner(options?: GetAccountStatusOptions) {
  const auth = await getOpenDesignBearer(options);
  if (auth && (auth.userId || auth.email)) return { accountHash: videoAccountHash(auth), workspaceId: auth.workspaceId };
}

type Owner = Pick<VideoOrder, 'accountHash' | 'workspaceId'>;
type Snapshot = Owner & {
  imagePolicy?: import('./image-batches.ts').ImagePolicy;
  total: number;
  inputFingerprint: string;
  records: unknown;
  prior: AssetRef[];
  saved: number;
  blocked?: boolean;
  charged?: boolean;
  pending?: { taskId?: string; firstSubmittedAt?: number };
  video?: VideoOrder;
  retire?: (job: string) => void;
};
const sameOwner = (a: Owner, b?: Owner) => !!a.accountHash && a.accountHash === b?.accountHash && a.workspaceId === b.workspaceId;

// A refused single item normally retries in place. Changing channels needs an
// explicit replacement too, so switching back cannot resume the old attempt.
function otherProvider({ data }: CanvasNode) {
  return data.providerId ? !['opendesign-account', 'opendesign'].includes(data.providerId)
    : !!data.model && !data.model.startsWith('opendesign:');
}

function imageSnapshot(project: ProjectMetadata, canvasId: string, node: CanvasNode, automatic = false): Snapshot | undefined {
  const image = reconcile(imageLedger(project.rootDir, canvasId, node.id), node);
  if (!image) return;
  const { batch, retire } = image;
  const { items, total } = batch;
  const charged = items.some(chargedImage);
  const pending = items.filter(unresolved);
  if (total < 2 && !charged && !(automatic && pending.length) &&
      !(items[0]?.status === 'failed' && otherProvider(node))) return;
  const saved = items.filter(i => i.status === 'saved').length;
  if (!pending.length && saved === total) return;
  return {
    ...batch, imagePolicy: batch.imagePolicy ?? 'legacy', retire, charged, records: items, saved, pending: pending[0], prior: [],
    blocked: pending.length > 1 || items.length !== total || items.some((item, i) =>
      item.index !== i || (item.status === 'saved' ? i >= saved : !['failed', 'unknown', 'submitted', 'unsubmitted'].includes(item.status)) ||
      (pending.length && i === saved && item !== pending[0])),
  };
}

function videoSnapshot(project: ProjectMetadata, canvasId: string, node: CanvasNode, automatic = false): Snapshot | undefined {
  const orders = project.videoOrders?.filter(o => o.canvasId === canvasId && o.nodeId === node.id);
  const last = orders?.at(-1);
  const batch = last?.batch;
  if (!orders || !last || last.supersededBy || last.compatible || !batch || !batch.inputFingerprint || !Number.isInteger(batch.total) ||
      batch.total < 1 || batch.total > 4) return;
  const charged = last.status === 'failed' && !!last.actualCostUsd;
  if (batch.total === 1 && !charged && !(last.status === 'failed' && !batch.replaces && otherProvider(node)) &&
      !(automatic && (last.status === 'pending' || last.status === 'succeeded' || batch.awaitingDelivery))) return;
  const records = orders.filter(o => o.batch?.id === batch.id && !o.supersededBy);
  const prior: AssetRef[] = [];
  let blocked = false;
  const open = deliveryOrder(project, canvasId, node.id, true);
  const attempts = new Map<number, VideoOrder>();
  for (const order of records) {
    const item = order.batch!;
    const previous = attempts.get(item.index);
    if (!sameOwner(last, order) || order.compatible || item.total !== batch.total || item.inputFingerprint !== batch.inputFingerprint ||
        !Number.isInteger(item.index) || item.index < 0 || item.index >= batch.total ||
        item.attempt !== (previous ? previous.batch!.attempt + 1 : 0) || (previous && previous.status !== 'failed') ||
        (order !== last && order.status === 'failed' && (order.actualCostUsd ?? 0) !== 0) ||
        (order.status !== 'saved' && order.status !== 'failed' && order !== open)) blocked = true;
    attempts.set(item.index, order);
  }
  for (let index = 0; index < batch.total; index++) {
    const order = attempts.get(index);
    if (!order) continue;
    if (prior.length !== index) blocked = true;
    if (order.status === 'saved') {
      const asset = order.take.outputAssets?.at(-1);
      if (asset) prior.push(asset);
      else blocked = true;
    }
  }
  if (!open && !blocked && prior.length === batch.total) return;
  return {
    ...last, ...batch, charged, records, prior, saved: prior.length, video: last,
    blocked: blocked || !!open && open !== last,
    pending: open && { taskId: open.taskId, firstSubmittedAt: open.batch?.firstSubmittedAt },
  };
}

export function videoRecoveryAssets(project: ProjectMetadata, order: VideoOrder, node: CanvasNode) {
  const batch = order.batch;
  if (!batch || batch.index === 0 || batch.index + 1 !== batch.total || order.supersededBy) return;
  const snapshot = videoSnapshot(project, order.canvasId, node);
  if (snapshot?.video?.id === order.id && !snapshot.blocked && snapshot.saved === batch.index) return snapshot.prior;
}

function snapshotFor(project: ProjectMetadata, canvasId: string, node: CanvasNode, automatic = false) {
  return node.type === 'image' ? imageSnapshot(project, canvasId, node, automatic)
    : node.type === 'video' ? videoSnapshot(project, canvasId, node, automatic) : undefined;
}

export function requireClearMedia(project: ProjectMetadata, canvasId: string, node: CanvasNode) {
  if (snapshotFor(project, canvasId, node, true)) throw new MediaNodeBusyError(undefined, true);
}

export type ReadMediaOwner = () => Promise<Owner | undefined>;

export async function mediaRetry(store: ProjectStore, projectId: string, canvasId: string, nodeId: string,
  owner: ReadMediaOwner, access?: ProjectAccess, automatic = false, gateway?: ProviderGatewayLike) {
  if (!store.mediaBatches) return;
  const project = await store.getProject(projectId);
  const canvas = await store.getCanvas(projectId, canvasId);
  const node = canvas.nodes.find(n => n.id === nodeId);
  if (!node) throw new NodeValidationError('Check the latest node.');
  const snapshot = snapshotFor(project, canvasId, node, automatic);
  if (!snapshot) return;
  const capture = async (target: CanvasNode) => capturePlannedInputs(store, project, canvas, target, access,
    gateway && await retryLockPolicy(canvas, project, target, gateway));
  const inputs = await (snapshot.imagePolicy
    ? capturePlannedInputs(store, project, canvas, node, access, undefined, undefined, snapshot.imagePolicy)
    : capture(node)).catch(error => {
    if (error instanceof NodeValidationError) return undefined;
    throw error;
  });
  const key = inputs && fingerprint(inputs);
  const total = Math.max(1, Math.min(4, Math.round(node.data.batchCount ?? 1)));
  const same = snapshot.total === total && key === snapshot.inputFingerprint;
  const { pending, saved, prior, video, retire } = snapshot;
  const age = Date.now() - (pending?.firstSubmittedAt ?? NaN);
  let state: MediaRetry['state'] = 'check';
  if (!snapshot.blocked && sameOwner(snapshot, await owner())) {
    if (snapshot.charged && !pending) state = 'charged';
    else if (pending?.taskId) state = 'lookup';
    else if (pending && age >= VIDEO_REPLAY_WINDOW_MS) state = 'expired';
    else if (pending && age >= 0 && same && (!video || video.batch?.requestBody)) state = 'retry';
    else if (!pending && key) state = same ? 'partial' : 'changed';
  }
  const version = digest(JSON.stringify([projectId, canvasId, nodeId, node.type, node.data.lastJobId, key, state, snapshot.records]));
  const view: MediaRetry = { version, state, total, remaining: same ? total - saved : total };
  return { view, key, prior, video, saved, inputs, retire,
    reviewedKey: async (choice?: RunChoice) =>
      fingerprint(await capture(applyNodeOverrides(node, { ...choice }))) };
}

export async function verifyMediaChoice(store: ProjectStore, projectId: string, canvasId: string, nodeId: string,
  access: ProjectAccess | undefined, choice: MediaChoice | undefined, manual: boolean, prepared?: string, reviewed?: RunChoice, gateway?: ProviderGatewayLike) {
  const current = await mediaRetry(store, projectId, canvasId, nodeId, mediaOwner, access, !manual, gateway);
  if (!choice) {
    if (current) throw new MediaNodeBusyError(undefined, true);
    return;
  }
  if (current && current.view.version === choice.version) {
    const { state } = current.view;
    if (choice.action === 'recover' && (state === 'lookup' || (state === 'retry' && (!prepared || prepared === current.key)))) return;
    const restart = choice.action === 'all' && (state === 'partial' || state === 'changed' || state === 'charged');
    const key = restart && (reviewed || !current.video) && current.inputs && prepared ? await current.reviewedKey(reviewed) : current.key;
    if (prepared && key === prepared) {
      if (state === 'partial' && choice.action === 'fill') return { fill: current };
      if (restart) {
        const { retire, video } = current;
        return { retire(canvas: CanvasDocument, job: string, take: string) {
          // A stale job can lose canvas ownership without throwing. Only the final committed take counts.
          const data = canvas.nodes.find(n => n.id === nodeId)?.data;
          if (data?.lastJobId !== job || !data.outputAssets?.length ||
              data.takeHistory?.[data.activeTakeIndex ?? -1]?.id !== take) throw new MediaNodeBusyError();
          return retire ? retire(job) : store.supersedeVideoBatch(projectId, video!, job);
        } };
      }
    }
  }
  throw new MediaNodeBusyError();
}
