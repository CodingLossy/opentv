import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { resolveMediaStageLayout } from '../../shared/media-node-layout.ts';
import { isLocalRelativeMediaPath, isTemplateMedia } from '../../shared/media-refs.ts';
import type { AssetItem, AssetRef, CanvasDocument, CanvasNode } from '../../shared/types.ts';
import { GridSplitValidationError, splitGridImage } from '../media/grid-split.ts';
import { resolveInputAsset, type ProjectAccess } from './source-access.ts';
import { CanvasRevisionConflictError, computeCanvasRevision, type ProjectStore } from './store.ts';

export interface SplitCanvasImageNodeOptions {
  projectStore: ProjectStore;
  projectId: string;
  canvasId?: string;
  nodeId: string;
  rows: number;
  cols: number;
  marginPx?: number;
  gutterPx?: number;
  createNodes?: boolean;
  expectedRevision?: string;
  canAccessProject?: ProjectAccess;
  signal?: AbortSignal;
}

export interface SplitCanvasImageNodeResult {
  canvas: CanvasDocument;
  canvasRevision?: string;
  rows: number;
  cols: number;
  tileWidth: number;
  tileHeight: number;
  assets: AssetItem[];
  createdNodes: CanvasNode[];
}

function isSplittableImageRef(ref: AssetRef | undefined): ref is AssetRef {
  if (!ref || ref.kind !== 'image' || isTemplateMedia(ref)) return false;
  const rel = ref.relativePath?.trim();
  if (!rel || !isLocalRelativeMediaPath(rel)) return false;
  if (rel.toLowerCase().endsWith('.svg')) return false;
  return true;
}

function pickSourceImageRef(node: CanvasNode): AssetRef | undefined {
  const firstOutput = node.data.outputAssets?.[0];
  if (firstOutput) {
    return isSplittableImageRef(firstOutput) ? firstOutput : undefined;
  }
  const hasGenerationConfig = Boolean(node.data.prompt?.trim() || node.data.mode);
  if (hasGenerationConfig) return undefined;
  const firstInput = node.data.inputAssets?.[0];
  return isSplittableImageRef(firstInput) ? firstInput : undefined;
}

function safeTileStem(relativePath: string): string {
  const stem = path.basename(relativePath, path.extname(relativePath)).trim() || 'grid';
  return stem.slice(0, 48);
}

export async function splitCanvasImageNodeGrid(
  options: SplitCanvasImageNodeOptions,
): Promise<SplitCanvasImageNodeResult> {
  const {
    projectStore,
    projectId,
    canvasId,
    nodeId,
    rows,
    cols,
    marginPx,
    gutterPx,
    expectedRevision,
    canAccessProject,
    signal,
  } = options;
  const createNodes = options.createNodes !== false;

  const initialCanvas = await projectStore.getCanvas(projectId, canvasId);
  if (createNodes && expectedRevision !== undefined && initialCanvas.revision !== expectedRevision) {
    throw new CanvasRevisionConflictError(
      expectedRevision,
      initialCanvas.revision ?? computeCanvasRevision(initialCanvas),
    );
  }
  const sourceNode = initialCanvas.nodes.find((n) => n.id === nodeId);
  if (!sourceNode) {
    throw new GridSplitValidationError(`Node not found: ${nodeId}`);
  }
  if (sourceNode.type !== 'image') {
    throw new GridSplitValidationError(`Grid split only supports image nodes (got "${sourceNode.type}").`);
  }
  const sourceRef = pickSourceImageRef(sourceNode);
  if (!sourceRef) {
    throw new GridSplitValidationError('Source image node has no local image asset to split.');
  }

  const assetProjectId = sourceRef.sourceProjectId?.trim() || projectId;
  const absPath = await resolveInputAsset(
    projectStore,
    assetProjectId,
    sourceRef.relativePath,
    canAccessProject,
  );
  if (!existsSync(absPath)) {
    throw new GridSplitValidationError(`Source image file is missing: ${sourceRef.relativePath}`);
  }

  const split = await splitGridImage({
    inputPath: absPath,
    rows,
    cols,
    marginPx,
    gutterPx,
    signal,
  });

  const baseStem = safeTileStem(sourceRef.relativePath);
  const assets: AssetItem[] = [];
  const cleanupSavedAssets = async () => {
    for (const saved of assets) {
      // fail-open: best-effort cleanup of partially saved split tiles
      await projectStore.deleteAsset(projectId, saved.relativePath).catch(() => undefined);
    }
  };

  let canvasCommitted = false;
  let publishCover: (() => Promise<void>) | undefined;
  try {
    for (const tile of split.tiles) {
      signal?.throwIfAborted();
      const saved = await projectStore.saveAssetBuffer(projectId, {
        filename: `${baseStem}-${rows}x${cols}-r${tile.row + 1}c${tile.col + 1}.png`,
        buffer: tile.buffer,
        kind: 'image',
        category: 'image',
        source: 'generated',
        deferCover: publish => { publishCover ??= publish; },
        canvasId: initialCanvas.id,
        width: tile.width,
        height: tile.height,
      });
      assets.push(saved);
    }

    signal?.throwIfAborted();
    if (!createNodes) {
      await publishCover?.();
      return {
        canvas: initialCanvas,
        canvasRevision: initialCanvas.revision,
        rows: split.rows,
        cols: split.cols,
        tileWidth: split.tileWidth,
        tileHeight: split.tileHeight,
        assets,
        createdNodes: [],
      };
    }

    const { canvas: latestCanvas, meta: createdNodes } = await projectStore.mutateCanvas(
      projectId,
      initialCanvas.id,
      (currentCanvas) => {
        const currentSource = currentCanvas.nodes.find((n) => n.id === nodeId);
        if (!currentSource) {
          throw new GridSplitValidationError(`Node not found: ${nodeId}`);
        }
        const colSpacing = 420;
        const startX = Math.round(currentSource.position.x + colSpacing);
        const startY = Math.round(currentSource.position.y);
        // Match ImageNode's bounded stage aspect and leave space for its floating header.
        const stage = resolveMediaStageLayout({ asset: { width: split.tileWidth, height: split.tileHeight } });
        const [w, h] = stage.cssAspect.split('/').map(Number);
        const rowSpacing = Math.max(320, Math.ceil(stage.width * h / w) + 60);
        const sourceLabel = currentSource.data.label?.trim() || 'Image';

        const newNodes: CanvasNode[] = split.tiles.map((tile, i) => {
          const asset = assets[i];
          return {
            id: `node-${randomUUID().slice(0, 8)}`,
            type: 'image',
            position: {
              x: startX + tile.col * colSpacing,
              y: startY + tile.row * rowSpacing,
            },
            data: {
              nodeType: 'image',
              label: `${sourceLabel} (${i + 1}/${split.tiles.length})`,
              status: 'completed',
              outputAssets: [
                {
                  id: asset.id,
                  kind: 'image',
                  name: asset.name,
                  relativePath: asset.relativePath,
                  mimeType: 'image/png',
                  sizeBytes: tile.buffer.length,
                  width: tile.width,
                  height: tile.height,
                  createdAt: asset.createdAt,
                },
              ],
            },
          };
        });

        return {
          patch: { nodes: [...currentCanvas.nodes, ...newNodes] },
          meta: newNodes,
        };
      },
      { expectedRevision, onCanvasCommit: () => { canvasCommitted = true; } },
    );

    await publishCover?.();
    return {
      canvas: latestCanvas,
      canvasRevision: latestCanvas.revision,
      rows: split.rows,
      cols: split.cols,
      tileWidth: split.tileWidth,
      tileHeight: split.tileHeight,
      assets,
      createdNodes,
    };
  } catch (error) {
    if (!canvasCommitted) await cleanupSavedAssets();
    throw error;
  }
}
