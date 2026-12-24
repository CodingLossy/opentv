import { compatibleImageSpec } from './ark-image.ts';
import { lockedReferenceAncestors, lockedReferenceSourceIds } from './consistency-lock.ts';
import { connectedImageAssets } from './node-validation.ts';
import type { CanvasDocument, CanvasNode, ModelDescriptor, ProviderConfig, StoryEntity } from './types.ts';

export const maskByteLimit = 4 * 1024 * 1024;
export const maskPixelLimit = 16_000_000;

export interface ImageMask {
  relativePath: string;
  source: string;
  sourceProjectId?: string;
  imageCount: number;
  route: string;
}

export function maskDestination(provider?: ProviderConfig, model?: ModelDescriptor) {
  if (!provider?.enabled || provider.kind !== 'openai-compatible' || !model?.capabilities?.supportsImageEdits ||
      !model.compatible || !provider.baseUrl) return;
  const endpoint = URL.parse(provider.baseUrl);
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash) return;
  const { edit } = compatibleImageSpec(provider.id, provider.baseUrl, model, { mode: 'image-to-image' }, 1);
  if (!edit) return;
  const baseUrl = endpoint.origin + endpoint.pathname.replace(/\/+$/, '');
  return {
    host: endpoint.host, name: provider.name,
    route: JSON.stringify([provider.id, provider.name, baseUrl, provider.updatedAt, model.id, edit]),
  };
}

export function hasPlannedMaskInput(canvas: CanvasDocument, nodes: readonly CanvasNode[], entities?: readonly StoryEntity[]) {
  const masked = new Set(nodes.filter(n => n.type === 'image' && n.data.imageMask).map(n => n.id));
  if (!masked.size) return false;
  const scheduled = new Map(nodes.map(n => [n.id, n]));
  for (const edge of canvas.edges) {
    if (!masked.has(edge.target)) continue;
    const source = scheduled.get(edge.source);
    if (source && connectedImageAssets(source, 'image', edge.targetHandle?.trim())) return true;
  }
  // Locked character sheets and their upstream ancestors never consume locked character references.
  const sourceIds = lockedReferenceSourceIds(canvas, entities);
  const excludedTargets = lockedReferenceAncestors(canvas, sourceIds);
  if (![...masked].some(id => !excludedTargets.has(id))) return false;
  return [...sourceIds].some(id => scheduled.get(id)?.type === 'image');
}
