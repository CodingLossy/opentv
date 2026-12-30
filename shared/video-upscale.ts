import type { CompatibleModelDeclaration, ModelDescriptor } from './types.ts';

export const fluxVideo = 'black-forest-labs/flux-video-upscale';
export const magnificVideo = 'magnific_video_upscaler_creative';

export function videoUpscaleProtocol(id?: string) {
  if (id === fluxVideo) return 'openrouter-video-upscale';
  if (id === magnificVideo) return 'runway-video-upscale';
}

export type UpscaleProtocol = NonNullable<ReturnType<typeof videoUpscaleProtocol>>;

export interface VideoChannelReceipt {
  providerId: string;
  protocol: 'ark-video' | 'agnes-video' | 'openai-videos' | 'runway-video' | 'imagineart-video' | 'fal-video' | 'sync-lipsync' | UpscaleProtocol | import('./video-references.ts').ReferenceProtocol;
  source?: { width: number; height: number; durationSec: number; fps?: number };
  upscaleNeedsReview?: true;
}

export function videoUpscaleBase(base: string, protocol: UpscaleProtocol) {
  const url = URL.parse(base);
  if (!url || url.protocol !== 'https:' || url.username || url.password || /[?#\\]/.test(base)) return;
  const prefix = url.href.replace(/\/+$/, '');
  if (url.hostname === 'api.dev.runwayml.com' && (protocol !== 'runway-video-upscale' || prefix !== 'https://api.dev.runwayml.com/v1')) return;
  if (url.hostname === 'openrouter.ai' && protocol !== 'openrouter-video-upscale') return;
  if (prefix.endsWith('/v1')) return prefix;
  const version = protocol === 'openrouter-video-upscale' && prefix.split('/').at(-1) !== 'api' ? 'api/v1' : 'v1';
  return new URL(version, prefix + '/').href;
}

export function videoUpscaleCapabilities(id: string, declared: CompatibleModelDeclaration, row?: CompatibleModelDeclaration,
  manual?: ModelDescriptor) {
  const protocol = videoUpscaleProtocol(id);
  if (!protocol || declared.protocol !== protocol ||
      [declared, row, manual?.compatible?.declared, manual].some(claim => claim && (
        claim.available === false || (claim.modality && claim.modality !== 'video') ||
        (claim.supportedModes && !claim.supportedModes.includes('upscale')) ||
        ('maxInputVideos' in claim && claim.maxInputVideos === 0) ||
        ('protocol' in claim && claim.protocol && claim.protocol !== protocol)))) return;
  const limits = { maxInputImages: 0, maxInputVideos: 1 };
  if (id === magnificVideo) return { ...limits, resolutions: ['720p', '1k', '2k', '4k'], defaultResolution: '720p' };
  if (!row?.upscaleRange) return;
  const min = Math.max(1.5, row.upscaleRange[0]);
  const max = Math.min(3, row.upscaleRange[1]);
  if (min <= max) return { ...limits, outscales: [...new Set([min, 2, 2.5, max].filter(scale => scale >= min && scale <= max))] };
}

export function videoUpscaleSpec(data: { model?: string; resolution?: unknown; outscale?: unknown }) {
  if (data.model === fluxVideo) {
    return data.resolution === undefined && typeof data.outscale === 'number' && data.outscale >= 1.5 && data.outscale <= 3;
  }
  return data.model === magnificVideo && data.outscale === undefined && typeof data.resolution === 'string' &&
    ['720p', '1k', '2k', '4k'].includes(data.resolution.toLowerCase());
}

export function videoSourceUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 8192 || !/^https:\/\//i.test(value) || /[\s#\\]/.test(value)) return;
  const url = URL.parse(value);
  if (url && !url.username && !url.password && !url.port && url.hostname.includes('.') &&
      !/^[0-9.]+$/.test(url.hostname) && !url.hostname.endsWith('.local')) return url;
}

export interface VideoUpscaleReview {
  kind: 'video';
  channel: string;
  host: string;
  sourceHost?: string;
  binding: string;
  resolution?: string;
  outscale?: number;
}

export function validUpscaleSpec(model: ModelDescriptor, resolution: unknown, outscale?: unknown): boolean {
  if (model.modality === 'image') {
    return resolution === undefined && (model.capabilities?.outscales ?? []).some(scale => scale === (outscale ?? 2));
  }
  if (videoUpscaleProtocol(model.id)) {
    if (!videoUpscaleSpec({ model: model.id, resolution, outscale })) return false;
    if (model.id === magnificVideo) return true;
    const range = model.compatible?.declared.upscaleRange;
    return !!range && typeof outscale === 'number' && outscale >= range[0] && outscale <= range[1];
  }
  const target = resolution ?? '1080p';
  return typeof target === 'string' && Boolean(model.capabilities?.resolutions?.some(
    value => value.toLowerCase() === target.trim().toLowerCase(),
  ));
}

export function upscaleInputIssue(input: import('./node-validation.ts').ResolvedNodeValidationInput,
  videoMode: string, selected?: ModelDescriptor) {
  const { node, directImageCount, directVideoCount, directAudioCount } = input;
  const { model, providerId, batchCount, videoUpscaleUrl, resolution, outscale } = node.data;
  if (videoMode !== 'upscale' || !providerId || (input.models && (!selected || selected.available === false ||
      selected.compatible?.protocol !== videoUpscaleProtocol(model)))) return 'video_upscale_unsupported';
  if ((batchCount ?? 1) !== 1 || !videoUpscaleSpec(node.data) ||
      (selected && !validUpscaleSpec(selected, resolution, outscale))) return 'upscale_invalid_spec';
  if (model === fluxVideo) return videoSourceUrl(videoUpscaleUrl) && !directVideoCount &&
    !directAudioCount && !directImageCount ? undefined : 'video_upscale_url';
  if (directVideoCount > 1 || directAudioCount || directImageCount) return 'video_upscale_single';
  if (!directVideoCount) return 'video_upscale_missing_video';
}
