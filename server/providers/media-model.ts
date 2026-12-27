import { localH3Model } from './local-video-models.ts';
import { isArkProvider } from '../../shared/compatible-provider.ts';
import { isNativeVideoBinding, type MediaRequest } from '../../shared/media-model.ts';
import { findCuratedModel } from '../../shared/model-presets.ts';
import { canonicalizeVideoMode } from '../../shared/model-capabilities.ts';
import { canvasMediaInputs, getOrderedIncomingEntries, NodeValidationError } from '../../shared/node-validation.ts';
import { ModelUnavailableError } from './errors.ts';
import type { ProviderService, ResolveModelContext } from './store.ts';
import type { CanvasDocument, CanvasNode, ModelDescriptor, ProviderConfig } from '../../shared/types.ts';

export { matchMedia, type MediaRequest } from '../../shared/media-model.ts';

export function mediaRequest(providers: ProviderConfig[], modality: string, model?: string, providerId?: string): MediaRequest | undefined {
  const compatible = (id: string) => isArkProvider(id, '') || providers.some(p => p.kind === 'openai-compatible' && p.id === id);
  const raw = typeof model === 'string' ? model.trim() : '';
  if (!raw && !(modality === 'audio' && providerId && compatible(providerId))) return;
  // Graph reports also call this classifier with offline provider placeholders.
  // Leave binding validation to the resolver and keep explicit compatible routes.
  if (localH3Model(raw) && (!providerId || !compatible(providerId))) return;
  const slash = raw.indexOf('/');
  const first = slash > 0 ? raw.slice(0, slash) : '';
  const prefix = first && compatible(first) ? first : undefined;
  if (!providerId || !compatible(providerId)) {
    if (providerId && providerId !== 'atlascloud' && providerId !== 'opendesign-account' && !prefix) return;
    if (findCuratedModel(raw)?.modality === modality || /^(local\/|opendesign:|fal:|wavespeed:|imagineart:)/.test(raw)) return;
  }
  return { model: raw, providerId, prefix };
}

export function missingMediaModel(providerId: string | undefined, modality: string, model: string) {
  const provider = providerId ? `Provider "${providerId}"` : 'The current catalog';
  if (modality === 'audio') return `${provider} has no available TTS model${model ? ` for "${model}"` : ''}. 当前渠道无法合成此配音，请选择支持 TTS 的可用模型。`;
  return `${provider} does not support ${modality} model "${model}". 请在对应渠道中选择可用模型。`;
}

export async function implicitVideoModel(service: ProviderService, unavailable: (model: ModelDescriptor) => ModelUnavailableError,
  node: CanvasNode, canvas: CanvasDocument, planned?: ReadonlySet<string>) {
  const { data } = node;
  const providers = await service.listProviders();
  const compatible = providers.filter(p => p.enabled && p.hasApiKey && p.kind === 'openai-compatible');
  const pinned = compatible.find(p => p.id === data.providerId);
  if (!compatible.length || (data.providerId && !pinned)) return;
  const request = mediaRequest(providers, 'video', data.model?.trim() || pinned?.defaultVideoModel, data.providerId);
  if (!request) return;
  const select = await service.mediaCatalog([request]);
  const match = select('video', request);
  const model = match.entry;
  if (match.conflict || model?.compatible?.protocol !== 'openai-videos') return;
  if (model.available === false) {
    const error = unavailable(model);
    const hasVideoInput = canvasMediaInputs(node, getOrderedIncomingEntries(canvas, node.id), planned).directVideoCount > 0;
    if (requestedVideoEdit({ nodeMode: '', hasVideoInput }, model.supportedModes)) {
      throw new NodeValidationError(error.message);
    }
    throw error;
  }
  return model;
}

// Pinned channels need no catalog lookup. An unqualified alias can also belong to AtlasCloud or OpenDesign.
export async function usesCompatibleVideo(service: ProviderService, { data }: CanvasNode) {
  if (isNativeVideoBinding(data)) return false;
  const providers = await service.listProviders();
  const compatible = providers.filter(p => p.enabled && p.kind === 'openai-compatible');
  if (data.providerId) return compatible.some(p => p.id === data.providerId);
  const request = mediaRequest(providers, 'video', data.model);
  if (!request || !compatible.length) return false;
  const select = await service.mediaCatalog([request]);
  return select('video', request).entry?.providerKind === 'openai-compatible';
}

export function requestedVideoEdit(context?: ResolveModelContext, modes?: readonly string[]) {
  return context?.videoEditInputs || canonicalizeVideoMode(context?.nodeMode ?? context?.mode) === 'video-to-video' ||
    (context?.nodeMode === '' && modes?.includes('video-to-video') && (modes.length === 1 || context.hasVideoInput));
}

export function videoBindingError(error: unknown, data: CanvasNode['data'], compatible: ProviderConfig[]): never {
  if (error instanceof ModelUnavailableError && canonicalizeVideoMode(data.mode) === 'video-to-video' &&
      compatible.some(p => p.id === data.providerId || (!data.providerId && data.model?.trim().startsWith(p.id + '/')))) {
    throw new NodeValidationError(error.message);
  }
  throw error;
}
