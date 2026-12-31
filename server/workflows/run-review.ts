import { composePrompt, imageRequestPrompt } from './run-prompt.ts';
import { imageAspectRatio } from '../../shared/image-ratios.ts';
import { priorState } from '../remake/production-review.ts';
import { transientExecutionKeys } from './node-status.ts';
import { imageInputKey } from '../../shared/rejected-image.ts';
import { isVideoEditOrder, workflowEditOrders } from '../../shared/video-order-inputs.ts';
import { fluxVideo, type VideoUpscaleReview } from '../../shared/video-upscale.ts';
import { referencePlan, upstreamTextParts, withReferenceDependencies } from '../../shared/canvas-inputs.ts';
import { referenceProtocol, unsupportedReferenceOptions, type ReferenceReview } from '../../shared/video-references.ts';
import { openDesignImageRequest } from '../providers/opendesign.ts';
import type { ProviderService } from '../providers/store.ts';
import type { UpscaleReview } from '../../shared/runway.ts';
import { isTemplateMedia } from '../../shared/media-refs.ts';
import { localizeTemplateInputs, templateImageCachePath } from './template-inputs.ts';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { normalizeImageMode, resolveCanvasVideoMode, validationMessage, canvasMediaInputs, getOrderedIncomingEntries, isWorkflowSource, collectConsumedNodeMediaRefs, NodeValidationError, applyNodeOverrides, validateCanvasWorkflowInputs } from '../../shared/node-validation.ts';
import type { AssetRef, CanvasDocument, CanvasNode, NodeTake, ModelDescriptor, ProjectMetadata, VideoOrder } from '../../shared/types.ts';
import { reviewModel, reviewRow, type RunChoice, type RunConfirmation, type RunReview, type RunRow } from '../../shared/run-review.ts';
import type { VideoSpec, WorkflowScope } from '../../shared/workflow-scope.ts';
import { CanvasRevisionConflictError, type ProjectStore } from '../projects/store.ts';
import { resolveInputAsset, unresolvedInputReason, type ProjectAccess } from '../projects/source-access.ts';
import { assertValidMediaInputs } from '../media/validate-media.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function fileDigest(store: ProjectStore, projectId: string, relativePath: string, canAccessProject: ProjectAccess | undefined) {
  const path = await resolveInputAsset(store, projectId, relativePath, canAccessProject);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Recovery only checks the submitted images. Other media can be offline.
export async function matchesOrderImages(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  node: CanvasNode, order: VideoOrder, canAccessProject?: ProjectAccess) {
  const snapshot = order.imageInputs;
  if (!snapshot || imageInputKey(canvas, node, project.entities) !== snapshot.key) return false;
  // Resolve each URL before collecting references, which deduplicates by path.
  const sources = new Set(canvas.edges.filter(edge => edge.target === node.id).map(edge => edge.source));
  canvas = { ...canvas, nodes: canvas.nodes.map(source => {
    if (!sources.has(source.id) || !source.data.outputAssets) return source;
    const outputAssets = source.data.outputAssets.map(ref => ref.kind === 'image' && isTemplateMedia(ref)
      ? { ...ref, relativePath: templateImageCachePath(ref) } : ref);
    return { ...source, data: { ...source.data, outputAssets } };
  }) };
  const images = new Set<string>();
  const entities = isVideoEditOrder(order) ? undefined : project.entities;
  for (const ref of collectConsumedNodeMediaRefs(canvas, node, { entities })) {
    if (ref.kind !== 'image') continue;
    const source = ref.sourceProjectId || project.id;
    const path = ref.relativePath;
    if (path.trim().replaceAll('\\', '/').replace(/^\/+/, '').startsWith('remote/')) return false;
    if (!snapshot.digest) continue;
    try {
      images.add(await fileDigest(store, source, path, canAccessProject));
    } catch (error) {
      if (source !== project.id && error instanceof Error && error.message === `Project not found: ${source}`) return false;
      if (unresolvedInputReason(error) !== 'unreadable' || (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return !snapshot.digest || digest([...images].sort()) === snapshot.digest;
}

// Images use canvas order. Other nodes read wires in spatial order.
export function executionEntries(canvas: CanvasDocument, node: CanvasNode) {
  if (node.type !== 'image') return getOrderedIncomingEntries(canvas, node.id);
  const edges = canvas.edges.filter(edge => edge.target === node.id);
  return canvas.nodes.flatMap(source => edges.filter(edge => edge.source === source.id).map(edge => ({ edge, source })));
}

// Exclude execution state and the available versions. Editing the request, its incoming
// connections or the selected upstream take must invalidate the previous result.
export async function captureRunInputs(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument, node: CanvasNode,
  canAccessProject: ProjectAccess | undefined, plannedUpstreamNodeIds?: ReadonlySet<string>,
  model?: ModelDescriptor, cacheOnly = false) {
  const { takeHistory, activeTakeIndex, lastCostUsd, outputAssets, outputText, ...inputs } = node.data;
  for (const key of transientExecutionKeys) delete inputs[key];
  const incoming = canvas.edges.filter(edge => edge.target === node.id).map(edge => {
    const source = canvas.nodes.find(n => n.id === edge.source);
    return [edge, source?.data.activeTakeIndex, source?.data.outputText, source?.data.outputAssets, source?.data.prompt];
  });
  // Direct fields already capture a single prompt. Multiple prompts depend
  // on execution order, and a manual storyboard can forward another node's text.
  const entries = executionEntries(canvas, node);
  const text = upstreamTextParts(entries, plannedUpstreamNodeIds, node.type, canvas);
  const instructions = text.length > 1 || entries.some(({ source }) => node.type === 'image' && source.type === 'script')
    ? text : undefined;
  canvas = await localizeTemplateInputs(store, project, canvas, node, plannedUpstreamNodeIds, canAccessProject, undefined, model, cacheOnly);
  const files: string[] = [];
  const images = new Set<string>();
  for (const ref of collectConsumedNodeMediaRefs(canvas, node, { entities: project.entities, plannedUpstreamNodeIds, model })) {
    try {
      const hash = await fileDigest(store, ref.sourceProjectId || project.id, ref.relativePath, canAccessProject);
      files.push(hash);
      if (ref.kind === 'image') images.add(hash);
    } catch {
      throw new NodeValidationError('无法读取输入素材，请检查原文件。 Check the source file before running.', 'media_input_missing');
    }
  }
  // Keep the inputs observed before dispatch. The gateway may resolve a
  // different video spec, but files and upstream takes can change in flight.
  return structuredClone({
    imageDigest: images.size ? digest([...images].sort()) : undefined,
    projectId: project.id, canvasId: canvas.id, nodeId: node.id, inputs, incoming, instructions,
    aspectRatio: project.aspectRatio, entities: project.entities, lock: canvas.consistencyLock, files,
  });
}

export function fingerprint(snapshot: Awaited<ReturnType<typeof captureRunInputs>>, spec?: Partial<VideoSpec>) {
  const { projectId, canvasId, nodeId, inputs, incoming, aspectRatio, entities, lock, files } = snapshot;
  const request = {
    ...inputs,
    ...(spec?.durationSec !== undefined ? { durationSec: spec.durationSec } : {}),
    ...(spec?.resolution !== undefined ? { resolution: spec.resolution } : {}),
  };
  const wires = snapshot.instructions ? [...incoming, snapshot.instructions] : incoming;
  return digest([projectId, canvasId, nodeId, request, wires, aspectRatio, entities, lock, files]);
}

// Main omitted ordered text and forwarded storyboard instructions. Task lookup
// could also save an empty prompt, leaving only the ledger to verify the request.
export async function verifiedLegacyFingerprint(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  node: CanvasNode, snapshot: Awaited<ReturnType<typeof captureRunInputs>>, submitted: readonly (string | undefined)[],
  batch?: import('./image-batches.ts').ImageOrder) {
  if (!snapshot.instructions) return;
  const key = fingerprint({ ...snapshot, instructions: undefined });
  if (batch && key !== batch.inputFingerprint) return;
  const base = await composePrompt(store, project, canvas, node, snapshot.instructions);
  const state = project.adaptationMeta && project.tags?.includes('adaptation') ? priorState(canvas, node.id) : undefined;
  const prompt = state ? base + '\n' + state.prompt : base;
  const mode = node.type === 'image' ? normalizeImageMode(node.data.mode, node.data.model) : undefined;
  // Takes store the composed prompt, including an empty edit. Only the provider request uses the default.
  if (!prompt && mode !== 'image-to-image') return;
  if (submitted.length && submitted.every(value => value === prompt)) return { key, prompt };
  if (submitted.some(value => value !== prompt && value !== '')) return;
  const item = batch?.items[0];
  if (!mode || !batch?.model || !item?.requestFingerprint || item.index !== 0 || !Array.isArray(item.uploaded)) return;
  const rejected = item.status === 'failed' && !item.taskId && !item.chargeReported;
  const recovered = submitted.length > 0 && item.status === 'saved';
  if (item.status !== 'unknown' && item.status !== 'submitted' && !rejected && !recovered) return;
  const { data } = node;
  const { endpoint, payload } = await openDesignImageRequest({
    model: batch.model, prompt: imageRequestPrompt(data, prompt, mode),
    aspectRatio: imageAspectRatio(data.aspectRatio, project.aspectRatio),
    resolution: data.resolution, background: data.imageBackground,
  }, item.uploaded, { workspaceId: batch.workspaceId });
  if (item.endpoint === endpoint && digest(payload) === item.requestFingerprint) return { key, prompt };
}

export async function takeFingerprints(store: ProjectStore, projectId: string, inputs: string | undefined, assets: AssetRef[],
  canAccessProject: ProjectAccess | undefined) {
  const files = [];
  for (const ref of assets) {
    files.push([ref.id, ref.relativePath, await fileDigest(store, ref.sourceProjectId || projectId, ref.relativePath, canAccessProject)]);
  }
  return {
    inputFingerprint: inputs ? digest([inputs, files]) : undefined,
    outputDigest: digest(files.map((file, index) => [assets[index].kind, file[2]])),
  };
}

export async function prepareTakeHistory(store: ProjectStore, projectId: string, take: NodeTake, comparison: CanvasNode,
  inputs: string | undefined, canAccessProject: ProjectAccess | undefined) {
  // Compare against the selection before the batch, not its intermediate takes.
  const prior = comparison.data.takeHistory?.at(comparison.data.activeTakeIndex ?? -1);
  let priorDigest: string | undefined;
  if (take.outputAssets?.length) {
    const fingerprints = await takeFingerprints(store, projectId, inputs, take.outputAssets, canAccessProject)
      // fail-open: missing fingerprints disable reuse without discarding saved media.
      .catch(() => undefined);
    if (fingerprints) Object.assign(take, fingerprints);
    if (take.outputDigest && prior?.outputAssets?.length && !prior.outputDigest) {
      const previous = await takeFingerprints(store, projectId, undefined, prior.outputAssets, canAccessProject)
        // fail-open: an unavailable older asset must not prevent saving the new result.
        .catch(() => undefined);
      priorDigest = previous?.outputDigest;
    }
  }
  return (existing: CanvasNode) => {
    const history = [...(existing.data.takeHistory ?? [])];
    if (priorDigest && prior) {
      const index = history.findIndex(item => item.id === prior.id);
      if (index >= 0) history[index] = { ...history[index], outputDigest: priorDigest };
    }
    return { takeHistory: [...history, take], activeTakeIndex: history.length };
  };
}

// Matches the en-US and zh-CN edit stale reasons written by useAppStore.updateNode.
const zhParamsChanged = String.fromCodePoint(0x53c2, 0x6570, 0x5df2, 0x4fee, 0x6539);
const zhUpstreamPrefix = String.fromCodePoint(0x4e0a, 0x6e38, 0x300c);
const zhUpstreamSuffix = String.fromCodePoint(0x300d, 0x5df2, 0x4fee, 0x6539);

function isRevertibleStaleReason(reason: string | undefined) {
  if (!reason) return false;
  return reason === 'Parameters changed' || reason === zhParamsChanged ||
    (reason.startsWith('Upstream "') && reason.endsWith('" updated')) ||
    (reason.startsWith(zhUpstreamPrefix) && reason.endsWith(zhUpstreamSuffix));
}

function hasTemplateSource(canvas: CanvasDocument, nodeId: string) {
  const sources = new Set(canvas.edges.filter(edge => edge.target === nodeId).map(edge => edge.source));
  return canvas.nodes.some(node => sources.has(node.id) && node.data.outputAssets?.some(isTemplateMedia));
}

export async function clearRevertedStale(
  store: ProjectStore,
  projectId: string,
  canvas: CanvasDocument,
  canAccessProject?: ProjectAccess,
  providers?: ProviderService,
): Promise<CanvasNode[]> {
  const candidates = new Map<string, { index: number; take: NodeTake; assets: AssetRef[] }>();
  for (const [index, node] of canvas.nodes.entries()) {
    if (!node.data.stale || node.data.status !== 'completed' || !['image', 'video'].includes(node.type)) continue;
    if (!isRevertibleStaleReason(node.data.staleReason)) continue;
    if (node.data.referenceLinks?.length || hasTemplateSource(canvas, node.id)) continue;
    const takes = node.data.takeHistory ?? [];
    const take = takes[node.data.activeTakeIndex ?? takes.length - 1];
    const assets = node.data.outputAssets;
    if (!take?.inputFingerprint || !assets?.length) continue;
    if ((node.data.model && take.modelId !== node.data.model) ||
        (node.data.providerId && take.providerId !== node.data.providerId)) continue;
    candidates.set(node.id, { index, take, assets });
  }
  if (!candidates.size) return canvas.nodes;

  const [project, models] = await Promise.all([
    store.getProject(projectId),
    providers
      // fail-open: missing model catalog falls back to unmodeled fingerprint check.
      ? providers.listModelsFast().catch(() => [])
      : Promise.resolve([]),
  ]);
  const dependencies = withReferenceDependencies(canvas, project.entities);
  const incomingByTarget = new Map<string, Set<string>>();
  for (const edge of dependencies.edges) {
    let sources = incomingByTarget.get(edge.target);
    if (!sources) {
      sources = new Set<string>();
      incomingByTarget.set(edge.target, sources);
    }
    sources.add(edge.source);
  }

  const nodes = [...canvas.nodes];
  const byId = new Map(nodes.map(node => [node.id, node]));
  const hasStaleAncestor = (nodeId: string) => {
    const visited = new Set<string>([nodeId]);
    const queue = [...(incomingByTarget.get(nodeId) ?? [])];
    for (let i = 0; i < queue.length; i++) {
      const sourceId = queue[i];
      if (visited.has(sourceId)) continue;
      visited.add(sourceId);
      if (byId.get(sourceId)?.data.stale) return true;
      for (const parent of incomingByTarget.get(sourceId) ?? []) {
        if (!visited.has(parent)) queue.push(parent);
      }
    }
    return false;
  };

  let changed = false;
  let clearedInPass = true;
  while (clearedInPass && candidates.size > 0) {
    clearedInPass = false;
    for (const [nodeId, { index, take, assets }] of candidates) {
      if (hasStaleAncestor(nodeId)) continue;
      const node = nodes[index];
      try {
        const model = reviewModel(node, models);
        const input = fingerprint(await captureRunInputs(store, project, { ...canvas, nodes }, node, canAccessProject, undefined, model));
        const expected = await takeFingerprints(store, projectId, input, assets, canAccessProject);
        if (take.inputFingerprint !== expected.inputFingerprint) {
          candidates.delete(nodeId);
          continue;
        }
        const cleared: CanvasNode = {
          ...node,
          data: { ...node.data, stale: false, staleReason: undefined, staleSince: undefined },
        };
        nodes[index] = cleared;
        byId.set(nodeId, cleared);
        candidates.delete(nodeId);
        changed = true;
        clearedInPass = true;
      } catch {
        // fail-closed: keep the stale warning if inputs or outputs cannot be verified.
        candidates.delete(nodeId);
      }
    }
  }
  return changed ? nodes : canvas.nodes;
}

export async function reconcileCanvasPatch(
  store: ProjectStore,
  projectId: string,
  existing: CanvasDocument,
  body: Partial<Pick<CanvasDocument, 'name' | 'edges' | 'groups' | 'viewport' | 'consistencyLock'>>,
  mergedNodes: CanvasNode[] | undefined,
  canAccessProject: ProjectAccess,
  providers: ProviderService,
) {
  const nextCanvas: CanvasDocument = {
    ...existing,
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(mergedNodes !== undefined ? { nodes: mergedNodes } : {}),
    ...(body.edges !== undefined ? { edges: body.edges } : {}),
    ...(body.groups !== undefined ? { groups: body.groups } : {}),
    ...(body.viewport !== undefined ? { viewport: body.viewport } : {}),
    ...(body.consistencyLock !== undefined ? { consistencyLock: body.consistencyLock } : {}),
  };
  const nodes = mergedNodes !== undefined || body.edges !== undefined || body.consistencyLock !== undefined
    ? await clearRevertedStale(store, projectId, nextCanvas, canAccessProject, providers)
    : undefined;
  return {
    patch: {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(nodes !== undefined ? { nodes } : {}),
      ...(body.edges !== undefined ? { edges: body.edges } : {}),
      ...(body.groups !== undefined ? { groups: body.groups } : {}),
      ...(body.viewport !== undefined ? { viewport: body.viewport } : {}),
      ...(body.consistencyLock !== undefined ? { consistencyLock: body.consistencyLock } : {}),
    },
    meta: undefined,
  };
}

export async function reviewRun(store: ProjectStore, projectId: string, canvasId: string, scope: WorkflowScope,
  revision: string, models: readonly ModelDescriptor[], canAccessProject: ProjectAccess, providers: ProviderService): Promise<RunReview> {
  const project = await store.getProject(projectId);
  const canvas = await store.getCanvas(projectId, canvasId);
  if (!revision || revision !== canvas.revision) throw new CanvasRevisionConflictError(revision, canvas.revision ?? '');
  const targets = new Set('nodeIds' in scope ? scope.nodeIds : canvas.nodes.map(n => n.id));
  const selected = canvas.nodes.filter(n => targets.has(n.id));
  if (!selected.length || targets.size !== selected.length) throw new NodeValidationError('Check the selected nodes again.');
  const nodes = selected.filter(n => !isWorkflowSource(canvas, n));
  const scheduled = new Set(nodes.map(node => node.id));
  // A single-node review can also be for an explicitly requested replacement.
  const recovering = workflowEditOrders(project, canvas.id, nodes.length > 1 ? nodes : []);
  const rows: RunRow[] = nodes.map(node => recovering.has(node.id)
    ? { id: node.id, label: node.data.label || node.id, state: 'run', choices: [] }
    : reviewRow(canvas, node, models, scheduled, project.aspectRatio));
  const verified = new Map<string, string>();
  for (const [i, node] of nodes.entries()) {
    if (recovering.has(node.id)) continue;
    const takes = node.data.takeHistory ?? [];
    const take = takes[node.data.activeTakeIndex ?? takes.length - 1];
    const assets = node.data.outputAssets;
    // An unchanged external URL can serve different media without changing the input fingerprint.
    if (node.data.referenceLinks?.length && referenceProtocol(reviewModel(node, models)?.compatible?.protocol)) continue;
    const canReuseUpscale = rows[i].state === 'confirm' && ('all' in scope || targets.size > 1);
    if ((rows[i].state !== 'run' && !canReuseUpscale) || node.data.stale || node.data.status !== 'completed' ||
        !take?.inputFingerprint || !assets?.length || !['image', 'video'].includes(node.type) ||
        take.modelId !== node.data.model || (node.data.providerId && take.providerId !== node.data.providerId)) continue;
    try {
      const snapshot = await captureRunInputs(store, project, canvas, node, canAccessProject, undefined, reviewModel(node, models));
      const input = fingerprint(snapshot);
      const matches = async (key: string) => take.inputFingerprint ===
        (await takeFingerprints(store, projectId, key, assets, canAccessProject)).inputFingerprint;
      if (!await matches(input)) {
        const legacy = await verifiedLegacyFingerprint(store, project, canvas, node, snapshot, [take.prompt]);
        if (!legacy || !await matches(legacy.key)) continue;
      }
      for (const ref of assets) {
        if (ref.kind !== 'image' && ref.kind !== 'video') throw new Error('Unexpected take output');
        const absPath = await resolveInputAsset(store, ref.sourceProjectId || projectId, ref.relativePath, canAccessProject);
        await assertValidMediaInputs([{ kind: ref.kind, absPath }]);
      }
      if (canReuseUpscale) rows[i].reusedUpscale = true;
      rows[i].state = 'reuse';
      verified.set(node.id, input);
    } catch {
      // A missing or damaged prior result must be regenerated.
    }
  }
  const byId = new Map(rows.map(row => [row.id, row]));
  const pending = rows.filter(row => row.state !== 'reuse');
  const dependencies = withReferenceDependencies(canvas, project.entities);
  for (const row of pending) {
    for (const edge of dependencies.edges) {
      const downstream = edge.source === row.id && byId.get(edge.target);
      if (downstream && downstream.state === 'reuse') {
        downstream.state = downstream.reusedUpscale ? 'confirm' : 'run';
        delete downstream.reusedUpscale;
        verified.delete(downstream.id);
        pending.push(downstream);
      }
    }
  }
  // Only rerun nodes may supply future inputs. All other references have to exist now.
  const planned = new Set(pending.map(row => row.id));
  const inputs = [];
  for (const [i, node] of nodes.entries()) {
    if (recovering.has(node.id)) {
      inputs.push(['recover', recovering.get(node.id)]);
      continue;
    }
    const model = reviewModel(node, models);
    const reference = model && referenceProtocol(model.compatible?.protocol);
    if (reference && resolveCanvasVideoMode(canvas, node) !== 'reference-to-video') {
      throw new NodeValidationError(validationMessage('video_ref_role', 'en-US'), 'video_ref_role');
    }
    if (reference && unsupportedReferenceOptions(node.data)) {
      throw new NodeValidationError(validationMessage('video_ref_unsupported', 'en-US'), 'video_ref_unsupported');
    }
    if (reference && rows[i].state !== 'reuse' && !rows[i].aspectRatios) {
      const local = await localizeTemplateInputs(store, project, canvas, node, planned, canAccessProject);
      const refs = collectConsumedNodeMediaRefs(local, node, { entities: project.entities, plannedUpstreamNodeIds: planned });
      const { images, videos, audio, batched } = referencePlan(local, node, planned, project.entities, refs);
      if (batched) throw new NodeValidationError('Review one output per reference node.', 'video_ref_unsupported');
      const provider = (await providers.listProviders()).find(p => p.id === model.providerId);
      const key = provider && await providers.getAgentProviderApiKey(provider);
      if (!provider || !key) throw new NodeValidationError('Review one reference video and its provider.');
      const { referenceReview } = await import('../providers/reference-inputs.ts');
      rows[i].references = referenceReview(model, { ...provider, apiKey: key }, images, {
        videos, audio, links: node.data.referenceLinks ?? [],
      });
    } else if (rows[i].state === 'confirm' && node.type === 'video') {
      const local = await localizeTemplateInputs(store, project, canvas, node, planned, canAccessProject);
      const refs = collectConsumedNodeMediaRefs(local, node, { entities: project.entities, plannedUpstreamNodeIds: planned });
      // The consumed list may contain just the first video even with multiple connected inputs.
      const expected = node.data.model === fluxVideo ? 0 : 1;
      const media = canvasMediaInputs(node, getOrderedIncomingEntries(local, node.id), planned);
      if (canvas.edges.some(edge => edge.target === node.id && planned.has(edge.source)) ||
          refs.length !== expected || refs.some(ref => ref.kind !== 'video') ||
          (media.directVideoCount !== expected || media.directAudioCount || media.imageEntries.length)) {
        throw new NodeValidationError('Prepare one source video before upscaling.');
      }
      const source = refs.length ? await resolveInputAsset(store, refs[0].sourceProjectId || projectId,
        refs[0].relativePath, canAccessProject) : node.data.videoUpscaleUrl;
      rows[i].videoUpscale = await providers.reviewVideoUpscale(node.data, model, source);
    } else if (rows[i].state === 'confirm') {
      const { model, providerId, outscale, batchCount, mode, resolution } = node.data;
      const local = await localizeTemplateInputs(store, project, canvas, node, planned, canAccessProject);
      const refs = collectConsumedNodeMediaRefs(local, node, { entities: project.entities, plannedUpstreamNodeIds: planned });
      if (refs.length !== 1 || mode !== 'upscale' || resolution !== undefined || (batchCount ?? 1) !== 1 ||
          canvas.edges.some(edge => edge.target === node.id && planned.has(edge.source))) {
        throw new NodeValidationError('Prepare one source image before upscaling.');
      }
      const file = await resolveInputAsset(store, refs[0].sourceProjectId || projectId, refs[0].relativePath, canAccessProject);
      rows[i].upscale = await providers.reviewRunway([projectId, canvasId, node.id], file, model, providerId, outscale);
    }
    const input = verified.get(node.id) ?? fingerprint(await captureRunInputs(store, project, canvas, node, canAccessProject,
      planned, model));
    const alternatives = rows[i].choices.flatMap(choice => choice.model
      ? models.filter(m => m.id === choice.model && m.providerId === model?.providerId)
        .map(m => [m.id, m.supportedModes, m.capabilities])
      : []);
    inputs.push([input, model?.providerId, model?.id, model?.available, model?.supportedModes, model?.capabilities,
      model && models.includes(model), alternatives]);
  }
  return { rows, signature: digest([canvas.id, revision, scope, rows, inputs]) };
}

export function confirmRun(review: RunReview, confirmation: RunConfirmation, canvas: CanvasDocument,
  models: readonly ModelDescriptor[], project: ProjectMetadata) {
  const invalid = () => new NodeValidationError('画布、输入或可用规格已变化，请重新检查。 Recheck the canvas, inputs and available settings.');
  if (!confirmation || review.signature !== confirmation.signature || !confirmation.selections ||
      typeof confirmation.selections !== 'object' || Array.isArray(confirmation.selections)) throw invalid();
  const referenceReviews = new Map<string, ReferenceReview>();
  const upscales = new Map<string, UpscaleReview | VideoUpscaleReview>();
  const overrides = new Map<string, RunChoice>();
  const nodeIds: string[] = [];
  for (const row of review.rows) {
    if (row.state === 'reuse') continue;
    nodeIds.push(row.id);
    if (row.videoUpscale) upscales.set(row.id, row.videoUpscale);
    if (row.references) referenceReviews.set(row.id, row.references);
    if (row.upscale) {
      const retry = confirmation.retries?.[row.id];
      if ((retry !== undefined || !row.upscale.resume) && retry !== row.upscale.retry) throw invalid();
      upscales.set(row.id, { ...row.upscale, confirmedRetry: retry });
    }
    if (row.state !== 'blocked') continue;
    const index = confirmation.selections[row.id];
    if (!Object.hasOwn(confirmation.selections, row.id) || !Number.isInteger(index) || !row.choices[index]) throw invalid();
    overrides.set(row.id, row.choices[index]);
  }
  if (!nodeIds.length || (!referenceReviews.size && !upscales.size && !overrides.size && !review.rows.some(row => row.reusedUpscale)) || Object.keys(confirmation.selections).length !== overrides.size) throw invalid();
  const snapshot = { ...canvas, nodes: canvas.nodes.map(n => applyNodeOverrides(n, { ...overrides.get(n.id) })) };
  const recovering = workflowEditOrders(project, canvas.id, review.rows.length > 1 ? snapshot.nodes : []);
  const issue = validateCanvasWorkflowInputs(snapshot, nodeIds, 'zh-CN', project.entities, models, undefined, recovering);
  if (issue) throw new NodeValidationError(issue.message, issue.code);
  return { nodeIds, overrides, snapshot, upscales, referenceReviews };
}
