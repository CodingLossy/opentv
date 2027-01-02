import { mediaEstimateRequestSchema } from '../../shared/media-estimate.ts';
import {
  buildOpenDesignImagePayload, buildOpenDesignVideoPayload,
  fetchExactMediaUsd, getOpenDesignBearer,
  listOpenDesignModelsWithWarnings, type GetAccountStatusOptions,
} from './opendesign.ts';

export async function estimateTextToMediaUsd(body: unknown, scope: string | undefined, options: GetAccountStatusOptions) {
  const parsed = mediaEstimateRequestSchema.safeParse(body);
  if (!scope || !parsed.success) return;
  const auth = await getOpenDesignBearer(options, scope);
  if (!auth?.workspaceId) return;
  const { model, resolution, aspectRatio, duration, generateAudio, inputImages, firstFrame, lastFrame, inputVideoSeconds, mode } = parsed.data;
  const modality = duration === undefined ? 'image' : 'video';
  const totalImages = inputImages ?? 0;
  const frameCount = Number(Boolean(firstFrame)) + Number(Boolean(lastFrame));
  const hasVideoInput = inputVideoSeconds !== undefined && inputVideoSeconds > 0;
  if (modality === 'image' && (totalImages > 0 || frameCount > 0 || hasVideoInput || mode !== undefined)) return;
  if (frameCount > totalImages) return;
  if (mode !== undefined && !hasVideoInput) return;
  const { models, warnings } = await listOpenDesignModelsWithWarnings(false, modality, options);
  const descriptor = models.find(entry => entry.id === model);
  if (warnings.length || !descriptor || descriptor.available === false) return;
  const modelId = model.slice('opendesign:'.length);
  const input = { modelId, resolution, aspectRatio, prompt: '' };
  const requested = resolution.toLowerCase();
  if (duration !== undefined) {
    const treatFirstImageAsStyleRef = hasVideoInput && !lastFrame;
    const images: Array<{ asset_id: string; role: string }> = [
      ...(firstFrame ? [{ asset_id: 'first-frame', role: treatFirstImageAsStyleRef ? 'reference' : 'first_frame' }] : []),
      ...(lastFrame ? [{ asset_id: 'last-frame', role: 'last_frame' }] : []),
      ...Array.from({ length: totalImages - frameCount }, (_, idx) => ({ asset_id: `ref-${idx}`, role: 'reference' })),
    ];
    const videos = hasVideoInput ? [{ asset_id: 'video-ref', role: 'reference' }] : [];
    const payload = buildOpenDesignVideoPayload({ ...input, mode, duration, generateAudio, images, videos }, descriptor);
    const actual = payload.resolution?.trim();
    if (payload.duration !== duration || !actual || actual.toLowerCase() !== requested) return;
    return fetchExactMediaUsd(auth, {
      model: modelId,
      operation: 'generations',
      input_images: totalImages,
      has_video_input: hasVideoInput,
      ...(hasVideoInput ? { input_video_seconds: inputVideoSeconds } : {}),
      resolution: actual,
      duration,
      ...(payload.ratio ? { ratio: payload.ratio } : {}),
      ...(payload.generate_audio === undefined ? {} : { audio: payload.generate_audio ? 'on' : 'off' }),
    }, scope);
  }
  const payload = buildOpenDesignImagePayload(input, descriptor);
  const size = (payload.output?.resolution ?? payload.size)?.trim();
  if (!size || size.toLowerCase() !== requested) return;
  return fetchExactMediaUsd(auth, {
    model: modelId,
    operation: 'generations',
    input_images: 0,
    has_video_input: false,
    resolution: size,
    size,
    ratio: payload.output?.aspect_ratio,
  }, scope);
}
