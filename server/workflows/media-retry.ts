import { getOpenDesignBearer, videoAccountHash, type GetAccountStatusOptions } from '../providers/opendesign.ts';
import { batchHistory } from './batch-history.ts';
import { digest } from './media-guard.ts';
import { MediaNodeBusyError } from '../providers/errors.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import type { MediaChoice, MediaRetry } from '../../shared/media-retry.ts';
import type { AssetRef, CanvasDocument, CanvasNode, ProjectMetadata, VideoOrder } from '../../shared/types.ts';
import { VIDEO_REPLAY_WINDOW_MS } from '../../shared/video-order-inputs.ts';
import type { ProjectAccess } from '../projects/source-access.ts';
import type { ProjectStore } from '../projects/store.ts';
import { chargedImage, imageLedger, reconcile, unresolved } from './image-batches.ts';
import { captureRunInputs, fingerprint, verifiedLegacyFingerprint } from './run-review.ts';
import { deliveryOrder } from './video-orders.ts';

export async function mediaOwner(options?: GetAccountStatusOptions) {
  const auth = await getOpenDesignBearer(options);
  if (auth && (auth.userId || auth.email)) return { accountHash: videoAccountHash(auth), workspaceId: auth.workspaceId };
}

type Owner = Pick<VideoOrder, 'accountHash' | 'workspaceId'>;
type Snapshot = Owner & {
  image?: import('./image-batches.ts').ImageOrder;
  implicit?: boolean;
  total: number;
  inputFingerprint: string;
  records: unknown;
  prompts: (string | undefined)[];
  prior: AssetRef[];
  saved: number;
  blocked?: boolean;
  restartOnly?: boolean;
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

function imageSnapshot(project: ProjectMetadata, canvasId: string, node: CanvasNode, automatic = false, includeSingle = false): Snapshot | undefined {
  const image = reconcile(imageLedger(project.rootDir, canvasId, node.id), node);
  if (!image) return;
  const { batch, retire } = image;
  const { items, total } = batch;
  const charged = items.some(chargedImage);
  const pending = items.filter(unresolved);
  const implicit = !image.blocked && !image.historyOnly && total < 2 && !charged && !(automatic && pending.length) &&
    !(items[0]?.status === 'failed' && otherProvider(node));
  if (implicit && !(includeSingle && pending.length)) return;
  const saved = items.filter(i => i.status === 'saved').length;
  if (!pending.length && saved === total) return;
  return {
    prompts: items.filter(item => item.status === 'saved').map(item =>
      node.data.takeHistory?.find(take => take.id === 'take-' + item.key)?.prompt),
    ...batch, image: batch, implicit, retire, charged, records: items, saved, pending: pending[0], prior: [],
    restartOnly: image.blocked,
    blocked: (image.blocked && pending.length > 0) || pending.length > 1 || items.length !== total || items.some((item, i) =>
      item.index !== i || (item.status === 'saved' ? i >= saved : !['failed', 'unknown', 'submitted', 'unsubmitted'].includes(item.status)) ||
      (pending.length && i === saved && item !== pending[0])),
  };
}

export function previousVideoAttempt(project: ProjectMetadata, canvasId: string, node: CanvasNode) {
  const last = project.videoOrders?.findLast(o => o.canvasId === canvasId && o.nodeId === node.id);
  if (last?.batch?.index === 0 && last.status === 'failed' && !last.actualCostUsd &&
      batchHistory(node, [], last.batch.firstSubmittedAt, last.jobId) !== 'current') return;
  return last;
}

function videoSnapshot(project: ProjectMetadata, canvasId: string, node: CanvasNode, automatic = false,
  recovering?: VideoOrder): Snapshot | undefined {
  const orders = project.videoOrders?.filter(o => o.canvasId === canvasId && o.nodeId === node.id);
  const last = orders?.at(-1);
  const batch = last?.batch;
  if (!orders || !last || last.supersededBy || last.compatible || !batch || !batch.inputFingerprint || !Number.isInteger(batch.total) ||
      batch.total < 1 || batch.total > 4) return;
  const charged = last.status === 'failed' && !!last.actualCostUsd;
  const records = orders.filter(o => o.batch?.id === batch.id && !o.supersededBy);
  // A final delivery can restore removed takes. An intermediate delivery can fill an empty selection.
  const empty = !node.data.outputAssets?.length && !node.data.takeHistory?.length;
  const restoring = recovering?.id === last.id && last.taskId && (batch.index + 1 === batch.total || empty);
  const saved = records.filter(o => o.status === 'saved' && (!restoring || node.data.takeHistory?.some(t => t.id === o.take.id)));
  const history = charged ? 'current' : batchHistory(node, saved.map(o => o.take.id), batch.firstSubmittedAt, last.jobId, last.take.id);
  if (history === 'current' && batch.total === 1 && !charged && !(last.status === 'failed' && !batch.replaces && otherProvider(node)) &&
      !(automatic && (last.status === 'pending' || last.status === 'succeeded' || batch.awaitingDelivery))) return;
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
  if (!open && !blocked && (prior.length === batch.total || history === 'replaced')) return;
  return {
    prompts: records.map(order => order.take.prompt),
    ...last, ...batch, charged, records, prior, saved: prior.length, video: last,
    restartOnly: history !== 'current', blocked: blocked || !!open && (open !== last || history !== 'current'),
    pending: open && { taskId: open.taskId, firstSubmittedAt: open.batch?.firstSubmittedAt },
  };
}

export function videoRecovery(project: ProjectMetadata, order: VideoOrder, node: CanvasNode, enabled: boolean) {
  const batch = order.batch;
  if (!enabled || !batch || order.supersededBy) return { historyOnly: !!order.supersededBy };
  const snapshot = videoSnapshot(project, order.canvasId, node, false, order);
  if (snapshot && (snapshot.video?.id !== order.id || snapshot.blocked)) return { historyOnly: true };
  if (!batch.index || batch.index + 1 !== batch.total) return { historyOnly: false };
  if (!snapshot || snapshot.saved < batch.index) return { historyOnly: true };
  return { historyOnly: false, prior: snapshot.prior.slice(0, batch.index) };
}

function snapshotFor(project: ProjectMetadata, canvasId: string, node: CanvasNode, automatic: boolean, includeSingle = false) {
  return node.type === 'image' ? imageSnapshot(project, canvasId, node, automatic, includeSingle)
    : node.type === 'video' ? videoSnapshot(project, canvasId, node, automatic) : undefined;
}

export function requireClearMedia(project: ProjectMetadata, canvasId: string, node: CanvasNode) {
  if (snapshotFor(project, canvasId, node, true)) throw new MediaNodeBusyError(undefined, true);
}

export type ReadMediaOwner = () => Promise<Owner | undefined>;

export async function mediaRetry(store: ProjectStore, projectId: string, canvasId: string, nodeId: string,
  owner: ReadMediaOwner, access?: ProjectAccess, automatic = false, includeSingle = false) {
  if (!store.mediaBatches) return;
  const project = await store.getProject(projectId);
  const canvas = await store.getCanvas(projectId, canvasId);
  const node = canvas.nodes.find(n => n.id === nodeId);
  if (!node) throw new NodeValidationError('Check the latest node.');
  const snapshot = snapshotFor(project, canvasId, node, automatic, includeSingle);
  if (!snapshot) return;
  const inputs = await captureRunInputs(store, project, canvas, node, access).catch(error => {
    if (error instanceof NodeValidationError) return undefined;
    throw error;
  });
  const key = inputs && fingerprint(inputs);
  const total = Math.max(1, Math.min(4, Math.round(node.data.batchCount ?? 1)));
  const legacy = inputs && key !== snapshot.inputFingerprint
    ? await verifiedLegacyFingerprint(store, project, canvas, node, inputs, snapshot.prompts, snapshot.image) : undefined;
  const same = snapshot.total === total && !!key && (key === snapshot.inputFingerprint || (!!legacy && legacy.key === snapshot.inputFingerprint));
  const batchKey = same ? snapshot.inputFingerprint : undefined;
  const submittedPrompt = same ? legacy?.prompt : undefined;
  const { pending, saved, prior, video, retire } = snapshot;
  const age = Date.now() - (pending?.firstSubmittedAt ?? NaN);
  let state: MediaRetry['state'] = 'check';
  if (!snapshot.blocked && sameOwner(snapshot, await owner())) {
    if (snapshot.charged && !pending) state = 'charged';
    else if (pending?.taskId) state = 'lookup';
    // Neither an undone take nor an interrupted replacement is a safe starting point for a fill.
    else if (snapshot.restartOnly) state = !pending && key && !same ? 'changed' : 'check';
    else if (pending && age >= VIDEO_REPLAY_WINDOW_MS) state = 'expired';
    else if (pending && age >= 0 && same && (!video || video.batch?.requestBody)) state = 'retry';
    else if (!pending && key) state = same ? 'partial' : 'changed';
  }
  const version = digest(JSON.stringify([projectId, canvasId, nodeId, node.type, node.data.lastJobId, key, batchKey, state, snapshot.records]));
  const view: MediaRetry = { version, state, total, remaining: same ? total - saved : total };
  return { view, key, batchKey, submittedPrompt, prior, video, saved, inputs, retire, implicit: snapshot.implicit };
}

export async function verifyMediaChoice(store: ProjectStore, projectId: string, canvasId: string, nodeId: string,
  access: ProjectAccess | undefined, choice: MediaChoice | undefined, manual: boolean, prepared?: string, reviewed?: import('../../shared/run-review.ts').RunChoice) {
  const current = await mediaRetry(store, projectId, canvasId, nodeId, mediaOwner, access, !manual, manual && !choice);
  if (!choice) {
    // Single images recover through the ordinary run action.
    if (current?.implicit) return prepared && prepared === current.key && current.submittedPrompt !== undefined
      ? { batchKey: current.batchKey, submittedPrompt: current.submittedPrompt } : undefined;
    if (current) throw new MediaNodeBusyError(undefined, true);
    return;
  }
  if (current && current.view.version === choice.version) {
    const { state } = current.view;
    if (choice.action === 'recover' && (state === 'lookup' || (state === 'retry' && (!prepared || prepared === current.key)))) {
      return prepared === current.key ? { batchKey: current.batchKey, submittedPrompt: current.submittedPrompt } : undefined;
    }
    const key = choice.action === 'all' && reviewed && current.inputs
      ? fingerprint({ ...current.inputs, inputs: { ...current.inputs.inputs, ...reviewed } })
      : current.key;
    if (prepared && key === prepared) {
      if (state === 'partial' && choice.action === 'fill') return { fill: current, batchKey: current.batchKey };
      if ((state === 'partial' || state === 'changed' || state === 'charged') && choice.action === 'all') {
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
