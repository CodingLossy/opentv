import type { ModelDescriptor, ProviderConfig } from '../../shared/types.ts';
import { MissingProviderCredentialsError } from './errors.ts';
import { unavailableLocalImage } from './local-image.ts';
import type { LocalVideoEngine, LocalVideoGenerationOptions } from './local-video.ts';

const h3Models = [
  { id: 'local/minimax-h3-fl2va', aliases: ['local-h3', 'local/h3', 'minimax-h3-local'], modality: 'video' },
  { id: 'local/minimax-h3-ref2va', aliases: ['local-h3-ref', 'local/h3-ref2va'], modality: 'video' },
  { id: 'local/minimax-h3-image', aliases: ['local-h3-image', 'local/h3-image'], modality: 'image' },
];

export function localH3Model(raw: string) {
  const key = raw.trim().toLowerCase();
  return h3Models.find(m => m.id === key || m.aliases.includes(key));
}

export function builtInVideoInputs(
  opts: Pick<LocalVideoGenerationOptions, 'model' | 'image' | 'lastImage' | 'referenceImages'>,
  checkpoint?: string,
) {
  const { model, image, lastImage, referenceImages = [] } = opts;
  // The canvas merges frame paths into its references. Tela may select a Ref2VA checkpoint.
  const id = localH3Model(model)?.id;
  const fl2va = id === 'local/minimax-h3-fl2va';
  if (id === 'local/minimax-h3-ref2va' || (fl2va && checkpoint && /ref2va/i.test(checkpoint))) {
    return { variant: 'ref2va', references: referenceImages };
  }
  if (!fl2va) return { variant: undefined, references: referenceImages };
  return { variant: 'fl2va', references: referenceImages.filter(ref => ref !== image && ref !== lastImage) };
}

export function providerH3Model(provider: ProviderConfig, raw: string) {
  const model = localH3Model(raw);
  if (!model || model.id === raw) return model;
  // Registered IDs are authoritative. Only unmatched aliases name built-in models.
  return provider.customModels?.find(m => m.id === raw) ?? model;
}

// A short alias may already belong to an explicitly configured compatible server.
// Never move a saved binding to another endpoint when its provider disappears.
export function routedH3Model(providers: ProviderConfig[], raw: string, providerId?: string, modality?: string) {
  const model = localH3Model(raw);
  if (!model) return;
  const bound = providers.find(p => p.id === providerId);
  const staleHint = providerId === 'atlascloud' || providerId === 'opendesign-account';
  if (providerId && !staleHint && !bound?.enabled) {
    if (modality === 'image' && model.modality === 'image' && (providerId === 'local-minimax-h3' ||
      (bound?.kind === 'local-video' && providerH3Model(bound, raw)?.id === model.id))) unavailableLocalImage(providerId);
    throw new MissingProviderCredentialsError('Bound provider is unavailable or disabled. No fallback is authorized.');
  }
  if (bound && !staleHint && bound.kind !== 'local-video') {
    if (bound.kind === 'openai-compatible') return;
    throw new MissingProviderCredentialsError('Bound provider does not support local H3. No fallback is authorized.');
  }
  if (!providerId && !raw.toLowerCase().startsWith('local/')) {
    const alias = raw.toLowerCase();
    // A compatible /models catalog can also own a short alias. Do not probe
    // unrelated services or send the prompt until the user selects a route.
    const dynamic = (model.modality === 'image' || modality === 'text') && providers.some(p =>
      p.enabled && p.kind === 'openai-compatible' && Boolean(p.baseUrl?.trim()));
    if (dynamic || providers.some(p => p.enabled && p.kind !== 'local-video' && p.customModels?.some(m =>
      m.id.toLowerCase() === alias || m.aliases?.some(a => a.toLowerCase() === alias))) || providers.some(p => p.enabled && p.kind === 'local-video' && p.customModels?.some(m => (m.id !== raw && (m.id.toLowerCase() === alias || m.aliases?.some(a => a.toLowerCase() === alias)))))) {
      throw new MissingProviderCredentialsError('Ambiguous local alias. Select a provider before generating.');
    }
  }
  const owners = providers.filter(p => p.kind === 'local-video' && p.enabled &&
    model.id !== raw && p.customModels?.some(m => m.id === raw));
  if (bound?.kind !== 'local-video' && owners.length > 1) {
    throw new MissingProviderCredentialsError('Ambiguous local model. Select a provider before generating.');
  }
  const owner = bound?.kind === 'local-video' ? bound : owners[0];
  return { id: (owner && providerH3Model(owner, raw))?.id ?? model.id, ownerId: owner?.id };
}

export function buildLocalVideoModels(
  provider: ProviderConfig,
  engine: LocalVideoEngine,
  hasImageEditWorkflow = false,
): ModelDescriptor[] {
  const providerId = provider.id || 'local-minimax-h3';
  const isNcnn = engine === 'h3-ncnn';
  const isTela = engine === 'tela';
  const canEdit = isTela || (hasImageEditWorkflow && (engine === 'comfyui' || engine === 'freevideo'));
  const curated: ModelDescriptor[] = [
    {
      id: h3Models[0].id,
      name: isNcnn
        ? 'MiniMax H3 Local · Vulkan ncnn (FL2VA)'
        : isTela
          ? 'MiniMax H3 Local · Tela CUDA (FL2VA)'
          : 'MiniMax H3 Local (FL2VA)',
      displayName: 'MiniMax H3 · Local Free (FL2VA)',
      providerId,
      providerKind: 'local-video',
      modality: 'video',
      categories: ['TEXT-TO-VIDEO', 'IMAGE-TO-VIDEO', 'FIRST-LAST-FRAME', 'AUDIO-VIDEO', 'LOCAL'],
      description: isNcnn
        ? 'Locally hosted unquantized BF16 MiniMax H3 via h3-ncnn-vulkan (4 GB RAM + 6 GB VRAM friendly, video + stereo audio). $0 cloud cost.'
        : isTela
          ? 'Locally hosted MiniMax H3 via your BYO Tela CUDA server (video + stereo audio, INT8/INT4/NVFP4). $0 cloud cost.'
          : 'Locally hosted MiniMax H3 video+audio generation (Text-to-Video, Image-to-Video & First/Last Frame). $0 cloud cost.',
      costTier: 'budget-10x',
      priceUsd: 0,
      priceUnit: 'second',
      priceLabel: 'Local · Free',
      supportedModes: ['text-to-video', 'image-to-video', 'first-last-frame'],
      defaultParams: { duration: 5, resolution: isNcnn ? '480p' : '720p' },
      aliases: [...h3Models[0].aliases],
      supportsAudioOutput: true,
      supportsFirstLastFrame: true,
      featured: true,
    },
    {
      id: h3Models[1].id,
      name: isNcnn
        ? 'MiniMax H3 Local · Vulkan ncnn (Ref2VA)'
        : isTela
          ? 'MiniMax H3 Local · Tela CUDA (Ref2VA)'
          : 'MiniMax H3 Local (Ref2VA)',
      displayName: 'MiniMax H3 Ref2VA · Local Free',
      providerId,
      providerKind: 'local-video',
      modality: 'video',
      categories: ['REFERENCE-TO-VIDEO', 'CHARACTER-CONSISTENCY', 'AUDIO-VIDEO', 'LOCAL'],
      description: isNcnn
        ? 'Locally hosted MiniMax H3 Ref2VA via h3-ncnn-vulkan for multi-image character and scene consistency. $0 cloud cost.'
        : isTela
          ? 'Locally hosted MiniMax H3 Ref2VA via your BYO Tela CUDA server for multi-image character and scene consistency. $0 cloud cost.'
          : 'Locally hosted MiniMax H3 reference-to-video model for multi-image character and scene consistency. $0 cloud cost.',
      costTier: 'budget-10x',
      priceUsd: 0,
      priceUnit: 'second',
      priceLabel: 'Local · Free',
      supportedModes: ['reference-to-video', 'image-to-video'],
      defaultParams: { duration: 5, resolution: isNcnn ? '480p' : '720p' },
      aliases: [...h3Models[1].aliases],
      supportsAudioOutput: true,
      supportsReferenceImages: true,
      featured: true,
    },
    {
      id: h3Models[2].id,
      name: isTela ? 'MiniMax H3 / Ideogram Local · Tela CUDA' : 'MiniMax H3 Local Image',
      displayName: 'MiniMax H3 Image · Local Free',
      providerId,
      providerKind: 'local-video',
      modality: 'image',
      categories: ['TEXT-TO-IMAGE', 'LOCAL'],
      description: isTela
        ? 'Locally hosted still image generation & reference editing via your BYO Tela server. $0 cloud cost.'
        : 'Locally hosted MiniMax H3 still image generation. $0 cloud cost.',
      costTier: 'budget-10x',
      priceUsd: 0,
      priceUnit: 'image',
      priceLabel: 'Local · Free',
      supportedModes: canEdit ? ['text-to-image', 'image-to-image'] : ['text-to-image'],
      aliases: [...h3Models[2].aliases],
    },
  ];

  const seen = new Set(curated.map((m) => m.id));
  for (const custom of provider.customModels ?? []) {
    if (!custom?.id || seen.has(custom.id)) continue;
    seen.add(custom.id);
    curated.push({
      ...custom,
      providerId,
      providerKind: 'local-video',
      priceUsd: custom.priceUsd ?? 0,
      priceLabel: custom.priceLabel ?? 'Local · Free',
      costTier: custom.costTier ?? 'budget-10x',
    });
  }
  return curated.filter(m => m.modality === 'video' || (m.modality === 'image' && !isNcnn && engine !== 'h3c'));
}
