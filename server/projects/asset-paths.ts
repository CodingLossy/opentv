import { createHash } from 'node:crypto';
import { isTemplateMedia, mediaBaseName, mediaHealthKey, type ConsumedMediaRef } from '../../shared/media-refs.ts';
import { isExternalAssetUrl, localAssetLocation } from '../../shared/asset-urls.ts';
import type { AssetItem, AssetRef, CanvasDocument, CanvasNode } from '../../shared/types.ts';

export interface TemplateMediaSource {
  kind: 'video' | 'audio';
  url: string;
  cachePath: string;
}

export function templateMediaSource(ref: AssetRef): TemplateMediaSource | undefined {
  if (!isTemplateMedia(ref) || (ref.kind !== 'video' && ref.kind !== 'audio')) return;
  // Template paths are display identifiers only. Different URLs can reuse the same placeholder.
  const key = createHash('sha256').update(ref.url).digest('hex');
  const ext = ref.kind === 'video' ? 'mp4' : /\.wav$/i.test(ref.relativePath) ? 'wav' : 'mp3';
  return { kind: ref.kind, url: ref.url, cachePath: `assets/.template-media/${key}.${ext}` };
}

// Only local inputs can refer to this canvas's template cache.
export function inputHealthKey(ref: ConsumedMediaRef) {
  const key = mediaHealthKey(ref.kind, ref.relativePath);
  return ref.sourceProjectId ? JSON.stringify([ref.sourceProjectId, key]) : key;
}

export function canvasHealthInputs(canvas: CanvasDocument, refs: readonly ConsumedMediaRef[], includeTemplates: boolean) {
  const pending = new Map<string, ConsumedMediaRef>();
  for (const ref of refs) {
    if (!ref.relativePath?.trim()) continue;
    const key = inputHealthKey(ref);
    if (!pending.has(key)) pending.set(key, ref);
  }
  const templates = new Map<string, Map<string, TemplateMediaSource>>();
  for (const node of canvas.nodes) {
    for (const asset of node.data?.outputAssets ?? []) {
      const source = templateMediaSource(asset);
      if (!source) continue;
      const { kind } = source;
      const { relativePath } = asset;
      const key = mediaHealthKey(kind, relativePath);
      const sources = templates.get(key) ?? new Map<string, TemplateMediaSource>();
      sources.set(source.url, source);
      templates.set(key, sources);
      if (includeTemplates && !pending.has(key)) {
        pending.set(key, { kind, relativePath, label: asset.name?.trim() || mediaBaseName(relativePath) });
      }
    }
  }
  const inputs: { ref: ConsumedMediaRef; key?: string; template?: TemplateMediaSource }[] = [];
  for (const [key, ref] of pending) {
    const sources = templates.get(key);
    if (!sources) inputs.push({ key, ref });
    else for (const template of sources.values()) {
      // Shared placeholders can report cache availability by URL, but not path-level errors.
      if (sources.size === 1) inputs.push({ key, ref, template });
      else if (includeTemplates && template.kind === 'video') inputs.push({ ref, template });
    }
  }
  return inputs;
}

export function storedAsset<T extends AssetRef>(asset: T, projectId?: string): T {
  const { relativePath, sourceProjectId } = localAssetLocation(asset);
  const stored = { ...asset, relativePath };
  if (!isExternalAssetUrl(asset.url)) delete stored.url;
  if (sourceProjectId && sourceProjectId !== projectId) stored.sourceProjectId = sourceProjectId;
  else delete stored.sourceProjectId;
  return stored;
}

export function storedAssetIndex(index: Record<string, AssetItem>): Record<string, AssetItem> {
  // Each index entry describes a file on this project's disk, even if its cached URL is stale.
  return Object.fromEntries(Object.entries(index).map(([key, item]) => {
    const entry = storedAsset({ ...item, relativePath: item.relativePath || key }, item.projectId);
    delete entry.sourceProjectId;
    return [key, entry];
  }));
}

export function storedNodes(nodes: CanvasNode[], projectId?: string): CanvasNode[] {
  const normalize = (ref: AssetRef) => storedAsset(ref, projectId);
  return nodes.map((node) => {
    const data = { ...node.data };
    if (data.inputAssets) data.inputAssets = data.inputAssets.map(normalize);
    if (data.outputAssets) data.outputAssets = data.outputAssets.map(normalize);
    if (data.takeHistory) {
      data.takeHistory = data.takeHistory.map((take) => take.outputAssets
        ? { ...take, outputAssets: take.outputAssets.map(normalize) }
        : take);
    }
    if (data.stage3d?.cameras) {
      const cameras = data.stage3d.cameras.map((pin) => {
        if (!pin.lastCaptureUrl || isExternalAssetUrl(pin.lastCaptureUrl)) return pin;
        const { lastCaptureUrl, ...rest } = pin;
        const { relativePath } = localAssetLocation({ relativePath: pin.lastCapturePath ?? '', url: lastCaptureUrl });
        return { ...rest, lastCapturePath: relativePath };
      });
      data.stage3d = { ...data.stage3d, cameras };
    }
    if (Array.isArray(data.editorTimeline?.clips)) {
      const clips = data.editorTimeline.clips.map((clip) => {
        const hasLocalThumb = Boolean(clip.thumbnailUrl && !isExternalAssetUrl(clip.thumbnailUrl));
        const { relativePath, sourceProjectId } = localAssetLocation({
          relativePath: clip.assetPath ?? '',
          url: hasLocalThumb ? clip.thumbnailUrl : undefined,
          sourceProjectId: clip.sourceProjectId,
        });
        const next = { ...clip };
        if (hasLocalThumb) delete next.thumbnailUrl;
        if (!next.assetPath && relativePath) next.assetPath = relativePath;
        if (sourceProjectId && sourceProjectId !== projectId) next.sourceProjectId = sourceProjectId;
        else delete next.sourceProjectId;
        return next;
      });
      data.editorTimeline = { ...data.editorTimeline, clips };
    }
    return { ...node, data };
  });
}

export function storedCanvas(canvas: CanvasDocument): CanvasDocument {
  return { ...canvas, nodes: storedNodes(canvas.nodes, canvas.projectId) };
}

export function imageProvenance(item?: Pick<AssetRef, 'frameSource' | 'imageOrigin'>) {
  return {
    ...(item?.frameSource && { frameSource: item.frameSource }),
    ...(item?.imageOrigin && { imageOrigin: item.imageOrigin }),
  };
}

export function toAssetRef(item: AssetItem): AssetRef {
  return {
    ...imageProvenance(item),
    id: item.id,
    relativePath: item.relativePath,
    url: item.url,
    kind: item.kind,
    category: item.category,
    role: item.role,
    mimeType: item.mimeType,
    name: item.name,
    width: item.width,
    height: item.height,
    durationSec: item.durationSec,
    sizeBytes: item.sizeBytes,
    createdAt: item.createdAt,
  };
}
