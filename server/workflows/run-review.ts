import type { ImagePolicy } from './image-batches.ts';
import { ignoresLockedImages, unresolvedLockRoutes, withDefaultImageModel } from '../../shared/consistency-images.ts';
import { isConsistencyLockExcludedTarget } from '../../shared/consistency-lock.ts';
import { transientExecutionKeys } from './node-status.ts';
import { imageInputKey } from '../../shared/rejected-image.ts';
import { isVideoEditOrder, workflowEditOrders } from '../../shared/video-order-inputs.ts';
import { fluxVideo, type VideoUpscaleReview } from '../../shared/video-upscale.ts';
import { referencePlan, withReferenceDependencies } from '../../shared/canvas-inputs.ts';
import { referenceProtocol, unsupportedReferenceOptions, type ReferenceReview } from '../../shared/video-references.ts';
import type { ProviderService } from '../providers/store.ts';
import type { UpscaleReview } from '../../shared/runway.ts';
import { isTemplateMedia } from '../../shared/media-refs.ts';
import { localizeTemplateInputs, templateImageCachePath } from './template-inputs.ts';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { resolveCanvasVideoMode, validationMessage, canvasMediaInputs, getOrderedIncomingEntries, isWorkflowSource, collectConsumedNodeMediaRefs, NodeValidationError, applyNodeOverrides, validateCanvasWorkflowInputs } from '../../shared/node-validation.ts';
import type { AssetRef, CanvasDocument, CanvasNode, NodeTake, ModelDescriptor, ProviderConfig, ProjectMetadata, VideoOrder } from '../../shared/types.ts';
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

// Exclude execution state and the available versions. Editing the request, its incoming
// connections or the selected upstream take must invalidate the previous result.
export async function captureRunInputs(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument, node: CanvasNode,
  canAccessProject: ProjectAccess | undefined, plannedUpstreamNodeIds?: ReadonlySet<string>,
  model?: ModelDescriptor, ignoreLockedImages = false, catalog?: readonly ModelDescriptor[], providers?: readonly ProviderConfig[],
  imagePolicy?: ImagePolicy) {
  if (canvas.consistencyLock?.locked && !imagePolicy) node = withDefaultImageModel(node, providers);
  const { takeHistory, activeTakeIndex, lastCostUsd, outputAssets, outputText, ...inputs } = node.data;
  for (const key of transientExecutionKeys) delete inputs[key];
  const incoming = canvas.edges.filter(edge => edge.target === node.id).map(edge => {
    const source = canvas.nodes.find(n => n.id === edge.source);
    return [edge, source?.data.activeTakeIndex, source?.data.outputText, source?.data.outputAssets, source?.data.prompt];
  });
  canvas = await localizeTemplateInputs(store, project, canvas, node, plannedUpstreamNodeIds, canAccessProject, undefined, model);
  const models = catalog ?? (model ? [model] : undefined);
  const lock = canvas.consistencyLock;
  const lockRole: NodeTake['lockRole'] = lock?.locked && lock.characterIds?.length
    ? isConsistencyLockExcludedTarget(canvas, node.id, project.entities) ? 'excluded' : 'consumer' : undefined;
  const promptOnly = lock?.locked && node.type === 'image' &&
    (imagePolicy ? imagePolicy === 'prompt-v1' : ignoreLockedImages || ignoresLockedImages(node, models, providers)) &&
    lockRole !== 'excluded';
  // Keep prompt changes visible while ignoring unused sheet locations.
  const entities = promptOnly ? project.entities?.map(entity => {
    if (!lock.characterIds?.includes(entity.id)) return entity;
    const { refAssetPath, refNodeId, ...rest } = entity;
    return rest;
  }) : project.entities;
  const files: string[] = [];
  const images = new Set<string>();
  for (const ref of collectConsumedNodeMediaRefs(canvas, node, {
    entities: project.entities, plannedUpstreamNodeIds, model,
    catalog: models,
    ignoreLockedImages: promptOnly || ignoreLockedImages, providers, legacyTake: imagePolicy === 'legacy',
  })) {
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
    projectId: project.id, canvasId: canvas.id, nodeId: node.id, inputs, incoming,
    aspectRatio: project.aspectRatio, entities, lock, files, promptOnly, lockRole,
  });
}

export function capturePlannedInputs(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  node: CanvasNode, access?: ProjectAccess, policy?: import('./consistency.ts').LockPolicy, editModel?: ModelDescriptor,
  imagePolicy?: ImagePolicy) {
  if (imagePolicy) {
    return captureRunInputs(store, project, canvas, node, access, undefined, undefined, false, undefined, undefined, imagePolicy);
  }
  if (policy?.unresolved?.has(node.id) && !editModel) {
    return captureRunInputs(store, project, canvas, node, access, undefined, undefined, false, []);
  }
  const models = policy?.models;
  const model = editModel ?? (models && reviewModel(node, models));
  return captureRunInputs(store, project, canvas, node, access, undefined, model,
    policy?.ignored.has(node.id), models, policy?.providers);
}

export function fingerprint(snapshot: Awaited<ReturnType<typeof captureRunInputs>>, spec?: Partial<VideoSpec>) {
  const { projectId, canvasId, nodeId, inputs, incoming, aspectRatio, entities, lock, files } = snapshot;
  const request = {
    ...inputs,
    ...(spec?.durationSec !== undefined ? { durationSec: spec.durationSec } : {}),
    ...(spec?.resolution !== undefined ? { resolution: spec.resolution } : {}),
  };
  return digest([projectId, canvasId, nodeId, request, incoming, aspectRatio, entities, lock, files]);
}

async function outputFiles(store: ProjectStore, projectId: string, assets: AssetRef[],
  canAccessProject: ProjectAccess | undefined) {
  const files = [];
  for (const ref of assets) {
    files.push([ref.id, ref.relativePath, await fileDigest(store, ref.sourceProjectId || projectId, ref.relativePath, canAccessProject)]);
  }
  return files;
}

function takeKey(inputs: string, files: Awaited<ReturnType<typeof outputFiles>>) {
  return digest([inputs, files]);
}

export async function takeFingerprints(store: ProjectStore, projectId: string, inputs: string | undefined, assets: AssetRef[],
  canAccessProject: ProjectAccess | undefined) {
  const files = await outputFiles(store, projectId, assets, canAccessProject);
  return {
    inputFingerprint: inputs ? takeKey(inputs, files) : undefined,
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

export async function reviewRun(...args: Parameters<typeof reviewRunWithContext>): Promise<RunReview> {
  return (await reviewRunWithContext(...args)).review;
}

export async function reviewRunWithContext(store: ProjectStore, projectId: string, canvasId: string, scope: WorkflowScope,
  revision: string, models: readonly ModelDescriptor[], canAccessProject: ProjectAccess, providers: ProviderService,
  warnings?: readonly import('../../shared/types.ts').ModelCatalogWarning[]) {
  const project = await store.getProject(projectId);
  const canvas = await store.getCanvas(projectId, canvasId);
  if (!revision || revision !== canvas.revision) throw new CanvasRevisionConflictError(revision, canvas.revision ?? '');
  const targets = new Set('nodeIds' in scope ? scope.nodeIds : canvas.nodes.map(n => n.id));
  const selected = canvas.nodes.filter(n => targets.has(n.id));
  if (!selected.length || targets.size !== selected.length) throw new NodeValidationError('Check the selected nodes again.');
  const targetsToRun = selected.filter(n => !isWorkflowSource(canvas, n));
  const channels = canvas.consistencyLock?.locked && targetsToRun.some(n => n.type === 'image' || n.type === 'video')
    ? await providers.listProviders?.() : undefined;
  const nodes = targetsToRun.map(node => withDefaultImageModel(node, channels));
  const unresolved = unresolvedLockRoutes(canvas, warnings);
  const scheduled = new Set(nodes.map(node => node.id));
  // A single-node review can also be for an explicitly requested replacement.
  const recovering = workflowEditOrders(project, canvas.id, nodes.length > 1 ? nodes : []);
  const rows: RunRow[] = nodes.map(node => recovering.has(node.id)
    ? { id: node.id, label: node.data.label || node.id, state: 'run', choices: [] }
    : reviewRow(canvas, node, models, scheduled, project.aspectRatio));
  // Neither a compatible alias nor a ready Atlas preset proves the route after a catalog failure.
  const binding = (node: CanvasNode) => unresolved?.has(node.id)
    ? { model: undefined, catalog: [], providers: undefined }
    : { model: reviewModel(node, models), catalog: models, providers: channels };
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
      const { model, catalog, providers: routes } = binding(node);
      const snapshot = await captureRunInputs(store, project, canvas, node, canAccessProject,
        undefined, model, false, catalog, routes);
      if (take.lockRole && take.lockRole !== snapshot.lockRole) continue;
      const input = fingerprint(snapshot);
      const outputs = await outputFiles(store, projectId, assets, canAccessProject);
      const matches = (key: string) => take.inputFingerprint === takeKey(key, outputs);
      if (!matches(input)) {
        if (take.lockRole || !snapshot.lockRole) continue;
        const videoEdit = node.type === 'video' && ignoresLockedImages(node, catalog, routes, true);
        if (!snapshot.promptOnly && snapshot.lockRole !== 'excluded' && !videoEdit) continue;
        const full = { ...snapshot, entities: project.entities };
        if (!matches(fingerprint(full))) {
          // Pre-lock-policy takes also hashed the sheet files, including on ancestors.
          const local = await localizeTemplateInputs(store, project, canvas, node, undefined, canAccessProject,
            undefined, model);
          const files: string[] = [];
          for (const ref of collectConsumedNodeMediaRefs(local, node, {
            entities: project.entities, model: videoEdit ? undefined : model, legacyTake: true,
          })) {
            files.push(await fileDigest(store, ref.sourceProjectId || projectId, ref.relativePath, canAccessProject));
          }
          if (!matches(fingerprint({ ...full, files }))) continue;
        }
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
  const dependencies = withReferenceDependencies(canvas, project.entities, models, channels, unresolved);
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
      const provider = (channels ?? await providers.listProviders()).find(p => p.id === model.providerId);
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
    // A blocked image row can only run as an edit. All offered editors use the
    // same direct inputs, and the review must include any newly consumed sheet.
    const edit = rows[i].reason === 'reference' && rows[i].choices
      .map(choice => applyNodeOverrides(node, { ...choice }))
      .find(candidate => !ignoresLockedImages(candidate, models, channels));
    const target = edit || node;
    const route = binding(target);
    const input = verified.get(node.id) ?? fingerprint(await captureRunInputs(store, project, canvas, target, canAccessProject,
      planned, route.model, false, route.catalog, route.providers));
    const alternatives = rows[i].choices.flatMap(choice => choice.model
      ? models.filter(m => m.id === choice.model && m.providerId === model?.providerId)
        .map(m => [m.id, m.supportedModes, m.capabilities])
      : []);
    inputs.push([input, model?.providerId, model?.id, model?.available, model?.supportedModes, model?.capabilities,
      model && models.includes(model), alternatives]);
  }
  const review: RunReview = { rows, signature: digest([canvas.id, revision, scope, rows, inputs]) };
  return { review, models, channels, unresolved };
}

export function confirmRun(review: RunReview, confirmation: RunConfirmation, canvas: CanvasDocument,
  models: readonly ModelDescriptor[], project: ProjectMetadata, channels?: readonly ProviderConfig[], unresolved?: ReadonlySet<string>) {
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
  const issue = validateCanvasWorkflowInputs(snapshot, nodeIds, 'zh-CN', project.entities, models, undefined, recovering, channels, unresolved);
  if (issue) throw new NodeValidationError(issue.message, issue.code);
  return { nodeIds, overrides, snapshot, upscales, referenceReviews };
}
