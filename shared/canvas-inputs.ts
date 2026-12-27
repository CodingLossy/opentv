import { lockedReferenceAncestors, lockedReferenceSourceIds } from './consistency-lock.ts';
import { ignoresLockedImages } from './consistency-images.ts';
import { getOrderedIncomingEntries } from './media-refs.ts';
import { normalizeImageMode, normalizeVideoMode } from './node-modes.ts';
import type { AssetRef, CanvasDocument, CanvasNode, ModelDescriptor, NodeType, ProviderConfig, StoryEntity } from './types.ts';

export function upstreamTextParts(
  entries: readonly { source: CanvasNode }[],
  planned?: ReadonlySet<string>,
): string[] {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const { source } of entries) {
    if (source.type !== 'text' && source.type !== 'script' && source.type !== 'director') continue;
    if (seen.has(source.id)) continue;
    seen.add(source.id);
    const text = source.data.outputText?.trim() || source.data.prompt?.trim();
    if (text) parts.push(text);
    else if (planned?.has(source.id)) parts.push(`__planned_text__:${source.id}`);
  }
  return parts;
}

export function assetEntryKey(ref: AssetRef): string {
  return ref.relativePath?.trim() || '';
}

export function isFramePort(handle?: string | null): boolean {
  return handle === 'first_frame' || handle === 'last_frame';
}

export function connectedImageAssets(source: CanvasNode, targetType: NodeType, handle?: string): AssetRef[] | undefined {
  const { outputAssets, inputAssets, stage3d } = source.data;
  if (source.type === 'image') {
    if (outputAssets?.length) return outputAssets;
    const inputs = inputAssets ?? [];
    return targetType === 'video' && isFramePort(handle) ? inputs.filter(ref => ref.role !== 'reference') : inputs;
  }
  if (source.type !== 'stage3d' || (targetType !== 'video' && targetType !== 'image' && targetType !== 'editor')) return;
  if (outputAssets?.length) return outputAssets;
  if (targetType !== 'video') return;
  const cameras = stage3d?.cameras ?? [];
  const camera = cameras.find(pin => pin.id === stage3d?.activeCameraId) ?? cameras[0];
  if (camera?.lastCapturePath) {
    return [{ id: camera.id, kind: 'image', name: camera.label, relativePath: camera.lastCapturePath, createdAt: '' }];
  }
}

export function referenceRoleConflict(canvas: CanvasDocument | undefined, node: CanvasNode, mode: string, planned?: ReadonlySet<string>) {
  const reference = mode === 'reference-to-video';
  if (!reference && node.data.referenceLinks?.length) return true;
  if (node.data.inputAssets?.some(a => {
    if (a.role === 'ref_video' || a.role === 'ref_audio') return !reference || a.role !== 'ref_' + a.kind;
    return reference && (a.kind === 'video' || a.kind === 'audio') && a.role && a.role !== 'reference';
  })) return true;
  return getOrderedIncomingEntries(canvas, node.id).some(({ edge, source }) => {
    const handle = edge.targetHandle;
    if (!reference) return handle === 'ref_video' || handle === 'ref_audio';
    const kind = source.type === 'editor' ? 'video' : source.type;
    if (kind !== 'audio' && kind !== 'video') return isFramePort(handle);
    if (handle && handle !== 'in' && handle !== 'ref_' + kind) return true;
    if (planned?.has(source.id)) return false;
    const refs = source.data.outputAssets?.length ? source.data.outputAssets : source.data.inputAssets;
    return !refs?.some(ref => ref.kind === kind && assetEntryKey(ref));
  });
}

export function lockedReferenceImages(canvas: CanvasDocument, entities?: readonly StoryEntity[]) {
  const sourceIds = lockedReferenceSourceIds(canvas, entities);
  if (!sourceIds.size) return [];
  return canvas.nodes.filter(n => sourceIds.has(n.id));
}

export function incomingEdges(edges: CanvasDocument['edges']) {
  const incoming = new Map<string, CanvasDocument['edges']>();
  for (const edge of edges) {
    const list = incoming.get(edge.target);
    if (list) list.push(edge);
    else incoming.set(edge.target, [edge]);
  }
  return incoming;
}

function consumesLockedReferenceImages(
  node: CanvasNode,
  inputs: readonly CanvasDocument['edges'][number][],
  types: ReadonlyMap<string, NodeType>,
): boolean {
  if (node.type === 'image') {
    return normalizeImageMode(node.data?.mode, node.data?.model) !== 'upscale';
  }
  if (node.type !== 'video') return false;
  const hasImage = node.data?.inputAssets?.some(a => a.kind === 'image') || inputs.some(edge =>
    types.get(edge.source) === 'image' || types.get(edge.source) === 'stage3d' || isFramePort(edge.targetHandle));
  const mode = normalizeVideoMode(node.data?.mode, node.data?.model, hasImage);
  return mode === 'image-to-video' || mode === 'reference-to-video' || mode === 'video-to-video';
}

// Locked character nodes supply images even without a visible wire. Use these
// dependencies for scheduling only, never as additional persisted canvas inputs.
export function withReferenceDependencies(
  canvas: CanvasDocument,
  entities?: readonly StoryEntity[],
  models?: readonly ModelDescriptor[],
  providers?: readonly ProviderConfig[],
  unresolved?: ReadonlySet<string>,
) {
  const images = lockedReferenceImages(canvas, entities);
  if (!images.length) return canvas;
  const sourceIds = new Set(images.map(n => n.id));
  const excludedTargets = lockedReferenceAncestors(canvas, sourceIds);
  const edges = [...canvas.edges];
  const types = new Map(canvas.nodes.map(n => [n.id, n.type]));
  const incoming = incomingEdges(canvas.edges);
  for (const node of canvas.nodes) {
    const inputs = incoming.get(node.id) ?? [];
    if (excludedTargets.has(node.id) || !consumesLockedReferenceImages(node, inputs, types)) continue;
    const hasVideo = inputs.some(edge => types.get(edge.source) === 'video' || types.get(edge.source) === 'editor');
    if (!unresolved?.has(node.id) && ignoresLockedImages(node, models, providers, hasVideo)) continue;
    const wired = new Set(inputs.map(e => e.source));
    for (const { id } of images) {
      if (!wired.has(id)) edges.push({ id: 'lock:' + id + ':' + node.id, source: id, target: node.id });
    }
  }
  return { ...canvas, edges };
}

function plannedImageCount(source: CanvasNode) {
  return source.type === 'image' ? Math.max(1, Math.min(4, Math.round(source.data.batchCount ?? 1))) : 1;
}

// Use the same placeholder for each output whether it arrives by wire or character lock.
export function plannedImagePaths(source: CanvasNode) {
  return Array.from({ length: plannedImageCount(source) }, (_, index) => `__planned_image__:${index}:${source.id}`);
}

export function referencePlan(canvas: CanvasDocument | undefined, node: CanvasNode, planned?: ReadonlySet<string>,
  entities?: readonly StoryEntity[], consumed: readonly { kind: string }[] = []) {
  const kinds = consumed.map(ref => ref.kind);
  let images = kinds.filter(kind => kind === 'image').length;
  let batched = (node.data.batchCount ?? 1) !== 1;
  if (canvas && planned?.size) {
    const ids = new Set(canvas.edges.filter(edge => edge.target === node.id).map(edge => edge.source));
    const sheets = lockedReferenceImages(canvas, entities);
    const excludedTargets = lockedReferenceAncestors(canvas, new Set(sheets.map(n => n.id)));
    if (!excludedTargets.has(node.id)) {
      for (const sheet of sheets) ids.add(sheet.id);
    }
    for (const source of canvas.nodes) {
      if (!planned.has(source.id) || !ids.has(source.id)) continue;
      if (source.type === 'stage3d' && !connectedImageAssets(source, node.type)?.length) continue;
      const kind = source.type === 'editor' ? 'video' : source.type === 'stage3d' ? 'image' : source.type;
      if (kind !== 'image' && kind !== 'video' && kind !== 'audio') continue;
      if (kind === 'image') images += plannedImageCount(source);
      else kinds.push(kind);
      if ((source.data.batchCount ?? 1) !== 1) batched = true;
    }
  }
  return { batched, images,
    videos: kinds.filter(k => k === 'video'), audio: kinds.filter(k => k === 'audio') };
}

export function workflowLevels(canvas: CanvasDocument, nodes: CanvasNode[]) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
  }
  for (const edge of canvas.edges) {
    if (!nodeMap.has(edge.source) || !nodeMap.has(edge.target)) continue;
    outgoing.get(edge.source)!.push(edge.target);
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
  }

  const levels: CanvasNode[][] = [];
  let queue = nodes.filter((n) => (inDegree.get(n.id) ?? 0) === 0);
  let visited = 0;
  while (queue.length > 0) {
    levels.push(queue);
    visited += queue.length;
    const nextQueue: CanvasNode[] = [];
    for (const n of queue) {
      for (const targetId of outgoing.get(n.id) ?? []) {
        const deg = (inDegree.get(targetId) ?? 1) - 1;
        inDegree.set(targetId, deg);
        if (deg === 0) {
          const target = nodeMap.get(targetId);
          if (target) nextQueue.push(target);
        }
      }
    }
    queue = nextQueue;
  }

  return visited < nodes.length ? undefined : levels;
}
