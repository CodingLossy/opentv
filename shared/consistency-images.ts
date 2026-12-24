import { compatibleImageSpec } from './ark-image.ts';
import { modelMatchesMediaMode } from './model-capabilities.ts';
import { imageModelMatches, isNativeVideoBinding, matchMedia } from './media-model.ts';
import { findCuratedModel } from './model-presets.ts';
import { normalizeVideoMode } from './node-modes.ts';
import type { CanvasNode, ModelDescriptor, ProviderConfig } from './types.ts';

// Match the sender: only routes that accept image edits receive optional character references.
export function acceptsConsistencyImages(model: ModelDescriptor, provider: ProviderConfig) {
  return provider.kind === 'openai-compatible'
    ? !compatibleImageSpec(provider.id, provider.baseUrl ?? '', model, {}, 1).error
    : modelMatchesMediaMode(model, 'image', 'image-to-image');
}

// A bare edit name can route to a native provider. Keep the dependency
// unless the catalog identifies a compatible edit unambiguously.
export function ignoresLockedImages(node: CanvasNode, models: readonly ModelDescriptor[] = [], providers?: readonly ProviderConfig[]) {
  if (!node.data) return false;
  const { model: raw, providerId, mode } = node.data;
  const model = raw?.trim();
  if (node.type === 'video') {
    if (normalizeVideoMode(mode, model) !== 'video-to-video' || isNativeVideoBinding(node.data)) return false;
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
  const preset = providerId === 'atlascloud' ? findCuratedModel(model) : undefined;
  const matches = imageModelMatches(models, model, providerId);
  if (matches.length > 1) return false;
  const entry = matches[0] ??
    (preset?.modality === 'image' && preset.providerId === providerId ? preset : undefined);
  if (!entry || entry.available === false) return false;
  if (!entry.supportedModes?.length && !entry.categories?.length && entry.supportsReferenceImages === undefined && !entry.compatible) return false;
  const provider = providers?.find(p => p.id === entry.providerId);
  if (provider) return !acceptsConsistencyImages(entry, provider);
  return entry.providerKind !== 'openai-compatible' && !modelMatchesMediaMode(entry, 'image', 'image-to-image');
}
