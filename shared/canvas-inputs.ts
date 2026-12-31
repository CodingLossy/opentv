import { entitiesForId } from './entity-references.ts';
import { canonicalizeVideoMode } from './model-capabilities.ts';
import { isManualStoryboard } from './canvas-ports.ts';
import { getOrderedIncomingEntries } from './media-refs.ts';
import { storyboardText } from './scene-dialogue.ts';
import type { AssetRef, AssetRole, CanvasDocument, CanvasNode, NodeType, StoryEntity } from './types.ts';

function connectedText(source: CanvasNode, target?: NodeType, canvas?: CanvasDocument, planned?: ReadonlySet<string>) {
  const { data } = source;
  const prompt = data.prompt?.trim();
  // The output can hold captions or an earlier brief. An image reads the current brief, or the shots without one.
  if (target === 'image' && source.type === 'script' && isManualStoryboard(data) &&
      data.storyIdea !== undefined && (!prompt || prompt !== data.storyIdea.trim())) {
    return [prompt || storyboardText(data.scriptShots!),
      ...upstreamTextParts(getOrderedIncomingEntries(canvas, source.id), planned)].join('\n\n');
  }
  return data.outputText?.trim() || prompt;
}

export function upstreamTextParts(
  entries: readonly { source: CanvasNode }[],
  planned?: ReadonlySet<string>,
  target?: NodeType,
  canvas?: CanvasDocument,
): string[] {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const { source } of entries) {
    if (source.type !== 'text' && source.type !== 'script' && source.type !== 'director') continue;
    if (seen.has(source.id)) continue;
    seen.add(source.id);
    const text = connectedText(source, target, canvas, planned);
    if (text) parts.push(text);
    else if (planned?.has(source.id)) parts.push(`__planned_text__:${source.id}`);
  }
  return parts;
}

export function splitImageReferences(directPaths: string[], uniqueReferences: string[]) {
  const direct = new Set(directPaths);
  return { imagePaths: [...direct], consistencyImagePaths: uniqueReferences.filter(path => !direct.has(path)) };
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

export function lockedReferenceImages(canvas: CanvasDocument, entities?: readonly StoryEntity[], nodeId?: string) {
  const lock = canvas.consistencyLock;
  if (!lock?.locked || !entities?.length) return [];
  const sources = new Set((lock.characterIds ?? []).flatMap(id =>
    entitiesForId(entities, id, canvas.id, nodeId).map(({ entity }) => entity.refNodeId)));
  return canvas.nodes.filter(n => n.type === 'image' && sources.has(n.id));
}

// Locked character nodes supply images even without a visible wire. Use these
// dependencies for scheduling only, never as additional persisted canvas inputs.
export function withReferenceDependencies(canvas: CanvasDocument, entities?: readonly StoryEntity[]) {
  if (!canvas.consistencyLock?.locked || !entities?.length) return canvas;
  const edges = [...canvas.edges];
  for (const node of canvas.nodes) {
    if (node.type !== 'video' || canonicalizeVideoMode(node.data.mode) !== 'reference-to-video') continue;
    const wired = new Set(canvas.edges.filter(e => e.target === node.id).map(e => e.source));
    for (const { id } of lockedReferenceImages(canvas, entities, node.id)) {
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
    for (const image of lockedReferenceImages(canvas, entities, node.id)) ids.add(image.id);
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

// A video receives every output of a connected image batch.
export function plannedInputPaths(node: CanvasNode, source: CanvasNode) {
  return node.type === 'video' ? plannedImagePaths(source) : [`__planned_image__:${source.id}`];
}

export function canvasMediaInputs(
  effectiveNode: CanvasNode,
  incomingEntries: ReturnType<typeof getOrderedIncomingEntries>,
  planned?: ReadonlySet<string>,
) {
  const imageEntries: Array<{ key: string; role?: AssetRole; targetHandle?: string }> = [];
  const connected = { video: new Set<string>(), audio: new Set<string>() };

  for (const { edge, source: up } of incomingEntries) {
    if (!up?.data) continue;
    const targetHandle = edge.targetHandle?.trim() || undefined;
    const willRunUpstream = Boolean(planned?.has(up.id));
    const imageAssets = connectedImageAssets(up, effectiveNode.type, targetHandle);
    if (imageAssets) {
      if (willRunUpstream) {
        for (const key of plannedInputPaths(effectiveNode, up)) imageEntries.push({ key, targetHandle });
      } else {
        for (const ref of imageAssets) {
          if (ref.kind !== 'image' || !assetEntryKey(ref)) continue;
          imageEntries.push({ key: assetEntryKey(ref), role: ref.role, targetHandle });
        }
      }
    }
    const kind = up.type === 'editor' ? 'video' : up.type;
    if (kind !== 'video' && kind !== 'audio') continue;
    const keys = connected[kind];
    if (willRunUpstream) {
      keys.add(`__planned_${kind}__:${up.id}`);
    } else {
      const refs = up.data.outputAssets?.length ? up.data.outputAssets : up.data.inputAssets ?? [];
      for (const ref of refs) {
        if (ref.kind === kind && assetEntryKey(ref)) keys.add(`${up.id}:${ref.id}:${ref.relativePath}`);
      }
    }
  }

  let directVideoCount = connected.video.size;
  let directAudioCount = connected.audio.size;
  for (const ownRef of effectiveNode.data.inputAssets ?? []) {
    const key = assetEntryKey(ownRef);
    if (!key) continue;
    if (ownRef.kind === 'image') {
      imageEntries.push({ key, role: ownRef.role });
    } else if (ownRef.kind === 'video') {
      directVideoCount += 1;
    } else if (ownRef.kind === 'audio') {
      directAudioCount += 1;
    }
  }

  return { imageEntries, directVideoCount, directAudioCount };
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
