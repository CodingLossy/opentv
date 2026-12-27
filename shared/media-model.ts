import { findCuratedModel, resolveModelAlias } from './model-presets.ts';
import { canonicalizeVideoMode, matchOpenDesignModel } from './model-capabilities.ts';
import { compatibleVideoProtocol, runwayFrameCapabilities } from './compatible-provider.ts';
import type { CanvasNode, ModelDescriptor, ProviderConfig } from './types.ts';

// Preserve ambiguity within each dispatch tier.
export function imageModelMatches(models: readonly ModelDescriptor[], raw: string, providerId?: string) {
  const id = raw.trim();
  if (!id) return [];
  const native = !providerId && /^(local\/|opendesign:|fal:|wavespeed:|imagineart:)/.test(id);
  const candidates = models.filter(m => m.modality === 'image' && (!providerId || m.providerId === providerId) &&
    (!native || m.providerKind !== 'openai-compatible'));
  // Native dispatch resolves curated aliases before trying the raw ID.
  const preset = !providerId && findCuratedModel(id);
  if (preset && preset.modality === 'image' && preset.id !== id) {
    const canonical = candidates.filter(m => m.id === preset.id && m.available !== false);
    if (canonical.length) return canonical;
  }
  const exact = candidates.filter(m => m.id === id);
  if (exact.length) return exact;
  const prefix = id.includes('/') ? id.split('/')[0] : undefined;
  if (prefix && candidates.some(m => m.providerKind === 'openai-compatible' && m.providerId === prefix)) {
    return candidates.filter(m => m.providerId === prefix && m.id === id.slice(prefix.length + 1));
  }
  const local = candidates.filter(m => m.aliases?.some(alias => alias.toLowerCase() === id.toLowerCase()));
  if (local.some(m => m.providerKind === 'openai-compatible')) return local;
  const resolved = resolveModelAlias(id);
  if (resolved !== id) {
    const canonical = candidates.filter(m => m.id === resolved);
    if (canonical.length) return canonical;
  }
  const names = new Set([id.toLowerCase(), resolved.toLowerCase()]);
  const aliases = candidates.filter(m => m.aliases?.some(alias => names.has(alias.toLowerCase())));
  if (aliases.length) return aliases;
  const account = matchOpenDesignModel(id, resolved, 'image', candidates.filter(m => m.providerKind === 'opendesign-account'));
  return account ? [account] : [];
}

export interface MediaRequest {
  model: string;
  providerId?: string;
  prefix?: string;
}

export function matchMedia(models: readonly ModelDescriptor[], modality: string, request: MediaRequest, incomplete = false, account: ModelDescriptor[] = []) {
  const { model, providerId, prefix } = request;
  if (!providerId && incomplete) return { model, providerId, entry: undefined, conflict: false };
  const candidates = models.filter(entry => entry.modality === modality && (!providerId || entry.providerId === providerId));
  // A keyless compatible endpoint can serve text and images, but cannot own a video job.
  const eligible = (entries: ModelDescriptor[]) => {
    if (modality !== 'video' || providerId || entries.length < 2) return entries;
    return entries.filter(entry => entry.providerKind !== 'openai-compatible' || entry.available !== false);
  };
  const exact = candidates.filter(entry => entry.id === model);
  if (!exact.length && prefix && !models.some(item => item.id === model && (!providerId || item.providerId === providerId))) {
    const bare = model.slice(prefix.length + 1);
    const entry = candidates.find(item => item.providerId === prefix && item.id === bare);
    return { entry, model: bare, providerId: prefix, conflict: !bare || Boolean(providerId && providerId !== prefix) };
  }
  const matches = exact.length ? exact : candidates.filter(entry => entry.aliases?.some(alias => alias.toLowerCase() === model.toLowerCase()));
  const routes = eligible(matches);
  let entry = routes.length === 1 ? routes[0] : undefined;
  if (!matches.length && !prefix && account.length) {
    entry = account.find(item => item.modality === modality && item.id === `opendesign:${model}`);
    if (!entry && modality === 'audio' && model === 'elevenlabs/v3/text-to-speech') {
      entry = matchOpenDesignModel(model, model, modality, account);
    }
  }
  return { entry, model: entry?.id ?? model, providerId: entry?.providerId ?? providerId, conflict: false };
}

export function isNativeVideoBinding(data: Pick<CanvasNode['data'], 'providerId' | 'model'>) {
  return data.providerId === 'opendesign-account' || data.providerId === 'atlascloud' ||
    (!data.providerId && !!data.model?.trim().startsWith('opendesign:'));
}

export function isCompatibleVideoEdit(data: Pick<CanvasNode['data'], 'mode'>, model?: ModelDescriptor, hasVideo = false) {
  if (model?.compatible?.protocol !== 'openai-videos' || model.available === false ||
      !model.supportedModes?.includes('video-to-video') || model.capabilities?.maxInputVideos !== 1) return false;
  if (data.mode?.trim()) return canonicalizeVideoMode(data.mode) === 'video-to-video';
  return model.supportedModes.length === 1 || hasVideo;
}

// Absence is meaningful only for an identified channel in a complete catalog.
// Bare names, ambiguous matches and native model IDs retain their original input requirements.
export function missingCompatibleVideo(data: CanvasNode['data'], catalog: readonly ModelDescriptor[]) {
  const id = data.model?.trim();
  if (!id || /^(local\/|opendesign:|fal:|wavespeed:)/i.test(id) || findCuratedModel(id)) return false;
  const channel = data.providerId || (id.includes('/') ? id.split('/')[0] : undefined);
  if (!channel || !catalog.some(m => m.providerId === channel && m.providerKind === 'openai-compatible' && m.modality === 'video')) return false;
  const bare = id.startsWith(channel + '/') ? id.slice(channel.length + 1) : id;
  return !catalog.some(m => m.modality === 'video' && (!data.providerId || m.providerId === channel) &&
    [m.id, ...m.aliases ?? []].some(name => name.toLowerCase() === id.toLowerCase() ||
      (m.providerId === channel && name.toLowerCase() === bare.toLowerCase())));
}

export function compatibleVideoModel(models: readonly ModelDescriptor[] | undefined, raw?: string, providerId?: string) {
  const model = raw?.trim();
  if (!models) return;
  if (!model) return providerId ? models.find(m => m.providerId === providerId &&
    m.modality === 'video' && m.compatible?.providerDefault) : undefined;
  const channels = models.filter(m => m.providerKind === 'openai-compatible' || m.providerKind === 'atlascloud' || m.providerKind === 'runway');
  const first = model.includes('/') ? model.split('/')[0] : undefined;
  const prefix = first && channels.some(m => m.providerId === first && m.providerKind === 'openai-compatible')
    ? first : undefined;
  const match = matchMedia(channels, 'video', { model, providerId, prefix });
  return match.conflict ? undefined : match.entry;
}

export function runwayDuration(data: CanvasNode['data'], models: readonly ModelDescriptor[], providers: readonly ProviderConfig[]) {
  const raw = data.model?.trim();
  const video = compatibleVideoModel(models, raw, data.providerId);
  if (video) return video.compatible?.protocol === 'runway-video' ? video.capabilities?.defaultDuration : undefined;
  const prefix = raw?.includes('/') ? raw.split('/')[0] : undefined;
  let providerId = data.providerId || prefix;
  if (!providerId && raw && !models.length) {
    // Only infer an unpinned channel from a unique saved video binding while discovery loads.
    const saved = providers.filter(p => p.enabled).flatMap(p => (p.customModels ?? []).map(m => ({
      ...m, providerId: p.id, providerKind: p.kind,
    })));
    providerId = compatibleVideoModel(saved, raw)?.providerId;
  }
  const pinned = providers.find(p => p.id === providerId);
  if (pinned?.kind !== 'openai-compatible' || !pinned.baseUrl) return;
  const selected = raw || pinned.defaultVideoModel?.trim();
  const id = selected?.startsWith(pinned.id + '/') ? selected.slice(pinned.id.length + 1) : selected;
  if (!id) return;
  const manual = pinned.customModels?.find(m => m.id === id || m.aliases?.some(a => a.toLowerCase() === id.toLowerCase()));
  if (compatibleVideoProtocol(pinned.id, pinned.baseUrl, manual?.id ?? id) === 'runway-video') {
    return runwayFrameCapabilities().defaultDuration;
  }
}
