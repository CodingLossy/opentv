import { lockedReferenceExcludedTargets } from './consistency-lock.ts';
import { incomingEdges, plannedImagePaths } from './canvas-inputs.ts';
import { canonicalizeVideoMode } from './model-capabilities.ts';
import { connectedImageAssets, normalizeImageMode, normalizeVideoMode } from './node-validation.ts';
import type { AssetRef, CanvasDocument, CanvasNode, StoryEntity } from './types.ts';

// With no graph, an empty node may still have upstream inputs. In a new
// graph, infer planned outputs from connected, unrendered images.
export function compatibleImageCount(
  node: Pick<CanvasNode, 'id' | 'type' | 'data'>, canvas?: Pick<CanvasDocument, 'nodes' | 'edges' | 'consistencyLock'>,
  planned?: ReadonlySet<string>, entities?: readonly StoryEntity[],
) {
  if (node.type !== 'image' && !(node.type === 'video' && canonicalizeVideoMode(node.data.mode) === 'reference-to-video')) return;
  if (!canvas) return directImages(node.data.inputAssets).size || undefined;
  return imageReferenceCounter(canvas, planned, entities)(node).totalUniqueImages;
}

function directImages(assets?: AssetRef[]) {
  const sources = new Set<string>();
  function add(ref: AssetRef) {
    if (ref.kind !== 'image') return;
    const key = ref.relativePath?.trim() || ref.id;
    if (key) sources.add(JSON.stringify([ref.sourceProjectId, key]));
  }
  assets?.forEach(add);
  return sources;
}

export function imageReferenceCounter(
  canvas: Pick<CanvasDocument, 'nodes' | 'edges' | 'consistencyLock'>,
  planned?: ReadonlySet<string> | ((sourceId: string, targetId: string) => boolean),
  entities?: readonly StoryEntity[],
) {
  const isPlanned = typeof planned === 'function' ? planned : (id: string) => planned?.has(id);
  const nodes = new Map(canvas.nodes.map(n => [n.id, n]));
  const incoming = incomingEdges(canvas.edges);
  const excludedTargets = lockedReferenceExcludedTargets(canvas, entities);
  const locked = new Set<string>();
  const lockedNodes = new Map<string, Set<string>>();
  const lock = canvas.consistencyLock;
  if (lock?.locked && entities) {
    const ids = new Set(lock.characterIds);
    for (const entity of entities) {
      if (!ids.has(entity.id)) continue;
      const assetPath = entity.refAssetPath?.trim();
      if (assetPath) locked.add(JSON.stringify([undefined, assetPath]));
      const ref = entity.refNodeId && nodes.get(entity.refNodeId);
      if (!ref) continue;
      const keys = directImages(ref.data.outputAssets);
      if (ref.type === 'image') lockedNodes.set(ref.id, keys);
      else for (const key of keys) locked.add(key);
    }
  }
  return (node: Pick<CanvasNode, 'id' | 'type' | 'data'>) => {
    const sources = directImages(node.data.inputAssets);
    for (const edge of incoming.get(node.id) ?? []) {
      const source = nodes.get(edge.source);
      if (!source) continue;
      const assets = connectedImageAssets(source, node.type, edge.targetHandle?.trim());
      if (!assets) continue;
      if (isPlanned(source.id, node.id) ?? (source.type === 'image' && !source.data.outputAssets?.length)) {
        for (const path of plannedImagePaths(source)) sources.add(path);
      } else for (const key of directImages(assets)) sources.add(key);
    }
    const direct = sources.size;
    const mode = normalizeImageMode(node.data.mode, node.data.model);
    const appliesToVideo = node.type === 'video' &&
      normalizeVideoMode(node.data.mode, node.data.model, direct > 0) === 'reference-to-video';
    // Optional consistency references never stand in for a missing edit source.
    if (!excludedTargets.has(node.id) && (appliesToVideo || (node.type === 'image' && mode !== 'upscale' && (direct || mode === 'text-to-image')))) {
      for (const key of locked) sources.add(key);
      for (const [id, keys] of lockedNodes) {
        if (isPlanned(id, node.id) ?? !nodes.get(id)?.data.outputAssets?.length) {
          for (const path of plannedImagePaths(nodes.get(id)!)) sources.add(path);
        } else for (const key of keys) sources.add(key);
      }
    }
    return { lockedCount: sources.size - direct, totalUniqueImages: sources.size };
  };
}
