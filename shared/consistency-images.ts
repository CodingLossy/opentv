import { compatibleImageSpec } from './ark-image.ts';
import { matchOpenDesignModel, modelMatchesMediaMode } from './model-capabilities.ts';
import { compatibleVideoModel, isCompatibleVideoEdit, imageModelMatches, isNativeVideoBinding, matchMedia } from './media-model.ts';
import { findCuratedModel } from './model-presets.ts';
import { normalizeVideoMode } from './node-modes.ts';
import type { CanvasDocument, CanvasNode, ModelCatalogWarning, ModelDescriptor, ProviderConfig } from './types.ts';

export function unresolvedLockRoute(canvas: CanvasDocument | undefined, { type, data }: CanvasNode,
  warnings?: readonly ModelCatalogWarning[]) {
  if (!canvas?.consistencyLock?.locked || !warnings?.length || data.providerId || (type !== 'image' && type !== 'video')) return false;
  const model = data.model?.trim();
  return !!model && !model.startsWith('opendesign:') &&
    warnings.some(w => w.code.endsWith('_catalog_failed') && (!w.modality || w.modality === type));
}

export function unresolvedLockRoutes(canvas: CanvasDocument, warnings?: readonly ModelCatalogWarning[]) {
  if (!canvas.consistencyLock?.locked || !warnings?.length) return;
  return new Set(canvas.nodes.filter(node => unresolvedLockRoute(canvas, node, warnings)).map(n => n.id));
}

export function withDefaultImageModel(node: CanvasNode, providers?: readonly ProviderConfig[]): CanvasNode {
  if (node.type !== 'image' || node.data.model?.trim() || !node.data.providerId) return node;
  const provider = providers?.find(p => p.id === node.data.providerId && p.enabled && p.kind === 'openai-compatible');
  const model = provider?.defaultImageModel?.trim();
  return model ? { ...node, data: { ...node.data, model } } : node;
}

// Match the sender: only routes that accept image edits receive optional character references.
export function acceptsConsistencyImages(model: ModelDescriptor, provider: ProviderConfig) {
  return provider.kind === 'openai-compatible'
    ? !compatibleImageSpec(provider.id, provider.baseUrl ?? '', model, {}, 1).error
    : modelMatchesMediaMode(model, 'image', 'image-to-image');
}

// A bare edit name can route to a native provider. Keep the dependency
// unless the catalog identifies a compatible edit unambiguously.
export function ignoresLockedImages(node: CanvasNode, models: readonly ModelDescriptor[] = [], providers?: readonly ProviderConfig[], hasVideo = false) {
  if (!node.data) return false;
  const { model: raw, providerId, mode } = withDefaultImageModel(node, providers).data;
  const model = raw?.trim();
  if (node.type === 'video') {
    if (isNativeVideoBinding(node.data)) return false;
    const resolved = compatibleVideoModel(models, model, providerId);
    if (!mode?.trim() && resolved?.compatible?.protocol === 'openai-videos') {
      return isCompatibleVideoEdit(node.data, resolved, hasVideo || node.data.inputAssets?.some(a => a.kind === 'video'));
    }
    if (normalizeVideoMode(mode, model) !== 'video-to-video') return false;
    if (providerId) {
      const channel = providers?.find(p => p.id === providerId);
      if (channel) return channel.enabled && channel.kind === 'openai-compatible';
      return models.some(m => m.providerId === providerId && m.providerKind === 'openai-compatible' && m.modality === 'video');
    }
    if (!model || findCuratedModel(model)) return false;
    const prefix = model.split('/')[0];
    const match = matchMedia(models, 'video', { model, prefix: model.includes('/') &&
      models.some(m => m.providerId === prefix && m.providerKind === 'openai-compatible') ? prefix : undefined });
    return match.entry?.providerKind === 'openai-compatible' && match.entry.available !== false;
  }
  if (node.type !== 'image' || !model) return false;
  const preset = !providerId || providerId === 'atlascloud' ? findCuratedModel(model) : undefined;
  const matches = imageModelMatches(models, model, providerId);
  if (matches.length > 1) return false;
  const entry = matches[0] ??
    (preset?.modality === 'image' && preset.providerId === 'atlascloud' ? preset : undefined);
  if (entry?.providerKind === 'atlascloud' || (preset?.modality === 'image' && preset.providerId === 'atlascloud' &&
      entry?.providerKind !== 'openai-compatible')) {
    const atlas = providers?.find(p => p.id === 'atlascloud');
    if (!providers) return false;
    if (!atlas?.enabled || !atlas.hasApiKey) {
      const account = matchOpenDesignModel(model, preset?.id ?? entry?.id ?? model, 'image',
        models.filter(m => m.providerKind === 'opendesign-account'), { mode });
      if (!account?.supportedModes?.length && !account?.categories?.length && account?.supportsReferenceImages === undefined) return false;
      return !!account && !modelMatchesMediaMode(account, 'image', 'image-to-image');
    }
  }
  if (!entry || entry.available === false) return false;
  if (!entry.supportedModes?.length && !entry.categories?.length && entry.supportsReferenceImages === undefined && !entry.compatible) return false;
  const provider = providers?.find(p => p.id === entry.providerId);
  if (provider) return !acceptsConsistencyImages(entry, provider);
  return entry.providerKind !== 'openai-compatible' && !modelMatchesMediaMode(entry, 'image', 'image-to-image');
}
