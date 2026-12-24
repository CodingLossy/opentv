import path from 'node:path';
import { existsSync } from 'node:fs';
import { isConsistencyLockExcludedTarget, lockedReferenceExcludedTargets } from '../../shared/consistency-lock.ts';
import { ignoresLockedImages } from '../../shared/consistency-images.ts';
import { withReferenceDependencies } from '../../shared/canvas-inputs.ts';
import { imageModelMatches } from '../../shared/media-model.ts';
import { findCuratedModel } from '../../shared/model-presets.ts';
import { applyNodeOverrides, isWorkflowSource, resolveCanvasVideoMode } from '../../shared/node-validation.ts';
import type { CanvasDocument, CanvasNode, MaterialPreset, ProjectMetadata } from '../../shared/types.ts';
import { resolveInputAsset, unresolvedInputReason, type ProjectAccess } from '../projects/source-access.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { MediaInputCheckItem } from '../media/validate-media.ts';
import { bindExecutionProvider } from './execution-provider.ts';
import type { ProviderGatewayLike, RunNodeOptions, RunWorkflowOptions } from './executor.ts';

export async function planConsistency(canvas: CanvasDocument, project: ProjectMetadata, targets: ReadonlySet<string>,
  gateway: ProviderGatewayLike, options: RunWorkflowOptions & Pick<RunNodeOptions, 'overrides'>, single = false) {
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
  let models = gateway.consistencyModels?.() ?? [];
  const account = 'opendesign-account';
  // The alternatives snapshot excludes account rows inside a workflow and may be cold for pinned providers.
  // Query only the needed image provider catalogs, once per provider per plan.
  if (gateway.listModels) {
    const providerIdsToFetch = new Set<string>();
    for (const { type, data } of consumers) {
      if (type !== 'image') continue;
      const modelId = data.model?.trim();
      if (!modelId) continue;
      if (data.providerId === account || (!data.providerId && modelId.startsWith('opendesign:'))) {
        providerIdsToFetch.add(account);
      } else if (data.providerId) {
        if (data.providerId === 'atlascloud' && findCuratedModel(modelId)?.modality === 'image') continue;
        if (!imageModelMatches(models, modelId, data.providerId).length) {
          providerIdsToFetch.add(data.providerId);
        }
      }
    }
    if (providerIdsToFetch.size > 0) {
      const { signal } = options;
      signal?.throwIfAborted();
      for (const providerId of providerIdsToFetch) {
        if (providerId === account) models = models.filter(m => m.providerKind !== account);
        try {
          const scoped = await gateway.listModels({ providerId, modality: 'image', signal });
          const fresh = scoped.filter(m => m.providerId === providerId && m.modality === 'image');
          const ids = new Set(fresh.map(m => m.id));
          models = [...models.filter(m => m.providerId !== providerId || m.modality !== 'image' || !ids.has(m.id)), ...fresh];
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof Error && error.name === 'AbortError') throw error;
          // An unavailable catalog keeps dependencies. Binding validation reports the error.
        }
      }
    }
  }
  const providers = consumers.some(n => n.type === 'video' ? !!n.data.providerId :
    imageModelMatches(models, n.data.model ?? '', n.data.providerId).some(m => m.providerKind === 'openai-compatible'))
    ? await gateway.consistencyProviders?.() : undefined;
  for (const node of consumers) {
    if (node.type === 'image' && ignoresLockedImages(node, models, providers)) ignored.add(node.id);
  }
  const dependencies = withReferenceDependencies({ ...canvas, nodes }, project.entities, models, providers);
  return { dependencies, ignored };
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
          refImagePaths.push(`__planned_image__:${refNode.id}`);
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
