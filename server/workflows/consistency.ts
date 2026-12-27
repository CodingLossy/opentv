import path from 'node:path';
import { existsSync } from 'node:fs';
import { isConsistencyLockExcludedTarget, lockedReferenceExcludedTargets } from '../../shared/consistency-lock.ts';
import { ignoresLockedImages, withDefaultImageModel } from '../../shared/consistency-images.ts';
import { withReferenceDependencies } from '../../shared/canvas-inputs.ts';
import { compatibleVideoModel, imageModelMatches, isNativeVideoBinding } from '../../shared/media-model.ts';
import { findCuratedModel } from '../../shared/model-presets.ts';
import { applyNodeOverrides, isWorkflowSource, resolveCanvasVideoMode } from '../../shared/node-validation.ts';
import type { CanvasDocument, CanvasNode, MaterialPreset, ProjectMetadata, ModelDescriptor, ProviderConfig } from '../../shared/types.ts';
import { resolveInputAsset, unresolvedInputReason, type ProjectAccess } from '../projects/source-access.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { MediaInputCheckItem } from '../media/validate-media.ts';
import { plannedInputPaths } from './image-inputs.ts';
import { bindExecutionProvider } from './execution-provider.ts';
import type { ProviderGatewayLike, RunNodeOptions, RunWorkflowOptions } from './executor.ts';

export interface LockPolicy {
  models?: readonly ModelDescriptor[];
  providers?: readonly ProviderConfig[];
  ignored: ReadonlySet<string>;
  failedSheets?: ReadonlySet<string>;
  unresolved?: ReadonlySet<string>;
}

// Only hide earlier outputs for this run. A failed refresh must not erase a saved take.
export function currentSheetInputs(canvas: CanvasDocument, failed?: ReadonlySet<string>): CanvasDocument {
  if (!failed?.size) return canvas;
  return { ...canvas, nodes: canvas.nodes.map(n => failed.has(n.id)
    ? { ...n, data: { ...n.data, outputAssets: [] } } : n) };
}

export function workflowDependencies(scheduled: CanvasDocument, dependencies: CanvasDocument) {
  const required = new Set(scheduled.edges);
  const incoming = new Map<string, CanvasDocument['edges']>();
  const sheets = new Set<string>();
  const failedSheets = new Set<string>();
  for (const edge of dependencies.edges) {
    if (!required.has(edge)) sheets.add(edge.source);
    const edges = incoming.get(edge.target) ?? [];
    edges.push(edge);
    incoming.set(edge.target, edges);
  }
  return {
    failedSheets,
    failed(id: string) { if (sheets.has(id)) failedSheets.add(id); },
    blocked(node: CanvasNode, unavailable: ReadonlySet<string>) {
      const edges = incoming.get(node.id) ?? [];
      if (edges.some(e => unavailable.has(e.source) && (required.has(e) || !failedSheets.has(e.source)))) return true;
      // Preserve a prior result when all its optional sheets failed to refresh.
      const optional = edges.filter(e => !required.has(e));
      return Boolean(node.data.outputAssets?.length && optional.length && optional.every(e => failedSheets.has(e.source)));
    },
  };
}

export async function planConsistency(canvas: CanvasDocument, project: ProjectMetadata, targets: ReadonlySet<string>,
  gateway: ProviderGatewayLike, options: RunWorkflowOptions & Pick<RunNodeOptions, 'overrides'>, single = false): Promise<LockPolicy & { dependencies: CanvasDocument }> {
  const ignored = new Set<string>();
  const lock = canvas.consistencyLock;
  if (!lock?.locked || !project.entities?.some(e => lock.characterIds?.includes(e.id) && (e.refNodeId || e.refAssetPath))) {
    return { dependencies: canvas, ignored };
  }
  const excluded = lockedReferenceExcludedTargets(canvas, project.entities);
  const consumers: CanvasNode[] = [];
  const nodes = canvas.nodes.map(node => {
    if (!targets.has(node.id) || excluded.has(node.id) || (node.type !== 'image' && node.type !== 'video') ||
        (!single && isWorkflowSource(canvas, node))) return node;
    const overrides = single ? options.overrides : options.reviewedOverrides?.get(node.id);
    const effective = bindExecutionProvider(applyNodeOverrides(node, { ...overrides }), options).node;
    consumers.push(effective);
    return effective;
  });
  if (!consumers.length) return { dependencies: canvas, ignored };
  const policy = await resolveLockPolicy(consumers, gateway, options.signal);
  const dependencies = withReferenceDependencies({ ...canvas, nodes }, project.entities, policy.models, policy.providers, policy.unresolved);
  return { dependencies, ...policy };
}

export async function retryLockPolicy(canvas: CanvasDocument, project: ProjectMetadata, node: CanvasNode, gateway: ProviderGatewayLike) {
  const lock = canvas.consistencyLock;
  if (!lock?.locked || !project.entities?.some(e => lock.characterIds?.includes(e.id) && (e.refNodeId || e.refAssetPath)) ||
      isConsistencyLockExcludedTarget(canvas, node.id, project.entities)) return;
  return resolveLockPolicy([node], gateway);
}

async function resolveLockPolicy(consumers: CanvasNode[], gateway: ProviderGatewayLike, signal?: AbortSignal): Promise<LockPolicy> {
  const ignored = new Set<string>();
  let models = gateway.consistencyModels?.() ?? [];
  const account = 'opendesign-account';
  const providers = await gateway.consistencyProviders?.();
  const enabled = providers?.filter(p => p.enabled);
  const soleProvider = enabled?.length === 1 ? enabled[0].id : undefined;
  const atlasReady = providers?.some(p => p.id === 'atlascloud' && p.enabled && p.hasApiKey);
  const queries = new Map<string, { modality: 'image' | 'video'; providerId?: string }>();
  for (const consumer of consumers) {
    const { type, data } = withDefaultImageModel(consumer, providers);
    const id = data.model?.trim();
    if (!id && !(type === 'video' && data.providerId && !data.mode?.trim())) continue;
    let providerId = data.providerId;
    if (type === 'video') {
      const video = compatibleVideoModel(models, id, providerId);
      if (isNativeVideoBinding(data) || (providerId && data.mode?.trim()) ||
          (video && (providerId || video.id === id || video.providerId === soleProvider))) continue;
    } else if (type === 'image' && id) {
      const preset = findCuratedModel(id);
      if (providerId === 'atlascloud' && preset?.providerId === 'atlascloud' && preset.modality === 'image') {
        if (atlasReady) continue;
        providerId = account;
      } else if (!providerId && id.startsWith('opendesign:')) providerId = account;
      // An unpinned alias in a partial cache can mask another channel's exact ID.
      if (providerId !== account && imageModelMatches(models, id, providerId).some(m => providerId || m.id === id)) continue;
    } else continue;
    queries.set(`${type}:${providerId ?? ''}`, { modality: type, providerId });
  }
  const unresolved = new Set<string>();
  // Resolve broad queries first so provider-scoped results always take precedence.
  for (const query of [...queries.values()].sort((a, b) => Number(!!a.providerId) - Number(!!b.providerId))) {
    if (!gateway.listModels) break;
    signal?.throwIfAborted();
    const { modality, providerId } = query;
    // A workflow account may differ from the account that populated the cache.
    const inScope = (m: ModelDescriptor) => m.modality === modality && (!providerId || m.providerId === providerId);
    if (providerId === account) models = models.filter(m => !inScope(m));
    if (!providerId) {
      for (const node of consumers) {
        if (node.type === modality && !node.data.providerId) unresolved.add(node.id);
      }
    }
    try {
      const scoped = !providerId && gateway.consistencyCatalog
        ? await gateway.consistencyCatalog({ modality, signal }) : await gateway.listModels({ ...query, signal });
      signal?.throwIfAborted();
      // Partial catalogs can resolve pinned jobs only. Never infer an unbound route from those rows.
      if (!providerId && !scoped.some(inScope)) continue;
      if (!providerId) {
        for (const node of consumers) if (node.type === modality) unresolved.delete(node.id);
      }
      models = [...models.filter(m => !inScope(m)), ...scoped.filter(inScope)];
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
      // Unknown routes retain their references until binding validation.
    }
  }
  for (const node of consumers) {
    if (!unresolved.has(node.id) && node.type === 'image' && ignoresLockedImages(node, models, providers)) ignored.add(node.id);
  }
  return { ignored, models, providers, unresolved };
}

export async function resolveConsistencyContext(
  store: ProjectStore, ignoreImages: boolean,
  project: ProjectMetadata,
  canvas: CanvasDocument,
  node: CanvasNode,
  plannedUpstreamNodeIds?: ReadonlySet<string>,
  canAccessProject?: ProjectAccess,
): Promise<{
  promptSnippets: string[];
  refImagePaths: string[];
  pathMeta: Map<string, { label: string; relativePath: string }>;
  missingRef?: boolean;
  missingMediaItems: MediaInputCheckItem[];
}> {
  const lock = canvas.consistencyLock;
  const pathMeta = new Map<string, { label: string; relativePath: string }>();
  if (!lock?.locked || (node.type !== 'image' && node.type !== 'video')) {
    return { promptSnippets: [], refImagePaths: [], pathMeta, missingMediaItems: [] };
  }

  const promptSnippets: string[] = [];
  const refImagePaths: string[] = [];
  const missingMediaItems: MediaInputCheckItem[] = [];
  let missingRef = false;
  const seenPaths = new Set<string>();

  const pushAssetPath = async (relativePath?: string, label?: string, owner = project.id) => {
    if (!relativePath) return;
    const displayLabel = label?.trim() || path.basename(relativePath);
    try {
      const abs = await resolveInputAsset(store, owner, relativePath, canAccessProject);
      if (!existsSync(abs)) {
        missingRef = true;
        missingMediaItems.push({
          absPath: abs,
          kind: 'image',
          label: displayLabel,
          relativePath,
          forcedReason: 'missing',
        });
      }
      if (!seenPaths.has(abs)) {
        seenPaths.add(abs);
        refImagePaths.push(abs);
        pathMeta.set(abs, { label: displayLabel, relativePath });
      }
    } catch (error) {
      missingRef = true;
      missingMediaItems.push({
        absPath: relativePath,
        kind: 'image',
        label: displayLabel,
        relativePath,
        forcedReason: unresolvedInputReason(error),
      });
    }
  };

  const materials = await store.listMaterials();
  const materialById = new Map<string, MaterialPreset>(
    materials.map((m) => [m.id, m]),
  );

  if (lock.stylePrompt?.trim()) promptSnippets.push(lock.stylePrompt.trim());
  if (lock.styleId && materialById.get(lock.styleId)?.promptSnippet) promptSnippets.push(materialById.get(lock.styleId)!.promptSnippet);
  if (lock.paletteId && materialById.get(lock.paletteId)?.promptSnippet) promptSnippets.push(materialById.get(lock.paletteId)!.promptSnippet);
  if (isConsistencyLockExcludedTarget(canvas, node.id, project.entities)) return { promptSnippets, refImagePaths, pathMeta, missingRef, missingMediaItems };
  const entitiesById = new Map((project.entities ?? []).map((e) => [e.id, e]));
  const canvasNodesById = new Map(canvas.nodes.map((n) => [n.id, n]));

  const framesOnly = node.type === 'video' && resolveCanvasVideoMode(canvas, node, true) === 'first-last-frame';
  for (const charId of lock.characterIds ?? []) {
    const entity = entitiesById.get(charId);
    if (entity) {
      if (entity.visualPrompt?.trim()) {
        promptSnippets.push(`${entity.name}: ${entity.visualPrompt.trim()}`);
      }
      if (framesOnly || ignoreImages) continue;
      await pushAssetPath(entity.refAssetPath?.trim(), entity.name);
      if (entity.refNodeId) {
        const refNode = canvasNodesById.get(entity.refNodeId);
        if (refNode?.type === 'image' && plannedUpstreamNodeIds?.has(refNode.id)) {
          refImagePaths.push(...plannedInputPaths(node, refNode));
          continue;
        }
        for (const out of refNode?.data.outputAssets ?? []) {
          if (out.kind === 'image') {
            await pushAssetPath(out.relativePath, out.name, out.sourceProjectId);
          }
        }
      }
      continue;
    }

    const mat = materialById.get(charId);
    if (mat?.promptSnippet) {
      promptSnippets.push(mat.promptSnippet);
    }
  }

  return { promptSnippets, refImagePaths, pathMeta, missingRef, missingMediaItems };
}
