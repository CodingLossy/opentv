import { isFramePort, splitImageReferences } from '../../../../shared/canvas-inputs.ts';
import { acceptsConsistencyImages, firstFalImage, withConsistencyImages } from '../../../../shared/consistency-images.ts';
import { entitiesForId } from '../../../../shared/entity-references.ts';
import { uncheckedMediaHealth } from '../../../../shared/media-health.ts';
import { mediaHealthKey, type MediaHealthMap } from '../../../../shared/media-refs.ts';
import { modelMatchesMediaMode } from '../../../../shared/model-capabilities.ts';
import { collectConsumedNodeMediaRefs, normalizeImageMode } from '../../../../shared/node-validation.ts';
import type { AssetItem, AssetRef, CanvasDocument, CanvasNode, ModelDescriptor, ProviderConfig, StoryEntity } from '../../../../shared/types.ts';

function localPath(path: string) {
  return typeof path === 'string' && path.startsWith('assets/') && path.trim() === path && !/\\|\/\.{0,2}\//.test(path);
}

function localImage(ref: AssetRef) {
  return !ref.sourceProjectId && ref.role !== 'first_frame' && ref.role !== 'end_frame' && localPath(ref.relativePath);
}

export function falReferencePlan(
  canvas: CanvasDocument, node: CanvasNode, model: ModelDescriptor, provider: ProviderConfig,
  entities: readonly StoryEntity[], assets: readonly AssetItem[], health: MediaHealthMap | undefined,
) {
  const { data } = node;
  if (!health || health === uncheckedMediaHealth || data.uploadState || !['idle', 'completed'].includes(data.status)) return;
  if (node.type !== 'image' || data.imageMask || data.imageExpand || data.providerId !== provider.id ||
      provider.kind !== 'fal' || !provider.enabled || !provider.hasApiKey || model.providerKind !== 'fal' || model.providerId !== provider.id ||
      model.modality !== 'image' || model.id !== data.model || !model.id.startsWith('fal:') ||
      model.available === false || !entities.length) return;
  const mode = normalizeImageMode(data.mode, data.model);
  if (mode === 'upscale') return;

  const sources = new Map(canvas.nodes.map(source => [source.id, source]));
  const stable = (source: CanvasNode) => source.data.status === 'completed' && !source.data.uploadState &&
    source.data.outputAssets?.some(ref => ref.kind === 'image') &&
    source.data.outputAssets.every(ref => ref.kind !== 'image' || localImage(ref));
  for (const edge of canvas.edges) {
    if (edge.target !== node.id) continue;
    const source = sources.get(edge.source);
    if (!source || isFramePort(edge.targetHandle) ||
        ((source.type === 'image' || source.type === 'stage3d') && !stable(source))) return;
  }
  if (data.inputAssets?.some(ref => ref.kind === 'image' && !localImage(ref))) return;
  const lock = canvas.consistencyLock;
  for (const id of lock?.locked ? lock.characterIds ?? [] : []) {
    const matches = entitiesForId(entities, id, canvas.id, node.id);
    if (matches.length !== 1) return;
    const { refNodeId, refAssetPath } = matches[0].entity;
    const source = refNodeId && sources.get(refNodeId);
    if (refNodeId && (!source || !stable(source))) return;
    if (refAssetPath != null && !localPath(refAssetPath)) return;
  }

  // Edit validation orders direct inputs like dispatch but omits locks when there is no direct input.
  const direct = collectConsumedNodeMediaRefs(canvas, node, { editImagesOnly: true });
  const all = collectConsumedNodeMediaRefs(canvas, node, { entities });
  if (!all.length || (mode === 'image-to-image' && !direct.length)) return;
  const paths = all.map(ref => ref.relativePath);
  const local = new Set(assets.filter(ref => ref.projectId === canvas.projectId && ref.kind === 'image' && localImage(ref))
    .map(ref => ref.relativePath));
  if (paths.some(path => !local.has(path) || health[mediaHealthKey('image', path)])) return;
  const { imagePaths, consistencyImagePaths } = splitImageReferences(direct.map(ref => ref.relativePath), paths);
  const references = withConsistencyImages(model, provider, imagePaths, consistencyImagePaths) ?? [];
  const first = firstFalImage(references);
  if (first ? !acceptsConsistencyImages(model, provider) : !modelMatchesMediaMode(model, 'image', 'text-to-image')) return;

  const names = new Map<string, string>();
  const label = (entity: StoryEntity) => typeof entity.name === 'string' ? entity.name.trim() : '';
  for (const entity of entities) {
    const source = entity.refNodeId && sources.get(entity.refNodeId);
    const outputs = source ? source.data.outputAssets?.filter(ref => ref.kind === 'image') ?? [] : [];
    const keys = new Set(outputs.map(ref => ref.relativePath));
    if (entity.refAssetPath) keys.add(entity.refAssetPath);
    const path = paths.find(key => keys.has(key));
    if (!path) continue;
    const name = label(entity);
    if (keys.size !== 1 || names.has(path) || !name || entity.kind !== 'character' ||
        (entity.refNodeId && (!source || !stable(source))) ||
        entities.some(other => other !== entity && (other.id === entity.id || label(other) === name))) return;
    names.set(path, name);
  }
  const omitted = (first ? references : paths)
    .filter(path => path !== first)
    .map(path => names.get(path))
    .filter((name): name is string => !!name);
  if (!omitted.length) return;
  const selected = first && (names.get(first) ?? direct.find(ref => ref.relativePath === first)?.label);
  if (first && (!selected || omitted.includes(selected))) return;
  return { selected, omitted };
}
