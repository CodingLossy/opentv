import { findCuratedModel, resolveModelAlias } from './model-presets.ts';

export type NormalizedImageMode = 'text-to-image' | 'image-to-image' | 'upscale';

export type NormalizedVideoMode =
  | 'text-to-video'
  | 'image-to-video'
  | 'first-last-frame'
  | 'reference-to-video'
  | 'video-extend'
  | 'video-to-video'
  | 'upscale'
  | 'lipsync';

export function parseExplicitImageMode(mode?: string): NormalizedImageMode | undefined {
  const modeLower = (mode ?? '').trim().toLowerCase();
  if (!modeLower) return undefined;
  if (
    modeLower === 'upscale' ||
    modeLower === 'image-upscale' ||
    modeLower === 'image_upscale'
  ) {
    return 'upscale';
  }
  if (
    modeLower === 'image-to-image' ||
    modeLower === 'image_to_image' ||
    modeLower === 'edit' ||
    modeLower === 'multi_ref_i2i' ||
    modeLower === 'i2i' ||
    modeLower === 'inpaint'
  ) {
    return 'image-to-image';
  }
  if (
    modeLower === 'text-to-image' ||
    modeLower === 'text_to_image' ||
    modeLower === 't2i'
  ) {
    return 'text-to-image';
  }
  return undefined;
}

export function normalizeImageMode(
  mode?: string,
  model?: string,
): NormalizedImageMode {
  const explicitMode = parseExplicitImageMode(mode);
  const modelLower = resolveModelAlias(model ?? '').toLowerCase();

  // Specialized image models cannot be downgraded to text-to-image by a stale default mode.
  if (modelLower.includes('upscal')) {
    return explicitMode === 'image-to-image' ? 'image-to-image' : 'upscale';
  }
  if (
    /\/edit(?:$|[-_/])/.test(modelLower) ||
    modelLower.includes('image-to-image') ||
    modelLower.includes('image_to_image')
  ) {
    return explicitMode === 'upscale' ? 'upscale' : 'image-to-image';
  }

  return explicitMode ?? 'text-to-image';
}

export function parseExplicitVideoMode(mode?: string): NormalizedVideoMode | undefined {
  const modeLower = (mode ?? '').trim().toLowerCase();
  if (!modeLower) return undefined;
  if (
    modeLower === 'lipsync' ||
    modeLower === 'lip-sync' ||
    modeLower === 'lip_sync'
  ) {
    return 'lipsync';
  }
  if (
    modeLower === 'upscale' ||
    modeLower === 'video-upscale' ||
    modeLower === 'video_upscale'
  ) {
    return 'upscale';
  }
  if (
    modeLower === 'extend' ||
    modeLower === 'video-extend' ||
    modeLower === 'video_extend'
  ) {
    return 'video-extend';
  }
  if (
    modeLower === 'video-to-video' ||
    modeLower === 'video_to_video' ||
    modeLower === 'v2v'
  ) {
    return 'video-to-video';
  }
  if (
    modeLower === 'first-last-frame' ||
    modeLower === 'first_last_frame' ||
    modeLower === 'first-last-frame-to-video' ||
    modeLower === 'first_last_frame_to_video' ||
    modeLower === 'flf'
  ) {
    return 'first-last-frame';
  }
  if (
    modeLower === 'reference-to-video' ||
    modeLower === 'reference_to_video' ||
    modeLower === 'ref2v'
  ) {
    return 'reference-to-video';
  }
  if (
    modeLower === 'image-to-video' ||
    modeLower === 'image_to_video' ||
    modeLower === 'i2v'
  ) {
    return 'image-to-video';
  }
  if (
    modeLower === 'text-to-video' ||
    modeLower === 'text_to_video' ||
    modeLower === 't2v'
  ) {
    return 'text-to-video';
  }
  return undefined;
}

export function normalizeVideoMode(
  mode?: string,
  model?: string,
  hasDirectImage?: boolean,
): NormalizedVideoMode {
  const explicitMode = parseExplicitVideoMode(mode);
  const resolvedModelId = resolveModelAlias(model ?? '');
  const modelLower = resolvedModelId.toLowerCase();
  const curated = resolvedModelId ? findCuratedModel(resolvedModelId) : undefined;
  const modelSupportsI2V =
    Boolean(curated?.supportedModes?.includes('image-to-video')) ||
    modelLower.includes('ref2va');

  // Unambiguous specialized models enforce their required mode even if node.data.mode holds a stale default.
  if (modelLower.includes('lipsync') || (!explicitMode && modelLower === 'sync-3')) return 'lipsync';
  if (modelLower.includes('video-upscaler') || modelLower.includes('upscal')) {
    return 'upscale';
  }
  if (modelLower.includes('video-extend')) return 'video-extend';
  if (modelLower.includes('video-to-video')) return 'video-to-video';
  if (
    modelLower.includes('reference-to-video') ||
    modelLower.includes('ref2v')
  ) {
    return explicitMode === 'image-to-video' && modelSupportsI2V
      ? 'image-to-video'
      : 'reference-to-video';
  }
  if (modelLower.includes('first-last-frame')) {
    return explicitMode === 'image-to-video' && modelSupportsI2V
      ? 'image-to-video'
      : 'first-last-frame';
  }

  if (explicitMode) {
    // Default new video nodes start with mode='image-to-video'; if user picks a dedicated T2V model, honor T2V.
    if (explicitMode === 'image-to-video' && modelLower.includes('text-to-video')) {
      return 'text-to-video';
    }
    return explicitMode;
  }

  if (modelLower.includes('image-to-video')) return 'image-to-video';
  if (modelLower.includes('text-to-video')) return 'text-to-video';

  return hasDirectImage ? 'image-to-video' : 'text-to-video';
}
