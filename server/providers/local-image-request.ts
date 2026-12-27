import type { ProviderConfig } from '../../shared/types.ts';
import type { NodeModelValidationContext } from '../workflows/execution-provider.ts';
import type { ImageGenerationRequest } from './store.ts';
import { localSeed, preflightLocalImage, prepareLocalImageWorkflow, type LocalImageGenerationOptions } from './local-video.ts';

export async function prepareLocalImageRequest(
  provider: ProviderConfig, model: string, req: ImageGenerationRequest, references: ImageGenerationRequest['referenceImages'],
): Promise<LocalImageGenerationOptions> {
  const direct = req.referenceImages?.length ?? 0;
  const workflow = await prepareLocalImageWorkflow(provider, direct, (references?.length ?? 0) - direct, req.signal);
  return {
    workflow, model,
    baseUrl: provider.baseUrl, apiKey: provider.apiKey, notes: provider.notes,
    prompt: req.prompt, negativePrompt: req.negativePrompt,
    aspectRatio: req.aspectRatio, resolution: req.resolution,
    seed: localSeed(req.extraParams?.seed),
    referenceImages: references?.slice(0, workflow.referenceCount), signal: req.signal,
    beforeDispatch: req.beforeDispatch, onProgress: req.onProgress,
  };
}

export async function preflightLocalImageRequest(
  provider: ProviderConfig, model: string, context: NodeModelValidationContext,
  referenceCount: number, checked: Set<string>, signal?: AbortSignal,
) {
  // A planned upstream image can count as a direct input before its path exists.
  const direct = context.imagePaths?.length || (context.hasReferenceImages ? 1 : 0);
  const optional = referenceCount - (context.imagePaths?.length ?? 0);
  const probe = JSON.stringify(['local-image', provider.id, direct, optional]);
  if (checked.has(probe)) return;
  const workflow = await prepareLocalImageWorkflow(provider, direct, optional, signal);
  await preflightLocalImage({ ...provider, model }, workflow, signal);
  checked.add(probe);
}
